import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium, webkit } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const recipe = {
  id: 'quantity-calculator', name: 'Lachs mit Reis', portions: 4,
  ingredients: [
    { name: 'Lachs mit einem besonders langen Zutatennamen', amount: 1, unit: 'kg', manualNutrients: true, kcal: 200, protein: 20, carbs: 0, fat: 10 },
    { name: 'Reis', amount: 200, unit: 'g', manualNutrients: true, kcal: 350, protein: 7, carbs: 75, fat: 1 },
    { name: 'Salz', amount: 1, unit: 'tl', kcal: 0, protein: 0, carbs: 0, fat: 0 }
  ],
  steps: ['Zutaten vorbereiten.', 'Garen.', 'Anrichten.']
};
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
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

for (const [name, engine] of [['Chromium', chromium], ['WebKit', webkit]]) {
  test(`Aufklappbarer Mengenrechner in ${name}`, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const viewport of [
      { width: 1400, height: 900 }, { width: 1024, height: 1366 },
      { width: 390, height: 844 }, { width: 320, height: 568 }
    ]) {
      await t.test(`Portionen und Hauptzutat bei ${viewport.width}px`, async () => {
        const context = await browser.newContext({ viewport, hasTouch: true });
        try {
          await context.route('**/api/**', route => route.fulfill({ json:
            new URL(route.request().url()).pathname === '/api/recipes' ? [recipe] : []
          }));
          const page = await context.newPage();
          page.setDefaultTimeout(15000);
          await page.goto(baseUrl);
          await page.locator('#recipeList .recipe-title').first().click();
          const calculator = page.locator('#ingredientCalculator');
          const summary = calculator.locator('summary');
          const amounts = () => page.locator('.sheet-ingredients b').allTextContents();
          const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0]);
          const original = await stored();
          const waitForSummary = text => page.waitForFunction(text =>
            document.querySelector('.ingredient-calculator-state')?.textContent === text, text);
          const assertOpen = async () => assert.equal(await calculator.evaluate(el => el.open), true);
          const screenshot = async state => {
            if (process.env.COOKBOOK_UI_SCREENSHOTS && name === 'Chromium' && [390, 1024].includes(viewport.width)) {
              await calculator.evaluate(el => el.scrollIntoView({ block: 'center' }));
              await calculator.screenshot({ path: join(tmpdir(), `quantity-calculator-${viewport.width}-${state}.png`) });
            }
          };

          assert.equal(await calculator.evaluate(el => el.open), false);
          assert.equal(await page.locator('#quantityScalePortions').isHidden(), true);
          assert.ok((await calculator.boundingBox()).height <= 52, 'Eingeklappt bleibt nur eine kompakte Zeile');
          await waitForSummary('4 Portionen');
          await screenshot('closed');
          await page.evaluate(() => document.body.classList.add('dark-mode'));
          assert.ok(await calculator.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
          await screenshot('closed-dark');
          await summary.press('Enter');
          await assertOpen();
          assert.equal(await page.locator('#quantityScalePortions').isVisible(), true);
          await screenshot('open');

          await page.locator('#quantityScalePortions').fill('2');
          await page.locator('#quantityScalePortions').press('Enter');
          await waitForSummary('2 Portionen');
          await assertOpen();
          assert.deepEqual(await amounts(), ['500 g', '100 g', '0,5 tl']);
          await summary.click();
          assert.equal(await calculator.evaluate(el => el.open), false);
          assert.equal(await calculator.locator('.is-scaled').count(), 1);
          assert.deepEqual(await amounts(), ['500 g', '100 g', '0,5 tl']);

          await summary.press('Space');
          await page.locator('#quantityScaleMode').selectOption('ingredient');
          await page.waitForFunction(() => document.getElementById('quantityScaleAmount')?.value === '500');
          await assertOpen();
          await page.locator('#quantityScaleAmount').fill('750');
          await page.locator('#quantityScaleAmount').press('Enter');
          await waitForSummary('750 g ' + recipe.ingredients[0].name);
          await assertOpen();
          assert.deepEqual(await amounts(), ['750 g', '150 g', '0,75 tl']);
          await summary.click();
          assert.equal(await calculator.evaluate(el => el.open), false);
          assert.ok(await calculator.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Lange Zutatennamen erzeugen keinen Überlauf');
          await screenshot('scaled');
          await summary.press('Enter');
          await page.locator('#quantityScaleIngredient').selectOption('1');
          await waitForSummary('150 g Reis');
          assert.deepEqual(await amounts(), ['750 g', '150 g', '0,75 tl']);
          await page.locator('#quantityScaleMode').selectOption('portions');
          await waitForSummary('3 Portionen');
          await assertOpen();

          await page.locator('#resetQuantityScale').click();
          await waitForSummary('4 Portionen');
          await assertOpen();
          assert.equal(await calculator.locator('.is-scaled').count(), 0);
          assert.deepEqual(await amounts(), ['1 kg', '200 g', '1 tl']);
          assert.deepEqual(await stored(), original, 'Die gespeicherten Rezeptmengen bleiben unverändert');
          assert.equal(await page.locator('#backToRecipes').count(), 1);
          assert.equal(await page.locator('.recipe-view-actions > #backToRecipes').isVisible(), true);
          await page.locator('#backToRecipes').click();
          await page.waitForFunction(() => document.body.classList.contains('recipe-overview'));
        } finally {
          await context.close();
        }
      });
    }
  });
}
