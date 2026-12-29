import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('speichert Fotoansichten getrennt pro Familienprofil', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'genussreise-profiles-'));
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
  const adminDefault = await (await call(adminToken, 'GET', '/me/preferences')).json();
  assert.deepEqual(adminDefault, {
    recipeImageView: 'banner',
    recipeLayout: 'list',
    recipeSort: 'name',
    defaultFilter: 'all',
    startView: 'recipes',
    theme: 'system',
    navBackground: 'warm',
    nutritionBasis: 'per-serving',
    cookingFontSize: 'large',
    unitConversionPrompts: 'ask',
    editorSections: true,
    editorBakingTimes: true,
    editorTips: true
  });
  assert.equal((await call(adminToken, 'PUT', '/me/preferences', { recipeImageView: 'background' })).status, 200);

  const created = await call(adminToken, 'POST', '/auth/profiles', {
    name: 'Familie',
    password: 'test-fixture'
  });
  assert.equal(created.status, 201);
  const member = await created.json();
  const memberToken = await login(member.id);
  const memberDefault = await (await call(memberToken, 'GET', '/me/preferences')).json();
  assert.equal(memberDefault.recipeImageView, 'banner');
  const memberPreferences = {
    recipeImageView: 'beside',
    recipeLayout: 'tiles',
    recipeSort: 'time',
    defaultFilter: 'favorites',
    startView: 'last-recipe',
    theme: 'dark',
    navBackground: 'herbs',
    nutritionBasis: 'per-100g',
    cookingFontSize: 'small',
    unitConversionPrompts: 'silent',
    editorSections: false,
    editorBakingTimes: true,
    editorTips: false
  };
  const savedMemberPreferences = await call(memberToken, 'PUT', '/me/preferences', memberPreferences);
  assert.equal(savedMemberPreferences.status, 200);
  assert.deepEqual(await savedMemberPreferences.json(), memberPreferences);

  const adminSaved = await (await call(adminToken, 'GET', '/me/preferences')).json();
  const memberSaved = await (await call(memberToken, 'GET', '/me/preferences')).json();
  assert.equal(adminSaved.recipeImageView, 'background');
  assert.deepEqual(memberSaved, memberPreferences);
  assert.equal((await call(memberToken, 'PUT', '/me/preferences', { recipeImageView: 'unknown' })).status, 400);
  assert.equal((await call(memberToken, 'PUT', '/me/preferences', { theme: 'unknown' })).status, 400);
  assert.equal((await call(memberToken, 'PUT', '/me/preferences', { navBackground: 'unknown' })).status, 400);
  assert.equal((await call(memberToken, 'PUT', '/me/preferences', { defaultFilter: 'unfinished' })).status, 200);
  assert.equal((await call(memberToken, 'POST', '/auth/profiles', { name: 'No Admin', password: 'test-fixture' })).status, 403);

  const recipe = { id: 'family-recipe', name: 'Familienrezept', ingredients: [], steps: [] };
  assert.equal((await call(adminToken, 'POST', '/recipes', recipe)).status, 201);
  assert.equal((await call(adminToken, 'PUT', '/me/favorites/family-recipe')).status, 200);
  assert.deepEqual(await (await call(memberToken, 'GET', '/me/favorites')).json(), []);
  assert.deepEqual(await (await call(adminToken, 'GET', '/me/favorites')).json(), ['family-recipe']);
  assert.equal((await call(memberToken, 'PUT', '/me/favorites/family-recipe')).status, 200);
  assert.deepEqual(await (await call(memberToken, 'GET', '/me/favorites')).json(), ['family-recipe']);
  assert.deepEqual(await (await call(adminToken, 'GET', '/me/favorites')).json(), ['family-recipe']);

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/iwAAAABJRU5ErkJggg==';
  const uploaded = await call(adminToken, 'PUT', '/recipes/family-recipe/image', { mimeType: 'image/png', data: png });
  assert.equal(uploaded.status, 200);
  const imageUrl = (await uploaded.json()).imageUrl;
  const imageResponse = await call(memberToken, 'GET', imageUrl.replace(/^\/api/, ''));
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('content-type'), 'image/png');

  assert.equal((await call(adminToken, 'PUT', `/auth/profiles/${member.id}/password`, { password: 'new-pass123' })).status, 200);
  assert.equal((await call(memberToken, 'GET', '/me/preferences')).status, 401);
  const resetMemberToken = await login(member.id, 'new-pass123');
  assert.equal((await (await call(resetMemberToken, 'GET', '/me/preferences')).json()).recipeImageView, 'beside');
  assert.equal((await call('', 'GET', '/me/preferences')).status, 401);
});
