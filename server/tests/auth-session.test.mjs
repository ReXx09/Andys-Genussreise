import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('stellt für gemerkte Anmeldungen eine längere persistente Sitzung aus', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'genussreise-auth-'));
  process.env.DB_PATH = join(dir, 'fixture.sqlite');
  process.env.KOCHBUCH_ADMIN_PASSWORD = 'test-fixture';
  process.env.AUTH_SESSION_TTL_HOURS = '24';
  process.env.AUTH_REMEMBER_TTL_DAYS = '30';
  const { app, closeDatabase } = await import('../server.js');
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });

  const url = `http://127.0.0.1:${server.address().port}/api`;
  const login = async rememberMe => {
    const response = await fetch(url + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-fixture', rememberMe })
    });
    assert.equal(response.status, 200);
    return response.json();
  };

  const regular = await login(false);
  const remembered = await login(true);
  const regularLifetime = new Date(regular.expiresAt).getTime() - Date.now();
  const rememberedLifetime = new Date(remembered.expiresAt).getTime() - Date.now();

  assert.ok(regularLifetime > 23 * 60 * 60 * 1000);
  assert.ok(regularLifetime < 25 * 60 * 60 * 1000);
  assert.ok(rememberedLifetime > 29 * 24 * 60 * 60 * 1000);
  assert.ok(rememberedLifetime < 31 * 24 * 60 * 60 * 1000);
});
