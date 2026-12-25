import express from 'express';
import cors from 'cors';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';
import { clampString, normalizeIngredient, parseIngredientText, parseRecipePage } from './import-parser.js';
import { validateImportUrl } from './import-security.js';
import { fetchImportResponse, isRedirectStatus, readLimitedResponse } from './import-http.js';
import { normalizeOnlineNutrientProducts, simplifyNutrientSearchQuery } from './online-nutrient-search.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');
const dbPath = process.env.DB_PATH || join(rootDir, 'database.sqlite');

const app = express();
const port = process.env.PORT || 3000;
const appVersion = process.env.APP_VERSION || 'unknown';
const vcsRef = process.env.VCS_REF || 'unknown';
const buildDate = process.env.BUILD_DATE || 'unknown';

const allowedOrigin = process.env.ALLOWED_ORIGIN || 'http://localhost:3000';
app.use(cors({ origin: allowedOrigin }));
app.use(express.json({ limit: '5mb' }));
// Nur die Dateien ausliefern, die der Browser braucht (kein Quellcode, keine Datenbank)
const publicFiles = ['index.html', 'kochbuch-dashboard.html', 'kochbuch.css', 'naehrwerte.js', 'kochbuch-icon.png', 'kochbuch-icon.svg'];
for (const file of publicFiles) {
  app.get('/' + file, (req, res) => res.sendFile(join(rootDir, file)));
}

if (!fs.existsSync(dbPath)) {
  fs.writeFileSync(dbPath, '');
}

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS recipes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT 'Neues Rezept',
    category TEXT DEFAULT '',
    portions INTEGER DEFAULT 4,
    prepTime TEXT DEFAULT '',
    cookingTime TEXT DEFAULT '',
    difficulty TEXT DEFAULT 'mittel',
    tags TEXT DEFAULT '',
    source_url TEXT DEFAULT '',
    folder_id TEXT DEFAULT NULL,
    ingredients_json TEXT NOT NULL DEFAULT '[]',
    steps_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const recipeTableColumns = db.prepare("PRAGMA table_info(recipes)").all();
if (!recipeTableColumns.some((column) => column.name === 'source_url')) {
  db.exec("ALTER TABLE recipes ADD COLUMN source_url TEXT DEFAULT ''");
}

db.exec(`
  CREATE TABLE IF NOT EXISTS nutrient_entries (
    name TEXT PRIMARY KEY,
    kcal REAL NOT NULL DEFAULT 0,
    protein REAL NOT NULL DEFAULT 0,
    carbs REAL NOT NULL DEFAULT 0,
    fat REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const extraNutrientFields = ['sugar', 'fiber', 'saturatedFat', 'salt'];
db.transaction(() => {
  const columns = db.prepare('PRAGMA table_info(nutrient_entries)').all();
  for (const field of extraNutrientFields) {
    if (!columns.some(column => column.name === field)) {
      db.exec(`ALTER TABLE nutrient_entries ADD COLUMN ${field} REAL`);
    }
  }
})();
const nutrientFields = ['name', 'kcal', 'protein', 'carbs', 'fat', ...extraNutrientFields, 'updated_at'];
const upsertNutrient = db.prepare(`
  INSERT INTO nutrient_entries (${nutrientFields.join(', ')})
  VALUES (${nutrientFields.map(field => '@' + field).join(', ')})
  ON CONFLICT(name) DO UPDATE SET
  ${nutrientFields.slice(1).map(field => field + ' = excluded.' + field).join(', ')}
`);
const previousNutrient = db.prepare('SELECT * FROM nutrient_entries WHERE name = ?');

db.exec(`
  CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const columns = db.prepare("PRAGMA table_info(recipes)").all();
if (!columns.some((col) => col.name === 'folder_id')) {
  db.exec("ALTER TABLE recipes ADD COLUMN folder_id TEXT DEFAULT NULL");
}

if (!columns.some(col => col.name === 'favorite')) {
  db.exec('ALTER TABLE recipes ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0');
}

if (!columns.some(col => col.name === 'source_imported_at')) {
  db.exec("ALTER TABLE recipes ADD COLUMN source_imported_at TEXT DEFAULT ''");
}

const loginFailures = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

const authPassword = String(process.env.KOCHBUCH_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '').trim();
const authSessionTtlHours = Math.max(1, Number(process.env.AUTH_SESSION_TTL_HOURS) || 24);
const authSessions = new Map();

function timingSafeTextEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [token, expiresAt] of authSessions.entries()) {
    if (expiresAt <= now) {
      authSessions.delete(token);
    }
  }
}

function parseBearerToken(req) {
  const header = String(req.headers.authorization || '');
  if (!header.toLowerCase().startsWith('bearer ')) {
    return '';
  }
  return header.slice(7).trim();
}

function isTokenValid(token) {
  cleanupExpiredSessions();
  if (!token) return false;
  const expiresAt = authSessions.get(token);
  if (!expiresAt || expiresAt <= Date.now()) {
    authSessions.delete(token);
    return false;
  }
  return true;
}

function requireAuth(req, res, next) {
  if (!authPassword) {
    return res.status(503).json({ error: 'Login ist nicht konfiguriert (KOCHBUCH_ADMIN_PASSWORD fehlt).' });
  }

  const token = parseBearerToken(req);
  if (!isTokenValid(token)) {
    return res.status(401).json({ error: 'Nicht autorisiert. Bitte einloggen.' });
  }

  next();
}

function validatePayload(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Ungueltige Nutzdaten' };
  }
  const ingredients = Array.isArray(input.ingredients) ? input.ingredients : [];
  const steps = Array.isArray(input.steps) ? input.steps : [];
  if (ingredients.length > 500) {
    return { ok: false, error: 'Zu viele Zutaten (max. 500)' };
  }
  if (steps.length > 300) {
    return { ok: false, error: 'Zu viele Schritte (max. 300)' };
  }
  return { ok: true };
}

function validateCompleteRecipePayload(input) {
  const validation = validatePayload(input);
  if (!validation.ok) return validation;
  if (!Array.isArray(input.ingredients) || !Array.isArray(input.steps)) {
    return { ok: false, error: 'ingredients und steps müssen als Arrays vorhanden sein' };
  }
  return { ok: true };
}

function recipeInsertStatement() {
  return db.prepare(`
    INSERT INTO recipes (
      id, name, category, portions, prepTime, cookingTime, difficulty, tags,
      favorite, source_url, source_imported_at, folder_id, ingredients_json, steps_json, created_at, updated_at
    ) VALUES (
      @id, @name, @category, @portions, @prepTime, @cookingTime, @difficulty, @tags,
      @favorite, @source_url, @source_imported_at, @folder_id, @ingredients, @steps, @created_at, @updated_at
    )
  `);
}

function recipeDbParams(recipe, now) {
  return {
    id: recipe.id,
    name: recipe.name,
    category: recipe.category,
    portions: recipe.portions,
    prepTime: recipe.prepTime,
    cookingTime: recipe.cookingTime,
    difficulty: recipe.difficulty,
    tags: recipe.tags,
    favorite: recipe.favorite ? 1 : 0,
    source_url: recipe.sourceUrl,
    source_imported_at: recipe.sourceImportedAt,
    folder_id: recipe.folderId,
    ingredients: JSON.stringify(recipe.ingredients),
    steps: JSON.stringify(recipe.steps),
    created_at: now,
    updated_at: now
  };
}

function normalizeSourceUrl(value) {
  const raw = clampString(value || '', 2000).trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function serializeRecipe(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    portions: row.portions,
    prepTime: row.prepTime,
    cookingTime: row.cookingTime,
    difficulty: row.difficulty,
    tags: row.tags,
    favorite: Boolean(row.favorite),
    sourceUrl: row.source_url || '',
    sourceImportedAt: row.source_imported_at || '',
    folderId: row.folder_id,
    ingredients: JSON.parse(row.ingredients_json || '[]'),
    steps: JSON.parse(row.steps_json || '[]'),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function normalizeRecipe(input) {
  const ingredients = Array.isArray(input.ingredients) ? input.ingredients : [];
  const steps = Array.isArray(input.steps) ? input.steps : [];
  return {
    id: String(input.id || ''),
    name: clampString(input.name || 'Neues Rezept', 256),
    category: clampString(input.category || '', 100),
    portions: Math.max(1, Math.min(999, Number(input.portions) || 4)),
    prepTime: clampString(input.prepTime || '', 100),
    cookingTime: clampString(input.cookingTime || '', 100),
    difficulty: clampString(input.difficulty || 'mittel', 20),
    tags: clampString(input.tags || '', 300),
    favorite: Boolean(input.favorite),
    sourceUrl: normalizeSourceUrl(input.sourceUrl),
    sourceImportedAt: clampString(input.sourceImportedAt || '', 40),
    folderId: input.folderId ? clampString(input.folderId, 80) : null,
    ingredients: ingredients.map(normalizeIngredient),
    steps: steps.map((step) => clampString(step, 2000))
  };
}

function normalizeNutrient(input) {
  const name = clampString(input?.name, 120).trim();
  const previous = previousNutrient.get(name);
  const extra = Object.fromEntries(extraNutrientFields.map(field => {
    const raw = Object.hasOwn(input || {}, field) ? input[field] : previous?.[field];
    const value = typeof raw === 'number' ? raw : NaN;
    return [field, Number.isFinite(value) && value >= 0 ? value : null];
  }));
  return {
    ...extra,
    name,
    kcal: Number(input?.kcal) || 0,
    protein: Number(input?.protein) || 0,
    carbs: Number(input?.carbs) || 0,
    fat: Number(input?.fat) || 0
  };
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, database: dbPath, version: appVersion, commit: vcsRef, build: buildDate });
});

app.post('/api/audit', requireAuth, (req, res) => {
  const type = clampString(req.body?.type, 80) || 'unknown';
  const details = req.body?.details && typeof req.body.details === 'object' ? req.body.details : {};
  console.log(`[audit] ${JSON.stringify({ at: new Date().toISOString(), type, ...details })}`);
  res.status(204).end();
});

app.get('/api/auth/status', (req, res) => {
  const token = parseBearerToken(req);
  res.json({
    authConfigured: !!authPassword,
    authenticated: isTokenValid(token)
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!authPassword) {
    return res.status(503).json({ error: 'Login ist nicht konfiguriert (KOCHBUCH_ADMIN_PASSWORD fehlt).' });
  }

  const password = String(req.body?.password || '');
  if (!password) {
    return res.status(400).json({ error: 'Passwort ist erforderlich.' });
  }

  const now = Date.now();
  let attempts = loginFailures.get(req.ip);
  if (!attempts || attempts.until <= now) attempts = { count: 0, until: now + LOGIN_WINDOW_MS };
  if (attempts.count >= LOGIN_MAX_FAILURES) {
    return res.status(429).json({ error: 'Zu viele Fehlversuche. Bitte in 15 Minuten erneut probieren.' });
  }

  if (!timingSafeTextEquals(password, authPassword)) {
    attempts.count += 1;
    loginFailures.set(req.ip, attempts);
    return res.status(401).json({ error: 'Falsches Passwort.' });
  }

  loginFailures.delete(req.ip);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + authSessionTtlHours * 60 * 60 * 1000;
  authSessions.set(token, expiresAt);

  res.json({
    token,
    expiresAt: new Date(expiresAt).toISOString()
  });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  const token = parseBearerToken(req);
  if (token) {
    authSessions.delete(token);
  }
  res.json({ ok: true });
});

app.post('/api/recipes/import-preview', requireAuth, async (req, res) => {
  const url = await validateImportUrl(req.body?.url);
  if (!url) {
    return res.status(400).json({ error: 'Bitte eine öffentliche HTTP- oder HTTPS-Rezept-URL angeben.' });
  }

  try {
    const response = await fetchImportResponse(url);
    if (isRedirectStatus(response.status)) {
      return res.status(422).json({ error: 'Die Rezeptseite leitet weiter. Bitte den endgültigen Link verwenden.' });
    }
    if (!response.ok) {
      return res.status(502).json({ error: `Die Rezeptseite antwortet mit HTTP ${response.status}.` });
    }
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > 2_000_000) {
      return res.status(413).json({ error: 'Die Rezeptseite ist zu groß (max. 2 MB).' });
    }
    const html = await readLimitedResponse(response, 2_000_000);
    const recipe = parseRecipePage(html);
    if (!recipe) {
      return res.status(422).json({ error: 'Auf dieser Seite wurde kein strukturiertes Rezept gefunden.' });
    }
    recipe.sourceUrl = url.toString();
    recipe.sourceImportedAt = new Date().toISOString();
    res.json({ sourceUrl: url.toString(), recipe });
  } catch (error) {
    const message = error?.name === 'TimeoutError' ? 'Der Abruf der Rezeptseite hat zu lange gedauert.' : error?.message === 'response-too-large' ? 'Die Rezeptseite ist zu groß (max. 2 MB).' : 'Die Rezeptseite konnte nicht abgerufen werden.';
    res.status(502).json({ error: message });
  }
});

app.get('/api/nutrients/online-search', requireAuth, async (req, res) => {
  const query = String(req.query?.q || '').trim().slice(0, 100);
  const searchQuery = simplifyNutrientSearchQuery(query);
  const barcode = String(req.query?.barcode || '').trim();
  if (barcode && !/^\d{8,14}$/.test(barcode)) {
    return res.status(400).json({ error: 'Bitte einen gültigen 8- bis 14-stelligen Barcode eingeben.' });
  }
  if (!barcode && searchQuery.length < 2) {
    return res.status(400).json({ error: 'Bitte mindestens zwei Zeichen für die Suche eingeben.' });
  }

  const fields = 'code,product_name,product_name_de,generic_name,brands,nutriments';
  const url = barcode
    ? new URL(`https://world.openfoodfacts.org/api/v3.6/product/${barcode}.json`)
    : new URL('https://search.openfoodfacts.org/search');
  if (barcode) {
    url.searchParams.set('fields', fields);
  } else {
    url.searchParams.set('q', searchQuery);
    url.searchParams.set('langs', 'de,en');
    url.searchParams.set('page_size', '24');
    url.searchParams.set('fields', fields);
  }

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'AndysKochbuch/1.0 (+https://github.com/ReXx09/Andys-Genussreise)' }
    });
    if (barcode && response.status === 404) {
      return res.json({ query: barcode, products: [] });
    }
    if (!response.ok) {
      const message = response.status === 503
        ? 'Open Food Facts ist momentan nicht erreichbar oder begrenzt die Anfragen (HTTP 503).'
        : `Open Food Facts antwortet mit HTTP ${response.status}.`;
      return res.status(502).json({ error: message });
    }
    const payload = await response.json();
    const sourceProducts = barcode
      ? (payload.status === 'success' && payload.product ? [payload.product] : [])
      : (Array.isArray(payload.hits) ? payload.hits : []);
    const products = normalizeOnlineNutrientProducts(sourceProducts);
    res.json({ query: barcode || query, products });
  } catch (error) {
    const message = error?.name === 'TimeoutError' ? 'Die Online-Nährwertsuche hat zu lange gedauert.' : 'Die Online-Nährwertdatenbank konnte nicht abgefragt werden.';
    res.status(502).json({ error: message });
  }
});

app.get('/api/recipes', (req, res) => {
  const rows = db.prepare('SELECT * FROM recipes ORDER BY updated_at DESC').all();
  res.json(rows.map(serializeRecipe));
});

app.post('/api/recipes', requireAuth, (req, res) => {
  const validation = validatePayload(req.body);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }
  const recipe = normalizeRecipe(req.body);
  recipe.id = recipe.id || crypto.randomUUID();

  const now = new Date().toISOString();
  recipeInsertStatement().run(recipeDbParams(recipe, now));

  res.status(201).json({ ...recipe, createdAt: now, updatedAt: now });
});

app.put('/api/recipes/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT * FROM recipes WHERE id = ?').get(id);

  if (!existing) {
    return res.status(404).json({ error: 'Rezept nicht gefunden' });
  }

  const validation = validateCompleteRecipePayload(req.body);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  if (req.body.baseUpdatedAt && req.body.baseUpdatedAt !== existing.updated_at) {
    return res.status(409).json({ error: 'Das Rezept wurde inzwischen an anderer Stelle geändert.' });
  }

  const recipe = normalizeRecipe({ ...serializeRecipe(existing), ...req.body, id });
  const now = new Date().toISOString();

  const stmt = db.prepare(`
    UPDATE recipes
    SET
      name = @name,
      category = @category,
      portions = @portions,
      prepTime = @prepTime,
      cookingTime = @cookingTime,
      difficulty = @difficulty,
      tags = @tags,
      favorite = @favorite,
      source_url = @source_url,
      source_imported_at = @source_imported_at,
      folder_id = @folder_id,
      ingredients_json = @ingredients,
      steps_json = @steps,
      updated_at = @updated_at
    WHERE id = @id
  `);

  stmt.run({
    id,
    name: recipe.name,
    category: recipe.category,
    portions: recipe.portions,
    prepTime: recipe.prepTime,
    cookingTime: recipe.cookingTime,
    difficulty: recipe.difficulty,
    tags: recipe.tags,
    favorite: recipe.favorite ? 1 : 0,
    source_url: recipe.sourceUrl,
    source_imported_at: recipe.sourceImportedAt,
    folder_id: recipe.folderId,
    ingredients: JSON.stringify(recipe.ingredients),
    steps: JSON.stringify(recipe.steps),
    updated_at: now
  });

  res.json({ ...recipe, updatedAt: now });
});

app.delete('/api/recipes/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT updated_at FROM recipes WHERE id = ?').get(id);
  if (existing && req.query.base && req.query.base !== existing.updated_at) {
    return res.status(409).json({ error: 'Das Rezept wurde inzwischen an anderer Stelle geändert.' });
  }
  const info = db.prepare('DELETE FROM recipes WHERE id = ?').run(id);

  if (info.changes === 0) {
    return res.status(404).json({ error: 'Rezept nicht gefunden' });
  }

  res.json({ ok: true });
});

app.get('/api/folders', (req, res) => {
  const rows = db.prepare('SELECT id, name FROM folders ORDER BY name COLLATE NOCASE ASC').all();
  res.json(rows);
});

app.put('/api/folders/:id', requireAuth, (req, res) => {
  const id = clampString(req.params.id, 80);
  const name = clampString(req.body?.name, 120).trim();
  if (!id || !name) return res.status(400).json({ error: 'Ordner benötigen eine ID und einen Namen' });
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO folders (id, name, created_at, updated_at) VALUES (@id, @name, @now, @now)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
  `).run({ id, name, now });
  res.json({ id, name });
});

app.delete('/api/folders/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM folders WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/recipes/reset', requireAuth, (req, res) => {
  db.prepare('DELETE FROM recipes').run();
  res.json({ ok: true });
});

app.get('/api/nutrients', (req, res) => {
  const rows = db.prepare('SELECT * FROM nutrient_entries ORDER BY name COLLATE NOCASE ASC').all();
  res.json(rows.map(({ updated_at, ...values }) => ({ ...values, updatedAt: updated_at })));
});

app.post('/api/nutrients', requireAuth, (req, res) => {
  const nutrient = normalizeNutrient(req.body);
  if (!nutrient.name) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }

  const now = new Date().toISOString();
  upsertNutrient.run({ ...nutrient, updated_at: now });

  res.status(201).json({ ...nutrient, updatedAt: now });
});

app.post('/api/nutrients/sync', requireAuth, (req, res) => {
  const nutrients = Array.isArray(req.body?.nutrients) ? req.body.nutrients : null;
  if (!nutrients || nutrients.length > 1000) {
    return res.status(400).json({ error: 'nutrients muss ein Array mit maximal 1000 Einträgen sein' });
  }

  const normalizedNutrients = [];
  const names = new Set();
  for (const input of nutrients) {
    const nutrient = normalizeNutrient(input);
    if (!nutrient.name) return res.status(400).json({ error: 'Name ist erforderlich' });
    if (names.has(nutrient.name)) return res.status(400).json({ error: 'Nährwertnamen müssen eindeutig sein' });
    names.add(nutrient.name);
    normalizedNutrients.push(nutrient);
  }

  const now = new Date().toISOString();
  const replaceNutrients = db.transaction(() => {
    db.prepare('DELETE FROM nutrient_entries').run();
    normalizedNutrients.forEach(nutrient => upsertNutrient.run({ ...nutrient, updated_at: now }));
  });
  replaceNutrients();
  res.json({ ok: true, count: normalizedNutrients.length });
});

app.delete('/api/nutrients/:name', requireAuth, (req, res) => {
  const name = String(req.params.name || '').trim();
  if (!name) {
    return res.status(400).json({ error: 'Name ist erforderlich' });
  }
  const info = db.prepare('DELETE FROM nutrient_entries WHERE name = ?').run(name);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'Nährwert nicht gefunden' });
  }
  res.json({ ok: true });
});

app.post('/api/nutrients/reset', requireAuth, (req, res) => {
  db.prepare('DELETE FROM nutrient_entries').run();
  res.json({ ok: true });
});

app.get('*', (req, res) => {
  res.sendFile(join(rootDir, 'index.html'));
});

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const httpServer = app.listen(port, '0.0.0.0', () => {
    console.log('=== Andys Genussreise gestartet ===');
    console.log(`Version: ${appVersion}`);
    console.log(`Commit: ${vcsRef}`);
    console.log(`Build: ${buildDate}`);
    console.log(`Node: ${process.version} | Umgebung: ${process.env.NODE_ENV || 'development'}`);
    console.log(`HTTP: http://0.0.0.0:${port} | Health: /api/health`);
    console.log(`SQLite: ${dbPath} | WAL: aktiviert`);
    console.log(`Auth: ${authPassword ? 'konfiguriert' : 'NICHT konfiguriert'}`);
    if (!authPassword) {
      console.warn('WARNUNG: KOCHBUCH_ADMIN_PASSWORD ist nicht gesetzt. Bearbeiten ist serverseitig gesperrt.');
    }
    console.log('====================================');
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} empfangen, Server wird sauber beendet.`);

    const forceExit = setTimeout(() => {
      console.error('[shutdown] Zeitüberschreitung beim Beenden.');
      process.exit(1);
    }, 10000);
    forceExit.unref();

    httpServer.close((error) => {
      clearTimeout(forceExit);
      if (error) {
        console.error('[shutdown] HTTP-Server konnte nicht sauber beendet werden:', error);
        process.exitCode = 1;
      }
      try {
        db.close();
      } catch (closeError) {
        console.error('[shutdown] SQLite konnte nicht sauber geschlossen werden:', closeError);
        process.exitCode = 1;
      }
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

export { app, parseIngredientText, parseRecipePage };
