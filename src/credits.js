// feat/agent-credits: how much each agent has left, and which agents a master agent (Claude Code over MCP) would do
// well to use now. The app informs and suggests; the master agent decides. Nothing here changes routing: the owner's
// Task levels, their backups and the outage stand-in (src/availability.js) work as before.
//
// What is left, per agent: { kind, left_percent, left_usd, resets_at, confidence, source, updated_at }.
// - Paid agents (OpenAI API, Claude, OpenRouter): exact, from the monthly cap minus this month's spending (the app's
//   own records). OpenRouter: also the key's own remaining limit, the smaller of the two.
// - ChatGPT: Codex CLI writes its rate limits (used percent and reset time of each usage window) into the session file
//   of every turn. The app reads the newest one after each session and keeps it here: "reported", with its age.
// - Kimi and Antigravity tell nothing about what is left. The app learns it from their past out-of-usage moments: the
//   work (steps) done between a refill and running out is their limit; the steps since the last refill are what is
//   used. "estimate" once one such cycle is known, "unknown" before.
// - An agent that is held now (out of usage, credit, refused or its monthly cap) has 0% left until it is back.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { db } from './db.js';
import { getSetting } from './settings.js';
import { monthCost, openRouterMonthCost, openAiMonthCost } from './projects.js';
import { accountsFor, isResting } from './accounts.js';
import { agentAvailability } from './availability.js';
import { checkOpenRouterKey } from './openrouterApi.js';
import { getTaskLevels, loadAgent, levelProblem } from './taskLevels.js';
import { AGENTS, AGENT_PROBLEMS } from '../public/js/agents.js';
import { STAND_IN_AGENTS, PAID_AGENTS, parseStandInOrder, untilText } from '../public/js/availability.js';
import { LEVELS, LEVEL_LABELS } from '../public/js/taskLevels.js';
import { ageWords } from '../public/js/credits.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Below this share left, an agent is not suggested (an estimate too). */
export const LOW_LEFT_PERCENT = 10;
/** From this share left, a subscription has plenty: it ranks by how soon it refills. */
export const PLENTY_LEFT_PERCENT = 30;
/** A subscription that refills within this long is worth using first ("use it before it refills"). */
const SOON_MS = 3 * DAY;
/** How long the OpenRouter key's remaining limit is reused before it is asked again. */
const KEY_MAX_AGE_MS = 10 * MINUTE;
/** The learning looks back this far (out-of-usage moments and sessions). */
const HISTORY_MS = 120 * DAY;
/** Session files bigger than this are not read for ChatGPT's rate limits. */
// A compressed session file is read whole (zstd has no way in from the end): only small ones, without blocking the app.
const MAX_ZST_FILE = 4 * 1024 * 1024;
// The newest readings are at the end of a session file: its last part is enough.
const SESSION_TAIL = 512 * 1024;
// Reading a session file never holds up the end of a turn for longer than this.
const SESSION_READ_TIMEOUT_MS = 5000;
// Codex's limit for the whole account. A file also has the limits of one model ("codex_<model>"), of base model
// inference and "premium": they say nothing about what the account has left.
const ACCOUNT_LIMIT = 'codex';

export const SUBSCRIPTION_AGENTS = STAND_IN_AGENTS.filter((agent) => !PAID_AGENTS.includes(agent));
const label = (agent) => AGENTS.find(({ id }) => id === agent)?.label ?? agent;
const iso = (ms) => (ms == null || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString());
const toMs = (value) => {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (/^\d+(\.\d+)?$/.test(String(value))) return Number(value);
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const clampPercent = (n) => Math.min(100, Math.max(0, n));
const drop = (obj) => Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined && value !== null));

// ---------- Stored readings ----------

const upsertReading = db.prepare(`INSERT INTO agent_credit_readings (agent, account_label, at, source, reading) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(agent, account_label) DO UPDATE SET at = excluded.at, source = excluded.source, reading = excluded.reading`);
const getReading = db.prepare('SELECT * FROM agent_credit_readings WHERE agent = ? AND account_label = ?');

export function saveReading(agent, accountLabel, source, reading, at = Date.now()) {
  upsertReading.run(agent, accountLabel ?? '', iso(at), source, JSON.stringify(reading));
}

/** The stored reading: { at (ms), source, ...reading }, or null. */
export function storedReading(agent, accountLabel = '') {
  const row = getReading.get(agent, accountLabel ?? '');
  if (!row) return null;
  try {
    return { ...JSON.parse(row.reading), at: Date.parse(row.at), source: row.source };
  } catch {
    return null;
  }
}

// ---------- ChatGPT: the rate limits Codex CLI reports ----------

/**
 * Codex's rate_limits object ({ primary, secondary: { used_percent, window_minutes, resets_at (Unix seconds) or
 * resets_in_seconds }, plan_type }) as { windows: [{ name, used_percent, window_minutes, resets_at (ms) }], plan },
 * or null. `at`: when it was reported (for resets_in_seconds).
 */
export function parseCodexRateLimits(limits, at = Date.now()) {
  if (!limits || typeof limits !== 'object') return null;
  // Only the account's own limit (limit_id "codex", or none from older versions).
  const id = limits.limit_id ?? limits.limitId;
  if (id != null && id !== ACCOUNT_LIMIT) return null;
  const windows = [];
  for (const name of ['primary', 'secondary']) {
    const window = limits[name];
    if (!window || typeof window !== 'object') continue;
    const used = Number(window.used_percent ?? window.usedPercent);
    if (!Number.isFinite(used)) continue;
    const minutes = Number(window.window_minutes ?? window.windowMinutes ?? window.windowDurationMins);
    const absolute = toMs(window.resets_at ?? window.resetsAt);
    const relative = Number(window.resets_in_seconds ?? window.resetsInSeconds);
    let resetsAt = null;
    if (absolute != null && absolute > 0) resetsAt = absolute < 1e12 ? absolute * 1000 : absolute;
    else if (Number.isFinite(relative) && relative >= 0) resetsAt = at + relative * 1000;
    windows.push({ name, used_percent: clampPercent(used), window_minutes: minutes > 0 ? minutes : null, resets_at: resetsAt });
  }
  if (!windows.length) return null;
  return { windows, plan: typeof limits.plan_type === 'string' ? limits.plan_type : null };
}

/**
 * The account's rate_limits object anywhere in one Codex event (a session file line or a --json event), or null. A list
 * or a map of limits by type gives the "codex" one.
 */
export function findRateLimits(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  const limits = value.rate_limits;
  if (limits && typeof limits === 'object') {
    if (Array.isArray(limits)) return limits.find((item) => (item?.limit_id ?? item?.limitId) === ACCOUNT_LIMIT) ?? null;
    if (!limits.primary && !limits.secondary && limits[ACCOUNT_LIMIT] && typeof limits[ACCOUNT_LIMIT] === 'object') return limits[ACCOUNT_LIMIT];
    return limits;
  }
  for (const item of Object.values(value)) {
    const found = item && typeof item === 'object' ? findRateLimits(item, depth + 1) : null;
    if (found) return found;
  }
  return null;
}

/** One event's reading (parseCodexRateLimits, with `at`), or null. */
export function codexReadingOfEvent(event, fallbackAt = Date.now()) {
  const limits = findRateLimits(event);
  if (!limits) return null;
  const at = toMs(event?.timestamp) ?? fallbackAt;
  const reading = parseCodexRateLimits(limits, at);
  return reading && { ...reading, at };
}

/** The newest reading in the text of a session file (JSON lines), or null. */
export function codexReadingOfText(text, fallbackAt = Date.now()) {
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const reading = codexReadingOfEvent(JSON.parse(lines[i]), fallbackAt);
      if (reading) return reading;
    } catch {
      /* a cut line: look further up */
    }
  }
  return null;
}

const sortedDesc = (dir, pattern) => {
  try {
    return fs.readdirSync(dir).filter((name) => pattern.test(name)).sort().reverse();
  } catch {
    return [];
  }
};

/** The session file of `threadId` in Codex's home (sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl[.zst]), or null. */
export function codexSessionFile(home, threadId) {
  if (!home || !/^[\w-]{8,100}$/.test(String(threadId ?? ''))) return null;
  const root = path.join(home, 'sessions');
  let looked = 0;
  for (const year of sortedDesc(root, /^\d{4}$/)) {
    for (const month of sortedDesc(path.join(root, year), /^\d{2}$/)) {
      for (const day of sortedDesc(path.join(root, year, month), /^\d{2}$/)) {
        // A continued thread keeps the file of the day it started: look back two months at most.
        if (++looked > 62) return null;
        const dir = path.join(root, year, month, day);
        const name = sortedDesc(dir, /\.jsonl(\.zst)?$/).find((file) => file.endsWith(`${threadId}.jsonl`) || file.endsWith(`${threadId}.jsonl.zst`));
        if (name) return path.join(dir, name);
      }
    }
  }
  return null;
}

/**
 * The newest account rate-limit reading in the session file of `threadId`, or null. Never throws, never blocks: a plain
 * file gives its last 512 KB; a compressed one is decompressed as a stream (only up to 4 MB, keeping the last 512 KB).
 */
export async function readCodexSessionRateLimits(home, threadId, { timeoutMs = SESSION_READ_TIMEOUT_MS } = {}) {
  // Whatever goes wrong (a missing or locked file, a slow disk), the turn goes on and the previous reading stays.
  const controller = new AbortController();
  const read = async () => {
    const file = codexSessionFile(home, threadId);
    if (!file) return null;
    const stat = await fs.promises.stat(file);
    const text = file.endsWith('.zst') ? await zstTail(file, stat.size, controller.signal) : await fileTail(file, stat.size);
    return text == null ? null : codexReadingOfText(text, stat.mtimeMs);
  };
  try {
    return await withTimeout(read(), timeoutMs);
  } catch {
    return null;
  } finally {
    controller.abort();
  }
}

/** `promise`, or null once `ms` have passed (the timer never keeps the app running). */
export function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function fileTail(file, fileSize) {
  const size = Math.min(fileSize, SESSION_TAIL);
  const buffer = Buffer.alloc(size);
  const handle = await fs.promises.open(file, 'r');
  try {
    await handle.read(buffer, 0, size, fileSize - size);
  } finally {
    await handle.close();
  }
  return buffer.toString('utf8');
}

/** The last 512 KB of a compressed session file. A read error rejects (pipeline passes it on and closes both streams). */
export async function zstTail(file, fileSize, signal) {
  if (fileSize > MAX_ZST_FILE || typeof zlib.createZstdDecompress !== 'function') return null;
  let tail = Buffer.alloc(0);
  await pipeline(fs.createReadStream(file), zlib.createZstdDecompress(), async (source) => {
    for await (const chunk of source) {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > 2 * SESSION_TAIL) tail = tail.subarray(tail.length - SESSION_TAIL);
    }
  }, { signal });
  return tail.toString('utf8');
}

/** Keeps ChatGPT's latest rate-limit reading of an account (after a session). Returns whether it was newer. */
export function recordCodexReading(accountLabel, reading) {
  if (!reading?.windows?.length) return false;
  const stored = storedReading('codex', accountLabel ?? '');
  if (stored && stored.at > reading.at) return false;
  saveReading('codex', accountLabel ?? '', 'Codex CLI rate limits', { windows: reading.windows, plan: reading.plan ?? null }, reading.at);
  return true;
}

/** What a stored ChatGPT reading says now: a window whose reset time has passed has refilled since. */
export function codexCredit(reading, now = Date.now()) {
  if (!reading?.windows?.length) {
    return { kind: 'subscription', left_percent: null, confidence: 'unknown', source: 'Codex CLI has not reported its usage yet (it does after a session).', updated_at: null };
  }
  let refilled = false;
  const windows = reading.windows.map((window) => {
    if (window.resets_at != null && window.resets_at <= now) {
      refilled = true;
      return { ...window, used_percent: 0, resets_at: null };
    }
    return window;
  });
  // The fullest window limits the work: its share left is the agent's, and it refills at its reset time.
  const binding = windows.reduce((a, b) => (b.used_percent > a.used_percent ? b : a));
  const age = ageWords(reading.at, now);
  return {
    kind: 'subscription',
    left_percent: round1(100 - binding.used_percent),
    resets_at: iso(binding.resets_at),
    confidence: refilled ? 'estimate' : 'reported',
    source: refilled
      ? `Codex CLI ${age ?? 'reported its usage'}; a usage window has refilled since then.`
      : `Codex CLI ${age ?? 'reported its usage'} (${windows.map((w) => `${windowName(w.window_minutes)} ${Math.round(w.used_percent)}% used`).join(', ')}).`,
    updated_at: iso(reading.at),
    windows: windows.map((w) => drop({ window_minutes: w.window_minutes, used_percent: w.used_percent, resets_at: iso(w.resets_at) })),
  };
}

function windowName(minutes) {
  if (!minutes) return 'window';
  if (minutes % 10080 === 0) return minutes === 10080 ? 'weekly' : `${minutes / 10080}-week`;
  if (minutes % 1440 === 0) return minutes === 1440 ? 'daily' : `${minutes / 1440}-day`;
  return minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`;
}

// ---------- Kimi and Antigravity: learned from their past limits ----------

/**
 * The share left of a subscription that says nothing about it, learned from its history. Pure, for the tests.
 * `events`: its out-of-usage moments [{ at, until, known }] (ms; known: the reset time was given), oldest first.
 * `runs`: its sessions [{ at, steps }], oldest first. A refill is the given reset time once it has passed, or else the
 * first session after the rest that did work. The work between a refill and the next time it ran out is its limit
 * (the average of the last three). Retries that ran out again before doing anything are the same outage.
 */
export function estimateFromHistory({ events = [], runs = [], now = Date.now() } = {}) {
  const working = runs.filter((run) => run.steps > 0);
  const groups = [];
  for (const event of events) {
    const last = groups.at(-1);
    if (last && !working.some((run) => run.at > last.lastAt && run.at < event.at)) {
      last.lastAt = event.at;
      last.event = event;
    } else groups.push({ firstAt: event.at, lastAt: event.at, event });
  }
  for (const group of groups) {
    const { known, until } = group.event;
    if (known && until != null) {
      group.reset = until <= now ? until : null;
      group.resetKnown = true;
    } else {
      group.reset = working.find((run) => run.at > group.lastAt)?.at ?? null;
      group.resetKnown = false;
    }
  }
  const stepsBetween = (from, to) => runs.filter((run) => run.at >= from && run.at <= to).reduce((sum, run) => sum + run.steps, 0);
  const cycles = [];
  for (let i = 0; i + 1 < groups.length; i++) {
    const { reset } = groups[i];
    if (reset == null || reset >= groups[i + 1].firstAt) continue;
    const work = stepsBetween(reset, groups[i + 1].firstAt);
    if (work > 0) cycles.push(work);
  }
  const recent = cycles.slice(-3);
  const limit = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
  const base = { kind: 'subscription', updated_at: iso(now), limit_steps: limit == null ? null : Math.round(limit) };

  if (!groups.length) {
    const used = stepsBetween(-Infinity, now);
    return { ...base, left_percent: null, confidence: 'unknown', learning: false, used_steps: used,
      source: 'It has not run out of usage yet, so its limit is not known.' };
  }
  const last = groups.at(-1);
  if (last.reset == null) {
    return { ...base, left_percent: null, confidence: 'unknown', learning: limit == null,
      source: 'Its last limit has ended, but no session has worked since: not known yet whether its usage is back.' };
  }
  const used = stepsBetween(last.reset, now);
  const since = `since it refilled (${new Date(last.reset).toISOString().slice(0, 16).replace('T', ' ')} UTC${last.resetKnown ? '' : ', the first session that worked'})`;
  if (limit == null) {
    return { ...base, left_percent: null, confidence: 'unknown', learning: true, used_steps: used, refilled_at: iso(last.reset),
      source: `Learning: ${used} steps ${since}; its limit is known once it runs out again.` };
  }
  // The next refill: the usual time between two known refills, after the last known one.
  const knownResets = groups.filter((group) => group.resetKnown && group.reset != null).map((group) => group.reset);
  const gaps = knownResets.slice(1).map((reset, i) => reset - knownResets[i]).filter((gap) => gap > 0).sort((a, b) => a - b);
  let resetsAt = null;
  if (gaps.length && last.resetKnown) {
    const period = gaps[Math.floor(gaps.length / 2)];
    resetsAt = last.reset + period;
    for (let i = 0; resetsAt <= now && i < 1000; i++) resetsAt += period;
  }
  return {
    ...base,
    left_percent: round1(clampPercent(100 * (1 - used / limit))),
    resets_at: iso(resetsAt),
    confidence: 'estimate',
    learning: false,
    used_steps: used,
    refilled_at: iso(last.reset),
    source: `Estimated from its past limits: about ${Math.round(limit)} steps from a refill to running out (${recent.length} time${recent.length === 1 ? '' : 's'}), ${used} steps used ${since}.`,
  };
}

const usageEvents = db.prepare("SELECT at, until, detail, account_label FROM agent_events WHERE agent = ? AND kind = 'usage_limit' AND at >= ? ORDER BY at, id");
const agentRuns = db.prepare(`SELECT r.started_at, COALESCE(r.turns, 0) AS steps, r.account_label FROM runs r JOIN projects p ON p.id = r.project_id
  WHERE COALESCE(r.agent, p.agent) = ? AND r.status != 'skipped' AND r.started_at >= ? ORDER BY r.started_at, r.id`);
/** A run that switched accounts ("Main → Work") counts for the account it ended on. */
const endAccount = (labels) => (labels == null ? null : String(labels).split(' → ').at(-1));

// The estimate reads 120 days of sessions: it is kept for a minute, and made again at once when a session starts or an
// agent runs out (a newer row). A running session's steps show within the minute.
const HISTORY_CACHE_MS = 60_000;
const historyCache = new Map();
const newestRows = db.prepare("SELECT (SELECT MAX(id) FROM runs) AS run, (SELECT MAX(id) FROM agent_events) AS event");

/** Forgets the kept estimates (the tests, after changing the history directly). */
export function clearCreditsCache() {
  historyCache.clear();
}

function historyOf(agent, account, accountCount, now) {
  const newest = newestRows.get();
  const slot = `${agent}|${account.label ?? ''}`;
  const key = `${accountCount}|${newest.run ?? 0}|${newest.event ?? 0}`;
  const kept = historyCache.get(slot);
  if (kept?.key === key && Math.abs(now - kept.at) < HISTORY_CACHE_MS) return kept.credit;
  const credit = historyFor(agent, account, accountCount, now);
  historyCache.set(slot, { key, at: now, credit });
  return credit;
}

function historyFor(agent, account, accountCount, now) {
  const since = iso(now - HISTORY_MS);
  // With one account, all of the agent's history is that account's (older rows may have no account name).
  const mine = (labels) => accountCount <= 1 || (endAccount(labels) ?? (account.is_main ? account.label : null)) === account.label;
  const events = usageEvents.all(agent, since).filter((row) => mine(row.account_label)).map((row) => ({
    at: Date.parse(row.at), until: toMs(row.until), known: !/reset time unknown/i.test(row.detail ?? ''),
  }));
  const runs = agentRuns.all(agent, since).filter((row) => mine(row.account_label)).map((row) => ({ at: Date.parse(row.started_at), steps: Number(row.steps) || 0 }));
  return estimateFromHistory({ events, runs, now });
}

// ---------- Per agent ----------

export function accountCredit(agent, account, accountCount, now) {
  if (account && isResting(account, now)) {
    return { kind: 'subscription', held: true, left_percent: 0, resets_at: iso(account.rest_until), available_again_at: iso(account.rest_until),
      until_known: Boolean(account.reset_known), confidence: 'reported', source: `The account ${account.label} is out of usage.`, updated_at: iso(now) };
  }
  if (agent === 'codex') return codexCredit(storedReading('codex', account?.label ?? ''), now);
  return historyOf(agent, account ?? { label: null, is_main: 1 }, accountCount, now);
}

/** A subscription agent: the account with the most left that is not resting (with more than one, each is listed). */
function subscriptionCredit(agent, now) {
  const accounts = accountsFor(agent);
  const list = (accounts.length ? accounts : [null]).map((account) => ({ account, credit: accountCredit(agent, account, accounts.length, now) }));
  const usable = list.filter(({ credit }) => !credit.held);
  const score = ({ credit }) => (credit.left_percent == null ? -1 : credit.left_percent);
  const best = (usable.length ? usable : list).reduce((a, b) => (score(b) > score(a) ? b : a));
  if (list.length < 2) return best.credit;
  return {
    ...best.credit,
    source: `${best.credit.source} (account ${best.account.label}, the one with the most left)`,
    accounts: list.map(({ account, credit }) => drop({ label: account.label, left_percent: credit.left_percent, confidence: credit.confidence, held: credit.held || undefined })),
  };
}

const CAP_SETTING = { claude: 'monthly_cap_usd', openrouter: 'openrouter_monthly_cap_usd', openai: 'openai_monthly_cap_usd' };
const SPENT = { claude: () => monthCost(), openrouter: () => openRouterMonthCost(), openai: () => openAiMonthCost() };
const nextMonthStart = (now) => {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
};

/**
 * A paid agent: the monthly cap minus this month's spending (Claude's cap 0 means no cap; for OpenRouter and OpenAI
 * API 0 allows nothing). OpenRouter: the key's own remaining limit too (`keyRemaining`, null when the key has none),
 * the smaller of the two.
 */
export function paidCredit(agent, { now = Date.now(), keyRemaining = null } = {}) {
  const cap = Number(getSetting(CAP_SETTING[agent])) || 0;
  const spent = Number(SPENT[agent]()) || 0;
  const hasCap = agent === 'claude' ? cap > 0 : true;
  const capLeft = hasCap ? Math.max(0, cap - spent) : null;
  const keyLeft = agent === 'openrouter' && typeof keyRemaining === 'number' ? Math.max(0, keyRemaining) : null;
  const keyBinds = keyLeft != null && (capLeft == null || keyLeft < capLeft);
  const left = keyBinds ? keyLeft : capLeft;
  return {
    kind: 'paid',
    left_percent: hasCap && cap > 0 && left != null ? round1(clampPercent((100 * left) / cap)) : hasCap ? 0 : null,
    left_usd: left == null ? null : round2(left),
    resets_at: keyBinds ? null : hasCap ? iso(nextMonthStart(now)) : null,
    confidence: 'exact',
    source: keyBinds
      ? `The OpenRouter key's own limit has $${round2(keyLeft).toFixed(2)} left, less than the monthly cap allows.`
      : hasCap ? `The monthly cap ($${round2(cap).toFixed(2)}) minus this month's spending in the app ($${round2(spent).toFixed(2)}).`
        : `No monthly cap is set; $${round2(spent).toFixed(2)} spent this month.`,
    updated_at: iso(now),
    spent_usd: round2(spent),
    cap_usd: hasCap ? round2(cap) : null,
    key_limit_remaining_usd: keyLeft == null ? undefined : round2(keyLeft),
  };
}

/**
 * What one agent has left now. `keyRemaining`: the OpenRouter key's remaining limit (see openRouterKeyReading).
 * A held agent (src/availability.js) has 0% left until it is back.
 */
export function agentCredit(agent, { now = Date.now(), keyRemaining = null } = {}) {
  const paid = PAID_AGENTS.includes(agent);
  const state = agentAvailability(agent, now);
  if (!state.available) {
    const until = iso(state.until);
    const words = { usage: 'It is out of usage.', cap: 'It reached its monthly cap.', credit: 'It is out of credit.', refused: 'It is not allowed to run coding agents.' };
    return drop({
      kind: paid ? 'paid' : 'subscription', held: true, left_percent: 0, left_usd: paid ? 0 : undefined,
      resets_at: until, available_again_at: until, until_known: Boolean(state.until_known),
      confidence: state.reason === 'cap' ? 'exact' : 'reported', source: words[state.reason] ?? 'It takes no new work now.',
      updated_at: iso(now),
      ...(paid && { spent_usd: round2(Number(SPENT[agent]()) || 0) }),
    });
  }
  return drop(paid ? paidCredit(agent, { now, keyRemaining }) : subscriptionCredit(agent, now));
}

/** Every agent's credit: { codex: {...}, kimi, antigravity, openai, claude, openrouter }. */
export function agentCredits({ now = Date.now(), keyRemaining } = {}) {
  const key = keyRemaining === undefined ? storedOpenRouterKey()?.remaining ?? null : keyRemaining;
  return Object.fromEntries(STAND_IN_AGENTS.map((agent) => [agent, agentCredit(agent, { now, keyRemaining: key })]));
}

// ---------- The OpenRouter key's own limit ----------

/** Keeps a key check's remaining limit (checkOpenRouterKey's answer). */
export function recordOpenRouterKey(check, now = Date.now()) {
  if (!check?.ok) return;
  // At most once a minute (status calls it every time).
  const stored = storedReading('openrouter', '');
  const remaining = typeof check.remaining === 'number' ? check.remaining : null;
  if (stored && now - stored.at >= 0 && now - stored.at < 60_000 && stored.remaining === remaining) return;
  saveReading('openrouter', '', 'OpenRouter key check', { remaining: typeof check.remaining === 'number' ? check.remaining : null }, now);
}

function storedOpenRouterKey() {
  if (!getSetting('openrouter_key')) return null;
  return storedReading('openrouter', '');
}

/** The key's remaining limit, asked again when the stored one is older than 10 minutes: { remaining, at } or null. */
export async function openRouterKeyReading(now = Date.now()) {
  if (!getSetting('openrouter_key')) return null;
  const stored = storedOpenRouterKey();
  if (stored && now - stored.at < KEY_MAX_AGE_MS) return stored;
  const check = await checkOpenRouterKey().catch(() => null);
  if (!check?.ok) return stored;
  recordOpenRouterKey(check, now);
  return storedOpenRouterKey();
}

/** Every agent's credit, with a fresh enough OpenRouter key reading (the owner's Settings pages). */
export async function loadCredits(now = Date.now()) {
  const key = await openRouterKeyReading(now);
  return agentCredits({ now, keyRemaining: key?.remaining ?? null });
}

// ---------- Suggestions ----------

function leftPhrase(credit, now) {
  if (credit.left_percent == null) return null;
  if (credit.confidence === 'estimate') return `about ${Math.round(credit.left_percent / 5) * 5}% left (estimate)`;
  if (credit.confidence === 'reported') return `${Math.round(credit.left_percent)}% left (${ageWords(credit.updated_at, now) ?? 'reported'})`;
  return `${Math.round(credit.left_percent)}% left`;
}

function ownerWords(agent, level, entry) {
  if (!entry) return '';
  if (entry.agent === agent) return ` The owner's choice for ${LEVEL_LABELS[level].toLowerCase()} work.`;
  if (entry.backup === agent) return ` The owner's backup for ${LEVEL_LABELS[level].toLowerCase()} work.`;
  return '';
}

function subscriptionWhy(credit, tz, now) {
  const left = leftPhrase(credit, now);
  const refill = credit.resets_at ? untilText(credit.resets_at, tz, now) : null;
  if (!left) return `Subscription (no per-use cost); how much is left is not known yet${credit.learning ? ' (learning from its limits)' : ''}.`;
  const soon = credit.resets_at && Date.parse(credit.resets_at) - now <= SOON_MS && credit.left_percent >= PLENTY_LEFT_PERCENT;
  const low = credit.left_percent < PLENTY_LEFT_PERCENT ? 'only ' : '';
  return `Subscription (no per-use cost): ${low}${left}${refill ? `, refills ${refill}` : ''}${soon ? '; use it before it refills' : ''}.`;
}

function paidWhy(agent, credit) {
  if (credit.left_usd == null) return `Paid per use; no monthly cap is set ($${(credit.spent_usd ?? 0).toFixed(2)} spent this month).`;
  if (credit.key_limit_remaining_usd != null && credit.key_limit_remaining_usd === credit.left_usd && credit.cap_usd != null &&
    credit.left_usd < credit.cap_usd - (credit.spent_usd ?? 0)) {
    return `Paid per use: $${credit.left_usd.toFixed(2)} left on the OpenRouter key's own limit.`;
  }
  return `Paid per use: $${credit.left_usd.toFixed(2)} of its $${(credit.cap_usd ?? 0).toFixed(2)} monthly cap left.`;
}

/** Why an agent is not suggested, or null when it may be. */
function skipReason(agent, credit, problem) {
  if (problem) return `${label(agent)} ${AGENT_PROBLEMS[problem] ?? 'is not available'}.`;
  if (!credit) return null;
  if (credit.kind === 'paid' && credit.left_usd != null && credit.left_usd <= 0) return `${label(agent)} has nothing left under its monthly cap.`;
  if (credit.left_percent != null && credit.left_percent < LOW_LEFT_PERCENT && !(credit.kind === 'paid' && credit.cap_usd == null)) {
    const how = credit.confidence === 'estimate' ? ' (an estimate)' : credit.confidence === 'reported' ? ' (reported)' : '';
    return `${label(agent)} has less than ${LOW_LEFT_PERCENT}% left${how}.`;
  }
  return null;
}

/**
 * The agents to use for `level`'s work, best first. Subscriptions first (they cost nothing per use), the one that
 * refills soonest with plenty left at the top ("use it before it refills"), then those whose share left is not known,
 * then those with little left; then paid agents under their cap, most dollars left first (no cap set: last). Agents
 * that are not ready, held, or have less than 10% left (estimates too) are not suggested.
 * `problems`: agent → levelProblem (null: ready). Returns { suggested_order: [{ agent, why, ... }], not_suggested }.
 */
export function rankAgents({ level, levels = getTaskLevels(), credits, problems, tz = null, now = Date.now(), standInOrder } = {}) {
  const entry = levels?.[level];
  const preference = [entry?.agent, entry?.backup, ...(standInOrder ?? parseStandInOrder(getSetting('stand_in_order'))), ...STAND_IN_AGENTS].filter(Boolean);
  const rankOf = (agent) => preference.indexOf(agent);
  const suggested = [];
  const notSuggested = [];
  for (const agent of STAND_IN_AGENTS) {
    const credit = credits[agent];
    const why = skipReason(agent, credit, problems[agent] ?? null);
    if (why) notSuggested.push({ agent, why });
    else suggested.push(agent);
  }
  const tier = (credit) => (credit.left_percent == null ? 1 : credit.left_percent >= PLENTY_LEFT_PERCENT ? 0 : 2);
  const resetMs = (credit) => (credit.resets_at ? Date.parse(credit.resets_at) : Infinity);
  const subscriptions = suggested.filter((agent) => !PAID_AGENTS.includes(agent)).sort((a, b) => {
    const ca = credits[a];
    const cb = credits[b];
    return tier(ca) - tier(cb) || resetMs(ca) - resetMs(cb) || (cb.left_percent ?? 0) - (ca.left_percent ?? 0) || rankOf(a) - rankOf(b);
  });
  const paid = suggested.filter((agent) => PAID_AGENTS.includes(agent)).sort((a, b) => {
    const la = credits[a].left_usd ?? -1;
    const lb = credits[b].left_usd ?? -1;
    return lb - la || rankOf(a) - rankOf(b);
  });
  const order = [...subscriptions, ...paid].map((agent) => {
    const credit = credits[agent];
    const why = (PAID_AGENTS.includes(agent) ? paidWhy(agent, credit) : subscriptionWhy(credit, tz, now)) + ownerWords(agent, level, entry);
    return drop({
      agent,
      why,
      left_percent: credit.left_percent,
      left_usd: credit.left_usd,
      confidence: credit.confidence,
      model: entry?.agent === agent && entry.model ? entry.model : undefined,
      effort: entry?.agent === agent && entry.effort ? entry.effort : undefined,
    });
  });
  return { suggested_order: order, not_suggested: notSuggested };
}

/** agent → why it cannot take new work now (levelProblem), from the agents' statuses (`info`: agent → status). */
export function agentProblems(info, now = Date.now()) {
  return Object.fromEntries(STAND_IN_AGENTS.map((agent) => [agent, levelProblem(agent, info[agent], now)]));
}

/** The suggestions for every level: { hard: { suggested_order }, ..., not_suggested } (the skipped agents once). */
export function levelSuggestions({ levels = getTaskLevels(), credits, problems, now = Date.now() } = {}) {
  let notSuggested = [];
  const byLevel = Object.fromEntries(LEVELS.map((level) => {
    const ranked = rankAgents({ level, levels, credits, problems, now });
    notSuggested = ranked.not_suggested;
    return [level, ranked.suggested_order];
  }));
  return { byLevel, notSuggested };
}

/**
 * create_project with agent "suggested": the top suggestion for `level` now, { agent, model, effort, why, status,
 * credit }, or { agent: null, not_suggested } when no agent qualifies.
 */
/** The paid agents a caller may choose instead: "claude (no monthly cap), openrouter ($8.50 left)". */
export function paidOptionsText(options = []) {
  return options.map((option) => `${option.agent} (${option.left_usd == null ? 'no monthly cap' : `$${Number(option.left_usd).toFixed(2)} left`})`).join(', ');
}

export async function topSuggestion(level, { allowPaid = false, now = Date.now() } = {}) {
  const info = Object.fromEntries(await Promise.all(STAND_IN_AGENTS.map(async (agent) => [agent, await loadAgent(agent).catch(() => null)])));
  const credits = await loadCredits(now);
  const ranked = rankAgents({ level, credits, problems: agentProblems(info, now), now });
  // A paid agent only when the caller allows it: the subscriptions cost nothing per use.
  const top = ranked.suggested_order.find((entry) => allowPaid || !PAID_AGENTS.includes(entry.agent));
  const paidOptions = ranked.suggested_order.filter((entry) => PAID_AGENTS.includes(entry.agent)).map(({ agent, left_usd, why }) => ({ agent, left_usd, why }));
  if (!top) return { agent: null, not_suggested: ranked.not_suggested, paid_options: paidOptions };
  return { ...top, status: info[top.agent], credit: credits[top.agent] };
}
