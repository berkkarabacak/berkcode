import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './paths.js';
import { db } from './db.js';

export const DEFAULTS = {
  api_key: '',
  github_token: '',
  openrouter_key: '',
  api_key_source: '',
  key_file_hash: '',
  default_model: 'claude-sonnet-5-5',
  default_turn_limit: 50,
  default_budget_usd: 5,
  default_max_minutes: 60,
  monthly_cap_usd: 100,
  openrouter_monthly_cap_usd: 20,
  openrouter_default_budget_usd: 5,
  // A stuck agent stops by itself (src/stuck.js): after this many minutes without any sign of work, or when it does
  // the same thing this many times in a row with the same result. 0 turns that check off.
  stuck_minutes: 30,
  loop_repeats: 25,
  port: 4280,
  start_with_windows: false,
  catch_up_missed: true,
  switch_accounts_on_limit: false,
  backup_size_limit_mb: 500,
  budget_paused_month: '',
  heartbeat: '',
  // Set when a damaged database was replaced by its backup at startup (JSON); cleared when the owner presses OK.
  db_recovered: '',
  // The icon next to the clock (scripts/tray.ps1) while the app runs.
  tray_icon: true,
  // The owner was asked once whether the app should start with Windows.
  autostart_prompted: false,
  // The settings file of a shared copy (copy-settings.json) that was applied, so it is applied only once.
  copy_settings_hash: '',
  // Web version: the shared sign-in password, as a scrypt hash (src/auth.js).
  access_password_hash: '',
};

/** Allowed ranges for numeric settings; out-of-range or non-numeric values fall back to the default. */
const NUMERIC = {
  // The limits per run: 0 means no limit.
  default_turn_limit: [0, 500],
  default_budget_usd: [0, 1000],
  default_max_minutes: [0, 24 * 60],
  monthly_cap_usd: [1, 100000],
  openrouter_monthly_cap_usd: [1, 100000],
  openrouter_default_budget_usd: [0, 1000],
  // The checks for a stuck agent: 0 turns one off.
  stuck_minutes: [0, 24 * 60],
  loop_repeats: [0, 1000],
  port: [1024, 65535],
  backup_size_limit_mb: [10, 100000],
};
const BOOLEAN = new Set(['start_with_windows', 'catch_up_missed', 'switch_accounts_on_limit', 'tray_icon', 'autostart_prompted']);
const PRIVATE = new Set(['api_key', 'github_token', 'openrouter_key', 'heartbeat', 'key_file_hash', 'copy_settings_hash', 'access_password_hash']);

// Kept apart from SQLite so it stays out of the app's daily database backups too.
const keyFiles = new Map([
  ['github_token', path.join(DATA_DIR, 'github-token.key')],
  ['openrouter_key', path.join(DATA_DIR, 'openrouter.key')],
]);
const keys = new Map([...keyFiles].map(([key, file]) => [key, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '']));

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

function normalize(key, value) {
  if (key in NUMERIC) {
    const n = Number(value);
    const [min, max] = NUMERIC[key];
    if (!Number.isFinite(n)) return DEFAULTS[key];
    return Math.min(max, Math.max(min, n));
  }
  if (BOOLEAN.has(key)) return value === true || value === 'true';
  return value == null ? '' : String(value);
}

export function getSetting(key) {
  if (keyFiles.has(key)) return keys.get(key);
  const row = getStmt.get(key);
  if (!row) return DEFAULTS[key];
  return normalize(key, row.value);
}

export function setSetting(key, value) {
  if (!(key in DEFAULTS)) throw new Error(`Unknown setting: ${key}`);
  const file = keyFiles.get(key);
  if (file) {
    const token = normalize(key, value);
    if (token) {
      const partial = file + '.partial';
      try {
        fs.writeFileSync(partial, token, { mode: 0o600 });
        fs.renameSync(partial, file);
      } finally {
        fs.rmSync(partial, { force: true });
      }
    } else {
      fs.rmSync(file, { force: true });
    }
    keys.set(key, token);
    return;
  }
  setStmt.run(key, String(normalize(key, value)));
}

export function getAllSettings() {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) out[key] = getSetting(key);
  return out;
}

export function maskKey(key) {
  if (!key) return '';
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

/** Settings safe to send to the browser: the API key is never included. */
export function publicSettings() {
  const all = getAllSettings();
  const out = {};
  for (const [key, value] of Object.entries(all)) if (!PRIVATE.has(key)) out[key] = value;
  return { ...out, has_api_key: Boolean(all.api_key), api_key_masked: maskKey(all.api_key),
    github_token_masked: all.github_token ? '••••••••' : '',
    openrouter_key_masked: all.openrouter_key ? '••••••••' : '',
  };
}
