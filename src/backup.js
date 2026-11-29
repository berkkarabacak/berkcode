// "Move or back up": one ZIP file with the app's settings (never its secrets), every project with its memory and, when
// asked, its files. Restored into another copy of the app (another computer, or the web version), the projects come
// back under their old numbers where those are free here, with their schedules switched off. Run history,
// conversations and the agents' logins stay out.
//
// The ZIP holds manifest.json (what is in it, and what was left out), settings.json, projects.json, memory/<id>.json
// (the memory entries of project <id> as they were, with their dates) and, only when asked, files/<id>/... (the
// project's files, without node_modules folders).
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
  budgetPaused, AGENTS, EFFORTS, isSubscription,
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
  "Each computer's own settings: the port, Start with Windows and the icon next to the clock.",
];

const MB = 1024 * 1024;
/** The project files of one backup, together. RUNNER_BACKUP_FILES_LIMIT_MB changes it (the tests use a small one). */
export const filesLimitBytes = () => (Number(process.env.RUNNER_BACKUP_FILES_LIMIT_MB) || 2048) * MB;
/** An uploaded backup: its project files, plus room for the rest. */
export const uploadLimitBytes = () => filesLimitBytes() + 256 * MB;
const JSON_LIMIT_BYTES = 64 * MB;
const MAX_ENTRIES = 200_000;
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
const NOT_A_BACKUP = 'This file is not a backup of Claude Agent Runner. Choose a ZIP file made with "Download backup".';

// ---------- Making a backup ----------

/** A project's files for a backup: everything except node_modules folders (.git stays). Links are not followed. */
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
      if (item.isDirectory()) {
        if (item.name !== 'node_modules') walk(full, relPath);
      } else if (item.isFile()) {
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
  if (withFiles) {
    for (const p of projects) {
      const f = projectFiles(p.folder);
      fileBytes += f.bytes;
      fileCount += f.files.length;
    }
  }
  return {
    projects: projects.length,
    with_files: withFiles,
    file_count: fileCount,
    file_bytes: fileBytes,
    limit_bytes: filesLimitBytes(),
    too_large: fileBytes > filesLimitBytes(),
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
      if (files.skipped.length) line.files_left_out = files.skipped.slice(0, 50);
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

/** Saves the uploaded backup (the request body) in a temporary file, without holding it in memory. Returns its path. */
async function receiveUpload(req) {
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
  try {
    await pipeline(req, count, fs.createWriteStream(file, { flags: 'wx' }));
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err instanceof BackupError ? err : new BackupError('The backup file did not arrive completely. Try again.');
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

async function readJsonEntry(zip, entry) {
  const chunks = [];
  for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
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

/**
 * Reads and checks everything in a backup before anything is changed: its manifest, settings, projects and memory,
 * and the names and sizes of its project files. A backup that is damaged, too large or holds a path that leads
 * outside its place is refused as a whole.
 */
async function readBackup(file) {
  let zip;
  try {
    zip = await yauzl.openPromise(file, { autoClose: false });
  } catch (err) {
    throw zipProblem(err);
  }
  const json = new Map();
  const files = new Map(); // project id in the backup -> number of files
  let fileBytes = 0;
  let entries = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      if (++entries > MAX_ENTRIES) throw new BackupError(`This backup holds more than ${MAX_ENTRIES} files, more than can be restored.`);
      const name = entry.fileName;
      if (/^(manifest|settings|projects)\.json$|^memory\/\d+\.json$/.test(name)) {
        if (entry.uncompressedSize > JSON_LIMIT_BYTES) throw new BackupError(`This backup is damaged: ${name} is too large.`);
        json.set(name, await readJsonEntry(zip, entry));
      } else {
        const m = name.match(/^files\/(\d+)\/(.+)$/);
        if (!m) continue;
        fileBytes += entry.uncompressedSize;
        if (fileBytes > filesLimitBytes()) throw tooLarge(fileBytes);
        if (!name.endsWith('/')) files.set(Number(m[1]), (files.get(Number(m[1])) ?? 0) + 1);
      }
    }
  } catch (err) {
    throw err instanceof BackupError ? err : zipProblem(err);
  } finally {
    zip.close();
  }
  const manifest = json.get('manifest.json');
  if (manifest?.app !== BACKUP_APP) throw new BackupError(NOT_A_BACKUP);
  if (!(Number(manifest.format) <= BACKUP_FORMAT)) {
    throw new BackupError(`This backup was made by a newer version of the app (${manifest.app_version ?? 'unknown'}). Update this app first, then restore it.`);
  }
  const projects = json.get('projects.json');
  if (!Array.isArray(projects)) throw new BackupError('This backup is damaged: its list of projects cannot be read.');
  const settings = json.get('settings.json');
  const memory = new Map();
  for (const [name, entriesOf] of json) {
    const m = name.match(/^memory\/(\d+)\.json$/);
    if (m && Array.isArray(entriesOf)) memory.set(Number(m[1]), entriesOf);
  }
  return { manifest, projects, settings: settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {}, memory, files };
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
  const id = Number(raw?.id);
  const name = String(raw?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const base = { old_id: Number.isInteger(id) && id > 0 ? id : null, name: name || '(no name)' };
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

/** The new number of a project that could not keep its own, in plain words. */
function numberNote(oldId, newId, { last, holders, twice }) {
  if (oldId == null) return `It got number ${newId}.`;
  if (twice) return `Number ${oldId} was in the backup twice, so this one got number ${newId}.`;
  const holder = holders.get(oldId);
  if (holder) return `Number ${oldId} belongs to "${holder}" here, so it got number ${newId}.`;
  return `Numbers up to ${last} were already given out here, and a number is never given out twice, so it got number ${newId}.`;
}

/**
 * Restores a backup file (see readBackup for the checks). `folderFor(name)` gives the new, empty folder for a project
 * (and throws a plain message when there is none). Returns the report: imported, skipped, settings_changed, set_again
 * and problems.
 */
export async function restoreBackup(file, { folderFor }) {
  const backup = await readBackup(file);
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

  // A restore never overwrites a project: a project whose name is already here is skipped.
  const here = listProjects();
  const names = new Set(here.map((p) => nameKey(p.name)));
  const planned = [];
  for (const record of backup.projects.map(cleanRecord)) {
    if (!record.data) report.skipped.push({ old_id: record.old_id, name: record.name, reason: record.reason });
    else if (names.has(nameKey(record.name))) report.skipped.push({ old_id: record.old_id, name: record.name, reason: 'A project with this name is already here, so it was left as it is.' });
    else {
      names.add(nameKey(record.name));
      planned.push(record);
    }
  }

  // A project keeps its number when that number was never given out here. Those go in first, lowest first, so that a
  // project which needs a new number never takes the number of one that comes later in the backup.
  const last = lastProjectNumber();
  const holders = new Map(here.map((p) => [p.id, p.name]));
  const claimed = new Set();
  for (const record of planned) {
    record.keep = record.old_id != null && record.old_id > last && !claimed.has(record.old_id);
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
      project = createProject({ ...data, folder, enabled: false }, { id: record.keep ? record.old_id : null });
      updateProject(project.id, { turn_limit: data.turn_limit, budget_usd: data.budget_usd, max_minutes: data.max_minutes });
      setProjectFields(project.id, { created_at: data.created_at });
      const memory = restoreMemory(project.id, backup.memory.get(record.old_id) ?? []);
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
    if (p.files_left_out.length) {
      report.problems.push(`"${p.name}": ${p.files_left_out.length} file(s) with names this computer cannot store were left out: ${p.files_left_out.slice(0, 5).join(', ')}${p.files_left_out.length > 5 ? ', …' : ''}`);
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

/** Receives an uploaded backup (the request body) and restores it. One restore at a time. Returns the report. */
export async function importBackup(req, options) {
  if (restoring) throw new BackupError('A backup is being restored right now. Wait until it has finished.', 409);
  restoring = true;
  let file = null;
  try {
    file = await receiveUpload(req);
    return await restoreBackup(file, options);
  } finally {
    restoring = false;
    if (file) fs.rmSync(file, { force: true });
  }
}
