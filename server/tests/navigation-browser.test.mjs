import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium, webkit } from 'playwright';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/kochbuch.css', ['kochbuch.css', 'text/css']],
  ['/naehrwerte.js', ['naehrwerte.js', 'text/javascript']],
  ['/recipe-instructions.js', ['recipe-instructions.js', 'text/javascript']],
  ['/kochbuch-icon.svg', ['kochbuch-icon.svg', 'image/svg+xml']],
  ['/kochbuch-icon.png', ['kochbuch-icon.png', 'image/png']]
]);
const folders = Array.from({ length: 18 }, (_, i) => ({
  id: `folder-${i}`,
  name: `Testordner ${String(i).padStart(2, '0')}`
}));
const recipe = {
  id: 'portrait-recipe',
  name: 'Ein Rezept mit einem besonders langen Namen für die Anzeige auf dem Tablet',
  category: 'Hauptgericht',
  portions: 4,
  ingredients: [{ name: `Kartoffel-${'Spezialzutat'.repeat(10)}`, amount: 500, unit: 'g' }],
  steps: Array.from({ length: 16 }, (_, i) =>
    `Schritt ${i + 1}: Die Zutaten gründlich vorbereiten und anschließend zubereiten. ${i === 0 ? 'Zubereitung'.repeat(10) : ''}`)
};
let server;
let baseUrl;

before(async () => {
  server = createServer(async (req, res) => {
    const file = files.get(new URL(req.url, 'http://localhost').pathname);
    if (!file) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const content = await readFile(join(root, file[0]));
      res.writeHead(200, { 'Content-Type': file[1] });
      res.end(content);
    } catch (error) {
      res.writeHead(500);
      res.end(error.message);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

async function openPage(browser, viewport, withRecipe = false) {
  const context = await browser.newContext({ viewport, hasTouch: true });
  await context.addInitScript(({ folderData, recipeData }) => {
    localStorage.setItem('folders_v1', JSON.stringify(folderData));
    if (recipeData) localStorage.setItem('digitales-kochbuch-v1', JSON.stringify({ recipes: [recipeData] }));
  }, { folderData: folders, recipeData: withRecipe ? recipe : null });
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.waitForFunction(() => document.querySelectorAll('#folderList [role=option]').length === 19);
  return { context, page };
}

async function assertNoHorizontalScroll(page) {
  const overflowing = await page.evaluate(() => {
    const elements = [document.documentElement, document.body, ...document.querySelectorAll('main, main *')];
    return elements.filter(element => {
      if (!element.getClientRects().length || element.clientWidth === 0) return false;
      const style = getComputedStyle(element);
      return (element === document.documentElement || element === document.body ||
        element.matches('#recipeList, .recipe-sheet, .recipe-content, .sheet-ingredients li, .sheet-ingredients li span, .sheet-steps li') ||
        ['auto', 'scroll'].includes(style.overflowX)) &&
        element.scrollWidth > element.clientWidth + 1;
    }).map(element => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}: ${element.scrollWidth}/${element.clientWidth}`);
  });
  assert.deepEqual(overflowing, [], `Horizontaler Überlauf: ${overflowing.join(', ')}`);
}

async function scrollUntilVisible(page, containerSelector, panelSelector, target) {
  const scrollContainer = page.locator(containerSelector);
  const scrollBox = await scrollContainer.boundingBox();
  const panelBox = await page.locator(panelSelector).boundingBox();
  assert.ok(scrollBox, 'Scrollbereich muss sichtbar sein');
  assert.ok(panelBox, 'Untermenü muss sichtbar sein');
  const top = Math.max(scrollBox.y, panelBox.y);
  const bottom = Math.min(scrollBox.y + scrollBox.height, panelBox.y + panelBox.height);
  assert.ok(bottom > top, 'Untermenü muss teilweise sichtbar sein');
  await page.mouse.move(panelBox.x + panelBox.width / 2, top + Math.min(20, (bottom - top) / 2));
  for (let i = 0; i < 12; i++) {
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(50);
    const visible = await target.evaluate((element, containerSelector) => {
      const container = document.querySelector(containerSelector).getBoundingClientRect();
      const rect = element.getBoundingClientRect();
      return rect.top >= container.top && rect.bottom <= container.bottom &&
        rect.top >= 0 && rect.bottom <= window.innerHeight;
    }, containerSelector);
    if (visible) return;
  }
  assert.fail('Letzter Menüeintrag konnte durch Scrollen nicht vollständig erreicht werden');
}

for (const [name, engine] of [['Chromium', chromium], ['WebKit', webkit]]) {
  test(`Navigation in ${name}`, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());

    for (const viewport of [{ width: 1100, height: 650 }]) {
      await t.test(`lange Ordnerliste bleibt bei ${viewport.width}x${viewport.height} erreichbar`, async () => {
        const { context, page } = await openPage(browser, viewport);
        try {
          await page.locator('[data-filter-toggle="folders"]').click();
          const first = page.locator('#folderFilterPanel [data-value="folder-0"]');
          const firstHeight = (await first.boundingBox()).height;
          assert.ok(firstHeight >= 44 && firstHeight <= 48, `Touch-Zielhöhe: ${firstHeight}px`);
          const last = page.locator('#folderFilterPanel [data-value="folder-17"]');
          await scrollUntilVisible(page, '.nav-content', '#folderFilterPanel', last);
          const box = await last.boundingBox();
          await page.touchscreen.tap(box.x + 15, box.y + box.height / 2);
          assert.match(await page.locator('[data-filter-toggle="folders"]').getAttribute('aria-label'), /Testordner 17/);
          assert.equal(await page.locator('#folderFilterPanel').isHidden(), true);
          assert.equal(await page.locator('#openLoginBtn').isVisible(), true);
          await page.locator('[data-filter-toggle="recipes"]').click();
          const difficulty = page.locator('#recipeQuickFilterMenu [data-value="schwer"]');
          await scrollUntilVisible(page, '.nav-content', '#recipeQuickFilterMenu', difficulty);
          const difficultyBox = await difficulty.boundingBox();
          await page.touchscreen.tap(difficultyBox.x + 15, difficultyBox.y + difficultyBox.height / 2);
          assert.equal(await page.locator('#recipeQuickFilter').inputValue(), 'schwer');
        } finally {
          await context.close();
        }
      });
    }

    for (const viewport of [{ width: 844, height: 390 }, { width: 390, height: 844 }, { width: 768, height: 1024 }]) {
      await t.test(`kompakte Filter und Tastaturauswahl bei ${viewport.width}x${viewport.height}`, async () => {
        const { context, page } = await openPage(browser, viewport);
        try {
          assert.equal(await page.locator('.nav-filter-section').evaluate(el => el.open), false);
          await page.locator('.nav-filter-label').click();
          await page.locator('[data-filter-toggle="folders"]').click();
          const last = page.locator('#folderFilterPanel [data-value="folder-17"]');
          await scrollUntilVisible(page, '.nav-filter-content', '#folderFilterPanel', last);
          const box = await last.boundingBox();
          await page.touchscreen.tap(box.x + 15, box.y + box.height / 2);
          assert.match(await page.locator('.nav-filter-label').getAttribute('aria-label'), /Testordner 17/);
          await page.locator('[data-filter-toggle="sorting"]').click();
          await page.keyboard.press('End');
          await page.keyboard.press('Enter');
          assert.equal(await page.locator('#recipeSort').inputValue(), 'kcal');
          await page.keyboard.press('Escape');
          assert.equal(await page.locator('.nav-filter-section').evaluate(el => el.open), false);
        } finally {
          await context.close();
        }
      });
    }

    for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 820, height: 1180 }, { width: 1024, height: 1366 }]) {
      await t.test(`Kopfzeile und Rezept ohne horizontalen Überlauf bei ${viewport.width}x${viewport.height}`, async () => {
        const { context, page } = await openPage(browser, viewport, true);
        try {
          const nav = await page.locator('.nav-bar').boundingBox();
          const main = await page.locator('main').boundingBox();
          assert.ok(nav.width >= viewport.width - 2 && nav.height <= 120, `Navigation: ${nav.width}x${nav.height}`);
          assert.ok(main.y >= nav.y + nav.height - 1, 'Rezeptbereich muss unter der Navigation beginnen');
          for (const layout of ['tiles', 'list', 'table']) {
            await page.locator(`#recipeViews [data-layout="${layout}"]`).click();
            await assertNoHorizontalScroll(page);
          }
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('.recipe-sheet').waitFor();
          await assertNoHorizontalScroll(page);
          await page.locator('.sheet-analysis summary').click();
          await assertNoHorizontalScroll(page);
          assert.equal(await page.locator('#backToRecipes').isVisible(), true);
          const lastStep = page.locator('.sheet-steps li').last();
          await lastStep.scrollIntoViewIfNeeded();
          const stepBox = await lastStep.boundingBox();
          assert.ok(stepBox.y >= 0 && stepBox.y + stepBox.height <= viewport.height, 'Letzter Rezeptschritt muss erreichbar sein');
        } finally {
          await context.close();
        }
      });
    }

    await t.test('Drehen erhält Filter und geöffnetes Rezept', async () => {
      const { context, page } = await openPage(browser, { width: 768, height: 1024 }, true);
      try {
        await page.locator('.nav-filter-label').click();
        await page.locator('[data-filter-toggle="recipes"]').click();
        await page.locator('#recipeQuickFilterMenu [data-value="mittel"]').click();
        await page.locator('.nav-filter-label').click();
        await page.locator('#recipeList .recipe-title').click();
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(100);
        assert.ok((await page.locator('.nav-bar').boundingBox()).width < 300);
        assert.equal(await page.locator('#recipeQuickFilter').inputValue(), 'mittel');
        assert.equal(await page.locator('.recipe-sheet').isVisible(), true);
        await assertNoHorizontalScroll(page);
        await page.setViewportSize({ width: 768, height: 1024 });
        await page.waitForTimeout(100);
        assert.ok((await page.locator('.nav-bar').boundingBox()).width >= 766);
        assert.equal(await page.locator('#recipeQuickFilter').inputValue(), 'mittel');
        assert.equal(await page.locator('.recipe-sheet').isVisible(), true);
        await assertNoHorizontalScroll(page);
      } finally {
        await context.close();
      }
    });
  });
}
