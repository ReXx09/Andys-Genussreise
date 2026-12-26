import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

it('migriert eine V2-Zutat und erhält Zusatzwerte über Einzeländerung und Synchronisierung', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'genussreise-'));
  process.env.DB_PATH = join(dir, 'fixture.sqlite');
  process.env.KOCHBUCH_ADMIN_PASSWORD = 'test-fixture';
  const legacy = new Database(process.env.DB_PATH);
  legacy.exec(`CREATE TABLE nutrient_entries (name TEXT PRIMARY KEY, kcal REAL, protein REAL, carbs REAL, fat REAL, updated_at TEXT);
    INSERT INTO nutrient_entries VALUES ('Testzutat', 50, 2, 4, 3, '2025');`);
  legacy.close();
  const { app, closeDatabase } = await import('../server.js');
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api';
  const read = async () => (await (await fetch(url + '/nutrients')).json())[0];
  const headers = { 'Content-Type': 'application/json' };
  const post = (path, body) => fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const { token } = await (await post('/auth/login', { password: 'test-fixture' })).json();
  headers.Authorization = 'Bearer ' + token;
  const old = await read();
  assert.equal(old.kcal, 50);
  assert.equal(old.salt, null);
  const values = { ...old, salt: 0.025, sugar: 0, fiber: 1.8, saturatedFat: null };
  assert.equal((await post('/nutrients', values)).status, 201);
  assert.equal((await post('/nutrients/sync', { nutrients: [{ name: old.name, kcal: 44 }] })).status, 200);
  const saved = await read();
  assert.deepEqual([saved.kcal, saved.salt, saved.sugar, saved.fiber, saved.saturatedFat], [44, 0.025, 0, 1.8, null]);
  assert.equal((await post('/nutrients/sync', { nutrients: [{ ...values, salt: null }] })).status, 200);
  assert.equal((await read()).salt, null);
});
