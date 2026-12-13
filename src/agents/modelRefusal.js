import { DatabaseSync } from 'node:sqlite';
import { db, DB_PATH } from '../db.js';

export function recentlyRefused(key) {
  return Number(db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value) > Date.now();
}

// The deploy check keeps its main connection query-only. Its only allowed write
// is the same account-specific refusal marker used by ordinary sessions.
export function rememberRefusal(key, checkOnly) {
  const writer = checkOnly ? new DatabaseSync(DB_PATH) : db;
  try {
    if (checkOnly) writer.exec('PRAGMA busy_timeout = 5000');
    writer.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run(key, String(Date.now() + 86_400_000));
  } finally {
    if (checkOnly) writer.close();
  }
}
