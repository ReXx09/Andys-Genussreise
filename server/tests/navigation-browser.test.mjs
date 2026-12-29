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

async function openPage(browser, viewport) {
  const context = await browser.newContext({ viewport, hasTouch: true });
  await context.addInitScript(data => localStorage.setItem('folders_v1', JSON.stringify(data)), folders);
  const page = await context.newPage();
  await page.goto(baseUrl);
  await page.waitForFunction(() => document.querySelectorAll('#folderList [role=option]').length === 19);
  return { context, page };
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

    for (const viewport of [{ width: 1100, height: 650 }, { width: 768, height: 1024 }]) {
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

    for (const viewport of [{ width: 844, height: 390 }, { width: 390, height: 844 }]) {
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
  });
}
