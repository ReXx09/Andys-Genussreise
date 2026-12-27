import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('schützt die Erstellerzuordnung und erlaubt Admin-Nachträge', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'genussreise-creator-'));
  process.env.DB_PATH = join(dir, 'fixture.sqlite');
  process.env.KOCHBUCH_ADMIN_PASSWORD = 'test-fixture';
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
  const call = (token, method, path, body) => fetch(url + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const login = async (profileId = undefined, password = 'test-fixture') => {
    const response = await call('', 'POST', '/auth/login', {
      ...(profileId ? { profileId } : {}),
      password
    });
    assert.equal(response.status, 200);
    return (await response.json()).token;
  };

  const adminToken = await login();
  const profileResponse = await call(adminToken, 'POST', '/auth/profiles', {
    name: 'Koch',
    password: 'test-fixture'
  });
  assert.equal(profileResponse.status, 201);
  const member = await profileResponse.json();
  const memberToken = await login(member.id);

  const recipeResponse = await call(adminToken, 'POST', '/recipes', {
    id: 'legacy-recipe',
    name: 'Altes Familienrezept',
    ingredients: [],
    steps: []
  });
  assert.equal(recipeResponse.status, 201);
  const created = await recipeResponse.json();
  assert.equal(created.creatorName, 'Admin');

  const assignment = await call(adminToken, 'PUT', '/recipes/legacy-recipe/creator', {
    profileId: member.id
  });
  assert.equal(assignment.status, 200);
  const assigned = await assignment.json();
  assert.deepEqual([assigned.creatorId, assigned.creatorName], [member.id, 'Koch']);

  const edited = await call(memberToken, 'PUT', '/recipes/legacy-recipe', {
    ...assigned,
    name: 'Bearbeitetes Familienrezept',
    creatorId: 'fremder-wert',
    creatorName: 'Fremder Name',
    baseUpdatedAt: assigned.updatedAt
  });
  assert.equal(edited.status, 200);
  const saved = await edited.json();
  assert.deepEqual([saved.name, saved.creatorId, saved.creatorName], [
    'Bearbeitetes Familienrezept',
    member.id,
    'Koch'
  ]);

  assert.equal((await call(memberToken, 'PUT', '/recipes/legacy-recipe/creator', {
    profileId: ''
  })).status, 403);
  const cleared = await call(adminToken, 'PUT', '/recipes/legacy-recipe/creator', { profileId: '' });
  assert.equal(cleared.status, 200);
  const clearedRecipe = await cleared.json();
  assert.deepEqual([clearedRecipe.creatorId, clearedRecipe.creatorName], ['', '']);
});
