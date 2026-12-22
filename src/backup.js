// "Move or back up": one ZIP file with the app's settings (never its secrets), every project with its memory and, when
// asked, its files. Restored into another copy of the app (another computer, or the web version), the projects come
// back under their old numbers where those are free here, with their schedules switched off. Run history,
// conversations and the agents' logins stay out.
//
// The ZIP holds manifest.json (what is in it, and what was left out), settings.json, projects.json, memory/<id>.json
// (the memory entries of project <id> as they were, with their dates) and, only when asked, files/<id>/... (the
// project's files, without node_modules folders and links).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import yauzl from 'yauzl';
import { db, now } from './db.js';
import { TMP_DIR, DATA_DIR, PICTURE_DIR, PROJECTS_DIR, RESTORE_MARK, appVersion, isInside, samePath } from './paths.js';
import { SERVER_MODE } from './serverMode.js';
import { getSetting, setSetting, legacyClaudeChoice, saveClaudeChoice } from './settings.js';
import {
  listProjects, getProject, createProject, updateProject, setProjectFields, deleteProject, lastProjectNumber, monthCost,
  budgetPaused, setSidebarFolder, AGENTS, EFFORTS, OPENROUTER_PROVIDER_SORTS, isSubscription, MAX_PROJECT_NUMBER, MAX_NAME_LENGTH,
  projectAgent, projectRunBlock,
} from './projects.js';
import { listFolders, folderNamed, cleanFolderName, deleteFolder } from './sidebarFolders.js';
import { listEntries, memoryStore, ensureStandardEntries, normalizePath } from './memory.js';
import { previewSchedule } from './scheduler.js';
import { STORED_EXTENSIONS } from './restorePoints.js';
import { DEFAULT_TASK_PROMPT } from './templates.js';
import { LEVELS, LEVEL_LABELS, parseTaskLevels, validEffortId } from '../public/js/taskLevels.js';
import { parseStandInOrder } from '../public/js/availability.js';

export const BACKUP_APP = 'claude-agent-runner';
export const BACKUP_FORMAT = 1;

/** Settings that move along: the owner's choices for runs and spending. */
export const PORTABLE_SETTINGS = {
  default_model: 'Default Claude model',
  claude_default_choice: 'Claude model choice',
  task_levels: 'Task levels',
  default_turn_limit: 'Step limit per run',
  default_budget_usd: 'Budget per run (Claude)',
  default_max_minutes: 'Time limit per run (minutes)',
  monthly_cap_usd: 'Monthly budget cap for Claude',
  openrouter_monthly_cap_usd: 'Monthly budget cap for OpenRouter',
  openrouter_default_budget_usd: 'Budget per run (OpenRouter)',
  openai_monthly_cap_usd: 'Monthly budget cap for OpenAI API',
  openai_default_budget_usd: 'Budget per run (OpenAI API)',
  voice_minutes_per_day: 'Voice assistant minutes per day',
  stuck_minutes: 'Stop a stuck run after (minutes without any sign of work)',
  loop_repeats: 'Stop a run that does the same thing (times in a row)',
  catch_up_missed: 'Run once at startup if a scheduled run was missed',
  backup_size_limit_mb: 'Backup size limit for restore points (MB)',
  // feat/agent-stand-in
  auto_stand_in: "When an agent runs out or can't take work, let another agent take its new work",
  stand_in_order: 'Agents that may take over, in order',
  // feat/idle-projects: "keep going"
  keep_going_sessions_per_day: 'Keep going: sessions per project and day',
  keep_going_gap_minutes: 'Keep going: minutes between sessions',
  keep_going_max_failures: 'Keep going: turn off after this many failed sessions in a row',
  keep_going_max_parallel: 'Keep going: sessions at the same time',
  keep_going_paid: 'Keep going: may use Claude, OpenRouter and OpenAI API',
};
/** Secrets: never in a backup. The manifest names them, so that a restore can say what to set again. */
export const SECRET_SETTINGS = {
  api_key: 'The Claude API key',
  github_token: 'The GitHub token',
  openrouter_key: 'The OpenRouter API key',
  openai_key: 'The OpenAI API key',
  key_file_hash: 'The fingerprint of the Claude API key file',
  access_password_hash: "The main owner's original shared-password hash (kept for moving over and going back)",
  guest_password_hash: 'The view-only guest password of the web version (kept only as a hash)',
  github_client_secret: 'The client secret of the GitHub sign-in (Settings → Sign-in and email)',
  google_client_secret: 'The client secret of the Google sign-in (Settings → Sign-in and email)',
  smtp_password: 'The app password of the mail server (Settings → Sign-in and email)',
};
/** Settings that belong to one computer, or to the app's own bookkeeping: they stay where they are. */
export const LOCAL_SETTINGS = [
  // A restore must never enable picture generation or spend a different subscription's allowance.
  'picture_jobs', 'picture_flow', 'picture_flow_rights', 'picture_flow_daily', 'picture_flow_gap', 'picture_flow_model', 'picture_api', 'picture_api_model', 'picture_api_quality', 'picture_api_parallel', 'picture_api_daily_usd', 'picture_reserve', 'picture_daily', 'picture_batch', 'picture_parallel', 'picture_days',
  'api_key_source', 'port', 'web_address', 'start_with_windows', 'tray_icon', 'autostart_prompted', 'budget_paused_month', 'heartbeat',
  'db_recovered', 'copy_settings_hash', 'switch_accounts_on_limit', 'signup_mode',
  // Sign-in and email belong to this server's address and hold people's email addresses: they stay on the server.
  'github_client_id', 'github_signin', 'google_client_id', 'google_signin', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_from', 'mail_on', 'mail_last_attempt',
];
/** Other secrets that are never in a backup (they are not settings). */
const OTHER_SECRETS = {
  users: 'People’s accounts, email addresses and password hashes',
  invites: 'Invite email addresses and invite-token hashes',
  reset_links: 'Password-reset token hashes',
  sign_in_links: 'Email sign-in link token hashes',
  sessions: 'The signed-in browsers of the web version',
  access_tokens: 'The access tokens for Claude Code',
  kimi_login: 'The Kimi Code CLI login',
  codex_login: 'The ChatGPT login (Codex CLI)',
  openai_login: 'The OpenAI API login (Codex CLI)',
  antigravity_login: 'The Google login (Antigravity CLI)',
};
const NOT_INCLUDED = [
  'Picture jobs, their settings, references and pictures.',
  'Run history and conversations, and the daily activity history (it stays in app.db on this computer and in its daily copies).',
  "The agents' sessions: the first run of each project after a restore starts a fresh session, and the project memory carries the work over.",
  "The logins of ChatGPT (Codex CLI), OpenAI API, Kimi and Antigravity, the Claude, OpenRouter and OpenAI API keys, people's accounts, sign-in, invite and reset credentials, and the GitHub, Google and email keys of the web version.",
  'Restore points (Undo) of earlier runs, and older versions of memory entries.',
  'node_modules folders inside the project files: the agent installs them again.',
  'Links inside the project folders, and project files that could not be read while the backup was made (another program had them open): "files_left_out" in the list of projects names them.',
  "Each computer's own settings: the port, Start with Windows and the icon next to the clock.",
];

const MB = 1024 * 1024;
/** The project files of one backup, together. RUNNER_BACKUP_FILES_LIMIT_MB changes it (the tests use a small one). */
export const filesLimitBytes = () => (Number(process.env.RUNNER_BACKUP_FILES_LIMIT_MB) || 2048) * MB;
/** An uploaded backup: its project files, plus room for the rest. */
export const uploadLimitBytes = () => filesLimitBytes() + 256 * MB;
/** The files in one backup, its lists included. RUNNER_BACKUP_MAX_FILES changes it (the tests use a small one). */
export const maxFiles = () => Number(process.env.RUNNER_BACKUP_MAX_FILES) || 200_000;
/** The lists in a backup (manifest, settings, projects, the memory of one project): each one, and all that a restore reads. */
const JSON_LIMIT_BYTES = 64 * MB;
const JSON_TOTAL_LIMIT_BYTES = 256 * MB;
/**
 * The values in one list. Reading a list costs memory for every value in it, and a small file can hold very many tiny
 * ones ("[{},{},…]": 64 MB of them take 1.6 GB), so they are counted before it is read.
 */
const JSON_VALUES_LIMIT = 1_000_000;
/** An upload that stops arriving for this long is ended. RUNNER_BACKUP_UPLOAD_IDLE_SECONDS changes it (for the tests). */
const uploadIdleMs = () => (Number(process.env.RUNNER_BACKUP_UPLOAD_IDLE_SECONDS) || 120) * 1000;
const DEFAULT_SCHEDULE = { type: 'daily', time: '09:00' };
const DEFAULT_TIMEZONE = 'Europe/Istanbul';

export class BackupError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const sizeText = (bytes) => (bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1)} GB` : `${Math.max(0.1, bytes / MB).toFixed(1)} MB`);
const tooLarge = (bytes) =>
  new BackupError(
    `The project files are ${sizeText(bytes)} together, more than a backup can hold (${sizeText(filesLimitBytes())}). Make the backup without project files, and copy the large project folders separately.`,
    413
  );
const tooManyFiles = (count) =>
  new BackupError(
    `The projects hold ${count} files together, more than a backup can hold (${maxFiles()} files). Make the backup without project files, and copy the project folders with many files separately.`,
    413
  );
/** The entries of a backup's ZIP: its lists (manifest, settings, projects, one memory list per project), then the files. */
const zipEntries = (projectCount, fileCount) => 3 + projectCount + fileCount;
const NOT_A_BACKUP = 'This file is not a backup of Claude Agent Runner. Choose a ZIP file made with "Download backup".';

// ---------- Making a backup ----------

/**
 * A project's files for a backup: everything except node_modules folders (.git stays). Links are not followed: they
 * are left out and named, like a file that cannot be read.
 */
function projectFiles(folder) {
  const files = [];
  const skipped = [];
  if (samePath(folder, PICTURE_DIR) || isInside(folder, PICTURE_DIR)) return { found: false, files, skipped, bytes: 0 };
  const containsData = isInside(DATA_DIR, folder) || samePath(folder, DATA_DIR);
  let bytes = 0;
  const walk = (dir, rel) => {
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const relPath = rel ? `${rel}/${item.name}` : item.name;
      const full = path.join(dir, item.name);
      if (containsData && (samePath(full, PICTURE_DIR) || samePath(full, DATA_DIR) || (/^(?:openrouter|openai|github-client-secret|google-client-secret|smtp-password)\.key(?:\.partial)?$/i.test(item.name) && samePath(dir, DATA_DIR)))) continue;
      let kind = item;
      if (item.isSymbolicLink()) {
        // On Windows a folder listing calls more things a link than are (files that OneDrive keeps in step, for
        // example): the file itself says whether it is one.
        try {
          kind = fs.lstatSync(full);
        } catch {
          skipped.push(relPath);
          continue;
        }
      }
      if (/^antigravity-oauth-token(?:\.|$)/i.test(item.name)) continue;
      if (item.name === 'node_modules' && (kind.isDirectory() || kind.isSymbolicLink())) continue;
      if (kind.isSymbolicLink()) {
        skipped.push(relPath);
      } else if (kind.isDirectory()) {
        walk(full, relPath);
      } else if (kind.isFile()) {
        try {
          // A file that another program holds open (on Windows) cannot be read: it is left out and named.
          fs.closeSync(fs.openSync(full, 'r'));
          const stat = fs.statSync(full);
          files.push({ full, rel: relPath, size: stat.size, mtime: stat.mtime });
          bytes += stat.size;
        } catch {
          skipped.push(relPath);
        }
      }
    }
  };
  const found = Boolean(folder) && fs.existsSync(folder);
  if (found) walk(folder, '');
  return { found, files, bytes, skipped };
}

/** What a backup would hold, for the Settings page before it is downloaded. */
export function backupInfo({ withFiles = false } = {}) {
  const projects = listProjects();
  let fileBytes = 0;
  let fileCount = 0;
  const leftOut = [];
  if (withFiles) {
    for (const p of projects) {
      const f = projectFiles(p.folder);
      fileBytes += f.bytes;
      fileCount += f.files.length;
      if (f.skipped.length) leftOut.push({ project: p.name, count: f.skipped.length, files: f.skipped.slice(0, 5) });
    }
  }
  return {
    projects: projects.length,
    with_files: withFiles,
    file_count: fileCount,
    file_bytes: fileBytes,
    // Files that cannot be read now (another program has them open) and links: not in the backup.
    files_left_out: leftOut,
    limit_bytes: filesLimitBytes(),
    too_large: fileBytes > filesLimitBytes(),
    // The same count a restore checks, so that a backup that can be downloaded can also be restored.
    max_files: maxFiles(),
    too_many: zipEntries(projects.length, fileCount) > maxFiles(),
  };
}

/**
 * A project as a backup keeps it: how the owner set it up, not what happened in it. `sidebar_folder`: the name of the
 * sidebar folder it is in (folderNames: their names by number), or null.
 */
function projectRecord(p, folderNames) {
  const { id, name, task_prompt, provider_sort, schedule, timezone, enabled, restore_mode, fresh_every, turn_limit, budget_usd, max_minutes, created_at, folder } = p;
  // feat/agent-stand-in: while another agent stands in, the project is still set up for its own agent.
  const { agent, model, effort } = p.home_agent ? { agent: p.home_agent, model: p.home_model, effort: p.home_effort } : p;
  const task_level = LEVELS.includes(p.task_level) ? p.task_level : null;
  const sidebar_folder = folderNames.get(p.sidebar_folder_id) ?? null;
  // feat/idle-projects: whether "keep going" was on. A restore always turns it off (like the schedule) and says so.
  const keep_going = Boolean(p.keep_going);
  return { id, name, agent, task_prompt, model, effort, provider_sort, schedule, timezone, enabled, restore_mode, fresh_every, turn_limit, budget_usd, max_minutes, created_at, folder, sidebar_folder, task_level, keep_going };
}

export const backupFileName = () => `Claude Agent Runner backup ${now().slice(0, 10)}.zip`;

/**
 * Makes a backup. Returns the yazl ZipFile: read its outputStream, and listen to its "error" event (a file that
 * vanished while the ZIP was being written). Throws a plain message when the project files are too large together.
 */
export function makeBackup({ withFiles = false } = {}) {
  const projects = listProjects();
  const listed = new Map(withFiles ? projects.map((p) => [p.id, projectFiles(p.folder)]) : []);
  const fileBytes = [...listed.values()].reduce((sum, f) => sum + f.bytes, 0);
  if (fileBytes > filesLimitBytes()) throw tooLarge(fileBytes);
  const fileCount = [...listed.values()].reduce((sum, f) => sum + f.files.length, 0);
  if (zipEntries(projects.length, fileCount) > maxFiles()) throw tooManyFiles(fileCount);

  const memory = new Map(projects.map((p) => [p.id, listEntries(p.id).map((e) => ({ path: e.path, content: e.content, created_at: e.created_at, updated_at: e.updated_at }))]));
  const settings = Object.fromEntries(Object.keys(PORTABLE_SETTINGS).map((key) => [key, getSetting(key)]));
  const manifest = {
    app: BACKUP_APP,
    app_name: 'Claude Agent Runner',
    format: BACKUP_FORMAT,
    app_version: appVersion(),
    created_at: now(),
    made_by: SERVER_MODE ? 'web' : 'desktop',
    includes_files: withFiles,
    projects: projects.map((p) => {
      const line = { id: p.id, name: p.name, agent: p.home_agent || p.agent, memory_entries: memory.get(p.id).length };
      const files = listed.get(p.id);
      if (!files) return line;
      Object.assign(line, { folder_found: files.found, files: files.files.length, file_bytes: files.bytes });
      if (files.skipped.length) Object.assign(line, { files_left_out: files.skipped.slice(0, 50), files_left_out_count: files.skipped.length });
      return line;
    }),
    settings: Object.keys(settings),
    left_out: {
      secrets: [...Object.entries(SECRET_SETTINGS), ...Object.entries(OTHER_SECRETS)].map(([name, what]) => ({ name, what })),
      not_included: NOT_INCLUDED,
    },
  };

  const zip = new yazl.ZipFile();
  const mtime = new Date();
  const addJson = (name, data) => zip.addBuffer(Buffer.from(`${JSON.stringify(data, null, 2)}\n`), name, { mtime });
  addJson('manifest.json', manifest);
  addJson('settings.json', settings);
  const folderNames = new Map(listFolders().map((f) => [f.id, f.name]));
  addJson('projects.json', projects.map((p) => projectRecord(p, folderNames)));
  for (const p of projects) addJson(`memory/${p.id}.json`, memory.get(p.id));
  for (const [id, files] of listed) {
    for (const f of files.files) zip.addFile(f.full, `files/${id}/${f.rel}`, { mtime: f.mtime, compress: !STORED_EXTENSIONS.test(f.rel) });
  }
  zip.end();
  return zip;
}

// ---------- Receiving and reading a backup ----------

/**
 * Saves the uploaded backup (the request body) in a temporary file, without holding it in memory. Returns its path.
 * `liftTimeLimit()` ends the server's time limit for receiving a whole request (see src/server.js).
 */
async function receiveUpload(req, liftTimeLimit) {
  const limit = uploadLimitBytes();
  const tooBig = () => new BackupError(`This file is larger than a backup can be (${sizeText(limit)}).`, 413);
  if (Number(req.headers['content-length']) > limit) throw tooBig();
  const file = path.join(TMP_DIR, `${UPLOAD_PREFIX}${crypto.randomBytes(8).toString('hex')}.zip`);
  let received = 0;
  const count = new Transform({
    transform(chunk, encoding, done) {
      received += chunk.length;
      done(received > limit ? tooBig() : null, chunk);
    },
  });
  // A large upload may take hours (so the server's time limit for a whole request is lifted for it), but one that stops
  // arriving (a laptop closed, a connection lost) is ended, so that it never holds up the next restore.
  const idle = () => req.destroy(new BackupError('The backup file stopped arriving. Try again.', 408));
  req.setTimeout(uploadIdleMs(), idle);
  liftTimeLimit?.();
  try {
    await pipeline(req, count, fs.createWriteStream(file, { flags: 'wx' }));
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err instanceof BackupError ? err : new BackupError('The backup file did not arrive completely. Try again.');
  } finally {
    // The restore itself is quiet on the connection for a while: that must not end it.
    req.off('timeout', idle);
    req.socket?.setTimeout(0);
  }
  if (!received) {
    fs.rmSync(file, { force: true });
    throw new BackupError('Choose a backup file first (a ZIP file made with "Download backup").');
  }
  return file;
}

const WINDOWS = process.platform === 'win32';
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/**
 * The parts of a path inside a project's files, or null when a part could reach outside the project folder or is a
 * name this computer cannot store (on Windows for example "a:b" or "con").
 */
export function safeParts(rel) {
  const parts = String(rel).split('/');
  if (parts.at(-1) === '') parts.pop();
  if (!parts.length) return null;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[\\\0]/.test(part)) return null;
    // Longer than this computer can store as one name: 255 letters on Windows, 255 bytes on Linux and macOS.
    if ((WINDOWS ? part.length : Buffer.byteLength(part)) > 255) return null;
    if (WINDOWS && (/[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || WINDOWS_RESERVED.test(part))) return null;
  }
  return parts;
}

/** A link (symlink) stored in a ZIP made on Linux or a Mac: never restored. */
const isLink = (entry) => ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000;

/** How many values a JSON text holds at most: its commas, "{" and "[" outside strings. */
export function jsonValues(buffer) {
  let values = 0;
  let inString = false;
  for (let i = 0; i < buffer.length; i++) {
    const c = buffer[i];
    if (inString) {
      if (c === 0x5c) i++; // a backslash: the next character is part of the string
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x2c || c === 0x7b || c === 0x5b) values++;
  }
  return values;
}

async function readJsonEntry(zip, entry) {
  // Its size is known (yauzl checks it while reading): one buffer, filled as the parts arrive.
  const buffer = Buffer.allocUnsafe(entry.uncompressedSize);
  let size = 0;
  for await (const chunk of await zip.openReadStreamPromise(entry)) size += chunk.copy(buffer, size);
  const text = buffer.subarray(0, size);
  if (jsonValues(text) > JSON_VALUES_LIMIT) throw new BackupError(`This backup is damaged: ${entry.fileName} is too large.`);
  try {
    return JSON.parse(text.toString('utf8'));
  } catch {
    throw new BackupError(`This backup is damaged: ${entry.fileName} cannot be read.`);
  }
}

/** Turns what the ZIP reader found wrong into plain words. */
function zipProblem(err) {
  const message = String(err?.message ?? err);
  const unsafe = message.match(/^(?:absolute path|invalid relative path|invalid characters in fileName): (.*)$/);
  if (unsafe) return new BackupError(`This backup holds a file whose path leads outside its place (${unsafe[1]}). To be safe, nothing was restored.`);
  if (/end of central directory|not a zip|invalid signature|unexpected EOF/i.test(message)) return new BackupError(NOT_A_BACKUP);
  return new BackupError(`This backup is damaged and cannot be restored (${message}).`);
}

const LIST_NAME = /^(manifest|settings|projects)\.json$|^memory\/\d+\.json$/;
/** A project's number in a backup: a whole number above 0, or null. */
const backupNumber = (value) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};
const shortText = (value) => (typeof value === 'string' ? value.slice(0, 100) : null);

/**
 * The project files a backup's manifest names as left out when it was made (another program had them open, or they
 * are links): project id in the backup -> { count, files }.
 */
function leftOutWhenMade(manifest) {
  const out = new Map();
  for (const line of Array.isArray(manifest?.projects) ? manifest.projects : []) {
    const id = backupNumber(line?.id);
    const files = Array.isArray(line?.files_left_out) ? line.files_left_out.filter((f) => typeof f === 'string').slice(0, 50).map((f) => f.slice(0, 300)) : [];
    const count = Math.max(files.length, Number.isSafeInteger(line?.files_left_out_count) ? line.files_left_out_count : 0);
    if (id && count) out.set(id, { count, files });
  }
  return out;
}

/** The settings in a backup that a restore can apply: the portable ones, with plain values. */
function portableSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return {};
  const plain = (value) => ['string', 'number', 'boolean'].includes(typeof value) && String(value).length <= 200;
  const out = Object.fromEntries(Object.keys(PORTABLE_SETTINGS).filter((key) => key !== 'task_levels' && plain(settings[key])).map((key) => [key, settings[key]]));
  if (out.default_model && !out.claude_default_choice) out.claude_default_choice = legacyClaudeChoice(out.default_model);
  if (typeof settings.task_levels === 'string' && settings.task_levels.length <= 4096) {
    out.task_levels = JSON.stringify(parseTaskLevels(settings.task_levels));
  }
  return out;
}

/**
 * Reads and checks everything in a backup before anything is changed: its manifest, settings, projects and memory,
 * and the names and sizes of its project files. A backup that is damaged, too large or holds a path that leads
 * outside its place is refused as a whole. Returns what is in it; `memory(id)` reads the memory of one project again
 * when it is restored, so that a restore never holds the memory of all projects at once. `close()` closes the ZIP.
 */
async function readBackup(file) {
  let zip;
  try {
    zip = await yauzl.openPromise(file, { autoClose: false });
  } catch (err) {
    throw zipProblem(err);
  }
  try {
    return await checkBackup(zip);
  } catch (err) {
    zip.close();
    throw err instanceof BackupError ? err : zipProblem(err);
  }
}

async function checkBackup(zip) {
  const lists = new Map(); // name -> its entry in the ZIP, read once the whole ZIP has been looked through
  const files = new Map(); // project id in the backup -> number of files
  let fileBytes = 0;
  let entries = 0;
  for await (const entry of zip.eachEntry()) {
    if (++entries > maxFiles()) throw new BackupError(`This backup holds more than ${maxFiles()} files, more than can be restored.`, 413);
    const name = entry.fileName;
    if (LIST_NAME.test(name)) {
      if (entry.uncompressedSize > JSON_LIMIT_BYTES) throw new BackupError(`This backup is damaged: ${name} is too large.`);
      lists.set(name, entry);
    } else {
      const m = name.match(/^files\/(\d+)\/(.+)$/);
      if (!m) continue;
      fileBytes += entry.uncompressedSize;
      if (fileBytes > filesLimitBytes()) throw tooLarge(fileBytes);
      if (!name.endsWith('/')) files.set(Number(m[1]), (files.get(Number(m[1])) ?? 0) + 1);
    }
  }
  const read = (name) => (lists.has(name) ? readJsonEntry(zip, lists.get(name)) : undefined);
  const manifest = await read('manifest.json');
  if (manifest?.app !== BACKUP_APP) throw new BackupError(NOT_A_BACKUP);
  if (!(Number(manifest.format) <= BACKUP_FORMAT)) {
    throw new BackupError(`This backup was made by a newer version of the app (${shortText(manifest.app_version) ?? 'unknown'}). Update this app first, then restore it.`);
  }
  const projects = await read('projects.json');
  if (!Array.isArray(projects)) throw new BackupError('This backup is damaged: its list of projects cannot be read.');
  const settings = await read('settings.json');

  // Only the memory of the projects in the list counts (and is read), and all lists together have a limit.
  const memory = new Map(); // project id in the backup -> the entry of its memory list
  for (const raw of projects) {
    const id = backupNumber(raw?.id);
    if (id && lists.has(`memory/${id}.json`)) memory.set(id, lists.get(`memory/${id}.json`));
  }
  const main = ['manifest.json', 'settings.json', 'projects.json'].map((name) => lists.get(name)).filter(Boolean);
  const listBytes = [...main, ...memory.values()].reduce((sum, entry) => sum + entry.uncompressedSize, 0);
  if (listBytes > JSON_TOTAL_LIMIT_BYTES) {
    throw new BackupError(`The lists of projects and memory in this backup are ${sizeText(listBytes)} together, more than can be restored (${sizeText(JSON_TOTAL_LIMIT_BYTES)}).`, 413);
  }
  // Every memory list is checked now, one at a time, and read again when its project is restored.
  for (const entry of memory.values()) await readJsonEntry(zip, entry);

  return {
    manifest: {
      app_version: shortText(manifest.app_version),
      made_by: manifest.made_by,
      created_at: manifest.created_at,
      includes_files: manifest.includes_files,
      files_left_out: leftOutWhenMade(manifest),
    },
    projects,
    settings: portableSettings(settings),
    files,
    async memory(id) {
      if (!memory.has(id)) return [];
      const list = await readJsonEntry(zip, memory.get(id));
      return Array.isArray(list) ? list : [];
    },
    close: () => zip.close(),
  };
}

// ---------- Restoring ----------

const nameKey = (name) => String(name).trim().toLocaleLowerCase();
const isDate = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const limitOrNull = (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Math.max(0, Number(value)));

function cleanTimezone(timezone) {
  if (!timezone || typeof timezone !== 'string') return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return timezone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function cleanSchedule(schedule, timezone) {
  try {
    previewSchedule(schedule, timezone, 1);
    return schedule;
  } catch {
    return DEFAULT_SCHEDULE;
  }
}

/** A project from the backup, checked: { old_id, name, data } to restore, or { old_id, name, reason } to skip. */
function cleanRecord(raw) {
  // The name as it was (the app only trims a name), so that a restored project is called exactly what it was called;
  // a name longer than the app allows now is cut, never in the middle of a letter. `full_name` finds a project that is
  // here already under the whole name.
  const fullName = String(raw?.name ?? '').trim();
  let name = fullName.slice(0, MAX_NAME_LENGTH);
  if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
  const base = { old_id: backupNumber(raw?.id), name: name || '(no name)', full_name: fullName };
  if (!name) return { ...base, reason: 'It has no name.' };
  if (!projectAgent(raw.agent)) return { ...base, reason: `Its agent (${String(raw.agent)}) is not known to this version of the app.` };
  const agent = raw.agent;
  const timezone = cleanTimezone(raw.timezone);
  const efforts = EFFORTS[agent];
  return {
    ...base,
    data: {
      name,
      agent,
      task_prompt: typeof raw.task_prompt === 'string' && raw.task_prompt.trim() ? raw.task_prompt : DEFAULT_TASK_PROMPT,
      model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
      effort: agent === 'antigravity' ? (validEffortId(raw.effort) ? raw.effort : null) :
        efforts ? (efforts.options.includes(raw.effort) ? raw.effort : efforts.default) : null,
      provider_sort: agent === 'openrouter' && OPENROUTER_PROVIDER_SORTS.includes(raw.provider_sort) ? raw.provider_sort : 'automatic',
      schedule: cleanSchedule(raw.schedule, timezone),
      timezone,
      restore_mode: raw.restore_mode === 'git' ? 'git' : 'zip',
      fresh_every: Number.isInteger(raw.fresh_every) && raw.fresh_every >= 1 ? raw.fresh_every : 10,
      turn_limit: limitOrNull(raw.turn_limit),
      budget_usd: isSubscription(agent) ? null : limitOrNull(raw.budget_usd),
      max_minutes: limitOrNull(raw.max_minutes),
      created_at: isDate(raw.created_at) ? raw.created_at : now(),
      // The sidebar folder it was in (backups made before folders existed have none): one with that name here, or a new one.
      sidebar_folder: typeof raw.sidebar_folder === 'string' && cleanFolderName(raw.sidebar_folder) ? cleanFolderName(raw.sidebar_folder) : null,
      schedule_was_on: Boolean(raw.enabled),
      task_level: LEVELS.includes(raw.task_level) ? raw.task_level : null,
      // feat/idle-projects: "keep going" comes in switched off, like the schedule.
      keep_going_was_on: raw.keep_going === true || raw.keep_going === 1,
    },
  };
}

/** Puts a project's memory entries in as they were, with their dates. Returns { count, left_out }. */
function restoreMemory(projectId, entries) {
  const store = memoryStore(projectId, { changedBy: 'owner (backup)' });
  const setDates = db.prepare('UPDATE memory_entries SET created_at = ?, updated_at = ? WHERE project_id = ? AND path = ?');
  let count = 0;
  let leftOut = 0;
  for (const entry of entries) {
    try {
      if (typeof entry?.content !== 'string') throw new Error('no content');
      const entryPath = normalizePath(entry.path);
      store.save(entryPath, entry.content);
      const created = isDate(entry.created_at) ? entry.created_at : now();
      setDates.run(created, isDate(entry.updated_at) ? entry.updated_at : created, projectId, entryPath);
      count++;
    } catch {
      leftOut++;
    }
  }
  return { count, left_out: leftOut };
}

/**
 * Linux and Mac: a file that could be run where the backup was made (a script, gradlew, a git hook) can be run here
 * too. Only that is taken over from the ZIP; who may read or change the file stays as this computer sets it.
 */
function keepRunnable(target, entry) {
  const runnable = (entry.externalFileAttributes >>> 16) & 0o111;
  if (WINDOWS || !runnable) return;
  try {
    fs.chmodSync(target, (fs.statSync(target).mode | runnable) & 0o777);
  } catch {
    /* the file still works as a plain file */
  }
}

/**
 * Errors that concern only the name of one file: that file is left out, and the other files are still restored. Also a
 * name that clashes with another one in the backup: a file and a folder of the same name, or (on a computer that does
 * not tell upper and lower case apart) "Build" and "build/". The restore's own folder is new, so nothing else clashes.
 */
const NAME_ERRORS = new Set(['ENAMETOOLONG', 'EILSEQ', 'EINVAL', 'EEXIST', 'EISDIR', 'ENOTDIR']);

/**
 * Writes the project files of the projects to restore (`targets`: id in the backup -> { name, folder, files,
 * files_left_out }; the folder is in the restore's own folder until its project is added). Returns why it stopped
 * before the end (a full disk, a damaged file), or null.
 */
async function restoreFiles(file, targets, problems) {
  const zip = await yauzl.openPromise(file, { autoClose: false });
  let current = null;
  try {
    for await (const entry of zip.eachEntry()) {
      const m = entry.fileName.match(/^files\/(\d+)\/(.+)$/);
      const item = m && targets.get(Number(m[1]));
      if (!item) continue;
      current = item;
      const parts = safeParts(m[2]);
      const target = parts && path.join(item.folder, ...parts);
      if (!target || isLink(entry) || !isInside(target, item.folder)) {
        if (!entry.fileName.endsWith('/')) item.files_left_out.push(m[2]);
        continue;
      }
      if (entry.fileName.endsWith('/')) {
        try {
          fs.mkdirSync(target, { recursive: true });
        } catch (err) {
          if (!NAME_ERRORS.has(err.code)) throw err;
        }
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await pipeline(await zip.openReadStreamPromise(entry), fs.createWriteStream(target));
      } catch (err) {
        if (!NAME_ERRORS.has(err.code)) throw err;
        try {
          fs.rmSync(target, { force: true });
        } catch {
          /* it was never written */
        }
        item.files_left_out.push(m[2]);
        continue;
      }
      keepRunnable(target, entry);
      try {
        const date = entry.getLastModDate();
        fs.utimesSync(target, date, date);
      } catch {
        /* the date is not important */
      }
      item.files++;
    }
    return null;
  } catch (err) {
    problems.push(`Not all project files could be restored${current ? ` (stopped at "${current.name}")` : ''}: ${err.message}`);
    return err.message;
  } finally {
    zip.close();
  }
}

/**
 * The start of the name of a restore's own folder for the project files: hidden, next to the project folders (on the
 * same drive, so moving the files in takes no time and no extra room).
 */
const STAGING_PREFIX = '.restore-files-';
/** The whole name of such a folder (stagingFolder): only those are cleaned up, never a project's folder of a similar name. */
const STAGING_NAME = /^\.restore-files-[0-9a-f]{16}$/;
const UPLOAD_PREFIX = 'backup-upload-';

/**
 * Moves everything in `from` into the folder `to` (new and empty), also across drives. Nothing in it waits, so the app
 * cannot stop halfway between moving the files and adding their project. Windows may hold a file that was just
 * written for a moment (a virus scanner): that is tried again a few times.
 */
function moveInto(from, to) {
  for (const name of fs.readdirSync(from)) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(source, target);
        break;
      } catch (err) {
        if (err.code === 'EXDEV') {
          fs.cpSync(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
          try {
            fs.rmSync(source, { recursive: true, force: true, maxRetries: 3 });
          } catch {
            /* the copy is complete; the restore's own folder goes at the end anyway */
          }
          break;
        }
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200 * attempt);
      }
    }
  }
}

/** The mark of a running restore ({ pid, staging }), or null. src/cli.js reads it too. */
function readMark() {
  try {
    const mark = JSON.parse(fs.readFileSync(RESTORE_MARK, 'utf8'));
    return mark && typeof mark === 'object' ? mark : null;
  } catch {
    return null;
  }
}

function processRuns(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * At the start of the app: what a restore that was cut off left behind (the uploaded file, the project files not added
 * yet, its mark). No restore of this copy of the app runs before it has started, so all of it is left over; but when
 * the mark names another copy of the app that still runs on this computer, that one may be restoring: nothing is
 * touched then.
 */
export function cleanUpAfterRestore() {
  const mark = readMark();
  if (Number.isInteger(mark?.pid) && mark.pid !== process.pid && processRuns(mark.pid)) return;
  const folders = listProjects().map((p) => p.folder);
  const isStaging = (target) => STAGING_NAME.test(path.basename(target)) && !folders.some((f) => samePath(f, target) || isInside(f, target));
  const remove = (target) => {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      console.error(`Could not remove ${target}, which a restore left there: ${err.message}`);
    }
  };
  if (typeof mark?.staging === 'string' && path.isAbsolute(mark.staging) && isStaging(mark.staging)) remove(mark.staging);
  for (const dir of [TMP_DIR, PROJECTS_DIR]) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (isStaging(path.join(dir, name)) || (dir === TMP_DIR && name.startsWith(UPLOAD_PREFIX) && name.endsWith('.zip'))) remove(path.join(dir, name));
    }
  }
  remove(RESTORE_MARK);
}

const removeIfEmpty = (folder) => {
  try {
    if (folder && fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
  } catch {
    /* not there, or not empty */
  }
};

/** A setting's value in plain words, for the report. */
function settingText(key, value) {
  if (key === 'task_levels') {
    const levels = parseTaskLevels(value);
    return LEVELS.map((level) => {
      const { agent, model, effort, backup } = levels[level];
      const options = [model || 'default model', effort && `${effort} effort`, backup ? `${AGENTS[backup].label} backup` : 'no backup'];
      return `${LEVEL_LABELS[level]} → ${AGENTS[agent].label} (${options.filter(Boolean).join(', ')})`;
    }).join(' · ');
  }
  if (key === 'stand_in_order') {
    const order = parseStandInOrder(value);
    return order.length ? order.map((agent) => AGENTS[agent].label).join(', ') : 'none';
  }
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (['default_turn_limit', 'default_budget_usd', 'openrouter_default_budget_usd', 'openai_default_budget_usd', 'default_max_minutes'].includes(key) && Number(value) === 0) return 'no limit';
  if (['stuck_minutes', 'loop_repeats'].includes(key) && Number(value) === 0) return 'off';
  if (['default_budget_usd', 'monthly_cap_usd', 'openrouter_default_budget_usd', 'openrouter_monthly_cap_usd', 'openai_default_budget_usd', 'openai_monthly_cap_usd'].includes(key)) return `$${value}`;
  return String(value);
}

/** The first few names of a list of files, for the report. */
function fileList(files, count = files.length) {
  const shown = files.slice(0, 5);
  return [...shown, ...(count > shown.length ? ['…'] : [])].join(', ');
}

/** The new number of a project that could not keep its own, in plain words. */
function numberNote(oldId, newId, { last, holders, twice }) {
  if (oldId == null) return `It got number ${newId}.`;
  if (oldId > MAX_PROJECT_NUMBER) return `Number ${oldId} is larger than a project number can be here, so it got number ${newId}.`;
  if (twice) return `Number ${oldId} was in the backup twice, so this one got number ${newId}.`;
  const holder = holders.get(oldId);
  if (holder) return `Number ${oldId} belongs to "${holder}" here, so it got number ${newId}.`;
  return `Numbers up to ${last} were already given out here, and a number is never given out twice, so it got number ${newId}.`;
}

/** A new name for the restore's own folder for the project files, in `base` (where the project folders go). */
const stagingFolder = (base) => path.join(base, `${STAGING_PREFIX}${crypto.randomBytes(8).toString('hex')}`);

/**
 * Restores a backup file (see readBackup for the checks). `folderFor(name)` gives the new, empty folder for a project
 * (and throws a plain message when there is none). `folderByApp`: those folders are the app's own, as for a project
 * made in the app, so deleting such a project may delete its files too (src/projects.js deletableFolder). `staging`:
 * the restore's own folder for the project files until their project is added, on the same drive as the project
 * folders. Returns the report: imported, skipped, settings_changed, set_again and problems.
 */
export async function restoreBackup(file, { folderFor, folderByApp = false, staging = stagingFolder(TMP_DIR) }) {
  const backup = await readBackup(file);
  try {
    return await restoreFrom(backup, file, { folderFor, folderByApp, staging });
  } finally {
    backup.close();
  }
}

async function restoreFrom(backup, file, { folderFor, folderByApp, staging }) {
  const report = {
    from: {
      app_version: backup.manifest.app_version ?? null,
      made_by: backup.manifest.made_by === 'web' ? 'web' : 'desktop',
      created_at: isDate(backup.manifest.created_at) ? backup.manifest.created_at : null,
      includes_files: Boolean(backup.manifest.includes_files),
    },
    imported: [],
    skipped: [],
    settings_changed: [],
    set_again: [],
    problems: [],
  };

  // A restore never overwrites a project: a project whose name was here before this restore is skipped. Projects that
  // share a name in the backup all come along, as they were (the app allows that), each in a folder of its own.
  const here = listProjects();
  const names = new Set(here.map((p) => nameKey(p.name)));
  const planned = [];
  for (const record of backup.projects.map(cleanRecord)) {
    if (!record.data) report.skipped.push({ old_id: record.old_id, name: record.name, reason: record.reason });
    else if (names.has(nameKey(record.name)) || names.has(nameKey(record.full_name))) report.skipped.push({ old_id: record.old_id, name: record.name, reason: 'A project with this name is already here, so it was left as it is.' });
    else planned.push(record);
  }

  // A project keeps its number when that number was never given out here. Those go in first, lowest first, so that a
  // project which needs a new number never takes the number of one that comes later in the backup.
  const last = lastProjectNumber();
  const holders = new Map(here.map((p) => [p.id, p.name]));
  const claimed = new Set();
  for (const record of planned) {
    record.keep = record.old_id != null && record.old_id > last && record.old_id <= MAX_PROJECT_NUMBER && !claimed.has(record.old_id);
    record.twice = record.old_id != null && claimed.has(record.old_id);
    if (record.keep) claimed.add(record.old_id);
  }
  const order = [...planned.filter((r) => r.keep).sort((a, b) => a.old_id - b.old_id), ...planned.filter((r) => !r.keep)];

  // The project files are written first, into the restore's own folder, and the projects are added only when all their
  // files are there. So a restore that is cut off (the app stopped, for example for an update) or that stops early (a
  // full disk) adds no project: restoring again brings everything whole, with the same numbers. What a cut-off restore
  // left goes at the next start (cleanUpAfterRestore).
  const staged = new Map();
  for (const record of order) {
    if (backup.files.has(record.old_id) && !staged.has(record.old_id)) {
      staged.set(record.old_id, { name: record.data.name, folder: path.join(staging, String(record.old_id)), files: 0, files_left_out: [] });
    }
  }
  const restoredIds = new Set();
  const madeFolders = new Set(); // sidebar folders this restore made
  try {
    for (const item of staged.values()) fs.mkdirSync(item.folder, { recursive: true });
    const stopped = staged.size ? await restoreFiles(file, staged, report.problems) : null;
    // Some projects without their files would take numbers (and names) that the ones left behind need: none is added.
    const short = [...staged.entries()].find(([oldId, item]) => item.files + item.files_left_out.length < backup.files.get(oldId));
    const held = Boolean(stopped || short);
    const queue = held ? [] : [...order];
    if (held) {
      const why = stopped ?? `the files of "${short[1].name}" stopped arriving`;
      for (const record of order) {
        report.skipped.push({
          old_id: record.old_id,
          name: record.data.name,
          reason: `Not added: the project files could not all be restored (${why}). Restore this backup again once that is solved: then everything comes in whole.`,
        });
      }
    }

    for (const record of queue) {
      const { data } = record;
      // The files of one number in the backup go to one project only: the first with that number, or the one waiting for them.
      const item = staged.get(record.old_id);
      const files = item && !item.used && (!item.owner || item.owner === record) ? item : null;
      let project = null;
      let folder = null;
      let filled = false;
      try {
        folder = await folderFor(data.name);
        const entries = await backup.memory(record.old_id);
        // From here on nothing waits: whether the name and the number are still free, the files and the project, in
        // one go. Someone may have added a project while the files were written.
        // (Every project with this name that was here before was skipped when the restore was planned.)
        if (listProjects().some((p) => !restoredIds.has(p.id) && nameKey(p.name) === nameKey(data.name))) {
          removeIfEmpty(folder);
          report.skipped.push({ old_id: record.old_id, name: data.name, reason: 'A project with this name was added or renamed here while the backup was restored, so it was left as it is.' });
          continue;
        }
        if (record.keep && record.old_id <= lastProjectNumber()) {
          // Its number was given to a project made here meanwhile: it gets a new number after the other kept ones are
          // in, so that it never takes one of theirs.
          removeIfEmpty(folder);
          record.keep = false;
          record.taken = true;
          if (item) item.owner = record;
          queue.push(record);
          continue;
        }
        if (files) {
          files.used = true;
          filled = true;
          moveInto(files.folder, folder);
        }
        // Every schedule comes in switched off: the owner turns them on himself.
        project = createProject({ ...data, folder, folder_by_app: folderByApp, enabled: false }, { id: record.keep ? record.old_id : null, restoring: true });
        restoredIds.add(project.id);
        updateProject(project.id, { turn_limit: data.turn_limit, budget_usd: data.budget_usd, max_minutes: data.max_minutes });
        setProjectFields(project.id, { created_at: data.created_at });
        if (data.sidebar_folder) {
          const sidebarFolder = folderNamed(data.sidebar_folder);
          if (sidebarFolder.created) madeFolders.add(sidebarFolder.id);
          setSidebarFolder(project.id, sidebarFolder.id);
        }
        const memory = restoreMemory(project.id, entries);
        ensureStandardEntries(project.id);
        const line = {
          old_id: record.old_id,
          id: project.id,
          name: data.name,
          agent: data.agent,
          folder: getProject(project.id).folder,
          memory_entries: memory.count,
          files: files ? files.files : report.from.includes_files ? 0 : null,
          files_left_out: files ? files.files_left_out : [],
          schedule_was_on: data.schedule_was_on,
          keep_going_was_on: data.keep_going_was_on,
        };
        if (record.taken) line.number_note = `Number ${record.old_id} was given to a project made here while the backup was restored, so it got number ${project.id}.`;
        else if (!record.keep) line.number_note = numberNote(record.old_id, project.id, { last, holders, twice: record.twice });
        if (memory.left_out) report.problems.push(`"${data.name}": ${memory.left_out} memory entr${memory.left_out === 1 ? 'y' : 'ies'} could not be read and ${memory.left_out === 1 ? 'was' : 'were'} left out.`);
        report.imported.push(line);
      } catch (err) {
        try {
          if (project) deleteProject(project.id);
        } catch {
          /* it is named in the report as not restored */
        }
        try {
          // The folder was new and empty (folderFor): what is in it now came from this backup.
          if (filled) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
          else removeIfEmpty(folder);
        } catch (rmErr) {
          report.problems.push(`"${data.name}": its folder ${folder} could not be removed again (${rmErr.code ?? rmErr.message}). Delete that folder yourself.`);
        }
        report.skipped.push({ old_id: record.old_id, name: data.name, reason: `It could not be restored: ${err.message}` });
      }
    }
  } finally {
    // A folder made for a project that could not be restored after all is not left behind empty.
    for (const id of madeFolders) {
      try {
        if (!db.prepare('SELECT 1 FROM projects WHERE sidebar_folder_id = ? LIMIT 1').get(id)) deleteFolder(id);
      } catch {
        /* an empty folder in the sidebar: the owner can delete it */
      }
    }
    await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  for (const p of report.imported) {
    const whenMade = backup.manifest.files_left_out.get(p.old_id);
    if (whenMade) {
      report.problems.push(`"${p.name}": ${whenMade.count} file(s) were not in the backup (another program had them open when it was made, or they are links), so they are missing here: ${fileList(whenMade.files, whenMade.count)}`);
    }
    if (p.files_left_out.length) {
      report.problems.push(`"${p.name}": ${p.files_left_out.length} file(s) with names this computer cannot store were left out: ${fileList(p.files_left_out)}`);
    }
    delete p.files_left_out;
  }

  const previous = { default_model: getSetting('default_model'), claude_default_choice: getSetting('claude_default_choice') };
  if (backup.settings.claude_default_choice) saveClaudeChoice(backup.settings.claude_default_choice, backup.settings.default_model);
  for (const [key, label] of Object.entries(PORTABLE_SETTINGS)) {
    if (!(key in backup.settings)) continue;
    const before = previous[key] ?? getSetting(key);
    if (!Object.hasOwn(previous, key)) setSetting(key, backup.settings[key]);
    const after = getSetting(key);
    if (before !== after) report.settings_changed.push({ key, label, from: settingText(key, before), to: settingText(key, after) });
  }
  if (budgetPaused() && monthCost() < getSetting('monthly_cap_usd')) setSetting('budget_paused_month', '');

  if (report.imported.some((project) => project.agent === 'gemini')) {
    report.problems.push('Gemini was removed from the app, so the restored Gemini projects cannot run. Make a new project with Antigravity for that work.');
  }
  report.set_again = setAgain(report, backup.manifest);
  return report;
}

/** What the owner sets up again after a restore, in plain words. */
function setAgain(report, manifest) {
  const agents = new Set([...report.imported.map((p) => p.agent), ...listProjects().map((p) => p.agent)]);
  const lines = [];
  if (agents.has('claude') && !getSetting('api_key')) lines.push('The Claude API key: Settings → Claude. A backup never holds it.');
  if (agents.has('openrouter') && !getSetting('openrouter_key')) lines.push('Add your OpenRouter key in Settings → OpenRouter.');
  if (agents.has('openai') && !getSetting('openai_key')) lines.push('Add your OpenAI API key in Settings → OpenAI API.');
  if (report.imported.some((p) => p.agent === 'kimi')) {
    lines.push('If Kimi is signed out after the restore, open Settings → Kimi and press Sign in.');
  }
  if (report.imported.some((p) => p.agent === 'codex')) {
    lines.push('If ChatGPT is signed out after the restore, open Settings → ChatGPT and press Sign in.');
  }
  if (report.imported.some((p) => p.agent === 'antigravity')) {
    lines.push('If Antigravity is signed out after the restore, open Settings → Antigravity and press Sign in.');
  }
  const wasOn = report.imported.filter((p) => p.schedule_was_on && !projectRunBlock(p.agent)).map((p) => `"${p.name}"`);
  if (wasOn.length) lines.push(`Schedules: every restored schedule is switched off. Turn them on again under Scheduled tasks when you are ready: ${wasOn.join(', ')}.`);
  // feat/idle-projects
  const keptGoing = report.imported.filter((p) => p.keep_going_was_on && !projectRunBlock(p.agent)).map((p) => `"${p.name}"`);
  if (keptGoing.length) lines.push(`Keep going: it is switched off in every restored project. Turn it on again in the project's Setup tab when you are ready: ${keptGoing.join(', ')}.`);
  if (report.imported.length && (SERVER_MODE || manifest.made_by === 'web')) {
    lines.push('Claude Code: if it used the app this backup came from, connect it to this one (Settings → Claude Code).');
  }
  return lines;
}

let restoring = false;

/**
 * Receives an uploaded backup (the request body) and restores it. One restore at a time. Returns the report.
 * `options`: `folderFor` and `folderByApp` (see restoreBackup), `liftTimeLimit` (see receiveUpload) and `stagingBase`:
 * the folder the project folders go in (the restore's own folder for the files is made there).
 */
export async function importBackup(req, { liftTimeLimit, stagingBase = TMP_DIR, ...options }) {
  if (restoring) throw new BackupError('A backup is being restored right now. Wait until it has finished.', 409);
  restoring = true;
  let file = null;
  const staging = stagingFolder(stagingBase);
  try {
    // A mark that is still here was left over (one restore at a time, one copy of the app per data folder), for
    // example when its clean-up at the start was skipped: the files it names go now.
    const old = readMark();
    if (typeof old?.staging === 'string' && path.isAbsolute(old.staging) && STAGING_NAME.test(path.basename(old.staging))) {
      fs.rmSync(old.staging, { recursive: true, force: true, maxRetries: 3 });
    }
    // The mark says that a restore runs, and where its files are until their projects are added.
    fs.writeFileSync(RESTORE_MARK, JSON.stringify({ pid: process.pid, staging }));
    file = await receiveUpload(req, liftTimeLimit);
    return await restoreBackup(file, { ...options, staging });
  } finally {
    restoring = false;
    if (file) fs.rmSync(file, { force: true });
    fs.rmSync(RESTORE_MARK, { force: true });
  }
}
