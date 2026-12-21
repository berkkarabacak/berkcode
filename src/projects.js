import { claudeDefaultModel } from './anthropicApi.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, now, transaction } from './db.js';
import { getSetting } from './settings.js';
import { APP_ROOT, DATA_DIR, PROJECTS_DIR, isInside, samePath, canonicalPath } from './paths.js';
import { EFFORTS } from '../public/js/agents.js';
import { validEffortId, LEVELS } from '../public/js/taskLevels.js';
// feat/activity-log: a deleted project's days stay in the daily history.
import { snapshotProjectDays, keepDeletedProjectRows } from './dailyStats.js';

/**
 * Folders inside the app folder are stored relative to it, so the app folder can be copied to another
 * computer (or another place) and every project still finds its folder.
 */
export function storeFolder(folder) {
  const abs = path.resolve(String(folder));
  return isInside(abs, APP_ROOT) ? path.relative(APP_ROOT, canonicalPath(abs)) : abs;
}

/** Turns a stored folder back into a full path. Also finds folders that moved along with a Windows user folder. */
export function resolveFolder(stored) {
  if (!stored) return stored;
  if (!path.isAbsolute(stored)) return path.join(APP_ROOT, stored);
  if (fs.existsSync(stored)) return stored;
  // Copied to another computer: try the same place inside this user's folder (C:\Users\<someone else>\...).
  const match = stored.match(/^[a-zA-Z]:[\\/]Users[\\/][^\\/]+[\\/](.+)$/);
  if (match) {
    const candidate = path.join(os.homedir(), match[1]);
    if (fs.existsSync(candidate)) return candidate;
  }
  return stored;
}

/**
 * The agents a project can use. The owner chooses one at creation; the confirmed voice tool can change it later. While it is
 * out of usage or credit, another agent may do the work for a while (swapProjectAgent; home_agent is the own agent).
 */
export const AGENTS = {
  codex: { id: 'codex', label: 'ChatGPT', long: 'ChatGPT (Codex CLI, your ChatGPT subscription)', billing: 'subscription' },
  kimi: { id: 'kimi', label: 'Kimi', long: 'Kimi Code CLI (your Kimi subscription)', billing: 'subscription' },
  antigravity: { id: 'antigravity', label: 'Antigravity', long: 'Antigravity CLI (your Google AI plan)', billing: 'subscription' },
  openai: { id: 'openai', label: 'OpenAI API', long: 'OpenAI API (Codex CLI, your OpenAI platform credits)', billing: 'api' },
  claude: { id: 'claude', label: 'Claude', long: 'Claude (Anthropic API key)', billing: 'api' },
  openrouter: { id: 'openrouter', label: 'OpenRouter', long: 'OpenRouter (your OpenRouter credits)', billing: 'api' },
};

// Old projects and backups retain the original agent ID and billing history.
const retiredAgent = { label: 'Retired agent', long: 'Retired agent', billing: 'subscription' };
export const projectAgent = (agent) => agent === 'gemini' ? retiredAgent : Object.hasOwn(AGENTS, agent) ? AGENTS[agent] : undefined;
export const projectRunBlock = (agent) => agent === 'gemini'
  ? 'Gemini was removed from the app. Make a new project with Antigravity, which uses your Google AI plan.'
  : null;

export const KIMI_EFFORTS = EFFORTS.kimi.options;
/** Codex's reasoning levels; which of them a model offers is checked when a session starts. */
export const CODEX_EFFORTS = EFFORTS.codex.options;
export const OPENROUTER_PROVIDER_SORTS = ['automatic', 'throughput', 'price', 'latency'];
export { EFFORTS };
const ALL_EFFORTS = new Set(Object.values(EFFORTS).flatMap(({ options }) => options));
/** Agents covered by a subscription: no dollar budget, and their model is resolved when a session starts. */
export const isSubscription = (agent) => projectAgent(agent)?.billing === 'subscription';

// Columns the owner may change after creation. The ordinary Setup route still removes "agent"; the voice action allows it.
const COLUMNS = [
  'name', 'folder', 'task_prompt', 'agent', 'model', 'effort', 'provider_sort', 'schedule', 'timezone', 'enabled', 'restore_mode',
  'fresh_every', 'turn_limit', 'budget_usd', 'max_minutes',
  // feat/idle-projects: when nothing waits, continue the plan by itself (src/keepGoing.js).
  'keep_going',
];

function hydrate(row) {
  if (!row) return null;
  let schedule;
  try {
    schedule = JSON.parse(row.schedule);
  } catch {
    schedule = { type: 'daily', time: '09:00' };
  }
  const agent = projectAgent(row.agent) ? row.agent : 'claude';
  const folder = resolveFolder(row.folder);
  return {
    ...row,
    folder,
    folder_in_app: Boolean(folder) && isInside(folder, PROJECTS_DIR),
    folder_by_app: Boolean(row.folder_by_app),
    agent,
    schedule,
    enabled: Boolean(row.enabled),
    keep_going: Boolean(row.keep_going),
    fresh_pending: Boolean(row.fresh_pending),
    // 1: the owner asked for a fresh session; 2: the previous session ended with a problem (see runner.js).
    fresh_after_failure: row.fresh_pending === 2,
  };
}

export function getProject(id) {
  return hydrate(db.prepare('SELECT * FROM projects WHERE picture_provider IS NULL AND id = ?').get(Number(id)));
}

/** In the owner's order (dragged in the sidebar); projects never placed come first, by name. */
export function listProjects() {
  return db.prepare('SELECT * FROM projects WHERE picture_provider IS NULL ORDER BY position IS NOT NULL, position, name COLLATE NOCASE').all().map(hydrate);
}

/**
 * The owner dragged the projects into this order: `ids` from the top (all of them, in or out of sidebar folders: a
 * folder shows its projects in this order too). Numbers of projects that are not here (deleted meanwhile) are left
 * out; projects missing from `ids` (made meanwhile) come first again, as new ones do. With `move`
 * ({ project, folder }), or several `moves`, the projects are put in those sidebar folders (folder null: in none)
 * at the same time. The order and all folder changes are one transaction.
 */
export function setProjectOrder(ids, move = null, moves = []) {
  const known = new Set(db.prepare('SELECT id FROM projects WHERE picture_provider IS NULL').all().map((r) => r.id));
  const order = [...new Set(ids.map(Number))].filter((id) => known.has(id));
  const place = db.prepare('UPDATE projects SET position = ? WHERE id = ?');
  transaction(() => {
    for (const change of move ? [move] : moves) setSidebarFolder(change.project, change.folder);
    db.prepare('UPDATE projects SET position = NULL').run();
    order.forEach((id, i) => place.run(i, id));
  });
}

/** Puts a project in a sidebar folder (src/sidebarFolders.js), or in none with null. */
export function setSidebarFolder(projectId, folderId) {
  db.prepare('UPDATE projects SET sidebar_folder_id = ? WHERE id = ?').run(folderId == null ? null : Number(folderId), Number(projectId));
}

function serialize(key, value, agent) {
  if (key === 'schedule') return JSON.stringify(value);
  if (key === 'folder') return storeFolder(value);
  if (key === 'enabled' || key === 'keep_going') return value ? 1 : 0;
  if (key === 'fresh_every') return value === '' || value == null ? null : Math.max(1, Math.round(Number(value)));
  // The limits: empty means the default from Settings, 0 means no limit.
  if (['turn_limit', 'max_minutes'].includes(key)) return value === '' || value == null ? null : Math.max(0, Math.round(Number(value)));
  if (key === 'budget_usd') return value === '' || value == null ? null : Number(value) <= 0 ? 0 : Math.max(0.01, Number(value));
  // Which levels fit the project's agent is checked before saving (checkAgentOptions in server.js).
  if (key === 'effort') return (agent === 'antigravity' ? validEffortId(value) : ALL_EFFORTS.has(value)) ? value : null;
  if (key === 'provider_sort') return OPENROUTER_PROVIDER_SORTS.includes(value) ? value : 'automatic';
  return value == null || value === '' ? null : String(value);
}

/**
 * The highest project number ever given out in this database, deleted projects included. Numbers are never given out
 * twice (the table uses AUTOINCREMENT), so a number always means the same project here.
 */
export function lastProjectNumber() {
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'projects'").get()?.seq ?? 0;
  return Math.max(seq, db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM projects').get().m);
}

/**
 * The highest number a project can be given on purpose (restoring a backup). The numbers after it still fit easily: a
 * number beyond 2^53 could not be read back, and every list of projects would then fail.
 */
export const MAX_PROJECT_NUMBER = 1_000_000_000;
/** The longest project name, counted as the browser counts it (a restore cuts a longer one to this). */
export const MAX_NAME_LENGTH = 200;

/** A backup restore may keep its original agent and an unused project number above lastProjectNumber(). */
export function createProject(data, { id = null, restoring = false } = {}) {
  const { agent } = data;
  if (!(restoring ? projectAgent(agent) : Object.hasOwn(AGENTS, agent))) throw new Error('Choose which agent should work on the project.');
  if (id != null && !(Number.isSafeInteger(id) && id > lastProjectNumber() && id <= MAX_PROJECT_NUMBER)) throw new Error(`Project number ${id} is not free.`);
  const res = db
    .prepare(
      `INSERT INTO projects(${id == null ? '' : 'id, '}name, folder, folder_by_app, task_prompt, agent, model, effort, provider_sort, schedule, timezone, enabled, restore_mode, fresh_every, turn_limit, budget_usd, max_minutes, github_repo, github_base, created_by_kind, created_by, created_by_id, created_by_user_id, created_at, task_level)
       VALUES (${id == null ? '' : '?, '}?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ...(id == null ? [] : [id]),
      data.name || 'New project',
      storeFolder(data.folder),
      data.folder_by_app ? 1 : 0,
      data.task_prompt ?? '',
      agent,
      data.model || null,
      EFFORTS[agent] ? serialize('effort', data.effort || EFFORTS[agent].default, agent) : null,
      agent === 'openrouter' ? serialize('provider_sort', data.provider_sort || 'automatic') : 'automatic',
      JSON.stringify(data.schedule ?? { type: 'daily', time: '09:00' }),
      data.timezone || 'Europe/Istanbul',
      data.enabled ? 1 : 0,
      !data.github_repo && data.restore_mode === 'git' ? 'git' : 'zip',
      data.fresh_every ?? 10,
      serialize('turn_limit', data.turn_limit),
      isSubscription(agent) ? null : serialize('budget_usd', data.budget_usd),
      serialize('max_minutes', data.max_minutes),
      data.github_repo || null,
      data.github_base || null,
      data.created_by_kind ?? null,
      data.created_by ?? null,
      data.created_by_id ?? null,
      data.created_by_user_id ?? null,
      now(),
      LEVELS.includes(data.task_level) ? data.task_level : null
    );
  return getProject(Number(res.lastInsertRowid));
}

export function updateProject(id, data) {
  const current = 'effort' in data || 'model' in data || 'agent' in data ? getProject(id) : null;
  // feat/agent-stand-in: while another agent stands in, the owner's model and effort are for the project's own agent.
  const away = Boolean(current?.home_agent);
  const agent = data.agent ?? (away ? current.home_agent : current?.agent);
  const sets = [];
  const values = [];
  for (const key of COLUMNS) {
    if (key in data) {
      sets.push(`${away && (key === 'model' || key === 'effort') ? `home_${key}` : key} = ?`);
      values.push(serialize(key, data[key], agent));
    }
  }
  if ('agent' in data && current && data.agent !== current.agent) {
    sets.push('session_id = NULL', 'session_account_id = NULL', 'runs_on_session = 0', 'home_agent = NULL', 'home_model = NULL', 'home_effort = NULL', 'stand_in_since = NULL');
  }
  if ('enabled' in data && data.enabled) {
    sets.push('paused_reason = NULL', 'consecutive_failures = 0');
  }
  // feat/idle-projects: turning "keep going" on starts its checks afresh (only sessions from now on count) and clears
  // its note; the owner turning it off clears the note too. Saving it unchanged changes neither.
  if ('keep_going' in data && Boolean(data.keep_going) !== Boolean(getProject(id)?.keep_going)) {
    sets.push('keep_going_note = NULL');
    if (data.keep_going) {
      sets.push('keep_going_since = ?');
      values.push(now());
    }
  }
  // A folder the owner chose (in Setup, or moved into the app folder) is his: it is never deleted with the project.
  if ('folder' in data) sets.push('folder_by_app = 0');
  if (sets.length) db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...values, Number(id));
  return getProject(id);
}

export function setProjectFields(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  db.prepare(`UPDATE projects SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
    ...keys.map((k) => (typeof fields[k] === 'boolean' ? (fields[k] ? 1 : 0) : fields[k])),
    Number(id)
  );
}

// ---------- feat/agent-stand-in: another agent takes a project's new work for a while ----------
// Only src/availability.js and the runner call these, never the owner's own edits (updateProjectFromBody keeps
// refusing a change of agent). The project keeps its conversation, memory and limits; only the agent session starts
// fresh, with a hand-over (runner.js).

/** The thinking effort a project of `agent` stores: `effort` if that agent offers it, else the agent's default. */
export function effortFor(agent, effort) {
  if (!EFFORTS[agent]) return null;
  return serialize('effort', effort || EFFORTS[agent].default, agent) ?? EFFORTS[agent].default;
}

const sessionReset = { session_id: null, session_account_id: null, runs_on_session: 0 };

/**
 * Gives the project's new work to `to` ({ agent, model, effort }). The first swap remembers the project's own agent,
 * model and effort; a second swap while away keeps them. Returns the project as it is now.
 */
export function swapProjectAgent(projectId, to) {
  const p = getProject(projectId);
  const fields = { agent: to.agent, model: to.model || null, effort: effortFor(to.agent, to.effort), ...sessionReset };
  if (!p.home_agent) Object.assign(fields, { home_agent: p.agent, home_model: p.model ?? null, home_effort: p.effort ?? null, stand_in_since: now() });
  setProjectFields(projectId, fields);
  return getProject(projectId);
}

/** The project's own agent takes its work back. Returns the project as it is now. */
export function swapProjectHome(projectId) {
  const p = getProject(projectId);
  if (!p?.home_agent) return p;
  setProjectFields(projectId, {
    agent: p.home_agent, model: p.home_model ?? null, effort: p.home_effort ?? null, ...sessionReset,
    home_agent: null, home_model: null, home_effort: null, stand_in_since: null,
  });
  return getProject(projectId);
}

export function deleteProject(id) {
  snapshotProjectDays(Number(id)); // feat/activity-log: its runs go with it, so its days are written down first
  db.prepare('DELETE FROM projects WHERE id = ?').run(Number(id));
  keepDeletedProjectRows(Number(id)); // feat/activity-log: and they stay, even if its id is given out again
}

/**
 * Whether `project`'s folder may be deleted together with it: { folder } (its real path), { gone: true } when it is not
 * there any more, or { keep: why }. Only a folder the app made itself, directly in its projects folder, that is not a
 * link to another place and that none of the `others` projects uses. A folder the owner chose is never deleted.
 */
export function deletableFolder(project, others) {
  if (!project.folder_by_app) return { keep: 'The app did not make this folder itself: it was chosen for the project, so it is never deleted.' };
  try {
    if (fs.lstatSync(project.folder).isSymbolicLink()) return { keep: 'The folder is a link to another place, so it is not deleted.' };
  } catch (err) {
    if (err.code === 'ENOENT') return { gone: true };
    return { keep: `The folder could not be checked (${err.code ?? err.message}), so it is not deleted.` };
  }
  const real = canonicalPath(project.folder);
  const holdsApp = [APP_ROOT, DATA_DIR].some((dir) => samePath(dir, real) || isInside(dir, real));
  if (holdsApp || !samePath(path.dirname(real), PROJECTS_DIR)) return { keep: "The folder is not one of the app's own project folders, so it is not deleted." };
  const shared = others.find((o) => samePath(o.folder, real) || isInside(o.folder, real) || isInside(real, o.folder));
  if (shared) return { keep: `The project "${shared.name}" uses this folder too, so it is not deleted.` };
  return { folder: real };
}

/** One limit: the project's own, else the default from Settings. 0 means no limit, given as null. */
function limitOf(own, setting) {
  const n = Number(own ?? getSetting(setting));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Effective per-run limits: project overrides, else global defaults; null means no limit.
 * Subscription agents have no dollar budget; their model is resolved at run time when not set.
 */
export function effectiveLimits(project) {
  const subscription = isSubscription(project.agent);
  const efforts = EFFORTS[project.agent];
  return {
    model: project.model || (project.agent === 'claude' ? claudeDefaultModel() : null),
    effort: project.agent === 'antigravity' ? serialize('effort', project.effort, project.agent) :
      efforts ? (efforts.options.includes(project.effort) ? project.effort : efforts.default) : null,
    providerSort: project.agent === 'openrouter' && OPENROUTER_PROVIDER_SORTS.includes(project.provider_sort) && project.provider_sort !== 'automatic' ? project.provider_sort : null,
    maxTurns: limitOf(project.turn_limit, 'default_turn_limit'),
    budgetUsd: subscription ? null : limitOf(project.budget_usd,
      project.agent === 'openrouter' ? 'openrouter_default_budget_usd' : project.agent === 'openai' ? 'openai_default_budget_usd' : 'default_budget_usd'),
    maxMinutes: limitOf(project.max_minutes, 'default_max_minutes'),
  };
}

function monthStartIso() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
}

export function monthCost(projectId = null) {
  const row = projectId
    ? db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE started_at >= ? AND project_id = ?').get(monthStartIso(), Number(projectId))
    : db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE started_at >= ? AND COALESCE(agent, 'claude') NOT IN ('openrouter', 'openai')").get(monthStartIso());
  return row.c;
}

export function currentMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function openRouterMonthCost() {
  return db.prepare('SELECT cost_usd FROM openrouter_spending WHERE month = ?').get(currentMonthKey())?.cost_usd ?? 0;
}

export function openAiMonthCost() {
  return db.prepare('SELECT cost_usd FROM openai_spending WHERE month = ?').get(currentMonthKey())?.cost_usd ?? 0;
}

export function budgetPaused(agent = 'claude') {
  if (agent === 'openrouter') return openRouterMonthCost() >= getSetting('openrouter_monthly_cap_usd') - 1e-9;
  if (agent === 'openai') return openAiMonthCost() >= getSetting('openai_monthly_cap_usd') - 1e-9;
  return getSetting('budget_paused_month') === currentMonthKey();
}

export function monthlyCapReached(agent) {
  if (agent === 'openrouter' || agent === 'openai') return budgetPaused(agent);
  if (agent !== 'claude') return false;
  const cap = getSetting('monthly_cap_usd');
  return budgetPaused() || (cap > 0 && monthCost() >= cap);
}
