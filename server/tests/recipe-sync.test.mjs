import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('speichert Rezepte einzeln, erkennt Konflikte und schützt Dateien und Login', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'genussreise-sync-'));
  process.env.DB_PATH = join(dir, 'fixture.sqlite');
  process.env.KOCHBUCH_ADMIN_PASSWORD = 'test-fixture';
  const { app, closeDatabase } = await import('../server.js');
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = { 'Content-Type': 'application/json' };
  const call = (method, path, body) => fetch(url + path, { method, headers, body: body && JSON.stringify(body) });
  const { token } = await (await call('POST', '/api/auth/login', { password: 'test-fixture' })).json();
  headers.Authorization = 'Bearer ' + token;

  const recipe = {
    id: 'a',
    name: 'A',
    ingredients: [],
    steps: [],
    sections: [{ title: 'Kochstück', stepIndex: 0 }],
    bakingTimes: [{ label: 'Backen', duration: '25 Min.', temperature: '180 °C' }],
    tips: ['Teig vor dem Formen entspannen lassen.'],
    sourceImportedAt: '2026-01-01T00:00:00.000Z',
    nutrition: { values: { kcal: 520, protein: 32 }, source: 'json-ld', basis: 'per-serving', confidence: 'source' }
  };
  const videoUrl = 'https://example.org/videos/kochen?t=12';
  const created = await (await call('POST', '/api/recipes', { ...recipe, videoUrl })).json();
  assert.equal(created.videoUrl, videoUrl);
  await new Promise(resolve => setTimeout(resolve, 5));
  const changed = await call('PUT', '/api/recipes/a', { ...recipe, name: 'B', baseUpdatedAt: created.updatedAt });
  assert.equal(changed.status, 200);
  assert.equal((await call('PUT', '/api/recipes/a', { ...recipe, baseUpdatedAt: created.updatedAt })).status, 409);
  assert.equal((await call('DELETE', '/api/recipes/a?base=' + created.updatedAt)).status, 409);
  const [saved] = await (await call('GET', '/api/recipes')).json();
  assert.deepEqual([saved.name, saved.sourceImportedAt], ['B', recipe.sourceImportedAt]);
  assert.equal(saved.videoUrl, videoUrl, 'Updates älterer Clients behalten den Video-Link');
  assert.deepEqual(saved.nutrition.values, recipe.nutrition.values);
  assert.deepEqual(saved.sections, recipe.sections);
  assert.deepEqual(saved.bakingTimes, recipe.bakingTimes);
  assert.deepEqual(saved.tips, recipe.tips);
  assert.equal(saved.creatorName, 'Admin');
  const updateVideo = videoUrl => call('PUT', '/api/recipes/a', { ...saved, videoUrl });
  assert.equal((await updateVideo('kein gültiger Link')).status, 400);
  const replacement = 'https://example.org/videos/backen';
  assert.equal((await updateVideo(replacement)).status, 200);
  assert.equal((await (await call('GET', '/api/recipes')).json())[0].videoUrl, replacement);
  assert.equal((await updateVideo('')).status, 200);
  assert.equal((await (await call('GET', '/api/recipes')).json())[0].videoUrl, '');

  assert.equal((await call('PUT', '/api/folders/f1', { name: 'Eins' })).status, 200);
  assert.equal((await call('PUT', '/api/folders/f2', { name: 'Zwei' })).status, 200);
  assert.equal((await call('DELETE', '/api/folders/f1')).status, 200);
  assert.deepEqual(await (await call('GET', '/api/folders')).json(), [{ id: 'f2', name: 'Zwei' }]);

  const leaked = await (await call('GET', '/server/server.js')).text();
  const preview = await call('GET', '/print-preview.html?recipe=a');
  const missing = await call('GET', '/api/unbekannt');
  assert.equal(missing.status, 404);
  assert.ok((await missing.json()).error);
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /<title>Druckvorschau/);
  assert.ok(leaked.startsWith('<!'), 'Quellcode darf nicht ausgeliefert werden');

  for (const path of ['/', '/index.html', '/kochbuch-dashboard.html', '/print-preview.html',
    '/kochbuch.css', '/naehrwerte.js', '/recipe-instructions.js', '/kochbuch-icon.png', '/kochbuch-icon.svg', '/fraktur.woff2', '/rezeptansicht']) {
    const response = await fetch(url + path, {
      headers: { 'If-None-Match': 'W/"vorheriger-build"', 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' }
    });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('Cache-Control'), 'no-store', path);
    assert.equal(response.headers.get('ETag'), null, path);
    assert.equal(response.headers.get('Last-Modified'), null, path);
    await response.arrayBuffer();
  }

  let status;
  for (let i = 0; i < 11; i++) status = (await call('POST', '/api/auth/login', { password: 'falsch' })).status;
  assert.equal(status, 429);
});
