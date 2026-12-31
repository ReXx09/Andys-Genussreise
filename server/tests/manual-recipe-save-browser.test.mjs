import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium, webkit } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fixture = { id: 'manual-save', name: 'Familienrezept', portions: 4,
  updatedAt: '2026-12-31T10:00:00.000Z',
  ingredients: [{ name: 'Mehl', amount: 200, unit: 'g' }], steps: ['Vorbereiten.'] };
let server;
let baseUrl;

before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    try {
      const content = await readFile(join(root, path === '/' ? 'index.html' : path));
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript'
        : path.endsWith('.css') ? 'text/css' : path.endsWith('.woff2') ? 'font/woff2' : 'text/html');
      res.end(content);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

async function openPage(browser, viewport, { empty = false, fail = false, holdFirst = false } = {}) {
  const context = await browser.newContext({ viewport, hasTouch: true });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const recipes = new Map(empty ? [] : [[fixture.id, structuredClone(fixture)]]);
  const writes = [];
  await context.addInitScript(() => localStorage.setItem('digitales-kochbuch-auth-token', 'test'));
  await context.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/status') return route.fulfill({ json: {
      authConfigured: true, authenticated: true, user: { id: 'test', name: 'Admin', role: 'admin' }
    } });
    if (path === '/api/recipes' && request.method() === 'GET') return route.fulfill({ json: [...recipes.values()] });
    if (path.startsWith('/api/recipes') && ['PUT', 'POST'].includes(request.method())) {
      const body = request.postDataJSON();
      writes.push({ method: request.method(), body });
      if (holdFirst && writes.length === 1) await gate;
      if (fail) return route.fulfill({ status: 503, json: { error: 'Test: Server nicht erreichbar' } });
      if (request.method() === 'PUT' && !recipes.has(body.id)) return route.fulfill({ status: 404, json: { error: 'Nicht gefunden' } });
      const saved = { ...recipes.get(body.id), ...body, updatedAt: new Date().toISOString() };
      recipes.set(body.id, saved);
      return route.fulfill({ status: request.method() === 'POST' ? 201 : 200, json: saved });
    }
    return route.fulfill({ json: [] });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(baseUrl);
  return { context, page, recipes, writes, release };
}

for (const [name, engine] of [['Chromium', chromium], ['WebKit', webkit]]) {
  test(`Manuelles Speichern in ${name}`, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const viewport of [
      { width: 1400, height: 900 }, { width: 1024, height: 1366 },
      { width: 390, height: 844 }, { width: 320, height: 700 }
    ]) {
      await t.test(`Speichern bestätigt erst die Serverantwort bei ${viewport.width}px`, async () => {
        const { context, page, recipes, writes, release } = await openPage(browser, viewport, { holdFirst: true });
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          assert.equal(await page.locator('[data-edit-action="save"]').count(), 0);
          await page.locator('#sheetEdit').click();
          const host = viewport.width === 1400 ? '#navEditActions' : '#mobileActions';
          const save = page.locator(`${host} [data-edit-action="save"]`);
          assert.equal(await save.isVisible(), true);
          const requested = page.waitForRequest(request => request.method() === 'PUT' && request.url().endsWith(`/api/recipes/${fixture.id}`));
          await save.click();
          await requested;
          assert.equal(await save.isDisabled(), true);
          assert.match(await save.textContent(), /Speichert/);
          assert.equal(await page.locator('.toast').filter({ hasText: 'Rezept gespeichert.' }).count(), 0);
          await save.evaluate(el => el.click());
          assert.equal(writes.length, 1, 'Mehrfachklick startet keine zweite Speicherung');
          release();
          await page.locator('.toast').filter({ hasText: 'Rezept gespeichert.' }).waitFor({ state: 'visible' });
          assert.equal(await save.isEnabled(), true);
          assert.equal(writes.length, 1, 'Auch ohne Änderung wird ausdrücklich zum Server gespeichert');

          for (const button of await page.locator(`${host} button`).all()) {
            const box = await button.boundingBox();
            assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width + 1 && box.y >= 0 && box.y + box.height <= viewport.height);
          }
          if (process.env.COOKBOOK_UI_SCREENSHOTS && name === 'Chromium' && [390, 1400].includes(viewport.width)) {
            await page.evaluate(() => document.body.classList.add('dark-mode'));
            await page.locator(host).screenshot({ path: join(tmpdir(), `manual-save-${viewport.width}.png`) });
          }
          await page.locator('#editorTab-photo').click();
          await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/anleitung');
          if (host === '#mobileActions') await page.locator('#finishEditorInput').click();
          const committed = page.waitForRequest(request => request.method() === 'PUT' &&
            request.url().endsWith(`/api/recipes/${fixture.id}`) && request.postDataJSON().videoUrl === 'https://example.com/anleitung');
          await save.click();
          await committed;
          await page.waitForFunction(() => !document.querySelector('[data-edit-action="save"]')?.disabled);
          assert.equal(recipes.get(fixture.id).videoUrl, 'https://example.com/anleitung');
          assert.equal(recipes.get(fixture.id).completionConfirmed, false, 'Speichern ist keine Fertig-Bestätigung');
          await page.reload();
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          await page.locator('#editorTab-photo').click();
          assert.equal(await page.locator('#editor [data-field="videoUrl"]').inputValue(), 'https://example.com/anleitung');
        } finally { release(); await context.close(); }
      });

      await t.test(`Zurück sichert die letzte Eingabe vor der Navigation bei ${viewport.width}px`, async () => {
        const { context, page, recipes, release } = await openPage(browser, viewport, { holdFirst: true });
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          await page.locator('#editorTab-photo').click();
          const video = page.locator('#editor [data-field="videoUrl"]');
          await video.fill('https://example.com/zurueck');
          const requested = page.waitForRequest(request => request.method() === 'PUT' &&
            request.url().endsWith(`/api/recipes/${fixture.id}`) && request.postDataJSON().videoUrl === 'https://example.com/zurueck');
          const back = page.locator('#backToRecipes');
          await back.scrollIntoViewIfNeeded();
          const box = await back.boundingBox();
          await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
          await requested;
          const local = await page.evaluate(() => ({
            recipe: JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0],
            pending: JSON.parse(localStorage.getItem('kochbuch-pending-recipes-v2'))
          }));
          assert.equal(local.recipe.videoUrl, 'https://example.com/zurueck');
          assert.equal(local.pending[fixture.id].recipe.videoUrl, 'https://example.com/zurueck');
          release();
          await page.waitForFunction(id => !JSON.parse(localStorage.getItem('kochbuch-pending-recipes-v2') || '{}')[id], fixture.id);
          assert.equal(recipes.get(fixture.id).videoUrl, 'https://example.com/zurueck');
          await page.reload();
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          await page.locator('#editorTab-photo').click();
          assert.equal(await video.inputValue(), 'https://example.com/zurueck');
        } finally { release(); await context.close(); }
      });
    }

    await t.test('Browser-Zurück übernimmt auch eine noch fokussierte Eingabe', async () => {
      const { context, page } = await openPage(browser, { width: 390, height: 844 });
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/browser-zurueck');
        await page.goBack();
        await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0].videoUrl),
          'https://example.com/browser-zurueck');
      } finally { await context.close(); }
    });

    await t.test('Bereichswechsel und Vorschau sichern die Eingabe vor dem Austausch des Editors', async () => {
      const { context, page } = await openPage(browser, { width: 1400, height: 900 });
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/bereich');
        await page.locator('[data-view="nutrients"]').click();
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0].videoUrl),
          'https://example.com/bereich');
        await page.locator('[data-view="recipes"]').click();
        await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/vorschau');
        await page.locator('#navEditActions [data-edit-action="read"]').click();
        assert.equal(await page.locator('.recipe-sheet a').filter({ hasText: 'Video ansehen' }).getAttribute('href'), 'https://example.com/vorschau');
        await page.locator('#backToRecipes').click();
        await page.locator('#editor [data-field="videoUrl"]').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#editor [data-field="videoUrl"]').inputValue(), 'https://example.com/vorschau');
      } finally { await context.close(); }
    });

    await t.test('Hintergrundwechsel und pagehide sichern die fokussierte Eingabe', async () => {
      const { context, page } = await openPage(browser, { width: 390, height: 844 });
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        const video = page.locator('#editor [data-field="videoUrl"]');
        await video.fill('https://example.com/hintergrund');
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0].videoUrl),
          'https://example.com/hintergrund');
        await video.fill('https://example.com/pagehide');
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0].videoUrl),
          'https://example.com/pagehide');
        await page.evaluate(() => {
          delete document.visibilityState;
          document.dispatchEvent(new Event('visibilitychange'));
        });
        assert.equal(await video.inputValue(), 'https://example.com/pagehide');
      } finally { await context.close(); }
    });

    await t.test('Neuladen stellt eine beim Verlassen gesicherte Eingabe wieder her', async () => {
      const { context, page } = await openPage(browser, { width: 390, height: 844 });
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/neuladen');
        await page.reload();
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        assert.equal(await page.locator('#editor [data-field="videoUrl"]').inputValue(), 'https://example.com/neuladen');
      } finally { await context.close(); }
    });

    await t.test('Zurück behält neue Entwürfe und legt sie auf dem Server an', async () => {
      const { context, page, recipes } = await openPage(browser, { width: 390, height: 844 }, { empty: true });
      try {
        await page.locator('[data-view="recipes"]').click();
        await page.locator('#newRecipeBtn').click();
        await page.locator('#editorTab-photo').click();
        await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/entwurf');
        await page.locator('#backToRecipes').click();
        await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
        await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('kochbuch-pending-recipes-v2') || '{}')).length === 0);
        assert.equal(recipes.size, 1);
        assert.equal([...recipes.values()][0].videoUrl, 'https://example.com/entwurf');
      } finally { await context.close(); }
    });

    await t.test('Zurück verliert bei Serverfehlern keine lokal gesicherten Eingaben', async () => {
      const { context, page } = await openPage(browser, { width: 390, height: 844 }, { fail: true });
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/zwischengespeichert');
        await page.locator('#backToRecipes').click();
        await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
        await page.locator('.toast.error').filter({ hasText: 'nur lokal gespeichert' }).waitFor({ state: 'visible' });
        const local = await page.evaluate(() => ({
          recipe: JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0],
          pending: JSON.parse(localStorage.getItem('kochbuch-pending-recipes-v2'))
        }));
        assert.equal(local.recipe.videoUrl, 'https://example.com/zwischengespeichert');
        assert.equal(local.pending[fixture.id].recipe.videoUrl, 'https://example.com/zwischengespeichert');
      } finally { await context.close(); }
    });

    await t.test('Fehler beim lokalen Sichern blockiert das Verlassen über Zurück', async () => {
      const { context, page } = await openPage(browser, { width: 1400, height: 900 });
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editor [data-field="tags"]').fill('Bitte behalten');
        await page.locator('#finishEditorInput').click();
        await page.evaluate(() => {
          const original = Storage.prototype.setItem;
          window.restoreStorage = () => { Storage.prototype.setItem = original; };
          Storage.prototype.setItem = function(key, value) {
            if (key === 'digitales-kochbuch-v1') throw new DOMException('Test: Speicher voll', 'QuotaExceededError');
            return original.call(this, key, value);
          };
        });
        await page.locator('#backToRecipes').click();
        assert.equal(await page.locator('.editor-tabs').isVisible(), true);
        assert.equal(await page.locator('#editor [data-field="tags"]').inputValue(), 'Bitte behalten');
        assert.equal(await page.locator('.toast.error').filter({ hasText: 'Editor bleibt geöffnet' }).isVisible(), true);
        await page.evaluate(() => window.restoreStorage());
        await page.locator('#backToRecipes').click();
        await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
      } finally { await context.close(); }
    });

    await t.test('Serverfehler erhält Eingaben lokal und meldet keinen Speich-Erfolg', async () => {
      const { context, page } = await openPage(browser, { width: 1400, height: 900 }, { fail: true });
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-photo').click();
        await page.locator('#editor [data-field="videoUrl"]').fill('https://example.com/offline');
        await page.locator('#navEditActions [data-edit-action="save"]').click();
        await page.locator('.toast.error').filter({ hasText: 'nur lokal gespeichert' }).waitFor({ state: 'visible' });
        assert.equal(await page.locator('.toast').filter({ hasText: 'Rezept gespeichert.' }).count(), 0);
        const local = await page.evaluate(() => ({
          recipe: JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0],
          pending: JSON.parse(localStorage.getItem('kochbuch-pending-recipes-v2'))
        }));
        assert.equal(local.recipe.videoUrl, 'https://example.com/offline');
        assert.equal(local.pending[fixture.id].recipe.videoUrl, 'https://example.com/offline');
      } finally { await context.close(); }
    });

    await t.test('Neuer Entwurf wird beim manuellen Speichern angelegt', async () => {
      const { context, page, recipes, writes } = await openPage(browser, { width: 1400, height: 900 }, { empty: true });
      try {
        await page.locator('[data-view="recipes"]').click();
        await page.locator('#newRecipeBtn').click();
        await page.locator('#navEditActions [data-edit-action="save"]').click();
        await page.locator('.toast').filter({ hasText: 'Rezept gespeichert.' }).waitFor({ state: 'visible' });
        assert.ok(writes.some(write => write.method === 'POST'));
        assert.equal(recipes.size, 1);
        assert.equal([...recipes.values()][0].completionConfirmed, false);
      } finally { await context.close(); }
    });
  });
}
