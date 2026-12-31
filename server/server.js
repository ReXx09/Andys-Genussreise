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
import instructionModel from '../recipe-instructions.js';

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
const publicFiles = ['index.html', 'kochbuch-dashboard.html', 'print-preview.html', 'kochbuch.css', 'naehrwerte.js', 'recipe-instructions.js', 'kochbuch-icon.png', 'kochbuch-icon.svg', 'fraktur.woff2'];
// Frontend-Dateien können nach einem Containerwechsel dieselben Dateizeiten haben.
// Deshalb bei jedem Seitenaufruf den Inhalt ohne stat-basierte Validatoren senden.
const frontendFileOptions = {
  cacheControl: false,
  etag: false,
  lastModified: false,
  headers: { 'Cache-Control': 'no-store' }
};
for (const file of publicFiles) {
  app.get('/' + file, (req, res) => res.sendFile(join(rootDir, file), frontendFileOptions));
}

if (!fs.existsSync(dbPath)) {
  fs.writeFileSync(dbPath, '');
}

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function closeDatabase() {
  if (db.open) db.close();
}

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
    video_url TEXT NOT NULL DEFAULT '',
    folder_id TEXT DEFAULT NULL,
    ingredients_json TEXT NOT NULL DEFAULT '[]',
    steps_json TEXT NOT NULL DEFAULT '[]',
    sections_json TEXT NOT NULL DEFAULT '[]',
    baking_times_json TEXT NOT NULL DEFAULT '[]',
    tips_json TEXT NOT NULL DEFAULT '[]',
    instruction_order_json TEXT NOT NULL DEFAULT '[]',
    completion_confirmed INTEGER NOT NULL DEFAULT 0,
    nutrition_json TEXT NOT NULL DEFAULT '{}',
    creator_id TEXT DEFAULT NULL,
    creator_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const recipeTableColumns = db.prepare("PRAGMA table_info(recipes)").all();
if (!recipeTableColumns.some((column) => column.name === 'source_url')) {
  db.exec("ALTER TABLE recipes ADD COLUMN source_url TEXT DEFAULT ''");
}
if (!recipeTableColumns.some(column => column.name === 'video_url')) {
  db.exec("ALTER TABLE recipes ADD COLUMN video_url TEXT NOT NULL DEFAULT ''");
}
if (!recipeTableColumns.some(column => column.name === 'sections_json')) {
  db.exec("ALTER TABLE recipes ADD COLUMN sections_json TEXT NOT NULL DEFAULT '[]'");
}
if (!recipeTableColumns.some(column => column.name === 'baking_times_json')) {
  db.exec("ALTER TABLE recipes ADD COLUMN baking_times_json TEXT NOT NULL DEFAULT '[]'");
}
if (!recipeTableColumns.some(column => column.name === 'tips_json')) {
  db.exec("ALTER TABLE recipes ADD COLUMN tips_json TEXT NOT NULL DEFAULT '[]'");
}
if (!recipeTableColumns.some(column => column.name === 'instruction_order_json')) {
  db.exec("ALTER TABLE recipes ADD COLUMN instruction_order_json TEXT NOT NULL DEFAULT '[]'");
}
if (!recipeTableColumns.some(column => column.name === 'completion_confirmed')) {
  db.exec('ALTER TABLE recipes ADD COLUMN completion_confirmed INTEGER NOT NULL DEFAULT 0');
}

db.exec(`
  CREATE TABLE IF NOT EXISTS nutrient_entries (
    name TEXT PRIMARY KEY,
    kcal REAL NOT NULL DEFAULT 0,
    protein REAL NOT NULL DEFAULT 0,
    carbs REAL NOT NULL DEFAULT 0,
    fat REAL NOT NULL DEFAULT 0,
    unit TEXT NOT NULL DEFAULT 'g',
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
  if (!columns.some(column => column.name === 'unit')) {
    db.exec("ALTER TABLE nutrient_entries ADD COLUMN unit TEXT NOT NULL DEFAULT 'g'");
  }
})();
const nutrientFields = ['name', 'kcal', 'protein', 'carbs', 'fat', ...extraNutrientFields, 'unit', 'updated_at'];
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
if (!columns.some(col => col.name === 'nutrition_json')) {
  db.exec("ALTER TABLE recipes ADD COLUMN nutrition_json TEXT NOT NULL DEFAULT '{}'");
}
if (!columns.some(col => col.name === 'creator_id')) {
  db.exec("ALTER TABLE recipes ADD COLUMN creator_id TEXT DEFAULT NULL");
}
if (!columns.some(col => col.name === 'creator_name')) {
  db.exec("ALTER TABLE recipes ADD COLUMN creator_name TEXT NOT NULL DEFAULT ''");
}

db.exec(`
  CREATE TABLE IF NOT EXISTS family_profiles (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES family_profiles(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS recipe_favorites (
    profile_id TEXT NOT NULL REFERENCES family_profiles(id) ON DELETE CASCADE,
    recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (profile_id, recipe_id)
  );
  CREATE TABLE IF NOT EXISTS recipe_images (
    recipe_id TEXT PRIMARY KEY REFERENCES recipes(id) ON DELETE CASCADE,
    mime_type TEXT NOT NULL,
    image_data BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const profileColumns = db.prepare('PRAGMA table_info(family_profiles)').all();
if (!profileColumns.some(column => column.name === 'preferences_json')) {
  db.exec("ALTER TABLE family_profiles ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}'");
}

const loginFailures = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

const bootstrapAdminPassword = String(process.env.KOCHBUCH_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '');
const authSessionTtlHours = Math.max(1, Number(process.env.AUTH_SESSION_TTL_HOURS) || 24);
const authRememberTtlDays = Math.max(1, Number(process.env.AUTH_REMEMBER_TTL_DAYS) || 30);
const profileById = db.prepare('SELECT id, username, role FROM family_profiles WHERE id = ?');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return {
    salt,
    hash: crypto.scryptSync(password, salt, 64).toString('hex')
  };
}

function verifyPassword(password, profile) {
  const expected = Buffer.from(profile.password_hash, 'hex');
  const actual = crypto.scryptSync(password, profile.password_salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function publicProfile(profile) {
  return { id: profile.id, name: profile.username, role: profile.role };
}

function normalizeProfileName(value) {
  return clampString(value, 80).trim().replace(/\s+/g, ' ');
}

if (bootstrapAdminPassword && !db.prepare("SELECT 1 FROM family_profiles WHERE role = 'admin'").get()) {
  const credentials = hashPassword(bootstrapAdminPassword);
  db.prepare(`
    INSERT INTO family_profiles (id, username, username_key, role, password_salt, password_hash)
    VALUES (@id, 'Admin', 'admin', 'admin', @salt, @hash)
  `).run({ id: crypto.randomUUID(), ...credentials });
}

const favoriteMigrationId = 'family-profiles-personal-favorites-v1';
if (db.prepare('SELECT 1 FROM family_profiles WHERE role = ?').get('admin')
    && !db.prepare('SELECT 1 FROM app_migrations WHERE id = ?').get(favoriteMigrationId)) {
  const admin = db.prepare("SELECT id FROM family_profiles WHERE role = 'admin' ORDER BY created_at LIMIT 1").get();
  db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO recipe_favorites (profile_id, recipe_id)
      SELECT ?, id FROM recipes WHERE favorite = 1
    `).run(admin.id);
    db.prepare('UPDATE recipes SET favorite = 0 WHERE favorite <> 0').run();
    db.prepare('INSERT INTO app_migrations (id) VALUES (?)').run(favoriteMigrationId);
  })();
}

function timingSafeTextEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function cleanupExpiredSessions() {
  db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(Date.now());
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
  const session = db.prepare('SELECT profile_id, expires_at FROM auth_sessions WHERE token_hash = ?')
    .get(hashSessionToken(token));
  if (!session || session.expires_at <= Date.now() || !profileById.get(session.profile_id)) {
    db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashSessionToken(token));
    return null;
  }
  return { ...publicProfile(profileById.get(session.profile_id)), expiresAt: session.expires_at };
}

function requireAuth(req, res, next) {
  if (!db.prepare('SELECT 1 FROM family_profiles LIMIT 1').get()) {
    return res.status(503).json({ error: 'Login ist noch nicht eingerichtet. Setze KOCHBUCH_ADMIN_PASSWORD.' });
  }

  const token = parseBearerToken(req);
  const profile = isTokenValid(token);
  if (!profile) {
    return res.status(401).json({ error: 'Nicht autorisiert. Bitte einloggen.' });
  }

  req.profile = profile;
  req.sessionToken = token;
  next();
}

function requireAdmin(req, res, next) {
  if (req.profile?.role !== 'admin') {
    return res.status(403).json({ error: 'Nur ein Adminprofil darf Familienprofile verwalten.' });
  }
  next();
}

function validatePayload(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Ungueltige Nutzdaten' };
  }
  const ingredients = Array.isArray(input.ingredients) ? input.ingredients : [];
  if (input.videoUrl !== undefined && (typeof input.videoUrl !== 'string' || input.videoUrl.length > 2000 ||
      (input.videoUrl.trim() && !normalizeSourceUrl(input.videoUrl)))) {
    return { ok: false, error: 'Bitte einen gültigen Video-Link mit http:// oder https:// eingeben (max. 2000 Zeichen).' };
  }
  const steps = Array.isArray(input.steps) ? input.steps : [];
  if (ingredients.length > 500) {
    return { ok: false, error: 'Zu viele Zutaten (max. 500)' };
  }
  if (steps.length > 300) {
    return { ok: false, error: 'Zu viele Schritte (max. 300)' };
  }
  if (Array.isArray(input.sections) && input.sections.length > 100) {
    return { ok: false, error: 'Zu viele Abschnitte (max. 100)' };
  }
  if (Array.isArray(input.bakingTimes) && input.bakingTimes.length > 50) {
    return { ok: false, error: 'Zu viele Backzeiten (max. 50)' };
  }
  if (Array.isArray(input.tips) && input.tips.length > 100) {
    return { ok: false, error: 'Zu viele Tipps (max. 100)' };
  }
  if (input.instructionOrder !== undefined &&
      (!Array.isArray(input.instructionOrder) || input.instructionOrder.length > 500)) {
    return { ok: false, error: 'instructionOrder muss ein Array mit maximal 500 Einträgen sein' };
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
      favorite, source_url, video_url, source_imported_at, folder_id, ingredients_json, steps_json,
      sections_json, baking_times_json, tips_json, instruction_order_json, completion_confirmed, nutrition_json, creator_id, creator_name, created_at, updated_at
    ) VALUES (
      @id, @name, @category, @portions, @prepTime, @cookingTime, @difficulty, @tags,
      @favorite, @source_url, @video_url, @source_imported_at, @folder_id, @ingredients, @steps, @sections, @bakingTimes, @tips, @instructionOrder, @completionConfirmed, @nutrition, @creator_id, @creator_name, @created_at, @updated_at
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
    favorite: 0,
    source_url: recipe.sourceUrl,
    video_url: recipe.videoUrl,
    source_imported_at: recipe.sourceImportedAt,
    folder_id: recipe.folderId,
    ingredients: JSON.stringify(recipe.ingredients),
    steps: JSON.stringify(recipe.steps),
    sections: JSON.stringify(recipe.sections || []),
    bakingTimes: JSON.stringify(recipe.bakingTimes || []),
    tips: JSON.stringify(recipe.tips || []),
    instructionOrder: JSON.stringify(recipe.instructionOrder || []),
    completionConfirmed: recipe.completionConfirmed === true ? 1 : 0,
    nutrition: JSON.stringify(recipe.nutrition || {}),
    creator_id: recipe.creatorId || null,
    creator_name: recipe.creatorName || '',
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

const recipeNutritionFields = ['kcal', 'protein', 'carbs', 'sugar', 'fat', 'saturatedFat', 'fiber', 'salt'];
function normalizeRecipeNutrition(input) {
  const sourceValues = input?.values && typeof input.values === 'object' ? input.values : input;
  if (!sourceValues || typeof sourceValues !== 'object') return null;
  const values = Object.fromEntries(recipeNutritionFields
    .filter(field => Number.isFinite(sourceValues[field]) && sourceValues[field] >= 0)
    .map(field => [field, sourceValues[field]]));
  if (!Object.keys(values).length) return null;
  return {
    values,
    source: clampString(input?.source || 'unknown', 40),
    basis: clampString(input?.basis || 'unknown', 40),
    confidence: clampString(input?.confidence || 'unknown', 40)
  };
}

function serializeRecipe(row) {
  const parseArray = (value) => {
    try {
      const parsed = JSON.parse(value || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    portions: row.portions,
    prepTime: row.prepTime,
    cookingTime: row.cookingTime,
    difficulty: row.difficulty,
    tags: row.tags,
    favorite: false,
    completionConfirmed: row.completion_confirmed === 1,
    imageUrl: row.image_updated_at ? `/api/recipes/${encodeURIComponent(row.id)}/image?v=${encodeURIComponent(row.image_updated_at)}` : '',
    sourceUrl: row.source_url || '',
    videoUrl: row.video_url || '',
    sourceImportedAt: row.source_imported_at || '',
    folderId: row.folder_id,
    ingredients: parseArray(row.ingredients_json),
    ...instructionModel.toRecipe(instructionModel.getItems({
      steps: parseArray(row.steps_json),
      sections: parseArray(row.sections_json),
      tips: parseArray(row.tips_json),
      instructionOrder: parseArray(row.instruction_order_json)
    })),
    bakingTimes: parseArray(row.baking_times_json),
    nutrition: normalizeRecipeNutrition(JSON.parse(row.nutrition_json || '{}')),
    creatorId: row.creator_id || '',
    creatorName: row.creator_name || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function normalizeRecipe(input) {
  const ingredients = Array.isArray(input.ingredients) ? input.ingredients : [];
  const steps = Array.isArray(input.steps) ? input.steps : [];
  const sections = (Array.isArray(input.sections) ? input.sections : [])
    .map(section => ({
      title: clampString(section?.title || '', 120).trim(),
      stepIndex: Math.max(0, Math.min(steps.length, Math.floor(Number(section?.stepIndex) || 0)))
    }))
    .filter(section => Array.isArray(input.instructionOrder) || section.title);
  const bakingTimes = (Array.isArray(input.bakingTimes) ? input.bakingTimes : [])
    .map(time => ({
      label: clampString(time?.label || 'Zeit', 100).trim(),
      duration: clampString(time?.duration || '', 100).trim(),
      temperature: clampString(time?.temperature || '', 60).trim()
    }))
    .filter(time => time.duration || time.temperature);
  const tips = (Array.isArray(input.tips) ? input.tips : [])
    .map(tip => clampString(tip, 1000).trim())
    .filter(tip => Array.isArray(input.instructionOrder) || tip);
  return {
    id: String(input.id || ''),
    name: clampString(input.name || 'Neues Rezept', 256),
    category: clampString(input.category || '', 100),
    portions: Math.max(1, Math.min(999, Number(input.portions) || 4)),
    prepTime: clampString(input.prepTime || '', 100),
    cookingTime: clampString(input.cookingTime || '', 100),
    difficulty: clampString(input.difficulty || 'mittel', 20),
    tags: clampString(input.tags || '', 300),
    favorite: false,
    completionConfirmed: input.completionConfirmed === true,
    sourceUrl: normalizeSourceUrl(input.sourceUrl),
    videoUrl: (input.videoUrl || '').trim(),
    sourceImportedAt: clampString(input.sourceImportedAt || '', 40),
    folderId: input.folderId ? clampString(input.folderId, 80) : null,
    ingredients: ingredients.map(normalizeIngredient),
    ...instructionModel.toRecipe(instructionModel.getItems({
      steps: steps.map(step => clampString(step, 2000)),
      sections,
      tips,
      instructionOrder: input.instructionOrder
    })),
    bakingTimes,
    nutrition: normalizeRecipeNutrition(input.nutrition),
    creatorId: clampString(input.creatorId || '', 80),
    creatorName: clampString(input.creatorName || '', 80)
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
    fat: Number(input?.fat) || 0,
    unit: input?.unit === 'ml' ? 'ml' : previous?.unit === 'ml' ? 'ml' : 'g'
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
  const profile = isTokenValid(token);
  res.json({
    authConfigured: !!db.prepare('SELECT 1 FROM family_profiles LIMIT 1').get(),
    authenticated: !!profile,
    user: profile ? { id: profile.id, name: profile.name, role: profile.role } : null
  });
});

app.get('/api/auth/profiles', (req, res) => {
  const profiles = db.prepare('SELECT id, username, role FROM family_profiles ORDER BY username COLLATE NOCASE').all();
  res.json(profiles.map(publicProfile));
});

app.post('/api/auth/login', (req, res) => {
  if (!db.prepare('SELECT 1 FROM family_profiles LIMIT 1').get()) {
    return res.status(503).json({ error: 'Login ist noch nicht eingerichtet. Setze KOCHBUCH_ADMIN_PASSWORD.' });
  }

  const password = String(req.body?.password || '');
  const profileId = String(req.body?.profileId || '');
  const profile = profileId
    ? db.prepare('SELECT * FROM family_profiles WHERE id = ?').get(profileId)
    : db.prepare("SELECT * FROM family_profiles WHERE role = 'admin' ORDER BY created_at LIMIT 1").get();
  if (!password || password.length > 256 || !profile) {
    return res.status(400).json({ error: 'Passwort ist erforderlich.' });
  }

  const now = Date.now();
  let attempts = loginFailures.get(req.ip);
  if (!attempts || attempts.until <= now) attempts = { count: 0, until: now + LOGIN_WINDOW_MS };
  if (attempts.count >= LOGIN_MAX_FAILURES) {
    return res.status(429).json({ error: 'Zu viele Fehlversuche. Bitte in 15 Minuten erneut probieren.' });
  }

  if (!verifyPassword(password, profile)) {
    attempts.count += 1;
    loginFailures.set(req.ip, attempts);
    return res.status(401).json({ error: 'Falsches Passwort.' });
  }

  loginFailures.delete(req.ip);
  const token = crypto.randomBytes(32).toString('hex');
  const rememberMe = req.body?.rememberMe === true;
  const sessionLifetimeMs = rememberMe
    ? authRememberTtlDays * 24 * 60 * 60 * 1000
    : authSessionTtlHours * 60 * 60 * 1000;
  const expiresAt = Date.now() + sessionLifetimeMs;
  db.prepare(`
    INSERT INTO auth_sessions (token_hash, profile_id, expires_at)
    VALUES (?, ?, ?)
  `).run(hashSessionToken(token), profile.id, expiresAt);

  res.json({
    token,
    expiresAt: new Date(expiresAt).toISOString(),
    user: publicProfile(profile)
  });
});

app.post('/api/auth/profiles', requireAuth, requireAdmin, (req, res) => {
  const username = normalizeProfileName(req.body?.name);
  const usernameKey = username.toLocaleLowerCase('de');
  const password = String(req.body?.password || '');
  if (username.length < 1 || username.length > 80) {
    return res.status(400).json({ error: 'Bitte einen Profilnamen mit maximal 80 Zeichen eingeben.' });
  }
  if (password.length < 8 || password.length > 256) {
    return res.status(400).json({ error: 'Das Passwort muss zwischen 8 und 256 Zeichen lang sein.' });
  }
  const credentials = hashPassword(password);
  const profile = { id: crypto.randomUUID(), username, role: 'member' };
  try {
    db.prepare(`
      INSERT INTO family_profiles (id, username, username_key, role, password_salt, password_hash)
      VALUES (@id, @username, @usernameKey, @role, @salt, @hash)
    `).run({ ...profile, usernameKey, ...credentials });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'Dieser Profilname ist bereits vergeben.' });
    }
    throw error;
  }
  res.status(201).json(publicProfile(profile));
});

app.put('/api/auth/profiles/:id/password', requireAuth, requireAdmin, (req, res) => {
  const profile = db.prepare('SELECT id FROM family_profiles WHERE id = ?').get(req.params.id);
  const password = String(req.body?.password || '');
  if (!profile) return res.status(404).json({ error: 'Profil nicht gefunden.' });
  if (password.length < 8 || password.length > 256) {
    return res.status(400).json({ error: 'Das Passwort muss zwischen 8 und 256 Zeichen lang sein.' });
  }
  const credentials = hashPassword(password);
  db.prepare('UPDATE family_profiles SET password_salt = ?, password_hash = ? WHERE id = ?')
    .run(credentials.salt, credentials.hash, profile.id);
  db.prepare('DELETE FROM auth_sessions WHERE profile_id = ? AND token_hash <> ?')
    .run(profile.id, hashSessionToken(req.sessionToken));
  res.json({ ok: true });
});

app.delete('/api/auth/profiles/:id', requireAuth, requireAdmin, (req, res) => {
  if (req.params.id === req.profile.id) {
    return res.status(400).json({ error: 'Das aktuell angemeldete Adminprofil kann nicht gelöscht werden.' });
  }
  const target = db.prepare('SELECT id, role FROM family_profiles WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Profil nicht gefunden.' });
  if (target.role === 'admin') {
    return res.status(400).json({ error: 'Ein Adminprofil kann nur nach Anlegen eines anderen Admins gelöscht werden.' });
  }
  db.prepare('DELETE FROM family_profiles WHERE id = ?').run(target.id);
  res.json({ ok: true });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashSessionToken(req.sessionToken));
  res.json({ ok: true });
});

const profilePreferenceDefaults = {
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
};
const profilePreferenceOptions = {
  recipeImageView: new Set(['background', 'banner', 'beside']),
  recipeLayout: new Set(['tiles', 'list', 'table']),
  recipeSort: new Set(['name', 'time', 'kcal']),
  defaultFilter: new Set(['all', 'favorites', 'leicht', 'mittel', 'schwer', 'unfinished']),
  startView: new Set(['recipes', 'nutrients', 'last-recipe']),
  theme: new Set(['system', 'light', 'dark']),
  navBackground: new Set(['none', 'warm', 'checks', 'linen', 'herbs']),
  nutritionBasis: new Set(['per-serving', 'per-100g', 'per-100ml']),
  cookingFontSize: new Set(['small', 'normal', 'large']),
  unitConversionPrompts: new Set(['ask', 'silent']),
  editorSections: new Set([true, false]),
  editorBakingTimes: new Set([true, false]),
  editorTips: new Set([true, false])
};

function normalizeProfilePreferences(input) {
  return Object.fromEntries(Object.entries(profilePreferenceDefaults).map(([key, fallback]) => [
    key,
    profilePreferenceOptions[key].has(input?.[key]) ? input[key] : fallback
  ]));
}

function readProfilePreferences(profileId) {
  const row = db.prepare('SELECT preferences_json FROM family_profiles WHERE id = ?').get(profileId);
  let preferences = {};
  try {
    preferences = JSON.parse(row?.preferences_json || '{}');
  } catch {
    preferences = {};
  }
  return normalizeProfilePreferences(preferences);
}

app.get('/api/me/preferences', requireAuth, (req, res) => {
  res.json(readProfilePreferences(req.profile.id));
});

app.put('/api/me/preferences', requireAuth, (req, res) => {
  const input = req.body && typeof req.body === 'object' ? req.body : {};
  for (const [key, options] of Object.entries(profilePreferenceOptions)) {
    if (Object.hasOwn(input, key) && !options.has(input[key])) {
      return res.status(400).json({ error: `Ungültige Einstellung: ${key}.` });
    }
  }
  const preferences = normalizeProfilePreferences({
    ...readProfilePreferences(req.profile.id),
    ...input
  });
  db.prepare('UPDATE family_profiles SET preferences_json = ? WHERE id = ?')
    .run(JSON.stringify(preferences), req.profile.id);
  res.json(preferences);
});

app.get('/api/me/favorites', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT recipe_id FROM recipe_favorites WHERE profile_id = ? ORDER BY created_at DESC')
    .all(req.profile.id);
  res.json(rows.map(row => row.recipe_id));
});

app.put('/api/me/favorites/:recipeId', requireAuth, (req, res) => {
  if (!db.prepare('SELECT 1 FROM recipes WHERE id = ?').get(req.params.recipeId)) {
    return res.status(404).json({ error: 'Rezept nicht gefunden.' });
  }
  db.prepare('INSERT OR IGNORE INTO recipe_favorites (profile_id, recipe_id) VALUES (?, ?)')
    .run(req.profile.id, req.params.recipeId);
  res.json({ favorite: true });
});

app.delete('/api/me/favorites/:recipeId', requireAuth, (req, res) => {
  db.prepare('DELETE FROM recipe_favorites WHERE profile_id = ? AND recipe_id = ?')
    .run(req.profile.id, req.params.recipeId);
  res.json({ favorite: false });
});

app.get('/api/recipes/:id/image', (req, res) => {
  const image = db.prepare('SELECT mime_type, image_data, updated_at FROM recipe_images WHERE recipe_id = ?')
    .get(req.params.id);
  if (!image) return res.status(404).end();
  res.set('Content-Type', image.mime_type);
  res.set('Cache-Control', 'public, max-age=3600');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(image.image_data);
});

app.put('/api/recipes/:id/image', requireAuth, (req, res) => {
  if (!db.prepare('SELECT 1 FROM recipes WHERE id = ?').get(req.params.id)) {
    return res.status(404).json({ error: 'Rezept nicht gefunden.' });
  }
  const mimeType = String(req.body?.mimeType || '');
  const data = String(req.body?.data || '');
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return res.status(400).json({ error: 'Bitte ein JPG-, PNG- oder WebP-Bild auswählen.' });
  }
  const imageData = Buffer.from(data, 'base64');
  if (imageData.length < 16 || imageData.length > 1024 * 1024) {
    return res.status(413).json({ error: 'Das Bild darf nach der Verkleinerung maximal 1 MB groß sein.' });
  }
  const signatures = {
    'image/jpeg': imageData[0] === 0xff && imageData[1] === 0xd8 && imageData[2] === 0xff,
    'image/png': imageData.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/webp': imageData.toString('ascii', 0, 4) === 'RIFF' && imageData.toString('ascii', 8, 12) === 'WEBP'
  };
  if (!signatures[mimeType]) return res.status(400).json({ error: 'Der Dateityp passt nicht zum Bildinhalt.' });
  const updatedAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO recipe_images (recipe_id, mime_type, image_data, updated_at)
    VALUES (@recipeId, @mimeType, @imageData, @updatedAt)
    ON CONFLICT(recipe_id) DO UPDATE SET
      mime_type = excluded.mime_type, image_data = excluded.image_data, updated_at = excluded.updated_at
  `).run({ recipeId: req.params.id, mimeType, imageData, updatedAt });
  res.json({ imageUrl: `/api/recipes/${encodeURIComponent(req.params.id)}/image?v=${encodeURIComponent(updatedAt)}` });
});

app.delete('/api/recipes/:id/image', requireAuth, (req, res) => {
  db.prepare('DELETE FROM recipe_images WHERE recipe_id = ?').run(req.params.id);
  db.prepare('UPDATE recipes SET completion_confirmed = 0 WHERE id = ?').run(req.params.id);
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
  const rows = db.prepare(`
    SELECT recipes.*, recipe_images.updated_at AS image_updated_at
    FROM recipes
    LEFT JOIN recipe_images ON recipe_images.recipe_id = recipes.id
    ORDER BY recipes.updated_at DESC
  `).all();
  res.json(rows.map(serializeRecipe));
});

app.post('/api/recipes', requireAuth, (req, res) => {
  const validation = validatePayload(req.body);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }
  const recipe = normalizeRecipe(req.body);
  recipe.id = recipe.id || crypto.randomUUID();
  recipe.creatorId = req.profile.id;
  recipe.creatorName = req.profile.name;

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

  const previous = serializeRecipe(existing);
  const input = { ...previous, ...req.body, id };
  if (!Object.hasOwn(req.body, 'instructionOrder') &&
      ['steps', 'sections', 'tips'].some(key => Object.hasOwn(req.body, key) &&
        JSON.stringify(req.body[key]) !== JSON.stringify(previous[key]))) {
    delete input.instructionOrder;
  }
  const recipe = normalizeRecipe(input);
  recipe.creatorId = existing.creator_id || '';
  recipe.creatorName = existing.creator_name || '';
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
      video_url = @video_url,
      source_imported_at = @source_imported_at,
      folder_id = @folder_id,
      ingredients_json = @ingredients,
      nutrition_json = @nutrition,
      steps_json = @steps,
      sections_json = @sections,
      baking_times_json = @bakingTimes,
      tips_json = @tips,
      instruction_order_json = @instructionOrder,
      completion_confirmed = @completionConfirmed,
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
    favorite: 0,
    source_url: recipe.sourceUrl,
    video_url: recipe.videoUrl,
    source_imported_at: recipe.sourceImportedAt,
    folder_id: recipe.folderId,
    ingredients: JSON.stringify(recipe.ingredients),
    nutrition: JSON.stringify(recipe.nutrition || {}),
    steps: JSON.stringify(recipe.steps),
    sections: JSON.stringify(recipe.sections || []),
    bakingTimes: JSON.stringify(recipe.bakingTimes || []),
    tips: JSON.stringify(recipe.tips || []),
    instructionOrder: JSON.stringify(recipe.instructionOrder || []),
    completionConfirmed: recipe.completionConfirmed === true ? 1 : 0,
    updated_at: now
  });

  res.json({ ...recipe, updatedAt: now });
});

app.put('/api/recipes/:id/creator', requireAuth, requireAdmin, (req, res) => {
  const recipe = db.prepare('SELECT id FROM recipes WHERE id = ?').get(req.params.id);
  if (!recipe) {
    return res.status(404).json({ error: 'Rezept nicht gefunden.' });
  }

  const profileId = String(req.body?.profileId || '').trim();
  const profile = profileId
    ? db.prepare('SELECT id, username FROM family_profiles WHERE id = ?').get(profileId)
    : null;
  if (profileId && !profile) {
    return res.status(404).json({ error: 'Profil nicht gefunden.' });
  }

  const updatedAt = new Date().toISOString();
  db.prepare(`
    UPDATE recipes
    SET creator_id = @creatorId, creator_name = @creatorName, updated_at = @updatedAt
    WHERE id = @recipeId
  `).run({
    recipeId: recipe.id,
    creatorId: profile?.id || null,
    creatorName: profile?.username || '',
    updatedAt
  });

  const saved = db.prepare(`
    SELECT recipes.*, recipe_images.updated_at AS image_updated_at
    FROM recipes
    LEFT JOIN recipe_images ON recipe_images.recipe_id = recipes.id
    WHERE recipes.id = ?
  `).get(recipe.id);
  res.json(serializeRecipe(saved));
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

app.post('/api/recipes/reset', requireAuth, requireAdmin, (req, res) => {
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

app.post('/api/nutrients/reset', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM nutrient_entries').run();
  res.json({ ok: true });
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API-Endpunkt nicht gefunden.' });
});

app.get('*', (req, res) => {
  res.sendFile(join(rootDir, 'index.html'), frontendFileOptions);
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
    const authConfigured = !!db.prepare('SELECT 1 FROM family_profiles LIMIT 1').get();
    console.log(`Auth: ${authConfigured ? 'konfiguriert' : 'NICHT konfiguriert'}`);
    if (!authConfigured) {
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
        closeDatabase();
      } catch (closeError) {
        console.error('[shutdown] SQLite konnte nicht sauber geschlossen werden:', closeError);
        process.exitCode = 1;
      }
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

export { app, closeDatabase, parseIngredientText, parseRecipePage };
