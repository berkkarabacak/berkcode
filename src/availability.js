// feat/agent-stand-in: which agents can take new work right now, and who takes a project's work when its own agent is
// out of usage (subscriptions), reached its monthly cap, or is out of credit (Claude, OpenRouter).
// It reads only the database and the in-memory status caches: it never starts a CLI check while a run is decided.
// It must NOT import runner.js (runner.js, status.js and scheduler.js import this module or each other).
import { db } from './db.js';
import { emit } from './events.js';
import { getSetting } from './settings.js';
import { AGENTS, effortFor, getProject, monthlyCapReached } from './projects.js';
import { accountsFor, extraAccountHome, isResting, subscriptionStatus } from './accounts.js';
import { recordAgentEvent } from './agentEvents.js';
import { getTaskLevels } from './taskLevels.js';
import { peekCodexStatus, codexStatusAge, peekOpenAiStatus, openAiStatus, openAiStatusAge } from './agents/codexInfo.js';
import { peekKimiStatus, kimiStatusAge } from './agents/kimiInfo.js';
import { peekAntigravityStatus, antigravityStatusAge } from './agents/antigravityInfo.js';
import { checkOpenRouterKey } from './openrouterApi.js';
import { checkOpenAiKey } from './openaiApi.js';
import { redact } from './redact.js';
import { STAND_IN_AGENTS, HELD_WAITING_PREFIX, parseStandInOrder, localWhen, untilText, outageText, outWords } from '../public/js/availability.js';
import { LEVELS } from '../public/js/taskLevels.js';

// The time words and the start of a waiting message's held_reason are shared with the pages (public/js/availability.js).
export { STAND_IN_AGENTS, HELD_WAITING_PREFIX, localWhen, untilText, outageText };

const MINUTE = 60_000;
/** A rest that ends this soon is waited for: no other agent takes over for a few minutes. */
export const SHORT_REST_MS = 5 * MINUTE;
/** The project's own agent takes its work back once it has been available this long ... */
export const BACK_HOME_AVAILABLE_MS = 10 * MINUTE;
/** ... and the other agent has had the work at least this long (so short outages do not swap back and forth). */
export const BACK_HOME_AWAY_MS = 30 * MINUTE;
const CREDIT_HOLD_MINUTES = 360;
const CREDIT_HOLD_MAX_MINUTES = 1440;
const STATUS_REFRESH_MS = 10 * MINUTE;

const STATUS = {
  codex: { peek: peekCodexStatus, age: codexStatusAge },
  kimi: { peek: peekKimiStatus, age: kimiStatusAge },
  antigravity: { peek: peekAntigravityStatus, age: antigravityStatusAge },
};
const label = (agent) => AGENTS[agent]?.label ?? agent;
const startedAt = Date.now();

const iso = (ms) => (ms == null || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString());

function nextMonthStart(now) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
}

// ---------- Credit holds (Claude, OpenRouter) ----------

const getHold = db.prepare('SELECT * FROM agent_holds WHERE agent = ?');
const deleteHold = db.prepare('DELETE FROM agent_holds WHERE agent = ?');
const lastCreditOut = db.prepare("SELECT at, until FROM agent_events WHERE agent = ? AND kind IN ('credit_out', 'refused_out') ORDER BY id DESC LIMIT 1");
const upsertHold = db.prepare(`INSERT INTO agent_holds (agent, reason, until, until_known, set_at, hold_minutes, run_id, detail)
  VALUES (?, ?, ?, 0, ?, ?, ?, ?)
  ON CONFLICT(agent) DO UPDATE SET reason = excluded.reason, until = excluded.until, until_known = 0, set_at = excluded.set_at,
    hold_minutes = excluded.hold_minutes, run_id = excluded.run_id, detail = excluded.detail`);

/** The agent's hold row (also an expired one, until it is cleared), or null. */
export function agentHold(agent) {
  return getHold.get(agent) ?? null;
}

function activeHold(agent, now) {
  const hold = getHold.get(agent);
  return hold && (hold.until == null || hold.until > now) ? hold : null;
}

/**
 * The agent ran out of credit (`reason` 'credit'), or OpenAI refuses it coding agents for now ('refused'): it takes no
 * new work for 6 hours, doubling for every new hold within 24 hours of the previous one, up to 24 hours. A hold that
 * is still on is kept as it is. Returns the hold.
 */
export function setCreditHold(agent, { runId = null, projectId = null, detail = null, reason = 'credit' } = {}, now = Date.now()) {
  const current = activeHold(agent, now);
  if (current) return current;
  const last = lastCreditOut.get(agent);
  let minutes = CREDIT_HOLD_MINUTES;
  if (last?.until && Date.parse(last.at) > now - 24 * 60 * MINUTE) {
    const previous = Math.round((Date.parse(last.until) - Date.parse(last.at)) / MINUTE);
    minutes = Math.min(CREDIT_HOLD_MAX_MINUTES, Math.max(CREDIT_HOLD_MINUTES, previous * 2));
  }
  const until = now + minutes * MINUTE;
  const setAt = new Date(now).toISOString();
  upsertHold.run(agent, reason, until, setAt, minutes, runId, detail == null ? null : String(detail).slice(0, 500));
  recordAgentEvent(reason === 'refused' ? 'refused_out' : 'credit_out', agent, { until, runId, projectId, detail, at: setAt });
  emit('agents-changed', { agent });
  return getHold.get(agent);
}

/**
 * Clears the agent's hold. `startedMs`: only when a run that started after the hold was set (a later success proves
 * the credit is back). Returns whether a hold was cleared.
 */
export function clearCreditHold(agent, { startedMs = null } = {}) {
  const hold = getHold.get(agent);
  if (!hold) return false;
  if (startedMs != null && !(Date.parse(hold.set_at) < startedMs)) return false;
  deleteHold.run(agent);
  emit('agents-changed', { agent });
  return true;
}

// ---------- Availability ----------

/**
 * Whether `agent` takes new work now: { available, reason: 'usage' | 'cap' | 'credit' | null, until (epoch ms or
 * null), until_known, detail }. A missing or old status never makes an agent unavailable; neither does a missing key
 * or sign-in (those keep their own errors).
 */
export function agentAvailability(agent, now = Date.now()) {
  const ok = { available: true, reason: null, until: null, until_known: false, detail: null };
  if (STATUS[agent]) {
    // Only an account known to be signed out is left out. With none left, the sign-in errors apply as before.
    const usable = accountsFor(agent).filter((account) => STATUS[agent].peek(extraAccountHome(account))?.loggedIn !== false);
    if (!usable.length || usable.some((account) => !isResting(account, now))) return ok;
    const until = Math.min(...usable.map((account) => account.rest_until));
    const plural = usable.length > 1 ? 'All its accounts are resting.' : null;
    return { available: false, reason: 'usage', until, until_known: usable.some((account) => Boolean(account.reset_known)), detail: plural };
  }
  if (agent === 'claude' || agent === 'openrouter' || agent === 'openai') {
    if (monthlyCapReached(agent)) return { available: false, reason: 'cap', until: nextMonthStart(now), until_known: true, detail: null };
    const hold = activeHold(agent, now);
    if (hold) return { available: false, reason: hold.reason, until: hold.until, until_known: Boolean(hold.until_known), detail: hold.detail ?? null };
  }
  return ok;
}

// When each agent last became available, kept by the availability watcher (noteAvailability); after a restart the
// time counts from start-up.
const availableSince = new Map();
const lastAvailable = new Map();
// "Turn back on now": the project's own agent takes its work back without the waits.
const turnedOn = new Map();

function availableSinceMs(agent, now) {
  let since = availableSince.get(agent) ?? startedAt;
  for (const account of STATUS[agent] ? accountsFor(agent) : []) {
    if (account.rest_until && account.rest_until <= now) since = Math.max(since, account.rest_until);
  }
  const hold = getHold.get(agent);
  if (hold?.until && hold.until <= now) since = Math.max(since, hold.until);
  return since;
}

/**
 * Notes which agents are available now (the watcher calls this every tick). Returns the agents whose availability
 * changed since the previous call: [{ agent, available, reason, until }].
 */
export function noteAvailability(now = Date.now()) {
  const changes = [];
  for (const agent of STAND_IN_AGENTS) {
    const state = agentAvailability(agent, now);
    const before = lastAvailable.get(agent);
    if (state.available && !availableSince.has(agent)) availableSince.set(agent, before === false ? now : startedAt);
    if (!state.available) availableSince.delete(agent);
    if (before !== undefined && before !== state.available) changes.push({ agent, ...state });
    lastAvailable.set(agent, state.available);
  }
  return changes;
}

/** The owner pressed "Turn back on now" for `agent`: projects another agent works on go back to it without the waits. */
export function markTurnedOn(agent, now = Date.now()) {
  turnedOn.set(agent, now);
  availableSince.set(agent, now);
}

/**
 * "Turn back on now": clears every rest of the agent's accounts and its credit hold, and its projects take their work
 * back at once (idle ones by the watcher's next look, the others at their next session).
 */
export function turnAgentBackOn(agent, now = Date.now()) {
  db.prepare('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0, rest_minutes = NULL WHERE agent = ?').run(agent);
  deleteHold.run(agent);
  markTurnedOn(agent, now);
  recordAgentEvent('turned_on', agent, { at: now });
  emit('agents-changed', { agent });
}

/** Whether `agent` can stand in now: available, and known to be installed and signed in (or its key is set). */
export function agentCandidateReady(agent, now = Date.now()) {
  if (!STAND_IN_AGENTS.includes(agent) || !agentAvailability(agent, now).available) return false;
  if (agent === 'claude') return Boolean(getSetting('api_key'));
  if (agent === 'openrouter') return Boolean(getSetting('openrouter_key'));
  if (agent === 'openai') {
    const status = peekOpenAiStatus();
    return Boolean(getSetting('openai_key') && status?.installed && status.loggedIn);
  }
  const { peek } = STATUS[agent];
  return accountsFor(agent).some((account) => {
    if (isResting(account, now)) return false;
    const status = peek(extraAccountHome(account));
    return Boolean(status?.installed && status?.loggedIn);
  });
}

const lastRefresh = new Map();
/**
 * Starts a background status check for subscription agents whose cached status is missing or older than 10 minutes,
 * at most once per 10 minutes per agent. Never awaited by a run. Only the availability watcher calls this. Returns the
 * checks it started (promises that never reject).
 */
export function refreshStaleStatuses(now = Date.now()) {
  const started = [];
  for (const agent of Object.keys(STATUS)) {
    const { age } = STATUS[agent];
    const accounts = accountsFor(agent);
    if (!accounts.length || !accounts.some((account) => age(extraAccountHome(account)) >= STATUS_REFRESH_MS)) continue;
    if (now - (lastRefresh.get(agent) ?? -Infinity) < STATUS_REFRESH_MS) continue;
    lastRefresh.set(agent, now);
    started.push(subscriptionStatus(agent, { refresh: true }).catch(() => null));
  }
  if (getSetting('openai_key') && openAiStatusAge() >= STATUS_REFRESH_MS && now - (lastRefresh.get('openai') ?? -Infinity) >= STATUS_REFRESH_MS) {
    lastRefresh.set('openai', now);
    started.push(openAiStatus({ refresh: true }).catch(() => null));
  }
  return started;
}

// ---------- Who takes the work ----------

/**
 * Another agent for `project`'s new work: { agent, model, effort }, or null. First its task level's agent and backup
 * (if it was made from a level), then the owner's order (Settings → Task levels). Never its own agent or the one it
 * is on, and only agents that are ready now.
 */
export function pickStandIn(project, now = Date.now()) {
  const own = project.home_agent || project.agent;
  const candidates = [];
  if (LEVELS.includes(project.task_level)) {
    const level = getTaskLevels()[project.task_level];
    if (level?.agent) candidates.push({ agent: level.agent, model: level.model || null, effort: level.effort || null });
    if (level?.backup) candidates.push({ agent: level.backup, model: null, effort: null });
  }
  for (const agent of parseStandInOrder(getSetting('stand_in_order'))) candidates.push({ agent, model: null, effort: null });
  for (const candidate of candidates) {
    if (candidate.agent === own || candidate.agent === project.agent) continue;
    if (!agentCandidateReady(candidate.agent, now)) continue;
    return { agent: candidate.agent, model: candidate.model, effort: effortFor(candidate.agent, candidate.effort) };
  }
  return null;
}

const REASON_WORDS = { usage: 'out of usage', cap: 'monthly cap reached', credit: 'out of credit', refused: 'not allowed to run coding agents' };
/** "out of usage", "monthly cap reached", "out of credit" or "not allowed to run coding agents". */
export const reasonWords = (reason) => REASON_WORDS[reason] ?? 'not available';

/** The held_reason of a message that waits for `agent`. Always starts with HELD_WAITING_PREFIX. */
export function waitingText(agent, state, tz, now = Date.now()) {
  const when = untilText(state.until, tz, now);
  if (state.reason === 'credit') return `${HELD_WAITING_PREFIX}credit: ${label(agent)} is out of credit (the app tries again ${when}).`;
  if (state.reason === 'refused') return `${HELD_WAITING_PREFIX}${label(agent)}: not allowed to run coding agents (the app tries again ${when}).`;
  if (state.reason === 'cap') return `${HELD_WAITING_PREFIX}${label(agent)}: monthly cap reached until ${when}.`;
  if (!state.until_known) return `${HELD_WAITING_PREFIX}${label(agent)}: out of usage (reset time unknown, the app tries again ${when}).`;
  return `${HELD_WAITING_PREFIX}${label(agent)}: out of usage until ${when}.`;
}

function backHomeReady(project, now) {
  const home = project.home_agent;
  if (!agentAvailability(home, now).available) return false;
  const away = Date.parse(project.stand_in_since);
  const pressed = turnedOn.get(home);
  if (pressed != null && (!Number.isFinite(away) || pressed >= away)) return true;
  return now - availableSinceMs(home, now) >= BACK_HOME_AVAILABLE_MS && Number.isFinite(away) && now - away >= BACK_HOME_AWAY_MS;
}

/**
 * Exactly what startRun would decide for `project` now, without changing anything:
 * { agent, model, effort, swap: 'none' | 'stand_in' | 'home', waiting: null | { agent, reason, until, until_known, text } }.
 * With "let another agent take its new work" off, the project's own agent always does the work (as before).
 */
export function plannedAgent(project, now = Date.now()) {
  const plan = (swap, to, waiting = null) => ({ agent: to.agent, model: to.model ?? null, effort: to.effort ?? null, swap, waiting });
  const current = { agent: project.agent, model: project.model, effort: project.effort };
  const away = Boolean(project.home_agent) && project.home_agent !== project.agent;
  const home = away ? { agent: project.home_agent, model: project.home_model, effort: project.home_effort } : null;
  const auto = Boolean(getSetting('auto_stand_in'));
  if (away && (!auto || backHomeReady(project, now))) return plan('home', home);
  const state = agentAvailability(project.agent, now);
  if (state.available || !auto) return plan('none', current);
  if (away && agentAvailability(home.agent, now).available) return plan('home', home);
  const shortRest = state.reason === 'usage' && state.until != null && state.until - now <= SHORT_REST_MS;
  const standIn = shortRest ? null : pickStandIn(project, now);
  if (standIn) return plan('stand_in', standIn);
  // Wait for whichever comes back first: the agent it is on, or its own.
  let waitFor = { agent: project.agent, state };
  if (away) {
    const homeState = agentAvailability(home.agent, now);
    if ((homeState.until ?? Infinity) < (state.until ?? Infinity)) waitFor = { agent: home.agent, state: homeState };
  }
  const { reason, until, until_known } = waitFor.state;
  return plan('none', current, { agent: waitFor.agent, reason, until, until_known, text: waitingText(waitFor.agent, waitFor.state, project.timezone, now) });
}

/**
 * Checks that the agent plannedAgent picks for `project` can work: `probe(agent)` throws a plain error when it cannot
 * (not installed, signed out, no key). When the agent that was to take the work over fails its check, the app plans
 * once more: the check refreshed its status, so another agent is picked, or the message waits. A failing check of the
 * project's own agent keeps its error, as before. Returns the plan.
 */
export async function planWithReadyAgent(project, probe) {
  const plan = plannedAgent(project);
  if (plan.waiting) return plan;
  try {
    await probe(plan.agent);
    return plan;
  } catch (err) {
    if (plan.swap !== 'stand_in') throw err;
    const again = plannedAgent(project);
    if (again.waiting) return again;
    if (again.agent === plan.agent) throw err;
    await probe(again.agent);
    return again;
  }
}

/**
 * The line the chat shows when another agent takes the project's work, or its own agent takes it back:
 * "ChatGPT is out of usage until Wed 10 Dec, 09:00. Kimi does this project's new work until then."
 */
export function swapNote(project, plan, now = Date.now()) {
  if (plan.swap === 'home') {
    return `${label(plan.agent)} is available again, so it takes this project's work back from ${label(project.agent)}.`;
  }
  const state = agentAvailability(project.agent, now);
  const why = outWords(state.reason);
  // A refusal does not end with its hold: that is only when the app tries again.
  if (state.until == null || (!state.until_known && (state.reason === 'usage' || state.reason === 'refused'))) {
    return `${label(project.agent)} ${why}. ${label(plan.agent)} does this project's new work until it is back.`;
  }
  return `${label(project.agent)} ${why} until ${untilText(state.until, project.timezone, now)}. ${label(plan.agent)} does this project's new work until then.`;
}

/**
 * One entry per agent: { agent, available, reason, until (ISO or null), until_known, takes_new_work_instead }.
 * takes_new_work_instead: the agent a project of this agent goes to now (null when it waits).
 */
export function availabilityFacts(now = Date.now()) {
  const auto = Boolean(getSetting('auto_stand_in'));
  return STAND_IN_AGENTS.map((agent) => {
    const state = agentAvailability(agent, now);
    const shortRest = state.reason === 'usage' && state.until != null && state.until - now <= SHORT_REST_MS;
    const instead = state.available || !auto || shortRest ? null : pickStandIn({ agent, home_agent: null, task_level: null }, now)?.agent ?? null;
    return { agent, available: state.available, reason: state.reason, until: iso(state.until), until_known: state.until_known, takes_new_work_instead: instead };
  });
}

// ---------- Plain words for Claude Code and the pages ----------

/**
 * For a project just made with an agent that is out now: "ChatGPT is out of usage until …; Kimi will do this
 * project's work until then." or "…; new messages will wait until then." Null while its agent is available.
 */
export function newProjectNote(project, now = Date.now()) {
  const state = agentAvailability(project.agent, now);
  if (state.available) return null;
  const plan = plannedAgent(project, now);
  const then = plan.swap === 'stand_in'
    ? `${label(plan.agent)} will do this project's work until then.`
    : getSetting('auto_stand_in') ? 'new messages will wait until then.' : 'its sessions will not start until then.';
  return `${outageText(project.agent, state, project.timezone, now)}; ${then}`;
}

const firstWaitingRow = db.prepare('SELECT held_reason FROM chat_queue WHERE project_id = ? AND held_reason LIKE ? ORDER BY front DESC, id LIMIT 1');

/**
 * "Kimi is doing this project's work while ChatGPT is out of usage (until Wed 10 Dec, 09:00). It switches back by
 * itself." While the agent it is on cannot take work either, never that it does the work: what its message waits for.
 */
export function standInText(project, now = Date.now()) {
  if (!project?.home_agent || project.home_agent === project.agent) return null;
  const state = agentAvailability(project.home_agent, now);
  const current = agentAvailability(project.agent, now);
  if (!current.available) {
    // For example OpenAI API refused coding agents: it does nothing for this project. A message that waits says for
    // which agent and until when, in the queue's own words.
    const waiting = firstWaitingRow.get(project.id, `${HELD_WAITING_PREFIX}%`);
    if (waiting) return waiting.held_reason;
    const back = state.available ? 'is available again and takes the work back by itself soon' : 'takes the work back by itself when it is back';
    return `${label(project.agent)} ${outWords(current.reason)}, so it does not do this project's work now. ${label(project.home_agent)} ${back}.`;
  }
  if (state.available) {
    return `${label(project.agent)} is doing this project's work while ${label(project.home_agent)} was out. ${label(project.home_agent)} is available again and takes the work back by itself soon.`;
  }
  const why = outWords(state.reason);
  const when = state.until == null ? null : untilText(state.until, project.timezone, now);
  const until = when == null ? '' : state.reason === 'refused' ? ` (the app tries again ${when})` : ` (until ${when})`;
  return `${label(project.agent)} is doing this project's work while ${label(project.home_agent)} ${why}${until}. It switches back by itself.`;
}

/** The projects whose work another agent does now: [{ id, name, home_agent, agent, since }]. */
export function projectsOnStandIn() {
  return db.prepare('SELECT id, name, home_agent, agent, stand_in_since AS since FROM projects WHERE home_agent IS NOT NULL AND home_agent != agent ORDER BY id').all();
}

// ---------- The availability watcher ----------
// Every minute (RUNNER_AVAILABILITY_TICK_MS, read when it starts): notes which agents became available or not (with
// agent-level events and "agents-changed"), clears credit holds that ended, checks OpenRouter's key while it is out of
// credit, refreshes the sign-in status of agents that may stand in, and lets messages that waited for an agent go.

const OPENROUTER_RECHECK_MS = 30 * MINUTE;
// Every project with a message that waits for an agent, also when a message held for another reason (Stop, a failed
// session, "Not sent: …") is ahead of it in the queue. Those other messages stay held: only the owner sends them.
const WAITING_PROJECTS = db.prepare('SELECT DISTINCT project_id AS projectId FROM chat_queue WHERE held_reason LIKE ? ORDER BY project_id');
const anyWaitingRow = db.prepare('SELECT 1 FROM chat_queue WHERE held_reason LIKE ? LIMIT 1');
const rewordWaitingRows = db.prepare('UPDATE chat_queue SET held_reason = ? WHERE project_id = ? AND held_reason LIKE ? AND held_reason <> ?');
const anyStandIn = db.prepare('SELECT 1 FROM projects WHERE home_agent IS NOT NULL LIMIT 1');
const deleteExpiredHolds = db.prepare('DELETE FROM agent_holds WHERE until IS NOT NULL AND until <= ?');

/**
 * The messages of the project that wait for an agent say `text` (plannedAgent's waiting.text): what they wait for
 * now. Their words are written when they are held, and the plan can change while they wait (the agent it waits for
 * changes, its time moves, or a day goes by). Tells the pages when any changed. Returns whether any did.
 */
export function rewordWaiting(projectId, text) {
  projectId = Number(projectId);
  if (!rewordWaitingRows.run(text, projectId, `${HELD_WAITING_PREFIX}%`, text).changes) return false;
  emit('chat-queued', { projectId });
  return true;
}

let watcherHooks = {};
let watcherTimer = null;
let soonTimer = null;
let ticking = Promise.resolve();
let timerBusy = false;
let lastOpenRouterCheck = { setAt: null, at: 0 };
let lastOpenAiCheck = { setAt: null, at: 0 };

// The agent-level history the activity report counts outages from (src/dailyStats.js agentOutages). Every look writes
// what differs from the agent's last written state: usage_out (every usable account of a subscription agent rests;
// `until`: when the first one is back; again when that time moves), cap_reached (the monthly cap) and available_again.
// credit_out (refused_out for a refusal) is written when the hold is set (setCreditHold), never here: its times decide
// how long the next hold lasts. Comparing with what was written, not with the previous look, the first look after a
// start records a change the app missed while it was off (or just before it stopped), and never writes the same
// outage twice.
// watch_start: written once per subscription agent, the first time the watcher writes these events; the report uses
// the older per-account rests (usage_limit) only for the time before it.
const OUT_EVENT_KINDS = new Set(['usage_out', 'cap_reached', 'credit_out', 'refused_out']);
const lastStateEvent = db.prepare(`SELECT kind, until FROM agent_events WHERE agent = ?
  AND kind IN ('usage_out', 'cap_reached', 'credit_out', 'refused_out', 'available_again', 'turned_on') ORDER BY id DESC LIMIT 1`);
const hasWatchStart = db.prepare("SELECT 1 FROM agent_events WHERE agent = ? AND kind = 'watch_start' LIMIT 1");
let watchStartWritten = false;

function recordStateChanges(now) {
  if (!watchStartWritten) {
    for (const agent of Object.keys(STATUS)) if (!hasWatchStart.get(agent)) recordAgentEvent('watch_start', agent, { at: now });
    watchStartWritten = true;
  }
  for (const agent of STAND_IN_AGENTS) {
    const state = agentAvailability(agent, now);
    const last = lastStateEvent.get(agent);
    if (state.available) {
      if (last && OUT_EVENT_KINDS.has(last.kind)) recordAgentEvent('available_again', agent, { at: now });
      continue;
    }
    const kind = state.reason === 'usage' ? 'usage_out' : state.reason === 'cap' ? 'cap_reached' : null;
    if (!kind || (last?.kind === kind && last.until === iso(state.until))) continue;
    recordAgentEvent(kind, agent, { until: state.until, at: now, detail: kind === 'usage_out' && !state.until_known ? 'reset time unknown' : null });
  }
}

/** Writes the events of agents whose availability changed since the last written state, and tells the pages. */
function noteChanges(now) {
  recordStateChanges(now);
  const changes = noteAvailability(now);
  if (changes.length) emit('agents-changed', { agents: changes.map((change) => change.agent) });
  return changes;
}

/**
 * OpenRouter only, at most every 30 minutes of a hold: a key with spending left again (limit_remaining a number above
 * 0) ends the credit hold early. Unknown (null, a key without its own limit) never does: the hold runs to its end.
 */
async function recheckOpenRouter(now) {
  const hold = activeHold('openrouter', now);
  if (!hold) return false;
  const last = lastOpenRouterCheck.setAt === hold.set_at ? lastOpenRouterCheck.at : 0;
  if (now < Math.max(last, Date.parse(hold.set_at) || 0) + OPENROUTER_RECHECK_MS) return false;
  lastOpenRouterCheck = { setAt: hold.set_at, at: now };
  const key = await checkOpenRouterKey().catch(() => null);
  if (!(key?.ok && typeof key.remaining === 'number' && key.remaining > 0)) return false;
  return clearCreditHold('openrouter');
}

/**
 * A valid OpenAI models response proves that the key works again after a credit hold. Not after a refusal of coding
 * agents: the key works all along, so only the hold's end or "Turn back on now" ends that one.
 */
async function recheckOpenAi(now) {
  const hold = activeHold('openai', now);
  if (hold?.reason !== 'credit') return false;
  const last = lastOpenAiCheck.setAt === hold.set_at ? lastOpenAiCheck.at : 0;
  if (now < Math.max(last, Date.parse(hold.set_at) || 0) + OPENROUTER_RECHECK_MS) return false;
  lastOpenAiCheck = { setAt: hold.set_at, at: now };
  const key = await checkOpenAiKey().catch(() => null);
  return key?.ok ? clearCreditHold('openai') : false;
}

/**
 * One look of the availability watcher. Every look, the first one after a start too, writes the agent-level events
 * where an agent's state differs from its last written one; `changes` lists only what changed since the previous look
 * of this process (the first look has none). `hooks.releaseWaiting`
 * (projectId): lets the project's waiting messages go if an agent can take them now; `hooks.swapHomeIdle(projectId)`:
 * gives an idle project back to its own agent when it may take the work back (both runner.js, given by server.js).
 * Returns { changes, released: [projectId], home: [projectId] }.
 */
export async function availabilityTick({ now = Date.now(), hooks = watcherHooks } = {}) {
  const changes = noteChanges(now);
  if (deleteExpiredHolds.run(now).changes) emit('agents-changed', {});
  const openRouterBack = await recheckOpenRouter(now);
  const openAiBack = await recheckOpenAi(now);
  if (openRouterBack || openAiBack) changes.push(...noteChanges(Date.now()));
  // Sign-in status for the agents that may take over, while some agent is out or messages wait for one.
  const needed = STAND_IN_AGENTS.some((agent) => !agentAvailability(agent, now).available) ||
    Boolean(anyWaitingRow.get(`${HELD_WAITING_PREFIX}%`)) || Boolean(anyStandIn.get());
  if (needed) {
    const refreshing = refreshStaleStatuses(now);
    // When the statuses are in, look again (an agent may now take the waiting work).
    if (refreshing.length && watcherTimer) Promise.allSettled(refreshing).then(() => tickSoon());
  }
  const released = [];
  for (const { projectId } of WAITING_PROJECTS.all(`${HELD_WAITING_PREFIX}%`)) {
    let failed = 'could not be sent';
    try {
      if (hooks.releaseWaiting?.(projectId)) released.push(projectId);
      else {
        // Still waiting: the words say what for now, everywhere they show (queue, sidebar, project note).
        failed = 'could not get their words updated';
        const project = getProject(projectId);
        const waiting = project && plannedAgent(project, now).waiting;
        if (waiting) rewordWaiting(projectId, waiting.text);
      }
    } catch (err) {
      console.error(redact(`The waiting messages of project ${projectId} ${failed}: ${err.message}`));
    }
  }
  // Idle projects go back to their own agent once it may take the work back (not only at their next session).
  const home = [];
  for (const { id } of projectsOnStandIn()) {
    try {
      if (hooks.swapHomeIdle?.(id)) home.push(id);
    } catch (err) {
      console.error(redact(`Project ${id} could not go back to its own agent: ${err.message}`));
    }
  }
  return { changes, released, home };
}

/** Runs one look, after the one that is running (if any). Errors are logged, never thrown. */
export function runAvailabilityTick(options) {
  const run = ticking.then(() => availabilityTick(options)).catch((err) => {
    console.error(redact(`Availability check failed: ${err.message}`));
    return { changes: [], released: [], home: [] };
  });
  ticking = run;
  return run;
}

/** The watcher's own looks are skipped while one is still running (a slow OpenRouter check). */
function timerTick() {
  if (timerBusy) return;
  timerBusy = true;
  runAvailabilityTick().finally(() => { timerBusy = false; });
}

function tickSoon() {
  if (!watcherTimer || soonTimer) return;
  soonTimer = setTimeout(() => {
    soonTimer = null;
    timerTick();
  }, 250);
  soonTimer.unref?.();
}

/**
 * Starts the watcher: one look now (after restart recovery), then every RUNNER_AVAILABILITY_TICK_MS (default a
 * minute). `releaseWaiting(projectId)`, `swapHomeIdle(projectId)`: see availabilityTick.
 */
export function startAvailabilityWatcher({ releaseWaiting, swapHomeIdle } = {}) {
  stopAvailabilityWatcher();
  watcherHooks = { releaseWaiting, swapHomeIdle };
  const ms = Math.max(50, Number(process.env.RUNNER_AVAILABILITY_TICK_MS) || 60_000);
  watcherTimer = setInterval(timerTick, ms);
  watcherTimer.unref?.();
  return runAvailabilityTick();
}

export function stopAvailabilityWatcher() {
  clearInterval(watcherTimer);
  clearTimeout(soonTimer);
  watcherTimer = null;
  soonTimer = null;
  watcherHooks = {};
}
