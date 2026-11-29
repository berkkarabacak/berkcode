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
import { TMP_DIR, appVersion, isInside } from './paths.js';
import { SERVER_MODE } from './serverMode.js';
import { getSetting, setSetting } from './settings.js';
import {
  listProjects, getProject, createProject, updateProject, setProjectFields, deleteProject, lastProjectNumber, monthCost,
  budgetPaused, AGENTS, EFFORTS, isSubscription, MAX_PROJECT_NUMBER,
} from './projects.js';
import { listEntries, memoryStore, ensureStandardEntries, normalizePath } from './memory.js';
import { previewSchedule } from './scheduler.js';
import { STORED_EXTENSIONS } from './restorePoints.js';
import { DEFAULT_TASK_PROMPT } from './templates.js';

export const BACKUP_APP = 'claude-agent-runner';
export const BACKUP_FORMAT = 1;

/** Settings that move along: the owner's choices for runs and spending. */
export const PORTABLE_SETTINGS = {
  default_model: 'Default Claude model',
  default_turn_limit: 'Step limit per run',
  default_budget_usd: 'Budget per run (Claude)',
  default_max_minutes: 'Time limit per run (minutes)',
  monthly_cap_usd: 'Monthly budget cap for Claude',
  stuck_minutes: 'Stop a stuck run after (minutes without any sign of work)',
  loop_repeats: 'Stop a run that does the same thing (times in a row)',
  catch_up_missed: 'Run once at startup if a scheduled run was missed',
  backup_size_limit_mb: 'Backup size limit for restore points (MB)',
};
/** Secrets: never in a backup. The manifest names them, so that a restore can say what to set again. */
export const SECRET_SETTINGS = {
  api_key: 'The Claude API key',
  key_file_hash: 'The fingerprint of the Claude API key file',
  access_password_hash: 'The sign-in password of the web version (kept only as a hash)',
};
/** Settings that belong to one computer, or to the app's own bookkeeping: they stay where they are. */
export const LOCAL_SETTINGS = [
  'api_key_source', 'port', 'start_with_windows', 'tray_icon', 'autostart_prompted', 'budget_paused_month', 'heartbeat',
  'db_recovered', 'copy_settings_hash',
];
/** Other secrets that are never in a backup (they are not settings). */
const OTHER_SECRETS = {
  sessions: 'The signed-in browsers of the web version',
  access_tokens: 'The access tokens for Claude Code',
  kimi_login: 'The Kimi Code CLI login',
  codex_login: 'The ChatGPT login (Codex CLI)',
};
const NOT_INCLUDED = [
  'Run history and conversations.',
  "The agents' sessions: the first run of each project after a restore starts a fresh session, and the project memory carries the work over.",
  'The logins of Kimi and ChatGPT (Codex CLI), the Claude API key and the sign-in password.',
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

/** A project as a backup keeps it: how the owner set it up, not what happened in it. */
function projectRecord(p) {
  const { id, name, agent, task_prompt, model, effort, schedule, timezone, enabled, restore_mode, fresh_every, turn_limit, budget_usd, max_minutes, created_at, folder } = p;
  return { id, name, agent, task_prompt, model, effort, schedule, timezone, enabled, restore_mode, fresh_every, turn_limit, budget_usd, max_minutes, created_at, folder };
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
      const line = { id: p.id, name: p.name, agent: p.agent, memory_entries: memory.get(p.id).length };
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
  addJson('projects.json', projects.map(projectRecord));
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
  const file = path.join(TMP_DIR, `backup-upload-${crypto.randomBytes(8).toString('hex')}.zip`);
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
  return Object.fromEntries(Object.keys(PORTABLE_SETTINGS).filter((key) => plain(settings[key])).map((key) => [key, settings[key]]));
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
  // The name as it was (the app only trims a name), so that a restored project is called exactly what it was called.
  const name = String(raw?.name ?? '').trim().slice(0, 200);
  const base = { old_id: backupNumber(raw?.id), name: name || '(no name)' };
  if (!name) return { ...base, reason: 'It has no name.' };
  if (!AGENTS[raw.agent]) return { ...base, reason: `Its agent (${String(raw.agent)}) is not known to this version of the app.` };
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
      effort: efforts ? (efforts.options.includes(raw.effort) ? raw.effort : efforts.default) : null,
      schedule: cleanSchedule(raw.schedule, timezone),
      timezone,
      restore_mode: raw.restore_mode === 'git' ? 'git' : 'zip',
      fresh_every: Number.isInteger(raw.fresh_every) && raw.fresh_every >= 1 ? raw.fresh_every : 10,
      turn_limit: limitOrNull(raw.turn_limit),
      budget_usd: isSubscription(agent) ? null : limitOrNull(raw.budget_usd),
      max_minutes: limitOrNull(raw.max_minutes),
      created_at: isDate(raw.created_at) ? raw.created_at : now(),
      schedule_was_on: Boolean(raw.enabled),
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

/** Writes the project files of the restored projects (`targets`: id in the backup -> its line in the report). */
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
        fs.mkdirSync(target, { recursive: true });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await pipeline(await zip.openReadStreamPromise(entry), fs.createWriteStream(target));
      keepRunnable(target, entry);
      try {
        const date = entry.getLastModDate();
        fs.utimesSync(target, date, date);
      } catch {
        /* the date is not important */
      }
      item.files++;
    }
  } catch (err) {
    problems.push(`Not all project files could be restored${current ? ` (stopped at "${current.name}")` : ''}: ${err.message}`);
  } finally {
    zip.close();
  }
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
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (['default_turn_limit', 'default_budget_usd', 'default_max_minutes'].includes(key) && Number(value) === 0) return 'no limit';
  if (['stuck_minutes', 'loop_repeats'].includes(key) && Number(value) === 0) return 'off';
  if (['default_budget_usd', 'monthly_cap_usd'].includes(key)) return `$${value}`;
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

/**
 * Restores a backup file (see readBackup for the checks). `folderFor(name)` gives the new, empty folder for a project
 * (and throws a plain message when there is none). `folderByApp`: those folders are the app's own, as for a project made in
 * the app, so deleting such a project may delete its files too (src/projects.js deletableFolder). Returns the report: imported, skipped, settings_changed, set_again
 * and problems.
 */
export async function restoreBackup(file, { folderFor, folderByApp = false }) {
  const backup = await readBackup(file);
  try {
    return await restoreFrom(backup, file, folderFor, folderByApp);
  } finally {
    backup.close();
  }
}

async function restoreFrom(backup, file, folderFor, folderByApp) {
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
    else if (names.has(nameKey(record.name))) report.skipped.push({ old_id: record.old_id, name: record.name, reason: 'A project with this name is already here, so it was left as it is.' });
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

  for (const record of order) {
    const { data } = record;
    let project = null;
    let folder = null;
    try {
      folder = await folderFor(data.name);
      // Every schedule comes in switched off: the owner turns them on himself.
      project = createProject({ ...data, folder, folder_by_app: folderByApp, enabled: false }, { id: record.keep ? record.old_id : null });
      updateProject(project.id, { turn_limit: data.turn_limit, budget_usd: data.budget_usd, max_minutes: data.max_minutes });
      setProjectFields(project.id, { created_at: data.created_at });
      const memory = restoreMemory(project.id, await backup.memory(record.old_id));
      ensureStandardEntries(project.id);
      const line = {
        old_id: record.old_id,
        id: project.id,
        name: data.name,
        agent: data.agent,
        folder: getProject(project.id).folder,
        memory_entries: memory.count,
        files: report.from.includes_files || backup.files.has(record.old_id) ? 0 : null,
        files_left_out: [],
        schedule_was_on: data.schedule_was_on,
      };
      if (!record.keep) line.number_note = numberNote(record.old_id, project.id, { last, holders, twice: record.twice });
      if (memory.left_out) report.problems.push(`"${data.name}": ${memory.left_out} memory entr${memory.left_out === 1 ? 'y' : 'ies'} could not be read and ${memory.left_out === 1 ? 'was' : 'were'} left out.`);
      report.imported.push(line);
    } catch (err) {
      if (project) deleteProject(project.id);
      removeIfEmpty(folder);
      report.skipped.push({ old_id: record.old_id, name: data.name, reason: `It could not be restored: ${err.message}` });
    }
  }

  const targets = new Map(report.imported.filter((p) => backup.files.has(p.old_id)).map((p) => [p.old_id, p]));
  if (targets.size) await restoreFiles(file, targets, report.problems);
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

  for (const [key, label] of Object.entries(PORTABLE_SETTINGS)) {
    if (!(key in backup.settings)) continue;
    const before = getSetting(key);
    setSetting(key, backup.settings[key]);
    const after = getSetting(key);
    if (before !== after) report.settings_changed.push({ key, label, from: settingText(key, before), to: settingText(key, after) });
  }
  if (budgetPaused() && monthCost() < getSetting('monthly_cap_usd')) setSetting('budget_paused_month', '');

  report.set_again = setAgain(report, backup.manifest);
  return report;
}

/** What the owner sets up again after a restore, in plain words. */
function setAgain(report, manifest) {
  const agents = new Set([...report.imported.map((p) => p.agent), ...listProjects().map((p) => p.agent)]);
  const lines = [];
  if (agents.has('claude') && !getSetting('api_key')) lines.push('The Claude API key: Settings → Claude API key. A backup never holds it.');
  if (report.imported.some((p) => p.agent === 'kimi')) {
    lines.push(SERVER_MODE
      ? 'Kimi: its login is not in a backup. If the Kimi projects say Kimi is not logged in, the server\'s administrator logs it in once (see Settings).'
      : 'Kimi: its login is not in a backup. If Settings → Kimi Code CLI says it is not logged in on this computer, press "Log in to Kimi".');
  }
  if (report.imported.some((p) => p.agent === 'codex')) {
    lines.push(SERVER_MODE
      ? 'ChatGPT: its login is not in a backup. If the ChatGPT projects say it is not signed in, the server\'s administrator signs it in once (see Settings).'
      : 'ChatGPT: its login is not in a backup. If Settings → ChatGPT (Codex CLI) says it is not signed in on this computer, press "Log in with ChatGPT".');
  }
  const wasOn = report.imported.filter((p) => p.schedule_was_on).map((p) => `"${p.name}"`);
  if (wasOn.length) lines.push(`Schedules: every restored schedule is switched off. Turn them on again under Scheduled tasks when you are ready: ${wasOn.join(', ')}.`);
  if (report.imported.length && (SERVER_MODE || manifest.made_by === 'web')) {
    lines.push('Claude Code: if it used the app this backup came from, connect it to this one (Settings → Use from Claude Code).');
  }
  return lines;
}

let restoring = false;

/**
 * Receives an uploaded backup (the request body) and restores it. One restore at a time. Returns the report.
 * `options`: `folderFor` and `folderByApp` (see restoreBackup) and `liftTimeLimit` (see receiveUpload).
 */
export async function importBackup(req, { liftTimeLimit, ...options }) {
  if (restoring) throw new BackupError('A backup is being restored right now. Wait until it has finished.', 409);
  restoring = true;
  let file = null;
  try {
    file = await receiveUpload(req, liftTimeLimit);
    return await restoreBackup(file, options);
  } finally {
    restoring = false;
    if (file) fs.rmSync(file, { force: true });
  }
}
