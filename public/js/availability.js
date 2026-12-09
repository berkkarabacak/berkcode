// feat/agent-stand-in: shared by the server and the browser. When an agent runs out of usage or credit, another agent
// takes its new work (src/availability.js). The owner chooses which agents may do that, and in which order.
// Plain functions only (no page, no database): the server re-exports the time words, the pages use the rest.
import { AGENTS, agentProblem } from './agents.js';

/** The agents a stand-in can be, in the order the owner sees them. OpenAI API, Claude and OpenRouter cost money. */
export const STAND_IN_AGENTS = ['codex', 'antigravity', 'kimi', 'openai', 'claude', 'openrouter'];
export const PAID_AGENTS = ['openai', 'claude', 'openrouter'];
/** Subscriptions come first, then the prepaid OpenAI credits. The other paid agents are opt-in. */
export const DEFAULT_STAND_IN_ORDER = ['codex', 'antigravity', 'kimi', 'openai'];
/** The start of every held_reason of a message that waits for an agent to be back. */
export const HELD_WAITING_PREFIX = 'Waiting for ';

/**
 * The stored order (a JSON array of agent ids, or an array): known agents only, each once. Anything that is not a list
 * gives the default; an empty list means no agent stands in.
 */
export function parseStandInOrder(value) {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [...DEFAULT_STAND_IN_ORDER];
    }
  }
  if (!Array.isArray(list)) return [...DEFAULT_STAND_IN_ORDER];
  return [...new Set(list.filter((agent) => STAND_IN_AGENTS.includes(agent)))];
}

const label = (agent) => AGENTS.find(({ id }) => id === agent)?.label ?? agent;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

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
  const dayStart = (p) => Date.UTC(Number(p.year), MONTHS.indexOf(p.month.slice(0, 3)), Number(p.day));
  const days = Math.round((dayStart(at) - dayStart(today)) / 86_400_000);
  return { day: days === 0 ? 'today' : days === 1 ? 'tomorrow' : 'later', days, time: at.time, weekday: at.weekday, date: `${at.day} ${at.month}` };
}

/** Epoch ms from epoch ms or an ISO time, or null. */
const toMs = (value) => {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * "today 17:30", "tomorrow 09:00" or "Wed 10 Dec, 09:00", in the time zone `tz` (default: this computer's, or the
 * browser's). `ms`: epoch ms (an ISO time also works).
 */
export function untilText(ms, tz, now = Date.now()) {
  const at = toMs(ms);
  if (at == null) return 'an unknown time';
  const when = localWhen(at, tz, now);
  if (when.day === 'today') return `today ${when.time}`;
  if (when.day === 'tomorrow') return `tomorrow ${when.time}`;
  return `${when.weekday} ${when.date}, ${when.time}`;
}

/**
 * "ChatGPT is out of usage until Wed 10 Dec, 09:00", "Claude reached its monthly cap until Fri 1 Jan, 00:00",
 * "OpenRouter is out of credit (the app tries again today 23:00)", "OpenAI API is not allowed to run coding agents (the
 * app tries again today 23:00)". `state`: { reason, until (ms or ISO), until_known }.
 */
export function outageText(agent, state, tz, now = Date.now()) {
  const when = untilText(state.until, tz, now);
  if (state.reason === 'cap') return `${label(agent)} reached its monthly cap until ${when}`;
  if (state.reason === 'credit') return `${label(agent)} is out of credit (the app tries again ${when})`;
  if (state.reason === 'refused') return `${label(agent)} is not allowed to run coding agents (the app tries again ${when})`;
  if (toMs(state.until) == null || !state.until_known) return `${label(agent)} is out of usage (reset time unknown; the app tries again ${when})`;
  return `${label(agent)} is out of usage until ${when}`;
}

// ---------- Words for the pages (the facts come from /api/state agents_availability) ----------

/** /api/state agents_availability ([{ agent, available, reason, until, ... }]) by agent. */
export function availabilityByAgent(list) {
  return Object.fromEntries((Array.isArray(list) ? list : []).filter((fact) => fact?.agent).map((fact) => [fact.agent, fact]));
}

/** Whether the time the agent is back is known (a usage limit with an unknown reset or a credit hold is a guess). */
const knownUntil = (fact) => toMs(fact.until) != null && (fact.reason === 'cap' || (fact.reason === 'usage' && fact.until_known));

/** "until today 21:00" when the time the agent is back is known, otherwise "until it is back". */
export function backWhen(fact, { tz, now = Date.now() } = {}) {
  return fact && knownUntil(fact) ? `until ${untilText(fact.until, tz, now)}` : 'until it is back';
}

/** "is out of usage", "reached its monthly cap", "is out of credit", "is not allowed to run coding agents". */
export function outWords(reason) {
  if (reason === 'refused') return 'is not allowed to run coding agents';
  return reason === 'cap' ? 'reached its monthly cap' : reason === 'credit' ? 'is out of credit' : 'is out of usage';
}

/**
 * The sentence the banner and the agent's Settings page show while it takes no new work, or null while it does:
 * "ChatGPT is out of usage until Wed 10 Dec, 09:00. Kimi takes its new work until then." or "… New messages for its
 * projects wait until then." `autoStandIn`: the owner's "let another agent take its new work" setting.
 */
export function availabilitySentence(agent, fact, { autoStandIn = true, tz, now = Date.now() } = {}) {
  if (!fact || fact.available) return null;
  const outage = outageText(agent, fact, tz, now);
  const then = knownUntil(fact) ? 'until then' : 'until it is back';
  if (!autoStandIn) return `${outage}. Its sessions cannot start ${then}.`;
  if (fact.takes_new_work_instead) return `${outage}. ${label(fact.takes_new_work_instead)} takes its new work ${then}.`;
  return `${outage}. New messages for its projects wait ${then}.`;
}

/**
 * The short state of the agent's Settings dot while it takes no new work: "Out of usage until Wed 10 Dec, 09:00",
 * "Monthly cap reached until 1 Jan" or "Out of credit". Null while it takes new work.
 */
export function restingLabel(fact, { tz, now = Date.now() } = {}) {
  if (!fact || fact.available) return null;
  if (fact.reason === 'cap') return toMs(fact.until) == null ? 'Monthly cap reached' : `Monthly cap reached until ${localWhen(toMs(fact.until), tz, now).date}`;
  if (fact.reason === 'credit') return 'Out of credit';
  if (fact.reason === 'refused') return 'Coding agents not allowed';
  return knownUntil(fact) ? `Out of usage until ${untilText(fact.until, tz, now)}` : 'Out of usage';
}

/** The project's own agent (the one it goes back to when another agent does its work for a while). */
export const ownAgent = (project) => project?.home_agent || project?.agent;
/** Whether another agent does the project's work now. */
export const onStandIn = (project) => Boolean(project?.home_agent) && project.home_agent !== project.agent;
/** Whether a queued message waits for an agent to be back (it starts by itself). */
export const waitsForAgent = (message) => typeof message?.held_reason === 'string' && message.held_reason.startsWith(HELD_WAITING_PREFIX);

/**
 * The note on a chat turn another agent answered: "Kimi answered because ChatGPT is out of usage." Null for a turn of
 * the project's own agent. `ownFact`: the own agent's availability (it may be back by now).
 */
export function answeredNote(runAgent, ownAgentId, ownFact, { running = false } = {}) {
  if (!runAgent || !ownAgentId || runAgent === ownAgentId || !AGENTS.some(({ id }) => id === runAgent)) return null;
  const why = ownFact && !ownFact.available ? outWords(ownFact.reason) : 'was out of usage or credit';
  return `${label(runAgent)} ${running ? 'is answering' : 'answered'} because ${label(ownAgentId)} ${why}.`;
}

/**
 * Who does the new work of a project made at this task level now (the same choice as the server's taskLevelFacts):
 * the level's agent, its backup, another agent from the order while the level's agent is only out for now, or the
 * level's agent itself when its messages wait. Undefined when a new project at this level could not be made.
 * `info`: /api/agents; `availability`: by agent; `settings`: auto_stand_in and stand_in_order.
 */
export function effectiveLevelAgent(entry, info, availability, settings = {}) {
  const problem = (agent) => {
    const known = agentProblem(agent, info?.[agent]);
    if (known && known !== 'unknown') return known;
    const fact = availability?.[agent];
    return fact && !fact.available ? fact.reason : known;
  };
  const main = problem(entry.agent);
  if (!main) return entry.agent;
  if (entry.backup && !problem(entry.backup)) return entry.backup;
  if (!['usage', 'cap', 'credit', 'refused'].includes(main) || settings.auto_stand_in === false) return undefined;
  const fact = availability?.[entry.agent];
  const until = toMs(fact?.until);
  if (fact?.reason === 'usage' && until != null && until - Date.now() <= 5 * 60_000) return entry.agent;
  for (const agent of parseStandInOrder(settings.stand_in_order)) {
    if (agent !== entry.agent && !problem(agent)) return agent;
  }
  return entry.agent;
}
