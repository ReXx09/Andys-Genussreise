import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import instructions from '../../recipe-instructions.js';

it('migriert ältere Rezepte und erhält Zubereitung sowie Fertig-Bestätigung über API-Änderungen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'genussreise-instructions-'));
  process.env.DB_PATH = join(dir, 'fixture.sqlite');
  process.env.KOCHBUCH_ADMIN_PASSWORD = 'test-fixture';
  const previous = new Database(process.env.DB_PATH);
  previous.exec(`
    CREATE TABLE recipes (
      id TEXT PRIMARY KEY, name TEXT DEFAULT '', category TEXT DEFAULT '',
      portions REAL DEFAULT 4, prepTime TEXT DEFAULT '', cookingTime TEXT DEFAULT '',
      difficulty TEXT DEFAULT 'mittel', tags TEXT DEFAULT '', favorite INTEGER DEFAULT 0,
      source_url TEXT DEFAULT '', video_url TEXT DEFAULT '', source_imported_at TEXT DEFAULT '',
      folder_id TEXT, ingredients_json TEXT DEFAULT '[]', steps_json TEXT DEFAULT '[]',
      sections_json TEXT DEFAULT '[]', baking_times_json TEXT DEFAULT '[]', tips_json TEXT DEFAULT '[]',
      nutrition_json TEXT DEFAULT '{}', creator_id TEXT, creator_name TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  previous.prepare('INSERT INTO recipes (id, name, steps_json, sections_json, tips_json) VALUES (?, ?, ?, ?, ?)')
    .run('legacy', 'Familienrezept', JSON.stringify(['Mischen', 'Backen']),
      JSON.stringify([{ title: 'Teig', stepIndex: 0 }]), JSON.stringify(['Abkühlen lassen.']));
  previous.close();

  const { app, closeDatabase } = await import('../server.js');
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api';
  const { token } = await (await fetch(url + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-fixture' })
  })).json();
  const call = (method, path, body) => fetch(url + path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const list = async () => (await (await call('GET', '/recipes')).json());
  const legacy = (await list()).find(recipe => recipe.id === 'legacy');
  assert.equal(legacy.completionConfirmed, false, 'Vorhandene Rezepte werden nicht automatisch als fertig bestätigt');
  assert.deepEqual(instructions.getItems(legacy).map(item => item.text),
    ['Teig', 'Mischen', 'Backen', 'Abkühlen lassen.']);

  const content = [
    { type: 'step', text: 'Schneiden' }, { type: 'tip', text: 'Fein würfeln.' },
    { type: 'section', text: 'Garen' }, { type: 'step', text: 'Kochen' },
    { type: 'tip', text: '' }
  ];
  const created = await call('POST', '/recipes', {
    id: 'ordered', name: 'Neue Reihenfolge', ingredients: [], ...instructions.toRecipe(content)
  });
  assert.equal(created.status, 201);
  const saved = (await list()).find(recipe => recipe.id === 'ordered');
  assert.deepEqual(instructions.getItems(saved).map(({ type, text }) => ({ type, text })), content);

  const oldClient = { ...saved, name: 'Anderer Titel' };
  delete oldClient.instructionOrder;
  assert.equal((await call('PUT', '/recipes/ordered', oldClient)).status, 200);
  assert.deepEqual(instructions.getItems((await list()).find(recipe => recipe.id === 'ordered'))
    .map(({ type, text }) => ({ type, text })), content);

  oldClient.steps = ['Schneiden', 'Kochen', 'Servieren'];
  assert.equal((await call('PUT', '/recipes/ordered', oldClient)).status, 200);
  const changed = (await list()).find(recipe => recipe.id === 'ordered');
  assert.deepEqual(changed.steps, ['Schneiden', 'Kochen', 'Servieren']);
  assert.ok(instructions.getItems(changed).some(item => item.text === 'Fein würfeln.'));
  assert.equal((await call('PUT', '/recipes/ordered', { ...changed, instructionOrder: 'ungültig' })).status, 400);

  assert.equal((await call('PUT', '/recipes/ordered', { ...changed, completionConfirmed: true })).status, 200);
  assert.equal((await list()).find(recipe => recipe.id === 'ordered').completionConfirmed, true);
  const legacyUpdate = { ...changed, tags: 'Familienküche' };
  delete legacyUpdate.completionConfirmed;
  assert.equal((await call('PUT', '/recipes/ordered', legacyUpdate)).status, 200);
  assert.equal((await list()).find(recipe => recipe.id === 'ordered').completionConfirmed, true, 'Ältere Clients löschen die Bestätigung nicht');
  assert.equal((await call('PUT', '/recipes/ordered', { ...changed, completionConfirmed: 'true' })).status, 200);
  assert.equal((await list()).find(recipe => recipe.id === 'ordered').completionConfirmed, false);
  const confirmed = await call('POST', '/recipes', { ...changed, id: 'confirmed', completionConfirmed: true });
  assert.equal(confirmed.status, 201);
  assert.equal((await confirmed.json()).completionConfirmed, true);
  assert.equal((await list()).find(recipe => recipe.id === 'confirmed').completionConfirmed, true);
  assert.equal((await call('DELETE', '/recipes/confirmed/image')).status, 200);
  assert.equal((await list()).find(recipe => recipe.id === 'confirmed').completionConfirmed, false, 'Foto entfernen setzt die Bestätigung zurück');
});
