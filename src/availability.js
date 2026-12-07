// feat/agent-stand-in: which agents can take new work right now, and who takes a project's work when its own agent is
// out of usage (subscriptions), reached its monthly cap, or is out of credit (Claude, OpenRouter).
// It reads only the database and the in-memory status caches: it never starts a CLI check while a run is decided.
// It must NOT import runner.js (runner.js, status.js and scheduler.js import this module or each other).
import { db } from './db.js';
import { emit } from './events.js';
import { getSetting } from './settings.js';
import { AGENTS, effortFor, monthlyCapReached } from './projects.js';
import { accountsFor, extraAccountHome, isResting, subscriptionStatus } from './accounts.js';
import { recordAgentEvent } from './agentEvents.js';
import { getTaskLevels } from './taskLevels.js';
import { peekCodexStatus, codexStatusAge } from './agents/codexInfo.js';
import { peekKimiStatus, kimiStatusAge } from './agents/kimiInfo.js';
import { peekAntigravityStatus, antigravityStatusAge } from './agents/antigravityInfo.js';
import { STAND_IN_AGENTS, parseStandInOrder } from '../public/js/availability.js';
import { LEVELS } from '../public/js/taskLevels.js';

export { STAND_IN_AGENTS };

/** The start of every held_reason of a message that waits for an agent to be back (see waitingText). */
export const HELD_WAITING_PREFIX = 'Waiting for ';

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

// ---------- Times in plain words ----------

function localParts(ms, tz) {
  const options = { year: 'numeric', month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  let format;
  try {
    format = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: tz || undefined });
  } catch {
    format = new Intl.DateTimeFormat('en-GB', options);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return { ...parts, key: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * When `ms` is, seen from `now` in the time zone `tz`: { day: 'today' | 'tomorrow' | 'later', days, time, weekday, date }.
 * `days`: whole days from today (0 today, 1 tomorrow).
 */
export function localWhen(ms, tz, now = Date.now()) {
  const at = localParts(ms, tz);
  const today = localParts(now, tz);
  const dayStart = (p) => Date.UTC(Number(p.year), ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(p.month.slice(0, 3)), Number(p.day));
  const days = Math.round((dayStart(at) - dayStart(today)) / 86_400_000);
  return { day: days === 0 ? 'today' : days === 1 ? 'tomorrow' : 'later', days, time: at.time, weekday: at.weekday, date: `${at.day} ${at.month}` };
}

/** "today 17:30", "tomorrow 09:00" or "Wed 10 Dec, 09:00", in the time zone `tz` (default: this computer's). */
export function untilText(ms, tz, now = Date.now()) {
  if (ms == null || !Number.isFinite(Number(ms))) return 'an unknown time';
  const when = localWhen(Number(ms), tz, now);
  if (when.day === 'today') return `today ${when.time}`;
  if (when.day === 'tomorrow') return `tomorrow ${when.time}`;
  return `${when.weekday} ${when.date}, ${when.time}`;
}

const iso = (ms) => (ms == null || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString());

function nextMonthStart(now) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
}

// ---------- Credit holds (Claude, OpenRouter) ----------

const getHold = db.prepare('SELECT * FROM agent_holds WHERE agent = ?');
const deleteHold = db.prepare('DELETE FROM agent_holds WHERE agent = ?');
const lastCreditOut = db.prepare("SELECT at, until FROM agent_events WHERE agent = ? AND kind = 'credit_out' ORDER BY id DESC LIMIT 1");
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
 * The agent ran out of credit: it takes no new work for 6 hours, doubling for every new hold within 24 hours of the
 * previous one, up to 24 hours. A hold that is still on is kept as it is. Returns the hold.
 */
export function setCreditHold(agent, { runId = null, projectId = null, detail = null } = {}, now = Date.now()) {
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
  upsertHold.run(agent, 'credit', until, setAt, minutes, runId, detail == null ? null : String(detail).slice(0, 500));
  recordAgentEvent('credit_out', agent, { until, runId, projectId, detail, at: setAt });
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
  if (agent === 'claude' || agent === 'openrouter') {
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

/** The owner pressed "Turn back on now" for `agent`: projects it stood in for go back to it at their next session. */
export function markTurnedOn(agent, now = Date.now()) {
  turnedOn.set(agent, now);
  availableSince.set(agent, now);
}

/**
 * "Turn back on now": clears every rest of the agent's accounts and its credit hold, and its projects take their work
 * back at their next session.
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
 * at most once per 10 minutes per agent. Never awaited. Only the availability watcher calls this.
 */
export function refreshStaleStatuses(now = Date.now()) {
  for (const agent of Object.keys(STATUS)) {
    const { age } = STATUS[agent];
    const accounts = accountsFor(agent);
    if (!accounts.length || !accounts.some((account) => age(extraAccountHome(account)) >= STATUS_REFRESH_MS)) continue;
    if (now - (lastRefresh.get(agent) ?? -Infinity) < STATUS_REFRESH_MS) continue;
    lastRefresh.set(agent, now);
    subscriptionStatus(agent).catch(() => {});
  }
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

const REASON_WORDS = { usage: 'out of usage', cap: 'monthly cap reached', credit: 'out of credit' };
/** "out of usage", "monthly cap reached" or "out of credit". */
export const reasonWords = (reason) => REASON_WORDS[reason] ?? 'not available';

/** The held_reason of a message that waits for `agent`. Always starts with HELD_WAITING_PREFIX. */
export function waitingText(agent, state, tz, now = Date.now()) {
  const when = untilText(state.until, tz, now);
  if (state.reason === 'credit') return `${HELD_WAITING_PREFIX}credit: ${label(agent)} is out of credit (the app tries again ${when}).`;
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
 * The line the chat shows when another agent takes the project's work, or its own agent takes it back:
 * "ChatGPT is out of usage until Wed 10 Dec, 09:00. Kimi does this project's new work until then."
 */
export function swapNote(project, plan, now = Date.now()) {
  if (plan.swap === 'home') {
    return `${label(plan.agent)} is available again, so it takes this project's work back from ${label(project.agent)}.`;
  }
  const state = agentAvailability(project.agent, now);
  const why = state.reason === 'cap' ? 'reached its monthly cap' : state.reason === 'credit' ? 'is out of credit' : 'is out of usage';
  if (state.until == null || (!state.until_known && state.reason === 'usage')) {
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
