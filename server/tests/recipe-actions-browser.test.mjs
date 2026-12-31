import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium, webkit } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const recipe = { id: 'recipe-actions', name: 'Ein Familienrezept mit einem langen Titel', portions: 4,
  imageUrl: '/kochbuch-icon.png', videoUrl: 'https://example.com/video', sourceUrl: 'https://example.com/rezept',
  ingredients: [{ name: 'Mehl', amount: 200, unit: 'g' }], steps: ['Vorbereiten.', 'Garen.', 'Anrichten.'] };
let server;
let baseUrl;

before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    try {
      const content = await readFile(join(root, path === '/' ? 'index.html' : path));
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript'
        : path.endsWith('.css') ? 'text/css' : path.endsWith('.woff2') ? 'font/woff2' : path.endsWith('.png') ? 'image/png' : 'text/html');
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

for (const [name, engine] of [['Chromium', chromium], ['WebKit', webkit]]) {
  test(`Rezeptaktionen in ${name}`, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const viewport of [
      { width: 1400, height: 900 }, { width: 1024, height: 1366 },
      { width: 390, height: 844 }, { width: 320, height: 700 }
    ]) {
      await t.test(`Drei konsistente Aktionen bei ${viewport.width}px`, async () => {
        for (const layout of ['banner', 'beside', 'background']) {
          const context = await browser.newContext({ viewport, hasTouch: true });
          try {
            await context.addInitScript(() => localStorage.setItem('digitales-kochbuch-auth-token', 'test'));
            await context.route('**/api/**', route => {
              const path = new URL(route.request().url()).pathname;
              return route.fulfill({ json: path === '/api/recipes' ? [recipe]
                : path === '/api/auth/status' ? { authConfigured: true, authenticated: true, user: { id: 'test', name: 'Admin', role: 'admin' } }
                  : path === '/api/me/preferences' ? { recipeImageView: layout } : [] });
            });
            const page = await context.newPage();
            page.setDefaultTimeout(15000);
            await page.goto(baseUrl);
            await page.locator('#recipeList .recipe-title').first().click();
            const actions = page.locator('.recipe-view-actions');
            const back = page.locator('#backToRecipes');
            assert.deepEqual(await actions.locator(':scope > button').evaluateAll(buttons => buttons.map(button => button.id)),
              ['backToRecipes', 'sheetCook', 'sheetEdit']);
            assert.equal(await back.textContent(), 'Zur Übersicht');
            assert.equal(await page.locator('#mainPanel > #backToRecipes').count(), 0);
            assert.equal(await page.locator('#backToRecipes').count(), 1);
            assert.equal(await page.locator('.recipe-source-links a').count(), 2);
            for (const dark of [false, true]) {
              await page.evaluate(dark => document.body.classList.toggle('dark-mode', dark), dark);
              await actions.evaluate(el => el.scrollIntoView({ block: 'center' }));
              const dimensions = await actions.locator(':scope > button').evaluateAll(buttons => buttons.map(button => {
                const box = button.getBoundingClientRect();
                return { x: box.x, y: box.y, width: box.width, height: box.height,
                  radius: getComputedStyle(button).borderTopLeftRadius, overflow: button.scrollWidth - button.clientWidth };
              }));
              assert.equal(new Set(dimensions.map(button => button.radius)).size, 1);
              assert.ok(Math.max(...dimensions.map(button => button.height)) - Math.min(...dimensions.map(button => button.height)) < 1);
              assert.ok(dimensions.every(button => button.height >= 44 && button.x >= 0 && button.x + button.width <= viewport.width + 1 && button.overflow <= 1), JSON.stringify(dimensions));
              const [first, second] = dimensions;
              assert.ok(Math.abs(first.y - second.y) < 1 ? first.x + first.width <= second.x + 1 : first.y + first.height <= second.y + 1);
              assert.equal(await actions.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
              assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
              if (process.env.COOKBOOK_UI_SCREENSHOTS && name === 'Chromium' && layout === 'banner' && [390, 1400].includes(viewport.width)) {
                await actions.screenshot({ path: join(tmpdir(), `recipe-actions-${viewport.width}-${dark ? 'dark' : 'light'}.png`), animations: 'disabled' });
              }
            }
            await page.locator('#sheetCook').click();
            assert.equal(await page.locator('#cookModeModal').isVisible(), true);
            await page.locator('#closeCookModeModal').click();
            await page.locator('#sheetEdit').click();
            assert.equal(await page.locator('.editor-topbar > #backToRecipes').isVisible(), true);
            assert.equal(await back.textContent(), 'ZURÜCK');
            await page.locator('#editor [data-field="tags"]').fill('Familienküche');
            await page.locator('#finishEditorInput').click();
            const host = viewport.width === 1400 ? '#navEditActions' : '#mobileActions';
            for (const close of ['back', 'edit', 'browser']) {
              await page.locator(`${host} [data-edit-action="read"]`).click();
              assert.equal(await actions.locator('#backToRecipes').isVisible(), true);
              assert.equal(await back.textContent(), 'Zurück');
              assert.equal(await back.getAttribute('aria-label'), 'Zurück zum Bearbeiten');
              assert.equal(await page.locator('#sheetEdit').textContent(), 'Weiter bearbeiten');
              if (close === 'back') await back.click();
              else if (close === 'edit') await page.locator('#sheetEdit').click();
              else await page.goBack();
              await page.locator('.editor-tabs').waitFor({ state: 'visible' });
              assert.equal(await page.locator('#backToRecipes').count(), 1);
              assert.equal(await page.locator('#editor [data-field="tags"]').inputValue(), 'Familienküche');
            }
            await back.click();
            await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
          } finally { await context.close(); }
        }
      });
    }
  });
}
