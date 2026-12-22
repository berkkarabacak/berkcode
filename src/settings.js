import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './paths.js';
import { db, transaction } from './db.js';
import { SETTINGS_RANGES } from '../public/js/settingsRanges.js';
import { DEFAULT_TASK_LEVELS, parseTaskLevels } from '../public/js/taskLevels.js';
import { DEFAULT_STAND_IN_ORDER, parseStandInOrder } from '../public/js/availability.js';

export const DEFAULTS = {
  picture_jobs: false,
  picture_api: true,
  picture_api_model: 'gpt-image-2.6-sunburst',
  picture_api_quality: 'medium',
  picture_api_parallel: 4,
  picture_api_daily_usd: 5,
  picture_flow: false,
  picture_flow_rights: false,
  picture_flow_daily: 100,
  picture_flow_gap: 45,
  picture_flow_model: 'Nano Banana 3',
  picture_reserve: 25,
  picture_daily: 100,
  picture_batch: 4,
  picture_parallel: 1,
  picture_days: 7,
  api_key: '',
  github_token: '',
  openrouter_key: '',
  openai_key: '',
  api_key_source: '',
  key_file_hash: '',
  default_model: 'claude-sonnet-5-5',
  claude_default_choice: 'newest-sonnet',
  task_levels: JSON.stringify(DEFAULT_TASK_LEVELS),
  default_turn_limit: 50,
  default_budget_usd: 5,
  default_max_minutes: 60,
  monthly_cap_usd: 100,
  openrouter_monthly_cap_usd: 20,
  openrouter_default_budget_usd: 5,
  openai_monthly_cap_usd: 50,
  openai_default_budget_usd: 5,
  voice_minutes_per_day: 30,
  // A stuck agent stops by itself (src/stuck.js): after this many minutes without any sign of work, or when it does
  // the same thing this many times in a row with the same result. 0 turns that check off.
  stuck_minutes: 30,
  loop_repeats: 25,
  port: 4280,
  start_with_windows: false,
  catch_up_missed: true,
  switch_accounts_on_limit: false,
  // feat/agent-stand-in: when an agent runs out of usage or credit, another agent takes its new work (src/availability.js).
  // Tests that check the behaviour without stand-ins start the app with RUNNER_AUTO_STAND_IN=off.
  auto_stand_in: process.env.RUNNER_AUTO_STAND_IN !== 'off',
  stand_in_order: JSON.stringify(DEFAULT_STAND_IN_ORDER),
  // feat/idle-projects: "keep going" (src/keepGoing.js): at most this many automatic sessions per project and day, this
  // many minutes between sessions, off after this many failed sessions in a row, at most this many at once, and paid
  // agents (Claude, OpenRouter) only when allowed.
  keep_going_sessions_per_day: 8,
  keep_going_gap_minutes: 2,
  keep_going_max_failures: 2,
  keep_going_max_parallel: 3,
  keep_going_paid: false,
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
  // Web version: kept for moving an older shared password to the main owner and for going back (src/auth.js).
  access_password_hash: '',
  // The view-only guest login of the web version (investor demos): a scrypt hash, '' when it is off.
  guest_password_hash: '',
  signup_mode: 'invite',
  web_address: '',
  // Sign-in and accounts, part 4 (Settings → Sign-in and email, src/signinSettings.js): GitHub and Google sign-in and the
  // mail server. Each stays off until its keys are saved and the owner turns it on. The secrets are in key files.
  github_client_id: '',
  github_client_secret: '',
  github_signin: false,
  google_client_id: '',
  google_client_secret: '',
  google_signin: false,
  smtp_host: 'smtp.gmail.com',
  smtp_port: '587',
  smtp_user: '',
  smtp_password: '',
  smtp_from: '',
  mail_on: false,
  mail_last_attempt: '',
};

const BOOLEAN = new Set(['picture_jobs', 'picture_flow', 'picture_flow_rights', 'picture_api', 'start_with_windows', 'catch_up_missed', 'switch_accounts_on_limit', 'tray_icon', 'autostart_prompted', 'auto_stand_in', 'keep_going_paid', 'github_signin', 'google_signin', 'mail_on']);
// Sign-in and email settings are sent only to an owner, by their own route (GET /api/settings/sign-in): not to a Member or
// a guest with the other settings.
export const SIGN_IN_SETTINGS = ['github_client_id', 'github_client_secret', 'github_signin', 'google_client_id', 'google_client_secret', 'google_signin',
  'smtp_host', 'smtp_port', 'smtp_user', 'smtp_password', 'smtp_from', 'mail_on', 'mail_last_attempt'];
const PRIVATE = new Set(['api_key', 'github_token', 'openrouter_key', 'openai_key', 'heartbeat', 'key_file_hash', 'copy_settings_hash', 'access_password_hash', 'guest_password_hash',
  ...SIGN_IN_SETTINGS]);

// Kept apart from SQLite so it stays out of the app's daily database backups too.
const keyFiles = new Map([
  ['github_token', path.join(DATA_DIR, 'github-token.key')],
  ['openrouter_key', path.join(DATA_DIR, 'openrouter.key')],
  ['openai_key', path.join(DATA_DIR, 'openai.key')],
  ['github_client_secret', path.join(DATA_DIR, 'github-client-secret.key')],
  ['google_client_secret', path.join(DATA_DIR, 'google-client-secret.key')],
  ['smtp_password', path.join(DATA_DIR, 'smtp-password.key')],
]);
const keys = new Map([...keyFiles].map(([key, file]) => [key, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '']));

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

function normalize(key, value) {
  if (Object.hasOwn(SETTINGS_RANGES, key)) {
    const n = Number(value);
    const [min, max] = SETTINGS_RANGES[key];
    if (!Number.isFinite(n)) return DEFAULTS[key];
    return Math.min(max, Math.max(min, key.startsWith('picture_') && key !== 'picture_api_daily_usd' ? Math.floor(n) : n));
  }
  if (key === 'picture_api_model') return ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'].includes(value) ? value : DEFAULTS[key];
  if (key === 'picture_api_quality') return ['low', 'medium', 'high'].includes(value) ? value : DEFAULTS[key];
  if (key === 'picture_flow_model') return String(value ?? '').trim().slice(0, 100) || DEFAULTS[key];
  if (BOOLEAN.has(key)) return value === true || value === 'true';
  if (key === 'stand_in_order') return JSON.stringify(parseStandInOrder(value));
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

export function legacyClaudeChoice(id) {
  return !id || id === DEFAULTS.default_model ? 'newest-sonnet' : id;
}

// Older versions read only default_model. Never put the automatic choice in that key.
export function saveClaudeChoice(choice, resolved) {
  const id = choice === 'newest-sonnet' ? resolved : choice;
  const concrete = id && id !== 'newest-sonnet' ? id : DEFAULTS.default_model;
  transaction(() => {
    setStmt.run('claude_default_choice', choice || 'newest-sonnet');
    setStmt.run('default_model', concrete);
    setStmt.run('claude_last_written_model', concrete);
  }, 'IMMEDIATE');
}

export function migrateSonnetDefault() {
  const saved = getStmt.get('default_model')?.value;
  const choice = getStmt.get('claude_default_choice')?.value;
  const last = getStmt.get('claude_last_written_model')?.value;
  if (!choice) return saveClaudeChoice(legacyClaudeChoice(saved), saved);
  // An older version only edits default_model. Without a recorded write we
  // cannot distinguish an old edit from a stale value, so the choice wins.
  if (last && saved && saved !== 'newest-sonnet' && saved !== last && saved !== choice) {
    return saveClaudeChoice(saved);
  }
  if (!last || !saved || saved === 'newest-sonnet' || saved !== last || (choice !== 'newest-sonnet' && saved !== choice)) {
    saveClaudeChoice(choice, saved);
  }
}

// Shared with the deploy CLI. Keep this out of editable/exported settings.
export function pauseNewWork(since = Date.now(), waitMinutes = 60) {
  if (since > Date.now() + 60_000) return;
  const minutes = Number.isSafeInteger(waitMinutes) ? Math.max(90, waitMinutes + 15) : 90;
  transaction(() => {
    setStmt.run('update_pause', String(Math.min(Date.now(), since)));
    setStmt.run('update_pause_minutes', String(minutes));
  }, 'IMMEDIATE');
}

export function resumeNewWork() {
  db.prepare("DELETE FROM settings WHERE key IN ('update_pause', 'update_pause_minutes')").run();
}

export function pausedSince(now = Date.now()) {
  const saved = Number(getStmt.get('update_pause')?.value);
  if (!Number.isFinite(saved) || saved > now + 60_000) return null;
  const since = Math.min(now, saved);
  const minutes = Number(getStmt.get('update_pause_minutes')?.value) || 90;
  return now < since + minutes * 60_000 ? since : null;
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
  return { ...out, task_levels: JSON.stringify(parseTaskLevels(all.task_levels)), has_api_key: Boolean(all.api_key), api_key_masked: maskKey(all.api_key),
    github_token_masked: all.github_token ? '••••••••' : '',
    openrouter_key_masked: all.openrouter_key ? '••••••••' : '',
    openai_key_masked: all.openai_key ? '••••••••' : '',
  };
}
