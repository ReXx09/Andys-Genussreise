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
  ['/fraktur.woff2', ['fraktur.woff2', 'font/woff2']],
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

async function openPage(browser, viewport, withRecipe = false, loggedIn = false, recipeData = recipe) {
  const context = await browser.newContext({ viewport, hasTouch: true });
  await context.addInitScript(({ folderData, recipeData }) => {
    localStorage.setItem('folders_v1', JSON.stringify(folderData));
    if (recipeData) localStorage.setItem('digitales-kochbuch-v1', JSON.stringify({ recipes: [recipeData] }));
  }, { folderData: folders, recipeData: withRecipe ? recipeData : null });
  if (loggedIn) {
    await context.addInitScript(() => localStorage.setItem('digitales-kochbuch-auth-token', 'test'));
    await context.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      const body = path === '/api/recipes' ? [recipeData]
        : path === '/api/folders' ? folders
          : path === '/api/auth/status'
            ? { authConfigured: true, authenticated: true, user: { id: 'test', name: 'Test', role: 'admin' } }
            : [];
      return route.fulfill({ json: body });
    });
  }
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

    for (const viewport of [
      { width: 320, height: 700 }, { width: 390, height: 844 },
      { width: 768, height: 1024 }, { width: 844, height: 390 },
      { width: 800, height: 600 }, { width: 1100, height: 650 }
    ]) {
      await t.test(`Navigationsmenüs wechseln mit einem Tipp bei ${viewport.width}x${viewport.height}`, async () => {
        const { context, page } = await openPage(browser, viewport);
        const tap = async selector => {
          const element = page.locator(selector);
          await element.scrollIntoViewIfNeeded();
          const box = await element.boundingBox();
          assert.ok(box, `${selector} muss sichtbar sein`);
          await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        };
        try {
          const compact = !(await page.locator('.nav-filter-section').evaluate(el => el.open));
          await tap('#openLoginBtn');
          assert.equal(await page.locator('#navActions').isVisible(), true);
          const menuBox = await page.locator('#navActions').boundingBox();
          assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= viewport.height, 'Profilmenü muss im sichtbaren Bereich liegen');
          if (compact) {
            await tap('.nav-filter-label');
            assert.equal(await page.locator('.nav-filter-section').evaluate(el => el.open), true);
            assert.equal(await page.locator('#navActions').isHidden(), true);
          }
          await tap('[data-filter-toggle="recipes"]');
          assert.equal(await page.locator('#recipeQuickFilterMenu').isVisible(), true);
          assert.equal(await page.locator('#navActions').isHidden(), true);
          await tap('[data-filter-toggle="folders"]');
          assert.equal(await page.locator('#folderFilterPanel').isVisible(), true);
          assert.equal(await page.locator('#recipeQuickFilterMenu').isHidden(), true);
          await tap('[data-filter-toggle="sorting"]');
          assert.equal(await page.locator('#sortFilterPanel').isVisible(), true);
          assert.equal(await page.locator('#folderFilterPanel').isHidden(), true);
          await tap('#openLoginBtn');
          assert.equal(await page.locator('#navActions').isVisible(), true);
          assert.equal(await page.locator('#sortFilterPanel').isHidden(), true);
          await tap('[data-view="recipes"]');
          assert.equal(await page.locator('#recipeActionsMenu').isVisible(), true);
          assert.equal(await page.locator('#navActions').isHidden(), true);
          await tap('[data-view="nutrients"]');
          assert.equal(await page.evaluate(() => document.body.classList.contains('view-nutrients')), true);
          assert.equal(await page.locator('#recipeActionsMenu').isHidden(), true);
        } finally {
          await context.close();
        }
      });
    }

    await t.test('Rezeptmenü bleibt per Maus und Tastatur bedienbar', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 650 });
      try {
        const recipes = page.locator('[data-view="recipes"]');
        const menu = page.locator('#recipeActionsMenu');
        await recipes.click();
        await page.locator('[data-view="nutrients"]').click();
        assert.equal(await page.evaluate(() => document.body.classList.contains('view-nutrients')), true);
        assert.equal(await menu.isHidden(), true);

        await recipes.focus();
        await page.keyboard.press('Enter');
        assert.equal(await menu.isVisible(), true);
        await page.keyboard.press('Tab');
        assert.equal(await page.locator('#newRecipeBtn').evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Escape');
        assert.equal(await menu.isHidden(), true);
        assert.equal(await recipes.evaluate(el => el === document.activeElement), true);

        await page.keyboard.press('Enter');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Tab');
        assert.equal(await menu.evaluate(el => el.contains(document.activeElement)), false);
        assert.equal(await menu.isHidden(), true);
      } finally {
        await context.close();
      }
    });

    await t.test('Filtermenü schließt beim erneuten Tipp und beim Außenklick', async () => {
      const { context, page } = await openPage(browser, { width: 390, height: 844 });
      try {
        await page.locator('.nav-filter-label').click();
        const trigger = page.locator('[data-filter-toggle="recipes"]');
        const menu = page.locator('#recipeQuickFilterMenu');
        await trigger.tap();
        assert.equal(await menu.isVisible(), true);
        await trigger.tap();
        assert.equal(await menu.isHidden(), true);
        await trigger.tap();
        assert.equal(await menu.isVisible(), true);
        await page.locator('main').click({ position: { x: 5, y: 5 } });
        assert.equal(await menu.isHidden(), true);
      } finally {
        await context.close();
      }
    });

    await t.test('Kopfbereich und eingeklappte Navigation bleiben vollständig bedienbar', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 650 }, true);
      try {
        const header = page.locator('.app-header');
        const navigation = page.locator('.nav-bar');
        const toggle = page.locator('#navCollapseToggle');
        assert.equal(await header.locator('.brand-copy').isVisible(), true);
        assert.equal(await page.locator('#appHeaderTitle').textContent(), 'Rezeptsammlung');
        assert.equal(await page.locator('#appHeaderActions #recipeViews').isVisible(), true);
        assert.equal(await page.locator('#appHeaderTitle').evaluate(el => getComputedStyle(el).color),
          await header.locator('.brand').evaluate(el => getComputedStyle(el).color));
        for (const width of [1600, 1100]) {
          await page.setViewportSize({ width, height: 650 });
          const titleBox = await page.locator('#appHeaderTitle').boundingBox();
          const actionsBox = await page.locator('#appHeaderActions').boundingBox();
          assert.ok(titleBox.x + titleBox.width <= actionsBox.x, 'Titel überdeckt die Ansichtsbuttons');
          if (width === 1600) assert.ok(Math.abs(titleBox.x + titleBox.width / 2 - width / 2) <= 1, 'Titel nicht zentriert');
        }
        const expandedWidth = (await navigation.boundingBox()).width;
        await page.locator('.nav-filter-label').click();
        await toggle.click();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await page.waitForFunction(limit => document.querySelector('.nav-bar').getBoundingClientRect().width < limit, expandedWidth / 2);
        assert.equal(await header.locator('.brand-copy').isVisible(), true);
        assert.equal(await page.locator('[data-view="recipes"]').getAttribute('aria-label'), 'Rezepte');
        assert.equal(await page.locator('[data-filter-toggle="folders"]').isVisible(), true);

        await page.locator('[data-view="recipes"]').click();
        assert.equal(await page.locator('#recipeActionsMenu').isVisible(), true);
        await page.locator('[data-filter-toggle="recipes"]').click();
        assert.equal(await page.locator('#recipeActionsMenu').isHidden(), true);
        assert.equal(await page.locator('#recipeQuickFilterMenu').isVisible(), true);

        await page.locator('#navSearchToggle').click();
        await page.locator('#searchInput').fill('Rezept');
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#searchInput').isHidden(), true);
        assert.equal(await page.locator('#navSearchToggle').evaluate(el => el === document.activeElement), true);

        await page.locator('[data-filter-toggle="folders"]').click();
        const last = page.locator('#folderFilterPanel [data-value="folder-17"]');
        await scrollUntilVisible(page, '#folderFilterPanel', '#folderFilterPanel', last);
        await last.click();
        assert.match(await page.locator('[data-filter-toggle="folders"]').getAttribute('aria-label'), /Testordner 17/);
        assert.equal(await page.locator('[data-filter-toggle="folders"]').evaluate(el => getComputedStyle(el, '::after').content), '""');
        await page.locator('[data-filter-toggle="folders"]').click();
        await page.locator('#folderFilterPanel [data-value=""]').click();
        assert.equal(await page.locator('[data-filter-toggle="folders"]').evaluate(el => getComputedStyle(el, '::after').content), 'none');
        await page.locator('#navSearchToggle').click();
        await page.locator('#searchInput').fill('');
        await page.keyboard.press('Escape');
        await page.locator('#recipeList .recipe-title').first().click();
        assert.equal(await page.locator('#appHeaderTitle').textContent(), recipe.name);
        assert.equal(await page.locator('#appHeaderActions').isHidden(), true);
        assert.equal(await page.locator('#sheetCook').isVisible(), true);
        await page.locator('[data-view="nutrients"]').click();
        assert.equal(await page.locator('#appHeaderTitle').textContent(), 'Zutaten & Nährwerte');
        assert.equal(await page.locator('.catalog h1').isHidden(), true);
        await assertNoHorizontalScroll(page);
        // Breite Schrift wie auf Linux, damit der Fall auch unter Windows auffällt.
        await page.addStyleTag({ content: '* { font-family: Verdana, "DejaVu Sans", sans-serif !important; }' });
        await assertNoHorizontalScroll(page);

        await page.reload();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await page.setViewportSize({ width: 768, height: 1024 });
        assert.equal(await header.isHidden(), true);
        assert.equal(await page.locator('.nav-bar .brand-mark').isVisible(), true);
        await page.setViewportSize({ width: 1100, height: 650 });
        assert.equal(await header.locator('.brand-copy').isVisible(), true);
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await toggle.click();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        await page.waitForFunction(min => document.querySelector('.nav-bar').getBoundingClientRect().width >= min, expandedWidth - 1);
      } finally {
        await context.close();
      }
    });

    await t.test('Hintergrund von Kopfzeile und Navigation ist wählbar und abschaltbar', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 768 }, false, true);
      try {
        const backgrounds = () => page.evaluate(() => ['.app-header', '.nav-bar']
          .map(selector => getComputedStyle(document.querySelector(selector)).backgroundImage));
        for (const value of ['warm', 'checks', 'linen', 'herbs', 'none']) {
          await page.evaluate(background => { document.body.dataset.navBackground = background; }, value);
          for (const image of await backgrounds()) assert.equal(image === 'none', value === 'none', `${value}: ${image}`);
        }
      } finally {
        await context.close();
      }
    });

    await t.test('Unfertige Rezepte werden markiert und lassen sich filtern', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 768 }, false, true);
      try {
        const complete = { ...recipe, id: 'fertig', name: 'Fertig', prepTime: '10 Min', imageUrl: '/kochbuch-icon.png', completionConfirmed: true };
        await page.route('**/api/recipes', route => route.fulfill({ json: [recipe, complete] }));
        await page.reload();
        const cards = page.locator('#recipeList [data-id]');
        await page.waitForFunction(() => document.querySelectorAll('#recipeList [data-id]').length === 2);
        const todo = page.locator('#recipeList [data-id="portrait-recipe"] .recipe-todo');
        assert.equal(await todo.locator('.recipe-ring').textContent(), '57%');
        assert.deepEqual(await todo.locator('.recipe-tag').allTextContents(), ['+ Zeit', '+ Foto']);
        assert.equal(await page.locator('#recipeList [data-id="fertig"] .recipe-todo').count(), 0);

        const filter = page.locator('#recipeActionsMenu #unfinishedFilterButton');
        const recipesLink = page.locator('#primaryNavigation [data-view="recipes"]');
        await recipesLink.click();
        assert.equal(await filter.locator('.nav-filter-count').textContent(), '1');
        await filter.click();
        assert.equal(await cards.count(), 1);
        await recipesLink.click();
        await filter.click();
        assert.equal(await cards.count(), 2);
      } finally {
        await context.close();
      }
    });

    await t.test('Kompakte Kopfleiste ist ab 700px einzeilig', async () => {
      for (const [width, height, oneRow] of [[1105, 420, true], [834, 1112, true], [390, 844, false]]) {
        const { context, page } = await openPage(browser, { width, height });
        try {
          const centers = await page.evaluate(() => ['[data-view="recipes"]', '.nav-search', '#openLoginBtn'].map(selector => {
            const box = document.querySelector(`#primaryNavigation ${selector}`).getBoundingClientRect();
            return box.top + box.height / 2;
          }));
          assert.equal(Math.max(...centers) - Math.min(...centers) < 4, oneRow, `${width}x${height}: ${centers}`);
        } finally {
          await context.close();
        }
      }
    });

    for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 1366 }, { width: 1105, height: 768 }]) {
      await t.test(`Eingabefeld bleibt mit Bildschirmtastatur sichtbar bei ${viewport.width}x${viewport.height}`, async () => {
        const { context, page } = await openPage(browser, viewport, true, true);
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          const headerVisibility = await page.evaluate(() => ({
            appHeader: getComputedStyle(document.querySelector('.app-header')).display !== 'none',
            navigation: getComputedStyle(document.querySelector('#primaryNavigation')).display !== 'none'
          }));
          const field = page.locator('#editor [data-field="tags"]');
          await field.focus();
          await page.waitForFunction(() => document.body.classList.contains('editor-typing'));
          assert.equal(await page.locator('#mobileActions').isHidden(), true);
          assert.equal(await page.locator('.editor-tabs').evaluate(el => getComputedStyle(el).position), 'static');

          await page.evaluate(() => {
            const viewport = window.visualViewport;
            Object.defineProperty(viewport, 'height', { configurable: true, value: 300 });
            Object.defineProperty(viewport, 'offsetTop', { configurable: true, value: 30 });
            viewport.dispatchEvent(new Event('resize'));
          });
          await page.waitForFunction(() => document.body.classList.contains('keyboard-open'));
          assert.equal(await page.locator('.app-header').isVisible(), false);
          assert.equal(await page.locator('#primaryNavigation').isVisible(), false);
          const bounds = await field.evaluate(el => {
            let scroller = el.parentElement;
            while (scroller !== document.querySelector('main')) {
              if (['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY) &&
                  scroller.scrollHeight > scroller.clientHeight) break;
              scroller = scroller.parentElement;
            }
            const field = el.getBoundingClientRect();
            const area = scroller.getBoundingClientRect();
            return { top: field.top, bottom: field.bottom, areaTop: area.top, areaBottom: area.bottom,
              finishBottom: document.querySelector('#finishEditorInput').getBoundingClientRect().bottom,
              height: getComputedStyle(document.documentElement).getPropertyValue('--dashboard-viewport-height') };
          });
          assert.equal(bounds.height.trim(), '300px');
          assert.ok(bounds.top >= Math.max(30, bounds.areaTop, bounds.finishBottom) - 1 &&
            bounds.bottom <= Math.min(330, bounds.areaBottom) + 1, JSON.stringify(bounds));
          if (viewport.width === 390) await page.locator('#finishEditorInput').click();
          else await field.press('Enter');
          await page.waitForFunction(() => !document.body.classList.contains('editor-typing'));
          assert.deepEqual(await page.evaluate(() => ({
            appHeader: getComputedStyle(document.querySelector('.app-header')).display !== 'none',
            navigation: getComputedStyle(document.querySelector('#primaryNavigation')).display !== 'none'
          })), headerVisibility);
          if (viewport.width === 390 || viewport.width === 1024) {
            assert.equal(await page.locator('#mobileActions').isVisible(), true);
          }
        } finally {
          await context.close();
        }
      });
    }

    for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 1366 }, { width: 1105, height: 768 }]) {
      await t.test(`Enter bestätigt Editoreingaben bei ${viewport.width}x${viewport.height}`, async () => {
        const { context, page } = await openPage(browser, viewport, true, true);
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          const tags = page.locator('#editor [data-field="tags"]');
          const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0]);
          await tags.fill('Tablet');
          await tags.press('Enter');
          assert.equal(await tags.evaluate(el => el === document.activeElement), false, 'Enter beendet die Eingabe');
          assert.equal(await page.locator('#editorTab-basics').evaluate(el => el === document.activeElement), true);
          assert.equal((await stored()).tags, 'Tablet');
          assert.equal(await tags.getAttribute('enterkeyhint'), 'done');
          await page.waitForFunction(() => !document.body.classList.contains('editor-typing'));

          await page.locator('#editorTab-photo').click();
          const video = page.locator('#editor [data-field="videoUrl"]');
          await video.fill('https://example.com/anleitung');
          await video.press('Enter');
          assert.equal((await stored()).videoUrl, 'https://example.com/anleitung', 'Bestätigung löst auch change-Speicherung aus');
          await page.locator('#editorTab-basics').click();
          const portions = page.locator('#editor [data-field="portions"]');
          await portions.fill('6');
          await portions.press('NumpadEnter');
          assert.equal(await portions.evaluate(el => el === document.activeElement), false);
          assert.equal((await stored()).portions, 6);

          await tags.fill('Noch in Eingabe');
          await tags.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
          assert.equal(await tags.evaluate(el => el === document.activeElement), true, 'IME-Auswahl wird nicht bestätigt');
          await tags.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
          assert.equal(await tags.evaluate(el => el === document.activeElement), true);
          await tags.dispatchEvent('compositionstart');
          await tags.dispatchEvent('keydown', { key: 'Enter' });
          assert.equal(await tags.evaluate(el => el === document.activeElement), true);
          await tags.dispatchEvent('compositionend');
          await tags.evaluate(el => el.dispatchEvent(new InputEvent('beforeinput', {
            inputType: 'insertLineBreak', bubbles: true, cancelable: true
          })));
          assert.equal(await tags.evaluate(el => el === document.activeElement), false, 'Softwaretastatur kann über beforeinput bestätigen');
          assert.equal((await stored()).tags, 'Noch in Eingabe');

          await page.locator('#editorTab-steps').click();
          const step = page.locator('#editor [data-step="0"]');
          await step.fill('Zeile 1');
          await step.press('Enter');
          await page.keyboard.type('Zeile 2');
          assert.equal(await step.inputValue(), 'Zeile 1\nZeile 2');
          assert.equal(await step.evaluate(el => el === document.activeElement), true);
          const paragraphAllowed = await step.evaluate(el => el.dispatchEvent(new InputEvent('beforeinput', {
            inputType: 'insertParagraph', bubbles: true, cancelable: true
          })));
          assert.equal(paragraphAllowed, true, 'Mehrzeilige Felder behalten Absatz-Eingaben');
          await step.press('Control+Enter');
          assert.equal(await step.evaluate(el => el === document.activeElement), false);
          assert.equal((await stored()).steps[0], 'Zeile 1\nZeile 2');
          await step.focus();
          await step.press('Meta+Enter');
          assert.equal(await step.evaluate(el => el === document.activeElement), false);

          await page.locator('#editorTab-ingredients').click();
          const name = page.locator('#editor [data-ingredient="0"][data-field="name"]');
          await name.fill('Testzutat');
          await name.press('Enter');
          assert.equal(await name.evaluate(el => el === document.activeElement), false);
          assert.equal((await stored()).ingredients[0].name, 'Testzutat');
          await page.locator('#editor [data-unit-picker]').selectOption('tl');
          const conversion = page.locator('#unitConversionValue');
          await conversion.fill('2.5');
          await conversion.press('Enter');
          assert.equal(await page.locator('#unitConversionModal').isHidden(), true, 'Enter bestätigt weiterhin den Rechnerdialog');
          assert.deepEqual((await stored()).ingredients[0].unitConversion, { value: 2.5, unit: 'g' });
        } finally {
          await context.close();
        }
      });
    }

    await t.test('Rezepteditor zeigt Abschnitte mit Fortschritt', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 768 }, true, true);
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        const tab = id => page.locator(`#editorTab-${id}`);
        assert.equal(await page.locator('.editor-topbar > #backToRecipes').isVisible(), true);
        assert.equal(await page.locator('#backToRecipes').count(), 1);
        assert.equal(await tab('basics').getAttribute('aria-selected'), 'true');
        assert.equal(await page.locator('#editorPanel-steps').isHidden(), true);
        assert.equal(await tab('basics').getAttribute('data-status'), 'partial');
        assert.equal(await tab('photo').getAttribute('data-status'), 'empty');
        await page.locator('#editor [data-field="prepTime"]').fill('10 Min');
        assert.equal(await tab('basics').getAttribute('data-status'), 'done');
        await tab('steps').click();
        await page.locator('#addStepBtn').click();
        assert.equal(await tab('steps').getAttribute('aria-selected'), 'true');
        assert.equal(await page.locator('#editorPanel-steps').isVisible(), true);
        await tab('steps').press('ArrowRight');
        assert.equal(await tab('basics').getAttribute('aria-selected'), 'true');

        const next = page.locator('.editor-next');
        await page.locator('#editor [data-field="prepTime"]').fill('');
        assert.match(await next.locator('[role=status]').textContent(), /^Offen: Zeit/);
        await next.locator('button').click();
        assert.equal(await page.evaluate(() => document.activeElement.dataset.field), 'prepTime');
        await page.keyboard.type('5 Min');
        assert.match(await next.locator('[role=status]').textContent(), /^Danach: Foto/);
        assert.equal(await page.locator('#editor [data-editor-dot="time"].is-done').count(), 2);
        await next.locator('button').click();
        assert.equal(await tab('photo').getAttribute('aria-selected'), 'true');
        assert.equal(await page.locator('#editorPanel-photo [data-field="sourceUrl"], #editorPanel-photo [data-field="videoUrl"]').count(), 2);

        await tab('steps').click();
        const steps = page.locator('#editor textarea[data-step]');
        const before = await steps.count();
        await page.locator('.editor-footer #addStepBtn').click();
        assert.equal(await steps.count(), before + 1);
        assert.equal(await tab('steps').getAttribute('aria-selected'), 'true');

        await tab('basics').click();
        await page.locator('#editor [data-field="prepTime"]').fill('');
        await page.locator('#editor [data-add-time="Gärzeit"]').click();
        assert.equal(await tab('basics').getAttribute('data-status'), 'partial', 'leere Kachel zählt nicht als Zeit');
        await page.keyboard.type('60 Min');
        assert.equal(await tab('basics').getAttribute('data-status'), 'done');

        await tab('ingredients').click();
        const panel = page.locator('#editorPanel-ingredients');
        const sections = page.locator('#editorTools [data-editor-tool="editorSections"]');
        await sections.click();
        assert.equal(await sections.getAttribute('aria-pressed'), 'false');
        assert.equal(await panel.locator('[data-add-ingredient-heading]').count(), 0);
        assert.equal(await page.locator('#addIngredientSectionBtn').count(), 0);
        await sections.click();
        await page.locator('#addIngredientSectionBtn').click();
        await page.keyboard.type('Für den Teig');
        await panel.locator('[data-move-ingredient="heading"][data-index="1"][data-direction="-1"]').click();
        await page.locator('#addIngredientTipBtn').click();
        await page.keyboard.type('Zimmerwarm');
        await page.locator('#addIngredientBtn').click();
        const rows = panel.locator('.ingredient-row');
        const count = await rows.count();
        await panel.locator('[data-remove-ingredient="0"]').click();
        await page.locator('#confirmOkBtn').click();
        assert.equal(await rows.count(), count - 1);
        assert.equal(await panel.locator('[data-ingredient-heading="0"]').inputValue(), 'Für den Teig');
        assert.equal(await panel.locator('[data-ingredient-tip]').count(), 0);
      } finally {
        await context.close();
      }
    });

    for (const width of [1100, 390]) {
      await t.test(`Drei Schritte und bewusste Fertig-Bestätigung steuern den Fortschritt bei ${width}px`, async () => {
        const fixture = { ...recipe, steps: [''], prepTime: '10 Min.', imageUrl: '/kochbuch-icon.png', completionConfirmed: false };
        const { context, page } = await openPage(browser, { width, height: 900 }, true, true, fixture);
        try {
          const enterEditor = async () => {
            await page.locator('#recipeList .recipe-title').first().click();
            await page.locator('#sheetEdit').click();
          };
          await enterEditor();
          const toggle = page.locator('#recipeCompletionToggle');
          const percent = page.locator('[data-completion-percent]');
          const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0]);
          const stepsTab = page.locator('#editorTab-steps');
          await stepsTab.click();
          assert.equal(await stepsTab.getAttribute('data-status'), 'empty');
          assert.equal(await toggle.isDisabled(), true);
          assert.equal(await percent.textContent(), '71 %');
          await page.locator('[data-step="0"]').fill('Vorbereiten.');
          assert.equal(await stepsTab.getAttribute('data-status'), 'partial');
          assert.equal(await percent.textContent(), '76 %');
          await page.locator('#addStepBtn').click();
          await page.locator('[data-step="1"]').fill('Garen.');
          assert.equal(await stepsTab.getAttribute('data-status'), 'partial');
          assert.equal(await percent.textContent(), '81 %');
          await page.locator('#addInstructionTipBtn').click();
          await page.locator('[data-tip="0"]').fill('Langsam arbeiten.');
          await page.locator('#addInstructionSectionBtn').click();
          await page.locator('[data-section="0"]').fill('Servieren');
          assert.equal(await stepsTab.getAttribute('data-status'), 'partial', 'Tipps und Abschnitte zählen nicht als Schritte');
          await page.locator('#addStepBtn').click();
          await page.locator('[data-step="2"]').fill('   ');
          assert.equal(await toggle.isDisabled(), true, 'Leere und reine Leerzeichen zählen nicht');
          await page.locator('[data-step="2"]').fill('Anrichten.');
          assert.equal(await stepsTab.getAttribute('data-status'), 'done');
          assert.equal(await toggle.isDisabled(), false);
          assert.equal(await toggle.isChecked(), false);
          assert.equal(await percent.textContent(), '86 %', 'Vollständige Angaben ergeben ohne Bestätigung keine 100 %');
          await page.locator('#finishEditorInput').click();
          await page.locator('.editor-next button').click();
          assert.equal(await page.locator('#editorTab-photo').getAttribute('aria-selected'), 'true');
          assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
          const sync = page.waitForRequest(request => request.method() === 'PUT' &&
            new URL(request.url()).pathname === `/api/recipes/${fixture.id}` && request.postDataJSON().completionConfirmed === true);
          await toggle.press('Space');
          await sync;
          assert.equal(await toggle.isChecked(), true);
          assert.equal(await percent.textContent(), '100 %');
          assert.equal((await stored()).completionConfirmed, true);
          assert.equal(await page.locator('#editorTab-photo').getAttribute('data-status'), 'done');
          assert.equal(await page.locator('#recipeList .recipe-todo').count(), 0);

          await page.locator('#editorTab-basics').click();
          await page.locator('#editor [data-field="tags"]').fill('Familienrezept');
          assert.equal((await stored()).completionConfirmed, true, 'Normale Änderungen erhalten den Fertig-Status');
          await page.locator('#finishEditorInput').click();
          await page.locator('#editorTab-ingredients').click();
          const amount = page.locator('[data-ingredient="0"][data-field="amount"]');
          await amount.fill('0');
          assert.equal((await stored()).completionConfirmed, false, 'Fehlende Mengen setzen die Bestätigung zurück');
          await amount.fill('500');
          assert.equal((await stored()).completionConfirmed, false);
          await page.locator('#finishEditorInput').click();
          await page.locator('#editorTab-photo').click();
          await page.locator('.recipe-completion-switch').click();
          assert.equal(await percent.textContent(), '100 %');
          await stepsTab.click();
          await page.locator('[data-step="0"]').fill('Zutaten gründlich vorbereiten.');
          assert.equal((await stored()).completionConfirmed, true);
          await page.locator('.instruction-step [data-remove-instruction]').last().click();
          await page.locator('#confirmOkBtn').click();
          assert.equal((await stored()).completionConfirmed, false);
          assert.equal(await stepsTab.getAttribute('data-status'), 'partial');
          assert.equal(await toggle.isDisabled(), true);
          await page.locator('#addStepBtn').click();
          await page.locator('[data-step="2"]').fill('Anrichten.');
          assert.equal((await stored()).completionConfirmed, false, 'Ergänzen bestätigt ein Rezept nicht automatisch erneut');
          await page.locator('#finishEditorInput').click();
          await page.locator('#editorTab-photo').click();
          await page.locator('.recipe-completion-switch').click();
          assert.equal(await percent.textContent(), '100 %');
          const confirmed = await stored();
          await page.route('**/api/recipes', route => route.fulfill({ json: [confirmed] }));
          await page.reload();
          await enterEditor();
          await page.locator('#editorTab-photo').click();
          assert.equal(await toggle.isChecked(), true, 'Gespeicherte Bestätigung bleibt nach dem Laden erhalten');
          assert.equal(await percent.textContent(), '100 %');
          const resetSync = page.waitForRequest(request => request.method() === 'PUT' &&
            new URL(request.url()).pathname === `/api/recipes/${fixture.id}` && request.postDataJSON().completionConfirmed === false);
          await page.locator('[data-remove-recipe-image]').click();
          await page.locator('#confirmOkBtn').click();
          await page.locator('[data-remove-recipe-image]').waitFor({ state: 'hidden' });
          await resetSync;
          assert.equal((await stored()).completionConfirmed, false);
          assert.equal(await toggle.isChecked(), false);
          assert.equal(await toggle.isDisabled(), true);
        } finally {
          await context.close();
        }
      });

      await t.test(`Entfernen im Editor benötigt immer eine Bestätigung bei ${width}px`, async () => {
        const fixture = {
          ...recipe,
          imageUrl: '/kochbuch-icon.png',
          ingredients: [
            { name: 'Mehl', amount: 200, unit: 'g', heading: 'Teig', tip: 'Sorgfältig sieben' },
            { name: 'Milch', amount: 100, unit: 'ml', tip: 'Zimmerwarm verwenden' }
          ],
          bakingTimes: [
            { label: 'Backen', duration: '30 Min.', temperature: '180 °C' },
            { label: 'Ruhezeit', duration: '10 Min.', temperature: '' }
          ],
          steps: ['Teig kneten.', 'Teig backen.'],
          sections: [{ title: 'Vorbereitung', stepIndex: 0 }],
          tips: ['Nicht zu warm verarbeiten.'],
          instructionOrder: [{ type: 'section', index: 0 }, { type: 'step', index: 0 }, { type: 'tip', index: 0 }, { type: 'step', index: 1 }]
        };
        const { context, page } = await openPage(browser, { width, height: 900 }, true, true, fixture);
        try {
          let imageDeletes = 0;
          await page.route('**/api/recipes/*/image', route => {
            if (route.request().method() === 'DELETE') imageDeletes += 1;
            return route.fulfill({ json: { success: true } });
          });
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          const current = () => page.evaluate(() => JSON.parse(JSON.stringify(selectedRecipe())));
          const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0]);
          const dialog = page.locator('#confirmModal');
          const cancel = page.locator('#confirmCancelBtn');
          const confirm = page.locator('#confirmOkBtn');
          let removal = 0;
          const verifyRemoval = async (control, message, verifyResult) => {
            const before = await current();
            const persisted = await stored();
            const requests = imageDeletes;
            await control.click();
            assert.equal(await dialog.isVisible(), true);
            assert.match(await page.locator('#confirmModalMessage').textContent(), message);
            assert.equal(await cancel.evaluate(el => el === document.activeElement), true, 'Abbrechen erhält zuerst den Fokus');
            assert.deepEqual(await current(), before, 'Öffnen des Dialogs entfernt keine Daten');
            assert.deepEqual(await stored(), persisted);
            assert.equal(imageDeletes, requests);
            if (removal === 0) {
              await cancel.press('Shift+Tab');
              assert.equal(await confirm.evaluate(el => el === document.activeElement), true);
              await confirm.press('Tab');
              assert.equal(await cancel.evaluate(el => el === document.activeElement), true);
            }
            const mode = removal++ % 3;
            if (mode === 0) await cancel.click();
            else if (mode === 1) await page.keyboard.press('Escape');
            else await dialog.click({ position: { x: 1, y: 1 } });
            assert.equal(await dialog.isHidden(), true);
            assert.deepEqual(await current(), before, 'Abbrechen, Escape und Außenklick behalten alle Daten');
            assert.deepEqual(await stored(), persisted);
            assert.equal(imageDeletes, requests, 'Abbrechen sendet keine Löschanfrage');
            assert.equal(await control.evaluate(el => el === document.activeElement), true);
            await control.click();
            await confirm.click();
            assert.equal(await dialog.isHidden(), true);
            await verifyResult();
          };

          await verifyRemoval(page.locator('[data-remove-baking-time="0"]'), /Zeit.*Backen/, async () => {
            assert.deepEqual((await stored()).bakingTimes, [fixture.bakingTimes[1]]);
          });
          await page.locator('#editorTab-photo').click();
          await verifyRemoval(page.locator('[data-remove-recipe-image]'), /Rezeptfoto/, async () => {
            await page.locator('[data-remove-recipe-image]').waitFor({ state: 'hidden' });
            assert.equal(imageDeletes, 1);
            assert.equal((await current()).imageUrl, '');
            assert.equal((await stored()).imageUrl, '');
          });
          await page.locator('#editorTab-ingredients').click();
          await verifyRemoval(page.locator('[data-remove-ingredient-heading="0"]'), /Abschnitt.*Teig/, async () => {
            assert.equal((await stored()).ingredients[0].heading, undefined);
            assert.equal((await stored()).ingredients[0].name, 'Mehl');
          });
          await verifyRemoval(page.locator('[data-remove-ingredient-tip="0"]'), /Tipp.*Mehl/, async () => {
            assert.equal((await stored()).ingredients[0].tip, undefined);
            assert.equal((await stored()).ingredients.length, 2);
          });
          await verifyRemoval(page.locator('[data-remove-ingredient="1"]'), /Zutat.*Milch.*zugehörige Tipp/, async () => {
            assert.equal((await stored()).ingredients.length, 1);
            assert.equal((await stored()).ingredients[0].name, 'Mehl');
          });
          await page.locator('#addIngredientBtn').click();
          await verifyRemoval(page.locator('[data-remove-ingredient="1"]'), /Unbenannte Zutat/, async () => {
            assert.equal((await stored()).ingredients.length, 1, 'Auch leere Zeilen benötigen Bestätigung');
          });
          await page.locator('#editorTab-steps').click();
          await verifyRemoval(page.locator('.instruction-section [data-remove-instruction]'), /Abschnitt.*Vorbereitung/, async () => {
            assert.deepEqual((await stored()).sections, []);
            assert.deepEqual((await stored()).steps, fixture.steps);
          });
          await verifyRemoval(page.locator('.instruction-tip [data-remove-instruction]'), /Zubereitungstipp/, async () => {
            assert.deepEqual((await stored()).tips, []);
            assert.deepEqual((await stored()).steps, fixture.steps);
          });
          await verifyRemoval(page.locator('.instruction-step [data-remove-instruction]').first(), /Schritt 1/, async () => {
            assert.deepEqual((await stored()).steps, ['Teig backen.']);
          });
        } finally {
          await context.close();
        }
      });

      await t.test(`Einheiten-Dropdown bestätigt Auswahl und Umrechnungen bei ${width}px`, async () => {
        const fixture = {
          ...recipe,
          ingredients: [
            { name: 'Testzutat', amount: 2, unit: '', manualNutrients: true, kcal: 100, protein: 10, carbs: 0, fat: 0 },
            { name: 'Testflüssigkeit', amount: 3, unit: 'ml', nutrientUnit: 'ml', manualNutrients: true, kcal: 50, protein: 0, carbs: 0, fat: 0 },
            { name: 'Testkräuter', amount: 1, unit: 'Bund', manualNutrients: true, kcal: 100, protein: 0, carbs: 0, fat: 0 }
          ]
        };
        const { context, page } = await openPage(browser, { width, height: 844 }, true, true, fixture);
        try {
          const enterEditor = async () => {
            await page.locator('#recipeList .recipe-title').first().click();
            await page.locator('#sheetEdit').click();
            await page.locator('#editorTab-ingredients').click();
          };
          await enterEditor();
          const picker = index => page.locator(`[data-unit-picker][data-ingredient="${index}"]`);
          const calculator = index => page.locator(`[data-unit-calculator][data-ingredient="${index}"]`);
          const dialog = page.locator('#unitConversionModal');
          const tile = unit => dialog.locator(`.unit-tile:has(input[value="${unit}"])`);
          const value = page.locator('#unitConversionValue');
          const summary = page.locator('#unitConversionSummary');
          const confirm = page.locator('#confirmUnitConversion');
          const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0].ingredients);
          assert.equal(await picker(0).getAttribute('aria-invalid'), 'true');
          assert.equal(await picker(0).locator('option:not(:disabled)').count(), 13);
          assert.deepEqual(await picker(0).locator('optgroup').evaluateAll(groups => groups.map(group => group.label)), ['Gewicht', 'Volumen', 'Küchenmaße']);
          await picker(0).selectOption('kg');
          assert.equal(await dialog.isVisible(), true);
          assert.equal(await dialog.locator('.unit-tile').count(), 13);
          assert.match(await summary.textContent(), /2 kg = 2\.000 g/);
          assert.equal((await saved())[0].unit, '', 'Kachelauswahl allein speichert nichts');
          await page.locator('#cancelUnitConversion').click();
          assert.equal((await saved())[0].unit, '');
          assert.equal(await picker(0).inputValue(), '');
          assert.equal(await picker(0).getAttribute('aria-invalid'), 'true');
          assert.equal(await picker(0).evaluate(el => el === document.activeElement), true);

          await picker(0).selectOption('tl');
          assert.equal(await page.locator('#unitConversionDetails').getAttribute('open'), '');
          await value.fill('1.25');
          assert.match(await summary.textContent(), /2 TL = 2,5 g/);
          await page.locator('#unitSelectionAlternatives > summary').click();
          await tile('g').click();
          await tile('tl').click();
          assert.equal(await value.inputValue(), '1.25', 'Entwurf bleibt beim Wechsel zwischen Kacheln erhalten');
          await value.fill('0');
          await confirm.click();
          assert.equal(await dialog.isVisible(), true);
          assert.equal((await saved())[0].unit, '');
          await value.fill('1.25');
          await confirm.click();
          await dialog.waitFor({ state: 'hidden' });
          assert.equal((await saved())[0].unit, 'tl');
          assert.deepEqual((await saved())[0].unitConversion, { value: 1.25, unit: 'g' });
          assert.equal(await picker(0).getAttribute('aria-invalid'), null);
          assert.equal(await picker(0).evaluate(el => el === document.activeElement), true);
          assert.match(await page.locator('#ingredientEditorBody .ingredient-row').first().locator('td').nth(4).textContent(), /2,5/);

          await calculator(0).press('Enter');
          assert.equal(await value.inputValue(), '1.25');
          await page.locator('#unitSelectionAlternatives > summary').click();
          await tile('kg').click();
          await page.keyboard.press('Escape');
          assert.deepEqual((await saved())[0].unitConversion, { value: 1.25, unit: 'g' });
          assert.equal((await saved())[0].unit, 'tl');
          assert.equal(await picker(0).inputValue(), 'tl');
          assert.equal(await calculator(0).evaluate(el => el === document.activeElement), true);
          await picker(0).selectOption('mg');
          assert.match(await summary.textContent(), /1 mg = 0,001 g/);
          assert.equal(await value.isDisabled(), true);
          await confirm.click();
          assert.equal((await saved())[0].unit, 'mg');
          assert.equal((await saved())[0].unitConversion, undefined);

          await picker(1).selectOption('cl');
          assert.equal(await dialog.locator('input[value="cl"]').isChecked(), true);
          assert.match(await summary.textContent(), /3 cl = 30 ml/);
          await confirm.click();
          assert.equal((await saved())[1].unit, 'cl');
          assert.match(await page.locator('#ingredientEditorBody .ingredient-row').nth(1).locator('td').nth(4).textContent(), /15/);

          assert.equal(await picker(2).locator('option[value="Bund"]').count(), 1);
          await calculator(2).click();
          assert.equal(await dialog.locator('.unit-tile').count(), 14);
          assert.equal(await dialog.locator('input[value="Bund"]').isChecked(), true);
          assert.equal(await value.inputValue(), '');
          await value.fill('25');
          await confirm.click();
          assert.deepEqual((await saved())[2].unitConversion, { value: 25, unit: 'g' });
          await picker(2).selectOption('ml');
          assert.equal(await value.isDisabled(), false, 'Volumen braucht bei festen Zutaten einen Bezugswert');
          await value.fill('0.8');
          await confirm.click();
          assert.deepEqual((await saved())[2].unitConversion, { value: 0.8, unit: 'g' });

          const quantities = await page.evaluate(() => ['mg', 'g', 'kg', 'ml', 'cl', 'dl', 'l'].map(unit =>
            resolveIngredientQuantity({ amount: 2, unit, nutrientUnit: ['mg', 'g', 'kg'].includes(unit) ? 'g' : 'ml' }, {}).value));
          assert.deepEqual(quantities, [0.002, 2, 2000, 2, 20, 200, 2000]);

          await page.route('**/api/me/preferences', route => route.fulfill({ json: { unitConversionPrompts: 'silent' } }));
          await page.reload();
          await enterEditor();
          await picker(0).selectOption('el');
          assert.equal(await page.locator('#unitConversionDetails').getAttribute('open'), null);
          assert.match(await summary.textContent(), /Näherungswert: 1 EL = 15 g/);
          await page.evaluate(() => document.body.classList.add('dark-mode'));
          const bounds = await dialog.locator('.modal').boundingBox();
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
          assert.equal(await confirm.isVisible(), true);
          await confirm.click();
          assert.deepEqual((await saved())[0].unitConversion, { value: 15, unit: 'g' });
        } finally {
          await context.close();
        }
      });

      await t.test(`Zutaten und Abschnittsgrenzen verschieben sich ohne Datenverlust bei ${width}px`, async () => {
        const fixture = {
          ...recipe,
          ingredients: [
            { name: 'Mehl', amount: 200, unit: 'g', heading: 'Teig', tip: 'Fein sieben' },
            { name: 'Milch', amount: 100, unit: 'ml' },
            { name: 'Zucker', amount: 50, unit: 'g', heading: 'Guss', tip: 'Puderzucker verwenden' }
          ]
        };
        const { context, page } = await openPage(browser, { width, height: 900 }, true, true, fixture);
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          await page.locator('#editorTab-ingredients').click();
          const panel = page.locator('#editorPanel-ingredients');
          const move = (kind, index, direction) => panel.locator(`[data-move-ingredient="${kind}"][data-index="${index}"][data-direction="${direction}"]`);
          const savedRecipe = () => page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0]);
          assert.equal(await panel.locator('[data-add-ingredient-heading]').count(), 0);
          assert.equal(await panel.locator('.ingredient-move-actions:visible').count(), 0);
          await panel.locator('[data-ingredient="0"][data-field="name"]').focus();
          assert.equal(await move('ingredient', 0, -1).isDisabled(), true);
          assert.equal(await panel.locator('.ingredient-row.is-selected').count(), 1);
          await move('ingredient', 0, 1).click();
          let stored = await savedRecipe();
          assert.deepEqual(stored.ingredients.map(item => item.name), ['Milch', 'Mehl', 'Zucker']);
          assert.equal(stored.ingredients[0].heading, 'Teig');
          assert.equal(stored.ingredients[1].tip, 'Fein sieben');
          assert.equal(stored.ingredients[0].tip, undefined);
          assert.equal(await move('ingredient', 1, 1).evaluate(el => el === document.activeElement), true);

          await panel.locator('[data-ingredient-heading="2"]').focus();
          assert.equal(await move('heading', 2, 1).isDisabled(), true);
          await move('heading', 2, -1).click();
          assert.equal(await panel.locator('[data-ingredient-heading="1"]').inputValue(), 'Guss');
          await move('heading', 1, -1).click();
          stored = await savedRecipe();
          assert.deepEqual(stored.ingredients.map(item => item.heading), ['Guss', 'Teig', undefined]);
          assert.equal(stored.ingredients.length, 3);
          assert.equal(await move('heading', 0, -1).isDisabled(), true);

          assert.equal(await panel.locator('[popover], [data-add-ingredient-tip]').count(), 0);
          await page.locator('#addIngredientTipBtn').click();
          await panel.locator('[data-ingredient-tip="0"]').fill('Kalt verwenden');
          assert.equal(await page.locator('#addIngredientTipBtn').isDisabled(), true);
          const onlineSearch = panel.locator('[data-online-nutrient="0"]');
          await onlineSearch.press('Enter');
          assert.equal(await page.locator('#onlineNutrientModal').isVisible(), true);
          assert.equal(await page.locator('#onlineNutrientSearch').inputValue(), 'Milch');
          await page.locator('#closeOnlineNutrientModal').click();
          assert.equal(await onlineSearch.evaluate(el => el === document.activeElement), true);

          await page.locator('[data-editor-tool="editorTips"]').click();
          assert.equal(await panel.locator('[data-add-ingredient-tip]').count(), 0);
          assert.equal(await panel.locator('[data-ingredient-tip="0"]').inputValue(), 'Kalt verwenden');
          await page.locator('[data-editor-tool="editorSections"]').click();
          await panel.locator('[data-ingredient-heading="0"]').focus();
          await move('heading', 0, 1).click();
          stored = await savedRecipe();
          assert.deepEqual(stored.ingredients.map(item => item.heading), ['Teig', 'Guss', undefined]);
          assert.deepEqual(stored.ingredients.map(item => item.tip), ['Kalt verwenden', 'Fein sieben', 'Puderzucker verwenden']);
          await page.locator(width > 880 ? '#navEditActions [data-edit-action="read"]' : '#mobileActions [data-edit-action="read"]').click();
          assert.deepEqual(await page.locator('.sheet-ingredients .ingredient-heading').allTextContents(), ['Teig', 'Guss']);
          assert.equal(await page.locator('.sheet-ingredients .ingredient-tip').count(), 3);
        } finally {
          await context.close();
        }
      });
    }

    for (const width of [1100, 390]) {
      await t.test(`Rezeptvorschau kehrt bei ${width}px zu bestehenden und neuen Entwürfen zurück`, async () => {
        for (const creating of [false, true]) {
          const { context, page } = await openPage(browser, { width, height: 900 }, true, true);
          try {
            if (creating) {
              await page.locator('[data-view="recipes"]').click();
              await page.locator('#newRecipeBtn').click();
            } else {
              await page.locator('#recipeList .recipe-title').first().click();
              await page.locator('#sheetEdit').click();
            }
            const draftName = creating ? 'Mein neues Rezept' : 'Mein bearbeitetes Rezept';
            const name = page.locator('#editor [data-field="name"]:not([data-ingredient])');
            await name.fill(draftName);
            await page.locator('#editor [data-field="tags"]').fill('Entwurf');
            await page.locator('#finishEditorInput').click();
            await page.locator('#editorTab-steps').click();
            await page.locator('#editor [data-step="0"]').fill('Teig sorgfältig kneten.');
            await page.locator('#finishEditorInput').click();
            await page.locator('#addStepBtn').scrollIntoViewIfNeeded();
            const draft = await page.evaluate(draftName => {
              const recipes = JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes;
              return { id: recipes.find(recipe => recipe.name === draftName).id, count: recipes.length };
            }, draftName);
            const actions = page.locator(width > 880 ? '#navEditActions' : '#mobileActions');
            for (const close of ['back-button', 'browser-back', 'edit-button']) {
              await actions.locator('[data-edit-action="read"]').scrollIntoViewIfNeeded();
              const scroll = await page.evaluate(() => ['main', '.workspace-scroll-card', '#mainPanel', '#editor'].map(selector => document.querySelector(selector).scrollTop));
              await actions.locator('[data-edit-action="read"]').click();
              await page.locator('.recipe-sheet').waitFor({ state: 'visible' });
              assert.equal(await page.locator('#backToRecipes').textContent(), 'Zurück');
              assert.equal(await page.locator('#backToRecipes').getAttribute('aria-label'), 'Zurück zum Bearbeiten');
              assert.equal(await page.locator('.recipe-view-actions > #backToRecipes').isVisible(), true);
              assert.equal(await page.locator('#sheetEdit').textContent(), 'Weiter bearbeiten');
              assert.match(await page.locator('.sheet-steps').first().textContent(), /Teig sorgfältig kneten/);
              assert.equal(await actions.isHidden(), true);
              if (close === 'back-button') await page.locator('#backToRecipes').click();
              else if (close === 'browser-back') await page.goBack();
              else await page.locator('#sheetEdit').click();
              await page.locator('#editorTab-steps').waitFor({ state: 'visible' });
              assert.equal(await page.locator('.editor-topbar > #backToRecipes').isVisible(), true);
              assert.equal(await page.locator('#editorTab-steps').getAttribute('aria-selected'), 'true');
              assert.equal(await name.inputValue(), draftName);
              assert.equal(await page.locator('#editor [data-step="0"]').inputValue(), 'Teig sorgfältig kneten.');
              assert.equal(await page.locator('#editor [data-field="tags"]').inputValue(), 'Entwurf');
              assert.deepEqual(await page.evaluate(() => ['main', '.workspace-scroll-card', '#mainPanel', '#editor'].map(selector => document.querySelector(selector).scrollTop)), scroll);
              if (close === 'browser-back') {
                await page.goForward();
                await page.locator('.recipe-sheet').waitFor({ state: 'visible' });
                await page.goBack();
                await page.locator('#editorTab-steps').waitFor({ state: 'visible' });
                assert.equal(await page.locator('#editorTab-steps').getAttribute('aria-selected'), 'true');
              }
            }
            await actions.locator('[data-edit-action="read"]').click();
            await page.locator('.recipe-sheet').waitFor({ state: 'visible' });
            await page.locator('[data-view="recipes"]').click();
            await page.locator('#recipeList').waitFor({ state: 'visible' });
            const stored = await page.evaluate(draftName => {
              const recipes = JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes;
              return { id: recipes.find(recipe => recipe.name === draftName).id, count: recipes.length };
            }, draftName);
            assert.deepEqual(stored, draft);
          } finally {
            await context.close();
          }
        }
      });
    }

    for (const width of [1100, 390]) {
      await t.test(`Gemeinsame Hinzufügen-Leisten für Zutaten und Zubereitung bei ${width}px`, async () => {
        const fixture = {
          ...recipe,
          ingredients: [
            { name: 'Mehl', amount: 200, unit: 'g', tip: 'Vorhandener Tipp' },
            { name: 'Milch', amount: 100, unit: 'ml' },
            { name: 'Salz', amount: 5, unit: 'g' }
          ],
          steps: ['Teig kneten.', 'Teig backen.']
        };
        const { context, page } = await openPage(browser, { width, height: 900 }, true, true, fixture);
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          await page.locator('#editorTab-ingredients').click();
          const ingredientTip = page.locator('#addIngredientTipBtn');
          assert.equal(await page.locator('[data-editor-actions="ingredients"] button:visible').count(), 3);
          await ingredientTip.click();
          await page.locator('[data-ingredient-tip="2"]').fill('Fein mahlen.');
          assert.equal(await ingredientTip.isDisabled(), true);
          await page.locator('[data-ingredient="0"][data-field="name"]').focus();
          assert.equal(await ingredientTip.isDisabled(), true);
          await page.locator('[data-ingredient="1"][data-field="name"]').focus();
          assert.equal(await ingredientTip.isEnabled(), true);
          await page.locator('#finishEditorInput').click();
          await ingredientTip.click();
          await page.locator('[data-ingredient-tip="1"]').fill('Zimmerwarm verwenden.');
          assert.equal(await page.locator('[data-ingredient-tip="0"]').inputValue(), 'Vorhandener Tipp');
          assert.equal(await page.locator('.ingredient-row').count(), 3);
          await page.locator('[data-remove-ingredient-tip="1"]').click();
          await page.locator('#confirmOkBtn').click();
          assert.equal(await ingredientTip.isEnabled(), true);

          await page.locator('#editorTab-steps').click();
          assert.equal(await page.locator('[data-editor-actions="steps"] button:visible').count(), 3);
          assert.equal(await page.locator('.instruction-insert, [data-insert-instruction]').count(), 0);
          assert.equal(await page.locator('.instruction-move-actions:visible').count(), 0);
          await page.locator('#addInstructionSectionBtn').click();
          await page.locator('[data-section="0"]').fill('Zum Anrichten');
          await page.locator('#finishEditorInput').click();
          assert.equal(await page.locator('.instruction-block.is-selected .instruction-move-actions').isVisible(), true);
          await page.locator('.instruction-section [data-move-instruction="-1"]').click();
          assert.equal(await page.locator('.instruction-section').getAttribute('data-instruction-position'), '1');
          await page.locator('#addInstructionTipBtn').click();
          await page.locator('[data-tip="0"]').fill('Heiß servieren.');
          await page.locator('#finishEditorInput').click();
          await page.locator('.instruction-tip [data-move-instruction="-1"]').click();
          await page.locator('.instruction-tip [data-move-instruction="-1"]').click();
          const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0]);
          assert.deepEqual(stored.instructionOrder.map(item => item.type), ['step', 'tip', 'section', 'step']);
          assert.deepEqual(stored.steps, fixture.steps);
          assert.deepEqual(stored.tips, ['Heiß servieren.']);
          assert.equal(stored.ingredients[0].tip, 'Vorhandener Tipp');
          assert.equal(stored.ingredients[2].tip, 'Fein mahlen.');

          await page.locator('[data-editor-tool="editorSections"]').click();
          await page.locator('[data-editor-tool="editorTips"]').click();
          assert.equal(await page.locator('#addInstructionSectionBtn, #addInstructionTipBtn, #addIngredientTipBtn').count(), 0);
          assert.equal(await page.locator('[data-section="0"]').inputValue(), 'Zum Anrichten');
          assert.equal(await page.locator('[data-tip="0"]').inputValue(), 'Heiß servieren.');
          assert.equal(await page.locator('.instruction-tip').isHidden(), true);
          await page.locator('[data-editor-tool="editorTips"]').click();
          await page.locator('.instruction-tip [data-remove-instruction]').click();
          await page.locator('#confirmOkBtn').click();
          await page.locator('.instruction-section [data-remove-instruction]').click();
          await page.locator('#confirmOkBtn').click();
          while (await page.locator('.instruction-step').count()) {
            await page.locator('.instruction-step [data-remove-instruction]').first().click();
            await page.locator('#confirmOkBtn').click();
          }
          assert.equal(await page.locator('#instructionEditor .instruction-block').count(), 0);
          assert.equal(await page.locator('#addStepBtn').evaluate(el => el === document.activeElement), true);
          await page.locator('#addStepBtn').click();
          assert.equal(await page.locator('#instructionEditor [data-step]').count(), 1);
          assert.equal(await page.locator('.instruction-insert').count(), 0);
        } finally {
          await context.close();
        }
      });
    }

    for (const width of [1100, 390]) {
      await t.test(`Tipps schalten alle Editorhinweise gemeinsam und behalten ihre Inhalte bei ${width}px`, async () => {
        const longTip = 'Mehl vor dem Backen gründlich sieben und nach und nach unterheben. '.repeat(5);
        const fixture = {
          ...recipe,
          ingredients: [{ name: 'Mehl', amount: 200, unit: 'g', tip: longTip }],
          steps: ['Teig kneten.', 'Teig backen.'],
          tips: ['Heiß servieren.'],
          instructionOrder: [{ type: 'step', index: 0 }, { type: 'tip', index: 0 }, { type: 'step', index: 1 }]
        };
        const { context, page } = await openPage(browser, { width, height: 900 }, true, true, fixture);
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          await page.locator('#editorTab-ingredients').click();
          const hint = page.locator('#editorPanel-ingredients .editor-static-tip');
          const ingredientTip = page.locator('[data-ingredient-tip="0"]');
          const style = locator => locator.evaluate(el => {
            const css = getComputedStyle(el);
            return { background: css.backgroundColor, color: css.color, border: css.borderTop, radius: css.borderRadius, padding: css.padding };
          });
          for (const dark of [false, true]) {
            await page.evaluate(dark => document.body.classList.toggle('dark-mode', dark), dark);
            assert.deepEqual(await style(page.locator('.ingredient-tip-row .tip-callout')), await style(hint));
          }
          assert.ok(await ingredientTip.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.clientHeight > 34));
          const baseline = await page.evaluate(() => {
            const { ingredients, steps, tips, instructionOrder } = JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0];
            return { ingredients, steps, tips, instructionOrder };
          });
          const tipStyle = await style(hint);
          await page.locator('#editorTab-steps').click();
          assert.deepEqual(await style(page.locator('.instruction-tip')), tipStyle);
          await page.locator('[data-editor-tool="editorTips"]').click();
          assert.equal(await page.locator('.instruction-tip').isHidden(), true);
          assert.equal(await page.locator('#addInstructionTipBtn, #addIngredientTipBtn').count(), 0);
          await page.locator('#editorTab-photo').click();
          assert.equal(await page.locator('#editorPanel-photo .editor-static-tip').count(), 0);
          await page.locator('#editorTab-ingredients').click();
          assert.equal(await hint.count(), 0);
          assert.equal(await ingredientTip.isHidden(), true);
          assert.equal(await ingredientTip.inputValue(), longTip);
          const hidden = await page.evaluate(() => {
            const { ingredients, steps, tips, instructionOrder } = JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0];
            return { ingredients, steps, tips, instructionOrder };
          });
          assert.deepEqual(hidden, baseline);

          await page.locator('#editorTab-steps').click();
          await page.locator('[data-step="0"]').focus();
          await page.locator('#finishEditorInput').click();
          await page.locator('.instruction-step').first().locator('[data-move-instruction="1"]').click();
          assert.deepEqual(await page.locator('[data-step]').evaluateAll(nodes => nodes.map(node => node.value)), ['Teig backen.', 'Teig kneten.']);
          assert.equal(await page.locator('[data-tip="0"]').inputValue(), 'Heiß servieren.');
          while (await page.locator('.instruction-step').count()) {
            await page.locator('.instruction-step [data-remove-instruction]').last().click();
            await page.locator('#confirmOkBtn').click();
          }
          assert.equal(await page.locator('#addStepBtn').evaluate(el => el === document.activeElement), true);
          assert.equal(await page.locator('.instruction-tip').isHidden(), true);
          await page.locator('#addStepBtn').click();
          await page.locator('#finishEditorInput').click();
          assert.equal(await page.locator('.instruction-step [data-move-instruction="-1"]').isDisabled(), true);
          await page.locator('[data-editor-tool="editorTips"]').click();
          assert.equal(await page.locator('.instruction-tip').isVisible(), true);
          assert.equal(await page.locator('[data-tip="0"]').inputValue(), 'Heiß servieren.');
          await page.locator('#editorTab-ingredients').click();
          assert.equal(await hint.isVisible(), true);
          assert.equal(await ingredientTip.isVisible(), true);
          assert.equal(await ingredientTip.inputValue(), longTip);
        } finally {
          await context.close();
        }
      });
    }

    for (const width of [1100, 390]) {
      await t.test(`Zusatzzeiten haben rahmenlose Titel und optionale Temperaturen bei ${width}px`, async () => {
        const fixture = {
          ...recipe,
          bakingTimes: [
            { label: 'Backen', duration: '30 Min.', temperature: '' },
            { label: 'Backen mit Umluft', duration: '25 Min.', temperature: '160 °C' }
          ]
        };
        const { context, page } = await openPage(browser, { width, height: 900 }, true, true, fixture);
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          const field = (index, key) => page.locator(`[data-baking-time="${index}"][data-baking-field="${key}"]`);
          const reveal = page.locator('[data-show-temperature="0"]');
          const remove = page.locator('[data-remove-baking-time="0"]');
          for (const dark of [false, true]) {
            await page.evaluate(dark => document.body.classList.toggle('dark-mode', dark), dark);
            assert.deepEqual(await field(0, 'label').evaluate(el => {
              const style = getComputedStyle(el);
              return { background: style.backgroundColor, border: style.borderTopColor, shadow: style.boxShadow };
            }), { background: 'rgba(0, 0, 0, 0)', border: 'rgba(0, 0, 0, 0)', shadow: 'none' });
          }
          const size = await remove.boundingBox();
          assert.equal(size.width, 28);
          assert.equal(size.height, 28);
          await field(0, 'label').fill('Backzeit');
          await page.locator('#finishEditorInput').click();
          assert.equal(await remove.getAttribute('aria-label'), 'Backzeit entfernen');
          assert.equal(await field(0, 'temperature').isHidden(), true);
          assert.equal(await reveal.isVisible(), true);
          assert.equal(await field(1, 'temperature').inputValue(), '160 °C');
          assert.equal(await field(1, 'temperature').isVisible(), true);

          await reveal.click();
          assert.equal(await field(0, 'temperature').evaluate(el => el === document.activeElement), true);
          await field(0, 'temperature').fill('180 °C');
          await page.locator('#finishEditorInput').click();
          assert.equal(await field(0, 'temperature').isVisible(), true);
          assert.equal(await reveal.isHidden(), true);
          await field(0, 'temperature').fill('   ');
          await page.locator('#finishEditorInput').click();
          assert.equal(await field(0, 'temperature').isHidden(), true);
          assert.equal(await reveal.isVisible(), true);
          assert.equal(await field(0, 'duration').inputValue(), '30 Min.');
          await reveal.click();
          await page.locator('#finishEditorInput').click();
          assert.equal(await field(0, 'temperature').isHidden(), true);

          await page.locator('[data-editor-tool="editorBakingTimes"]').click();
          assert.equal(await page.locator('[data-add-time]').count(), 0);
          await reveal.click();
          await field(0, 'temperature').fill('200 °C');
          await page.locator('#finishEditorInput').click();
          const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0].bakingTimes);
          assert.deepEqual(stored[0], { label: 'Backzeit', duration: '30 Min.', temperature: '200 °C' });
          await remove.click();
          await page.locator('#confirmOkBtn').click();
          assert.equal(await page.locator('.extra-time-tile').count(), 1);
          assert.equal(await field(0, 'label').inputValue(), 'Backen mit Umluft');
          assert.equal(await field(0, 'temperature').inputValue(), '160 °C');
          assert.equal(await field(0, 'temperature').isVisible(), true);
          assert.ok(await page.locator('.extra-time-tile').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        } finally {
          await context.close();
        }
      });
    }

    await t.test('Kategorie im Rezepteditor bietet feste Auswahl und erhält bisherige Werte', async () => {
      const { context, page } = await openPage(browser, { width: 390, height: 844 }, true, true);
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        const category = page.locator('#editor select[data-field="category"]');
        assert.deepEqual(await category.locator('option').allTextContents(), [
          'Vorspeise', 'Hauptspeise', 'Beilagen', 'Nachspeise', 'Bisherige Kategorie: Hauptgericht'
        ]);
        assert.equal(await category.inputValue(), 'Hauptgericht');
        await category.selectOption('Vorspeise');
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('digitales-kochbuch-v1')).recipes[0].category), 'Vorspeise');
      } finally {
        await context.close();
      }
    });

    await t.test('Werkzeug-Schalter bleiben mit Profileinstellungen synchron', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 768 }, true, true);
      let preferences = {
        recipeImageView: 'banner', recipeLayout: 'list', recipeSort: 'name', defaultFilter: 'all',
        startView: 'recipes', theme: 'system', navBackground: 'warm', nutritionBasis: 'per-serving',
        cookingFontSize: 'large', unitConversionPrompts: 'ask',
        editorSections: true, editorBakingTimes: true, editorTips: true
      };
      try {
        await page.route('**/api/me/preferences', async route => {
          if (route.request().method() === 'PUT') {
            preferences = { ...preferences, ...route.request().postDataJSON() };
          }
          await route.fulfill({ json: preferences });
        });
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        await page.locator('#editorTab-steps').click();
        const tool = page.locator('#editorTools [data-editor-tool="editorTips"]');
        assert.equal(await page.locator('#editorTools [data-editor-tool]').count(), 3);
        assert.equal(await page.locator('#editorTools').isVisible(), true);
        await tool.click();
        assert.equal(await tool.getAttribute('aria-pressed'), 'false');
        assert.equal(await page.locator('#addInstructionTipBtn').count(), 0);

        preferences.startView = 'nutrients';
        await page.locator('#openLoginBtn').click();
        await page.locator('#profileSettingsBtn').click();
        const settings = page.locator('#profileSettingsModal');
        await settings.locator('#settingsTabEditor').click();
        const tipsSetting = settings.locator('#profileEditorTips');
        assert.equal(await tipsSetting.isChecked(), false);
        assert.equal(await settings.locator('.setting-tile', { hasText: 'Tipps und Hinweise' }).count(), 1);
        await settings.locator('.setting-tile', { hasText: 'Tipps und Hinweise' }).click();
        await settings.getByRole('button', { name: 'Einstellung speichern' }).click();
        await page.waitForFunction(() => !document.getElementById('profileSettingsModal').classList.contains('open'));

        assert.equal(preferences.editorTips, true);
        assert.equal(await page.evaluate(() => document.body.classList.contains('view-nutrients')), false);
        assert.equal(await page.locator('#editorTools [data-editor-tool="editorTips"]').getAttribute('aria-pressed'), 'true');
        assert.equal(await page.locator('#addInstructionTipBtn').isVisible(), true);

        await page.locator('#addInstructionTipBtn').click();
        await page.locator('#editorPanel-steps [data-tip]').fill('Vorhandener Tipp');
        await page.locator('#addInstructionSectionBtn').click();
        await page.locator('#editorPanel-steps [data-section]').fill('Vorbereitung');

        await page.locator('#editorTab-ingredients').click();
        assert.equal(await page.locator('#editorTools').isVisible(), true);
        await page.locator('#addIngredientSectionBtn').click();
        await page.locator('#editorPanel-ingredients [data-ingredient-heading]').fill('Für die Basis');
        await page.locator('#editorPanel-ingredients [data-ingredient="1"][data-field="name"]').fill('Haferflocken');

        await page.locator('#editorTab-basics').click();
        assert.equal(await page.locator('#editorTools').isVisible(), true);
        await page.locator('#editor [data-add-time="Gärzeit"]').click();
        await page.locator('#editor [data-baking-field="duration"]').fill('45 Min');

        for (const key of ['editorSections', 'editorBakingTimes', 'editorTips']) {
          const toggle = page.locator(`#editorTools [data-editor-tool="${key}"]`);
          await toggle.click();
          assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
        }
        assert.equal(await page.locator('#editor [data-baking-time]').count(), 3);
        assert.equal(await page.locator('#editor [data-add-time]').count(), 0);

        await page.locator('#editorTab-ingredients').click();
        assert.equal(await page.locator('#editorPanel-ingredients [data-ingredient-heading]').inputValue(), 'Für die Basis');
        assert.equal(await page.locator('#addIngredientSectionBtn').count(), 0);

        await page.locator('#editorTab-steps').click();
        assert.equal(await page.locator('#editorPanel-steps [data-section]').inputValue(), 'Vorbereitung');
        assert.equal(await page.locator('#editorPanel-steps [data-tip]').inputValue(), 'Vorhandener Tipp');
        assert.equal(await page.locator('#editorPanel-steps .instruction-insert').count(), 0);
        assert.equal(await page.locator('#addStepBtn').isVisible(), true);

        await page.locator('#navEditActions [data-edit-action="read"]').click();
        assert.ok(await page.locator('.recipe-sheet .instruction-section-heading', { hasText: 'Vorbereitung' }).isVisible());
        assert.ok(await page.locator('.recipe-sheet .recipe-tips', { hasText: 'Vorhandener Tipp' }).isVisible());
        assert.ok(await page.locator('.recipe-sheet .ingredient-heading', { hasText: 'Für die Basis' }).isVisible());
        assert.ok(await page.locator('.recipe-sheet .recipe-baking-times', { hasText: '45 Min' }).isVisible());
      } finally {
        await context.close();
      }
    });

    await t.test('Werkzeuge ersetzen Ansichtsbuttons im Header und bleiben bei Größenwechsel bedienbar', async () => {
      const { context, page } = await openPage(browser, { width: 1400, height: 900 }, true, true);
      try {
        await page.locator('#recipeViews [data-layout="tiles"]').click();
        await page.locator('#recipeList .recipe-title').first().click();
        assert.equal(await page.locator('#editorTools').count(), 0);
        await page.locator('#sheetEdit').click();
        const tips = page.locator('#editorTools [data-editor-tool="editorTips"]');
        await tips.click();
        assert.equal(await tips.getAttribute('aria-pressed'), 'false');
        assert.equal(await tips.evaluate(el => el === document.activeElement), true);
        await page.locator('#editorPanel-basics [data-field="name"]').fill('Bearbeitetes Rezept');
        assert.equal(await page.locator('#appHeaderTitle').textContent(), 'Bearbeitetes Rezept');
        for (const viewport of [
          { width: 1600, height: 900 }, { width: 1100, height: 768 },
          { width: 900, height: 650 }, { width: 390, height: 844 },
          { width: 844, height: 390 }, { width: 1024, height: 1366 },
          { width: 1400, height: 900 }
        ]) {
          await page.setViewportSize(viewport);
          const compact = viewport.width <= 880 || viewport.height <= 500 ||
            (viewport.height > viewport.width && viewport.width <= 1200);
          const host = compact ? '.editor-topbar' : '#appHeaderActions';
          await page.locator(`${host} #editorTools`).waitFor({ state: 'visible' });
          assert.equal(await page.locator('#editorTools').count(), 1);
          assert.equal(await page.locator('#recipeViews').isHidden(), true);
          assert.equal(await tips.getAttribute('aria-pressed'), 'false');
          if (!compact) {
            const title = await page.locator('#appHeaderTitle').boundingBox();
            const tools = await page.locator('#editorTools').boundingBox();
            assert.ok(title.x + title.width <= tools.x, 'Titel überdeckt die Werkzeuge');
            assert.equal(await page.locator('#editorTools .editor-tool-label').first().isVisible(), true);
            assert.equal(await page.locator('.editor-topbar #editorTools').count(), 0);
          }
          await assertNoHorizontalScroll(page);
        }
        await page.locator('#editorTab-steps').click();
        await tips.click();
        assert.equal(await tips.getAttribute('aria-pressed'), 'true');
        assert.equal(await page.locator('#addInstructionTipBtn').isVisible(), true);
        await page.locator('#navEditActions [data-edit-action="read"]').click();
        assert.equal(await page.locator('#editorTools').count(), 0);
        assert.equal(await page.locator('#appHeaderActions').isHidden(), true);
        await page.locator('#backToRecipes').click();
        await page.locator('#editorTab-steps').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#editorTab-steps').getAttribute('aria-selected'), 'true');
        await page.locator('#backToRecipes').click();
        await page.locator('#appHeaderActions #recipeViews').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#recipeViews [data-layout="tiles"]').getAttribute('aria-pressed'), 'true');
      } finally {
        await context.close();
      }
    });

    await t.test('Hinzufügen-Aktionen folgen allen Kombinationen der Werkzeug-Schalter', async () => {
      const { context, page } = await openPage(browser, { width: 390, height: 844 }, true, true);
      try {
        await page.locator('#recipeList .recipe-title').first().click();
        await page.locator('#sheetEdit').click();
        for (const sections of [false, true]) {
          for (const tips of [false, true]) {
            for (const times of [false, true]) {
              for (const [key, enabled] of [['editorSections', sections], ['editorTips', tips], ['editorBakingTimes', times]]) {
                const toggle = page.locator(`#editorTools [data-editor-tool="${key}"]`);
                if (await toggle.getAttribute('aria-pressed') !== String(enabled)) await toggle.click();
              }
              await page.locator('#editorTab-basics').click();
              assert.equal(await page.locator('#editor [data-add-time]').count() > 0, times);
              assert.equal(await page.locator('#editor [data-field="prepTime"]').isVisible(), true);
              assert.equal(await page.locator('#editor [data-field="cookingTime"]').isVisible(), true);

              await page.locator('#editorTab-ingredients').click();
              assert.equal(await page.locator('#addIngredientSectionBtn').count() > 0, sections);
              assert.equal(await page.locator('#editor [data-add-ingredient-heading]').count(), 0);
              assert.equal(await page.locator('#editor [data-add-ingredient-tip]').count(), 0);
              assert.equal(await page.locator('#addIngredientTipBtn').count() > 0, tips);
              assert.equal(await page.locator('#addIngredientBtn').isVisible(), true);

              await page.locator('#editorTab-steps').click();
              assert.equal(await page.locator('#instructionEditor .instruction-insert').count(), 0);
              assert.equal(await page.locator('#addInstructionSectionBtn').count() > 0, sections);
              assert.equal(await page.locator('#addInstructionTipBtn').count() > 0, tips);
              assert.equal(await page.locator('#addStepBtn').isVisible(), true);
              if (!sections && !tips) {
                const before = await page.locator('#instructionEditor [data-step]').count();
                await page.locator('#addStepBtn').click();
                assert.equal(await page.locator('#instructionEditor [data-step]').count(), before + 1);
                assert.equal(await page.locator('#instructionEditor .instruction-insert').count(), 0);
              }
            }
          }
        }
      } finally {
        await context.close();
      }
    });

    for (const viewport of [
      { width: 320, height: 568 }, { width: 390, height: 844 },
      { width: 844, height: 390 }, { width: 768, height: 1024 },
      { width: 1024, height: 1366 }, { width: 1366, height: 768 }
    ]) {
      await t.test(`Unterer Editorbereich bleibt bei ${viewport.width}x${viewport.height} erreichbar`, async () => {
        const { context, page } = await openPage(browser, viewport, true, true);
        try {
          await page.locator('#recipeList .recipe-title').first().click();
          await page.locator('#sheetEdit').click();
          await page.locator('#editorTab-steps').click();
          const lastAction = page.locator('#addStepBtn');
          await lastAction.scrollIntoViewIfNeeded();
          const geometry = await page.evaluate(() => {
            const action = document.querySelector('#addStepBtn').getBoundingClientRect();
            const bar = document.querySelector('#mobileActions');
            const barStyle = getComputedStyle(bar);
            const toolbar = bar.hidden || barStyle.display === 'none' ? null : bar.getBoundingClientRect();
            return {
              action: { top: action.top, bottom: action.bottom },
              toolbar: toolbar && { top: toolbar.top, bottom: toolbar.bottom },
              documentWidth: document.documentElement.scrollWidth,
              viewportWidth: innerWidth
            };
          });
          assert.ok(geometry.action.top >= 0 && geometry.action.bottom <= viewport.height,
            `Letzte Editoraktion außerhalb des Bildschirms: ${JSON.stringify(geometry)}`);
          if (geometry.toolbar) {
            assert.ok(geometry.action.bottom <= geometry.toolbar.top || geometry.action.top >= geometry.toolbar.bottom,
              `Feste Aktionsleiste verdeckt die letzte Editoraktion: ${JSON.stringify(geometry)}`);
          }
          assert.ok(geometry.documentWidth <= geometry.viewportWidth + 1,
            `Editor verursacht horizontalen Überlauf: ${JSON.stringify(geometry)}`);
        } finally {
          await context.close();
        }
      });
    }

    await t.test('Einstellungskacheln zeigen Bereiche und speichern die Auswahl', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 768 }, false, true);
      try {
        let saved;
        await page.route('**/api/me/preferences', route => {
          if (route.request().method() === 'PUT') saved = route.request().postDataJSON();
          return route.fulfill({ json: saved || {} });
        });
        await page.evaluate(() => document.getElementById('profileSettingsBtn').click());
        const dialog = page.locator('#profileSettingsModal');
        await dialog.locator('.setting-tile', { hasText: 'Tabelle' }).click();
        await dialog.getByRole('tab', { name: 'Aussehen' }).click();
        assert.equal(await page.locator('#settingsCollection').isVisible(), false);
        await dialog.locator('.setting-tile', { hasText: 'Kräuter' }).click();
        await dialog.getByRole('button', { name: 'Einstellung speichern' }).click();
        await page.waitForFunction(() => !document.getElementById('profileSettingsModal').classList.contains('open'));
        assert.equal(saved.recipeLayout, 'table');
        assert.equal(saved.navBackground, 'herbs');
      } finally {
        await context.close();
      }
    });

    await t.test('Kacheln mit Hintergrundfoto sind so hoch wie Kacheln mit Bild oben', async () => {
      const { context, page } = await openPage(browser, { width: 1100, height: 768 }, true);
      try {
        await page.locator('#appHeaderActions [data-layout="tiles"]').click();
        const cards = page.locator('#recipeList .recipe-card');
        const height = () => cards.first().evaluate(el => el.getBoundingClientRect().height);
        const banner = await height();
        await cards.evaluateAll(all => all.forEach(card => { card.dataset.photoView = 'background'; }));
        assert.ok(Math.abs(await height() - banner) <= 2, `${await height()} statt ${banner}`);
      } finally {
        await context.close();
      }
    });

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

    for (const [viewport, active, inactive] of [
      [{ width: 1100, height: 600 }, '#navEditActions', '#mobileActions'],
      [{ width: 390, height: 844 }, '#mobileActions', '#navEditActions'],
      [{ width: 1024, height: 1366 }, '#mobileActions', '#navEditActions']
    ]) {
      await t.test(`Bearbeitungsaktionen nur beim Bearbeiten bei ${viewport.width}x${viewport.height}`, async () => {
        const { context, page } = await openPage(browser, viewport, true, true);
        try {
          const bar = page.locator(active);
          const fullyVisible = async () => {
            assert.equal(await page.locator(inactive).isHidden(), true);
            for (const button of await bar.locator('button').all()) {
              const box = await button.boundingBox();
              assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height, 'Aktion muss sichtbar sein');
            }
            // Die breite Zutatentabelle scrollt in ihrem eigenen Bereich; geprüft werden Seite und Aktionen.
            assert.ok(await bar.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
              document.documentElement.scrollWidth <= innerWidth), 'Kein horizontaler Überlauf');
          };
          await page.locator('#recipeList .recipe-title').first().click();
          assert.equal(await bar.isHidden(), true);
          await page.locator('#sheetEdit').click();
          assert.equal(await bar.locator('button').count(), 4);
          assert.equal(await bar.locator('[data-edit-action="save"]').isVisible(), true);
          assert.equal(await page.locator('[data-edit-action="ingredient"], [data-edit-action="step"]').count(), 0);
          await fullyVisible();
          await page.locator('#editor [data-field="name"]:not([data-ingredient])').fill('Brühwürfel');
          assert.equal(await page.locator('#appHeaderTitle').textContent(), 'Brühwürfel');
          await page.locator('#finishEditorInput').click();
          if (active === '#navEditActions') {
            assert.equal(await page.locator('#appHeaderMode').isVisible(), true);
            assert.equal(await page.evaluate(async () => (await document.fonts.load('20px Fraktur')).length), 1);
          }
          if (active === '#navEditActions') {
            await page.locator('#navCollapseToggle').click();
            await bar.locator('[data-edit-action="delete"]').scrollIntoViewIfNeeded();
            await fullyVisible();
          }
          const rows = await page.locator('#editor input[data-ingredient][data-field="name"]').count();
          await page.locator('#editorTab-ingredients').click();
          await page.locator('#addIngredientBtn').click();
          assert.equal(await page.locator('#editor input[data-ingredient][data-field="name"]').count(), rows + 1);
          await page.locator('#finishEditorInput').click();
          await bar.locator('[data-edit-action="read"]').click();
          assert.equal(await page.locator('.recipe-sheet').isVisible(), true);
          assert.equal(await bar.isHidden(), true);

          await page.locator('[data-view="nutrients"]').click();
          assert.equal(await bar.locator('button').count(), 3);
          assert.equal(await bar.locator('[data-edit-action="edit"]').isDisabled(), true);
          await fullyVisible();
          await bar.locator('[data-edit-action="create"]').click();
          assert.equal(await page.locator('.modal-overlay.open').count(), 1);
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
