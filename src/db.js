import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT, DATA_DIR, BACKUP_DIR, DB_BACKUP_DIR, PROJECTS_DIR, isInside } from './paths.js';
import { SERVER_MODE } from './serverMode.js';

export { APP_ROOT, DATA_DIR, BACKUP_DIR, DB_BACKUP_DIR };

export const DB_PATH = path.join(DATA_DIR, 'app.db');

const isCorruption = (err) => [11, 26].includes(err?.errcode) || /malformed|not a database|corrupt/i.test(String(err?.message));

/**
 * Opens app.db. If it is damaged (for example because the app folder was copied while the app was writing),
 * the damaged files are kept aside and the newest daily backup is used instead, so the app still starts.
 */
function openDatabase() {
  let handle = null;
  try {
    handle = new DatabaseSync(DB_PATH);
    handle.exec('PRAGMA busy_timeout = 5000');
    const result = Object.values(handle.prepare('PRAGMA quick_check').get())[0];
    if (result !== 'ok') throw Object.assign(new Error(`the database check failed: ${result}`), { errcode: 11 });
    return { handle, recovered: null };
  } catch (err) {
    try {
      handle?.close();
    } catch {
      /* ignore */
    }
    if (!isCorruption(err)) throw err;
    const damaged = `${DB_PATH}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(DB_PATH + suffix)) fs.renameSync(DB_PATH + suffix, damaged + suffix);
    }
    const backups = fs.readdirSync(DB_BACKUP_DIR).filter((f) => /^app-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    const from = backups.at(-1) ?? null;
    if (from) fs.copyFileSync(path.join(DB_BACKUP_DIR, from), DB_PATH);
    console.error(`The database was damaged (${err.message}). It was kept as ${path.basename(damaged)}; ${from ? `the backup ${from} is used instead` : 'there was no backup, so a new database was started'}.`);
    const recovered = { at: new Date().toISOString(), from, reason: err.message, damaged: path.basename(damaged) };
    return { handle: new DatabaseSync(DB_PATH), recovered };
  }
}

const opened = openDatabase();
export const db = opened.handle;

const accountColumns = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL CHECK (agent IN ('codex', 'kimi', 'gemini', 'antigravity')),
  label TEXT NOT NULL COLLATE NOCASE,
  is_main INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  rest_until INTEGER,
  reset_known INTEGER NOT NULL DEFAULT 0,
  UNIQUE (agent, label)
`;

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS agent_accounts (${accountColumns});

CREATE TABLE IF NOT EXISTS picture_references (
  reference_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS picture_jobs (
  job_id TEXT PRIMARY KEY, client_job_id TEXT NOT NULL UNIQUE, body_hash TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('chatgpt','google')), aspect_ratio TEXT,
  status TEXT NOT NULL DEFAULT 'queued', stop_reason TEXT, available_again_at TEXT,
  created_at TEXT NOT NULL, queued_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, expires_at TEXT
);
CREATE INDEX IF NOT EXISTS picture_queue ON picture_jobs(provider, status, queued_at);
CREATE TABLE IF NOT EXISTS picture_frames (
  job_id TEXT NOT NULL REFERENCES picture_jobs(job_id) ON DELETE CASCADE,
  frame_id TEXT NOT NULL, position INTEGER NOT NULL, prompt TEXT NOT NULL, refs TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
  media_type TEXT, width INTEGER, height INTEGER, bytes INTEGER, sha256 TEXT,
  error TEXT, message TEXT, finished_at TEXT,
  PRIMARY KEY(job_id, frame_id)
);
CREATE TABLE IF NOT EXISTS picture_holds (provider TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS picture_originals (
  file TEXT PRIMARY KEY, home TEXT NOT NULL, job_id TEXT NOT NULL, thread_dir INTEGER NOT NULL
);
-- Counts survive deletion of the pictures themselves.
CREATE TABLE IF NOT EXISTS flow_workers (
  worker_id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL,
  state TEXT NOT NULL, note TEXT, last_seen TEXT NOT NULL, command TEXT
);
CREATE TABLE IF NOT EXISTS flow_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, worker_id TEXT NOT NULL REFERENCES flow_workers ON DELETE CASCADE,
  created_at TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, url TEXT, text TEXT, screenshot BLOB
);
CREATE INDEX IF NOT EXISTS flow_reports_worker ON flow_reports(worker_id,id);
CREATE TABLE IF NOT EXISTS flow_tasks (
  task_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES picture_jobs ON DELETE CASCADE,
  frame_id TEXT NOT NULL, worker_id TEXT NOT NULL, expires_ms INTEGER, refs TEXT, result_sha TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS flow_worker_task ON flow_tasks(worker_id) WHERE expires_ms IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS flow_job_task ON flow_tasks(job_id) WHERE expires_ms IS NOT NULL;
-- Pacing and counts survive deleting a job or forgetting a helper.
CREATE TABLE IF NOT EXISTS flow_usage (worker_id TEXT NOT NULL, made_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS flow_usage_time ON flow_usage(made_ms);
CREATE TABLE IF NOT EXISTS flow_pacing (id INTEGER PRIMARY KEY, last_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS picture_spend (day TEXT PRIMARY KEY, cost_usd REAL NOT NULL);
CREATE TABLE IF NOT EXISTS picture_api_hold (id INTEGER PRIMARY KEY, reason TEXT NOT NULL, until_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS picture_usage (day TEXT PRIMARY KEY, frames INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  folder TEXT NOT NULL,
  task_prompt TEXT NOT NULL DEFAULT '',
  model TEXT,
  schedule TEXT NOT NULL DEFAULT '{"type":"daily","time":"09:00"}',
  timezone TEXT NOT NULL DEFAULT 'Europe/Istanbul',
  enabled INTEGER NOT NULL DEFAULT 0,
  restore_mode TEXT NOT NULL DEFAULT 'zip',
  session_id TEXT,
  runs_on_session INTEGER NOT NULL DEFAULT 0,
  fresh_every INTEGER NOT NULL DEFAULT 10,
  fresh_pending INTEGER NOT NULL DEFAULT 0,
  turn_limit INTEGER,
  budget_usd REAL,
  max_minutes INTEGER,
  provider_sort TEXT NOT NULL DEFAULT 'automatic',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT,
  created_by_kind TEXT,
  created_by TEXT,
  created_by_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS openrouter_sessions (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,
  messages TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS openrouter_spending (
  month TEXT PRIMARY KEY,
  cost_usd REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS openai_spending (
  month TEXT PRIMARY KEY,
  cost_usd REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_usage (
  day TEXT PRIMARY KEY,
  seconds REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  started_by_kind TEXT,
  started_by TEXT,
  started_by_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL,
  session_id TEXT,
  session_mode TEXT,
  turns INTEGER,
  cost_usd REAL,
  duration_ms INTEGER,
  summary TEXT,
  changed_files TEXT,
  memory_written TEXT,
  restore_ref TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS runs_project ON runs(project_id, id);
CREATE INDEX IF NOT EXISTS runs_started_at ON runs(started_at);

CREATE TABLE IF NOT EXISTS run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  content TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_logs_run ON run_logs(run_id, seq);

-- Messages from the owner that wait for their turn (the queue in runner.js). held_reason: kept, but only sent
-- when the owner says so.
CREATE TABLE IF NOT EXISTS chat_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  new_conversation INTEGER NOT NULL DEFAULT 0,
  held_reason TEXT,
  started_by_kind TEXT,
  started_by TEXT,
  started_by_id TEXT
);
CREATE INDEX IF NOT EXISTS chat_queue_project ON chat_queue(project_id, id);

-- A queue item is removed in the same transaction that records its delivery in the conversation.
CREATE TABLE IF NOT EXISTS chat_queue_deliveries (
  queue_id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_tickets (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  run_id INTEGER,
  queue_id INTEGER
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_sign_in_at TEXT,
  invited_by INTEGER
);

CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_by INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by INTEGER
);

CREATE TABLE IF NOT EXISTS reset_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- "Email me a sign-in link" (web version, src/accountRoutes.js): one use, 15 minutes. Only a hash of each token is stored.
CREATE TABLE IF NOT EXISTS sign_in_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- Signed-in browsers of the web version (src/auth.js). Only a hash of each session token is stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);

-- Access tokens with which Claude Code reaches the web version's MCP server at /api/mcp (src/auth.js). Only a hash of
-- each token is stored. created_by: who made it (the note at its addColumnIfMissing below says more).
CREATE TABLE IF NOT EXISTS access_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_used TEXT,
  created_by INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  metadata TEXT NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_pending (
  request_hash TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_by INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used TEXT,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires_at INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  refresh_expires_at INTEGER NOT NULL,
  created_by INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_spent_refresh (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_spent_refresh_grant ON oauth_spent_refresh(grant_id);

CREATE TABLE IF NOT EXISTS memory_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, path)
);

CREATE TABLE IF NOT EXISTS memory_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  previous_content TEXT,
  action TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_history_path ON memory_history(project_id, path, id);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  path, content, content='memory_entries', content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS memory_ai AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_fts(rowid, path, content) VALUES (new.id, new.path, new.content);
END;
CREATE TRIGGER IF NOT EXISTS memory_ad AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, path, content) VALUES ('delete', old.id, old.path, old.content);
END;
CREATE TRIGGER IF NOT EXISTS memory_au AFTER UPDATE ON memory_entries BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, path, content) VALUES ('delete', old.id, old.path, old.content);
  INSERT INTO memory_fts(rowid, path, content) VALUES (new.id, new.path, new.content);
END;
`);

/** Adds columns introduced after the first release, so older databases keep working. Returns true when added. */
function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (columns.includes(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}
// 'owner', 'member' or 'guest'. user_id is null for guests, desktop sessions and sessions made before accounts.
addColumnIfMissing('picture_jobs', 'via', 'TEXT');
addColumnIfMissing('picture_jobs', 'requested', 'TEXT');
addColumnIfMissing('picture_jobs', 'allow_browser', 'INTEGER DEFAULT 1');
addColumnIfMissing('picture_frames', 'route', 'TEXT');
addColumnIfMissing('picture_frames', 'model', 'TEXT');
addColumnIfMissing('picture_frames', 'cost_usd', 'REAL DEFAULT 0');
addColumnIfMissing('picture_frames', 'cost_estimated', 'INTEGER DEFAULT 0');
addColumnIfMissing('picture_frames', 'api_skipped', 'INTEGER DEFAULT 0');
addColumnIfMissing('flow_tasks', 'lease_hash', 'TEXT');
addColumnIfMissing('sessions', 'role', "TEXT NOT NULL DEFAULT 'owner'");
addColumnIfMissing('sessions', 'user_id', 'INTEGER');
// Sign-in part 4 (src/signinLinking.js): when this account's email was proven here. GitHub and Google sign in to an
// existing account only after that. An account made from an invite to its own email counts as proven.
if (addColumnIfMissing('users', 'email_proven_at', 'TEXT')) {
  db.exec(`UPDATE users SET email_proven_at = created_at WHERE email IS NOT NULL AND EXISTS (
    SELECT 1 FROM invites WHERE invites.used_by = users.id AND invites.email = users.email COLLATE NOCASE)`);
}
// 1 for a reset link the person asked for by email: it went to that email only, so using it proves the email.
addColumnIfMissing('reset_links', 'emailed', 'INTEGER NOT NULL DEFAULT 0');
// Who made each access token and app connection (the owner who approved it; the code carries it from the approval to
// the connection): a person's id. Removing that person deletes them (src/accountRoutes.js), and they work only while
// that person is an owner (src/auth.js, src/oauthStore.js). Empty for the ones made before this was kept (the web
// version's Settings says who made them is not known) and in the desktop version, which has no people: those keep working.
addColumnIfMissing('access_tokens', 'agent_link', 'INTEGER NOT NULL DEFAULT 0');
for (const table of ['access_tokens', 'oauth_codes', 'oauth_grants']) addColumnIfMissing(table, 'created_by', 'INTEGER');
addColumnIfMissing('projects', 'created_by_user_id', 'INTEGER');
addColumnIfMissing('projects', 'session_cost_total', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('runs', 'agent_note', 'TEXT');
// The agent is chosen when the project is created and can later be changed by the confirmed voice tool. While it is
// out of usage or credit another agent does the work for a while (home_agent below keeps the project's own agent).
addColumnIfMissing('projects', 'agent', "TEXT NOT NULL DEFAULT 'claude'");
// Thinking effort for agents that support it (Kimi: low / high / max; ChatGPT: low to ultra, see projects.js).
// Private activity rows have no chat, schedule, memory or project backup.
addColumnIfMissing('projects', 'picture_provider', 'TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS picture_project ON projects(picture_provider)');
addColumnIfMissing('projects', 'effort', 'TEXT');
addColumnIfMissing('projects', 'provider_sort', "TEXT NOT NULL DEFAULT 'automatic'");
addColumnIfMissing('runs', 'agent', 'TEXT');
addColumnIfMissing('runs', 'model', 'TEXT');
addColumnIfMissing('runs', 'effort', 'TEXT');
addColumnIfMissing('runs', 'account_label', 'TEXT');
addColumnIfMissing('projects', 'session_account_id', 'INTEGER');
transaction(() => {
  // Keep the high-water mark too. Removed accounts may still have login folders keyed by their old IDs.
  if (!db.prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_accounts'").get().sql.includes("'antigravity'")) {
    db.exec(`
      CREATE TABLE agent_accounts_new (${accountColumns});
      INSERT INTO agent_accounts_new SELECT * FROM agent_accounts;
      UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE(
        (SELECT seq FROM sqlite_sequence WHERE name = 'agent_accounts_new'), 0)) WHERE name = 'agent_accounts';
      DELETE FROM sqlite_sequence WHERE name = 'agent_accounts_new'
        AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'agent_accounts');
      UPDATE sqlite_sequence SET name = 'agent_accounts_new' WHERE name = 'agent_accounts';
      DROP TABLE agent_accounts;
      ALTER TABLE agent_accounts_new RENAME TO agent_accounts;
    `);
  }
  const seed = db.prepare(`
    INSERT INTO agent_accounts (agent, label, is_main, position)
    SELECT ?, 'Main', 1, 0 WHERE NOT EXISTS (SELECT 1 FROM agent_accounts WHERE agent = ? AND is_main = 1)
  `);
  for (const agent of ['codex', 'kimi', 'antigravity']) seed.run(agent, agent);
}, 'IMMEDIATE');
// feat/agent-stand-in: the length of an account's last rest with an unknown reset time, so the next unknown rest
// backs off (accounts.js restAccount). After the rebuild above, which copies the columns it knows.
addColumnIfMissing('agent_accounts', 'rest_minutes', 'INTEGER');
// Who started work stays with it, even if a token is renamed or removed. Null means the row predates this record.
for (const column of ['started_by_kind', 'started_by', 'started_by_id']) addColumnIfMissing('runs', column, 'TEXT');
for (const column of ['started_by_kind', 'started_by', 'started_by_id']) addColumnIfMissing('chat_queue', column, 'TEXT');
for (const column of ['created_by_kind', 'created_by', 'created_by_id']) addColumnIfMissing('projects', column, 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS runs_started_by ON runs(started_by_kind, started_by_id, started_at)');
// The full folder path the current agent session worked in. When the project folder moves (or the app folder
// is copied to another place or computer), the next run starts a fresh session instead of continuing one
// whose context still points at the old location.
if (addColumnIfMissing('projects', 'session_folder', 'TEXT')) {
  db.exec("UPDATE projects SET session_folder = folder WHERE session_id IS NOT NULL AND (folder LIKE '_:%' OR folder LIKE '\\\\%')");
}
// 1: the app made the project's folder itself, in its projects folder (the web version, or Claude Code without a
// folder). Only such a folder may be deleted together with the project; a folder the owner chose never is.
if (addColumnIfMissing('projects', 'folder_by_app', 'INTEGER NOT NULL DEFAULT 0') && SERVER_MODE) {
  // In the web version nobody can choose a folder: every project folder in the projects folder was made by the app.
  const mark = db.prepare('UPDATE projects SET folder_by_app = 1 WHERE id = ?');
  for (const { id, folder } of db.prepare('SELECT id, folder FROM projects').all()) {
    if (isInside(path.isAbsolute(folder) ? folder : path.join(APP_ROOT, folder), PROJECTS_DIR)) mark.run(id);
  }
}

// Conversations: every run belongs to one (scheduled runs and chat messages alike). A conversation is one agent
// session as the owner sees it; its id is the id of the run that started it. runs.user_message is the owner's
// message for runs started from the chat.
const addedConversations = addColumnIfMissing('runs', 'conversation_id', 'INTEGER');
addColumnIfMissing('runs', 'user_message', 'TEXT');
addColumnIfMissing('runs', 'session_account_id', 'INTEGER');
addColumnIfMissing('runs', 'restart_from', 'INTEGER');
addColumnIfMissing('runs', 'restart_seq', 'INTEGER');
addColumnIfMissing('runs', 'restart_count', 'INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS runs_restart_from ON runs(restart_from) WHERE restart_from IS NOT NULL');
addColumnIfMissing('projects', 'conversation_id', 'INTEGER');
if (addedConversations) backfillConversations();

/** Groups the runs made before conversations existed: a fresh session starts a new conversation. */
function backfillConversations() {
  const setRun = db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?');
  const setProject = db.prepare('UPDATE projects SET conversation_id = ? WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const { id: projectId } of db.prepare('SELECT id FROM projects').all()) {
      let current = null;
      for (const run of db.prepare("SELECT id, status, session_mode FROM runs WHERE project_id = ? ORDER BY id").all(projectId)) {
        if (run.status === 'skipped') continue;
        if (!current || String(run.session_mode ?? '').startsWith('fresh')) current = run.id;
        setRun.run(current, run.id);
      }
      if (current) setProject.run(current, projectId);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
db.exec('CREATE INDEX IF NOT EXISTS runs_conversation ON runs(conversation_id)');
// The order the owner gave the projects and the chats in the sidebar by dragging them: 0 at the top. Empty for the
// ones never placed (new ones): they come first (see listProjects and listConversations).
addColumnIfMissing('projects', 'position', 'INTEGER');
db.exec(`CREATE TABLE IF NOT EXISTS conversation_meta (
  conversation_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  position INTEGER
)`);
db.exec('CREATE INDEX IF NOT EXISTS conversation_meta_project ON conversation_meta(project_id)');
addColumnIfMissing('conversation_meta', 'title', 'TEXT');
addColumnIfMissing('conversation_meta', 'pinned_at', 'TEXT');
addColumnIfMissing('conversation_meta', 'deleted_at', 'TEXT');
addColumnIfMissing('conversation_meta', 'restore_state', 'TEXT');
addColumnIfMissing('conversation_meta', 'github_branch', 'TEXT');
addColumnIfMissing('conversation_meta', 'github_pr', 'TEXT');
addColumnIfMissing('projects', 'github_repo', 'TEXT');
addColumnIfMissing('projects', 'github_base', 'TEXT');
addColumnIfMissing('runs', 'github_branch', 'TEXT');
addColumnIfMissing('runs', 'github', 'TEXT');
// Folders in the sidebar that the owner puts projects in (src/sidebarFolders.js). Not folders on disk: a project's own
// folder is projects.folder. A project is in one sidebar folder or in none (empty).
db.exec(`CREATE TABLE IF NOT EXISTS sidebar_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  position INTEGER,
  created_at TEXT NOT NULL
)`);
addColumnIfMissing('projects', 'sidebar_folder_id', 'INTEGER');
// The "Resume schedule" button became the switch under Scheduled tasks.
db.exec(`UPDATE projects SET paused_reason = REPLACE(paused_reason, 'then press "Resume schedule".', 'then turn the schedule on again under Scheduled tasks.')
  WHERE paused_reason LIKE '%then press "Resume schedule".%'`);

// feat/agent-stand-in: an agent that is out of usage or credit takes no new work, and another agent stands in
// (src/availability.js). agent_holds: a credit outage of Claude or OpenRouter (one row per agent, cleared by the
// availability watcher once its `until` has passed). agent_events: what happened to each agent (a new credit outage
// within a day of the last one doubles the hold, read from its credit_out events).
db.exec(`
CREATE TABLE IF NOT EXISTS agent_holds (
  agent TEXT PRIMARY KEY, reason TEXT NOT NULL, until INTEGER, until_known INTEGER NOT NULL DEFAULT 0,
  set_at TEXT NOT NULL, hold_minutes INTEGER, run_id INTEGER, detail TEXT
);
CREATE TABLE IF NOT EXISTS agent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, agent TEXT NOT NULL,
  account_label TEXT, kind TEXT NOT NULL, until TEXT, run_id INTEGER, project_id INTEGER, detail TEXT
);
CREATE INDEX IF NOT EXISTS agent_events_at ON agent_events(at);
`);
// The level a project was made for (create_project with a level, or the New project form), so a stand-in can follow
// that level's choices. home_*: the project's own agent while another one stands in (all empty otherwise).
addColumnIfMissing('projects', 'task_level', 'TEXT');
addColumnIfMissing('projects', 'home_agent', 'TEXT');
addColumnIfMissing('projects', 'home_model', 'TEXT');
addColumnIfMissing('projects', 'home_effort', 'TEXT');
addColumnIfMissing('projects', 'stand_in_since', 'TEXT');
// 1: a request put back at the head of the queue (it was cut short when its agent ran out of usage or credit).
addColumnIfMissing('chat_queue', 'front', 'INTEGER NOT NULL DEFAULT 0');

// feat/idle-projects: "keep going" (src/keepGoing.js). keep_going: when nothing waits, the project's agent continues
// its plan by itself (off unless the owner turns it on). keep_going_since: when it was last turned on (its checks look
// only at sessions after that). keep_going_note: why it does not continue now, in plain words (runtime state, like the
// two others: none of them is in a backup, which restores keep going switched off).
addColumnIfMissing('projects', 'keep_going', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('projects', 'keep_going_note', 'TEXT');
addColumnIfMissing('projects', 'keep_going_since', 'TEXT');

// Shown to the owner by the browser UI until they acknowledge it.
if (opened.recovered) {
  db.prepare("INSERT INTO settings(key, value) VALUES ('db_recovered', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(opened.recovered));
}

// feat/activity-log: the detailed activity log (src/activity.js). Only additions, so older code keeps working on it.
// One row per step an agent took (a command, an edit, a memory call…): when it started and ended, never its output.
db.exec(`CREATE TABLE IF NOT EXISTS run_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL,
  turn INTEGER NOT NULL DEFAULT 1,
  call_key TEXT,
  kind TEXT NOT NULL,
  label TEXT,
  is_test INTEGER NOT NULL DEFAULT 0,
  log_seq INTEGER,
  result_seq INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  status TEXT,
  exit_code INTEGER,
  output_chars INTEGER
)`);
db.exec('CREATE INDEX IF NOT EXISTS run_steps_run ON run_steps(run_id, id)');
db.exec('CREATE INDEX IF NOT EXISTS run_steps_started ON run_steps(started_at)');
// Steps still open: few, and only looked at after a restart.
db.exec('CREATE INDEX IF NOT EXISTS run_steps_open ON run_steps(run_id) WHERE ended_at IS NULL');
// How each run spent its time, what it used and why it ended (written after the run's own final update).
for (const [column, definition] of [
  ['agent_started_at', 'TEXT'], ['agent_ended_at', 'TEXT'], ['setup_ms', 'INTEGER'], ['tool_ms', 'INTEGER'], ['test_ms', 'INTEGER'],
  ['thinking_ms', 'INTEGER'], ['model_ms', 'INTEGER'], ['tool_calls', 'INTEGER'], ['tool_errors', 'INTEGER'],
  ['input_tokens', 'INTEGER'], ['output_tokens', 'INTEGER'], ['reasoning_tokens', 'INTEGER'], ['cached_tokens', 'INTEGER'],
  ['queue_wait_ms', 'INTEGER'], ['end_reason', 'TEXT'],
]) addColumnIfMissing('runs', column, definition);
// The agent session's own token counters at the end of the last run, so a resumed session counts only its new tokens.
// Runtime state: not in the backup.
addColumnIfMissing('projects', 'session_usage_json', 'TEXT');
// Queue wait: the time a message waited for its turn, without the time it was held. Triggers keep the hold time for
// every way a message is held or released, and stamp each delivery from the queue row that still exists then.
addColumnIfMissing('chat_queue', 'held_at', 'TEXT');
addColumnIfMissing('chat_queue', 'held_ms', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('chat_queue_deliveries', 'queued_at', 'TEXT');
addColumnIfMissing('chat_queue_deliveries', 'delivered_at', 'TEXT');
addColumnIfMissing('chat_queue_deliveries', 'held_ms', 'INTEGER');
addColumnIfMissing('mcp_tickets', 'created_at', 'TEXT');
db.exec(`
CREATE TRIGGER IF NOT EXISTS chat_queue_held_insert AFTER INSERT ON chat_queue WHEN new.held_reason IS NOT NULL BEGIN
  UPDATE chat_queue SET held_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS chat_queue_held AFTER UPDATE OF held_reason ON chat_queue
  WHEN old.held_reason IS NULL AND new.held_reason IS NOT NULL BEGIN
  UPDATE chat_queue SET held_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS chat_queue_released AFTER UPDATE OF held_reason ON chat_queue
  WHEN old.held_reason IS NOT NULL AND new.held_reason IS NULL BEGIN
  UPDATE chat_queue SET held_at = NULL, held_ms = held_ms + COALESCE(MAX(0, CAST(ROUND(
    (julianday('now') - julianday(COALESCE(old.held_at, old.created_at))) * 86400000) AS INTEGER)), 0)
  WHERE id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS chat_queue_delivery_times AFTER INSERT ON chat_queue_deliveries BEGIN
  UPDATE chat_queue_deliveries SET
    delivered_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    queued_at = (SELECT q.created_at FROM chat_queue q WHERE q.id = new.queue_id),
    held_ms = (SELECT q.held_ms + COALESCE(MAX(0, CAST(ROUND(
      (julianday('now') - julianday(q.held_at)) * 86400000) AS INTEGER)), 0) FROM chat_queue q WHERE q.id = new.queue_id)
  WHERE queue_id = new.queue_id;
END;
CREATE TRIGGER IF NOT EXISTS mcp_tickets_created AFTER INSERT ON mcp_tickets WHEN new.created_at IS NULL BEGIN
  UPDATE mcp_tickets SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.id;
END;
`);
// When the app started, stopped, or was asleep: tells idle time apart from time the app was not running.
db.exec('CREATE TABLE IF NOT EXISTS app_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT)');
db.exec('CREATE INDEX IF NOT EXISTS app_events_at ON app_events(at)');
// The daily history (src/dailyStats.js), kept forever: per day, detail rows (project, agent, account), project rows
// (project, '', '') and the app row (0, '', ''). Days are local dates (YYYY-MM-DD) in the app's time zone.
db.exec(`CREATE TABLE IF NOT EXISTS daily_stats (
  day TEXT NOT NULL, project_id INTEGER NOT NULL DEFAULT 0, project_name TEXT,
  agent TEXT NOT NULL DEFAULT '', account_label TEXT NOT NULL DEFAULT '',
  sessions INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
  limit_reached INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0, interrupted INTEGER NOT NULL DEFAULT 0,
  busy_ms INTEGER NOT NULL DEFAULT 0, setup_ms INTEGER, tool_ms INTEGER, model_ms INTEGER, thinking_ms INTEGER,
  test_ms INTEGER, test_runs INTEGER, queue_wait_ms INTEGER, queue_waits INTEGER, idle_ms INTEGER,
  app_up_ms INTEGER, app_down_ms INTEGER,
  steps INTEGER, tool_errors INTEGER, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
  files_changed INTEGER, end_reasons TEXT, computed_at TEXT NOT NULL,
  reasoning_tokens INTEGER, queue_wait_max_ms INTEGER, timed_sessions INTEGER,
  PRIMARY KEY (day, project_id, agent, account_label)
)`);
// A project row's busy times ([start, end] in ms), so a day computed again after the project was deleted still counts
// when it worked; and the mark of a deleted project's rows (kept under the negative of its id, never deleted).
addColumnIfMissing('daily_stats', 'busy_spans', 'TEXT');
addColumnIfMissing('daily_stats', 'deleted', 'INTEGER NOT NULL DEFAULT 0');
// A run's queue deliveries, for the daily history's queue waits.
db.exec('CREATE INDEX IF NOT EXISTS chat_queue_deliveries_run ON chat_queue_deliveries(run_id)');
// feat/agent-credits: the latest reading of what an agent has left (src/credits.js), one row per agent and account:
// ChatGPT's rate limits as Codex CLI reported them after a session, and the OpenRouter key's own remaining limit.
// `reading` is JSON. Runtime state: not in the backup (the next session or status call reads it again).
db.exec(`CREATE TABLE IF NOT EXISTS agent_credit_readings (
  agent TEXT NOT NULL, account_label TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, source TEXT NOT NULL, reading TEXT NOT NULL,
  PRIMARY KEY (agent, account_label)
)`);

/**
 * Folds the write-ahead log back into app.db, so that app.db alone holds all data. Done when idle: a copy of
 * the app folder made while the app is running then still has a complete, consistent database.
 */
export function checkpoint() {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* busy: the next checkpoint will do it */
  }
}

export const now = () => new Date().toISOString();

export function transaction(fn, mode = 'DEFERRED') {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function backupDatabaseIfDue() {
  const stamp = new Date().toISOString().slice(0, 10);
  const target = path.join(DB_BACKUP_DIR, `app-${stamp}.db`);
  if (fs.existsSync(target)) return;
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const files = fs.readdirSync(DB_BACKUP_DIR).filter((f) => /^app-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for (const old of files.slice(0, Math.max(0, files.length - 7))) {
    fs.rmSync(path.join(DB_BACKUP_DIR, old), { force: true });
  }
}
