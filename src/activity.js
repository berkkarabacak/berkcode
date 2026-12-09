// feat/activity-log: the detailed activity log. Every step an agent takes (a command, an edit, a memory call…) gets a
// row in run_steps with its start and end; every run gets its timing parts (setup, tools, tests, thinking, model),
// its token counts and why it ended; app_events records when the app started, stopped or was asleep. Only times and
// short labels are stored here: never prompt text, never thinking text, never tool output.
import { db, now, transaction } from './db.js';
import { redact } from './redact.js';
import { getSetting } from './settings.js';
import { MEMORY_SERVER } from './memoryTools.js';
import { emit } from './events.js';

export const STEP_KINDS = ['command', 'edit', 'read', 'search', 'memory', 'web', 'mcp', 'other'];
const LABEL_MAX = 200;
const iso = (ms) => new Date(ms).toISOString();
const ms = (text) => {
  const value = Date.parse(text ?? '');
  return Number.isFinite(value) ? value : null;
};

// ---------- What a step is ----------

// A test runner at the start of a command (or after ; && || | or a prefix such as npx, timeout 120, CI=1 or cd x &&).
const PREFIX = String.raw`(?:(?:sudo|env|npx|bunx|uvx|pnpm\s+exec|pnpm|yarn|bun|python3?\s+-m|py\s+-m|timeout\s+(?:-\S+\s+)*\S+|\w+=\S*)\s+)*`;
const RUNNERS = [
  String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:[:-][\w:.-]+)?(?![\w-])`,
  String.raw`node\s+(?:-\S+\s+)*--test\b`,
  String.raw`(?:pytest|py\.test)(?![\w-])`,
  String.raw`jest(?![\w.-])`,
  String.raw`vitest(?![\w.-])`,
  String.raw`playwright\s+test\b`,
  String.raw`go\s+test\b`,
  String.raw`cargo\s+(?:\+\S+\s+)?test\b`,
  // Buyra's browser checks: run-browsers, and node …/browser-<name>.cjs.
  String.raw`(?:node|bash|sh|pwsh|powershell)\s+(?:-\S+\s+)*\S*\b(?:run-browsers(?:\.\w+)?|browser-[\w.-]+\.cjs)(?![\w.-])`,
  String.raw`(?:npm|pnpm|yarn)\s+(?:run\s+)?run-browsers\b`,
  String.raw`(?:\.{0,2}[\\/])?(?:[\w.-]+[\\/])*run-browsers(?:\.\w+)?(?![\w-])`,
];
/** A command step whose label matches this is a test run (is_test). */
export const TEST_COMMAND = new RegExp(String.raw`(?:^|[;&|(]\s*)${PREFIX}(?:${RUNNERS.join('|')})`, 'i');

/** Whether a command label (as logged: "$ npm test", "PS> npm test") runs tests. */
export function isTestCommand(label) {
  const line = String(label ?? '').split('\n', 1)[0].replace(/^\s*(?:\$|PS>|>)\s*/, '');
  return TEST_COMMAND.test(line);
}

/** The first line of a step's log text, redacted, at most 200 characters. */
export function stepLabel(text) {
  if (text == null) return null;
  const first = redact(String(text).split('\n', 1)[0].trim());
  return first ? first.slice(0, LABEL_MAX) : null;
}

/** ACP (Kimi, Antigravity): the tool call's kind, title and the type of its log entry. */
export function acpStepKind(kind, title = '', logType = null) {
  if (logType === 'memory' || /agent_memory|memory_search/.test(String(title))) return 'memory';
  switch (kind) {
    case 'execute': return 'command';
    case 'edit':
    case 'delete':
    case 'move': return 'edit';
    case 'read': return 'read';
    case 'search': return 'search';
    case 'fetch': return 'web';
    default: break;
  }
  if (/^(bash|shell|powershell)\b/i.test(String(title))) return 'command';
  if (/^mcp__/.test(String(title))) return 'mcp';
  return 'other';
}

/** Claude's and OpenRouter's tool names. null: not a step (the to-do list). */
export function toolStepKind(name) {
  const n = String(name ?? '');
  if (n.startsWith(`mcp__${MEMORY_SERVER}__`)) return 'memory';
  if (n.startsWith('mcp__')) return 'mcp';
  switch (n) {
    case 'Bash':
    case 'PowerShell':
    case 'Shell': return 'command';
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit': return 'edit';
    case 'Read':
    case 'List':
    case 'LS':
    case 'NotebookRead': return 'read';
    case 'Grep':
    case 'Glob': return 'search';
    case 'WebFetch':
    case 'WebSearch': return 'web';
    case 'TodoWrite': return null;
    default: return 'other';
  }
}

/** Codex items that are steps. null: not a step (messages, reasoning, the to-do list). */
export function codexStepKind(item) {
  switch (item?.type) {
    case 'command_execution': return 'command';
    case 'file_change': return 'edit';
    case 'web_search': return 'web';
    case 'mcp_tool_call': return item.server === MEMORY_SERVER ? 'memory' : 'mcp';
    default: return null;
  }
}

// ---------- Interval math ----------

/**
 * The total length (ms) of the union of [start, end] intervals, each clipped to [from, to]: parallel or overlapping
 * intervals count once.
 */
export function unionMs(intervals, from = -Infinity, to = Infinity) {
  const parts = [];
  for (const [a, b] of intervals ?? []) {
    const start = Math.max(Number(a), from);
    const end = Math.min(Number(b), to);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) parts.push([start, end]);
  }
  parts.sort((x, y) => x[0] - y[0]);
  let total = 0;
  let current = null;
  for (const [start, end] of parts) {
    if (!current || start > current[1]) {
      if (current) total += current[1] - current[0];
      current = [start, end];
    } else if (end > current[1]) {
      current[1] = end;
    }
  }
  if (current) total += current[1] - current[0];
  return Math.round(total);
}

// ---------- The steps helper of one run ----------

const insertStep = db.prepare(`INSERT INTO run_steps (run_id, project_id, turn, call_key, kind, label, is_test, log_seq, started_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const describeStep = db.prepare('UPDATE run_steps SET kind = ?, label = ?, is_test = ?, log_seq = COALESCE(?, log_seq) WHERE id = ?');
const endStep = db.prepare(`UPDATE run_steps SET ended_at = ?, duration_ms = ?, status = ?, exit_code = ?, output_chars = ?, result_seq = ?
  WHERE id = ? AND ended_at IS NULL`);
// Written as soon as it is known, so a run cut off by a crash still has the start of its agent time.
const markAgentStart = db.prepare('UPDATE runs SET agent_started_at = ? WHERE id = ?');

const STOP_STATUS = { stopped: 'cancelled', timeout: 'cancelled', stuck: 'cancelled', looping: 'cancelled', shutdown: 'interrupted' };
const USAGE_FIELDS = ['input', 'output', 'reasoning', 'cached'];
let reported = false;
const safely = (fn) => {
  try {
    return fn();
  } catch (err) {
    // The activity log must never break a run.
    if (!reported) console.error('The activity log could not record a step:', redact(err.message));
    reported = true;
    return null;
  }
};

/** Adds token counts ({input, output, reasoning, cached}; missing = unknown) to a running total. */
export function addUsage(total, usage) {
  if (!usage) return total;
  for (const field of USAGE_FIELDS) {
    const value = usage[field];
    if (typeof value === 'number' && Number.isFinite(value)) total[field] = (total[field] ?? 0) + Math.max(0, Math.round(value));
  }
  return total;
}

/**
 * The difference between two readings of an agent session's cumulative token counters. When a counter went down
 * (the CLI did not carry the old counts over), the new reading is the amount used.
 */
export function usageSince(current, previous) {
  if (!current) return null;
  const grew = previous && USAGE_FIELDS.every((f) => current[f] == null || previous[f] == null || current[f] >= previous[f]);
  const out = {};
  for (const field of USAGE_FIELDS) {
    if (current[field] == null) continue;
    out[field] = grew && previous[field] != null ? current[field] - previous[field] : current[field];
  }
  return out;
}

/**
 * The step records of one run. executeRun makes one next to log() and passes it to the agent adapter.
 * start({key, kind, label, logSeq}) → step id; describe(key, {label, logSeq, kind}) fills in what was not known at the
 * start; end(key, {status, exitCode, outputChars, resultSeq}). A key that is reused while its step is still open
 * closes that step as 'unknown' first; end() of an unknown or closed key does nothing.
 */
export function createSteps({ runId, projectId, ctx = null }) {
  let turn = 1;
  const open = new Map();
  // The latest step of each key, open or not: describe() can still fill in a step that ended before it was logged.
  const latest = new Map();
  const windows = [];
  const thinking = [];
  const idle = [];
  const usage = {};
  // An agent call whose tokens are not known makes the run's tokens unknown (NULL), not a part counted as the whole.
  let usageUnknown = false;
  let sessionUsage;
  let unkeyed = 0;
  let promptedWindow = -1;

  // A step that ended is announced to the app's pages (SSE 'step'), once it has its log line, so the chat can show
  // how long it took and whether the agent is still running it. One event per step: never per chunk, never thinking.
  const announce = (entry) => {
    if (!entry.ended || entry.logSeq == null || entry.announced) return;
    entry.announced = true;
    emit('step', {
      runId,
      projectId,
      conversationId: ctx?.conversationId ?? null,
      step: {
        log_seq: entry.logSeq,
        kind: entry.kind,
        is_test: entry.kind === 'command' && isTestCommand(entry.label),
        started_at: iso(entry.startedMs),
        ended_at: iso(entry.ended.at),
        duration_ms: Math.max(0, entry.ended.at - entry.startedMs),
        status: entry.ended.status,
      },
    });
  };
  const finish = (entry, { status = 'ok', exitCode = null, outputChars = null, resultSeq = null } = {}, at = Date.now()) => {
    endStep.run(iso(at), Math.max(0, at - entry.startedMs), status, Number.isFinite(exitCode) ? exitCode : null,
      Number.isFinite(outputChars) ? outputChars : null, resultSeq ?? null, entry.id);
    entry.ended = { at, status };
    announce(entry);
  };

  const steps = {
    get turn() {
      return turn;
    },
    /** The runner's onTurnEnd: each prompt it returns starts the next turn. */
    countTurns(onTurnEnd) {
      return (...args) => {
        const next = onTurnEnd(...args);
        if (next) turn++;
        return next;
      };
    },
    start({ key, kind = 'other', label = null, logSeq = null } = {}) {
      return safely(() => {
        const at = Date.now();
        const callKey = key == null ? `#${++unkeyed}` : String(key);
        const previous = open.get(callKey);
        if (previous) finish(previous, { status: 'unknown' }, at);
        const text = stepLabel(label);
        const res = insertStep.run(runId, projectId, turn, callKey, kind, text, kind === 'command' && isTestCommand(text) ? 1 : 0, logSeq ?? null, iso(at));
        const entry = { id: Number(res.lastInsertRowid), startedMs: at, kind, label: text, logSeq: logSeq ?? null };
        open.set(callKey, entry);
        latest.set(callKey, entry);
        return entry.id;
      });
    },
    describe(key, { label, logSeq = null, kind } = {}) {
      safely(() => {
        const entry = latest.get(String(key));
        if (!entry) return;
        if (kind) entry.kind = kind;
        if (label != null) entry.label = stepLabel(label);
        if (logSeq != null) entry.logSeq = logSeq;
        describeStep.run(entry.kind, entry.label, entry.kind === 'command' && isTestCommand(entry.label) ? 1 : 0, logSeq ?? null, entry.id);
        announce(entry); // a step that ended before its log line was written
      });
    },
    end(key, fields = {}) {
      safely(() => {
        const entry = open.get(String(key));
        if (!entry) return;
        open.delete(String(key));
        finish(entry, fields);
      });
    },
    /** Whether a step with this key is still open. */
    isOpen(key) {
      return open.has(String(key));
    },
    /** A turn ended or the agent returned: steps still open end now, cancelled when the run is being stopped. */
    closeOpen(at = Date.now()) {
      safely(() => {
        const status = STOP_STATUS[ctx?.stopReason] ?? 'unknown';
        for (const entry of open.values()) finish(entry, { status }, at);
        open.clear();
      });
    },
    /** The agent was thinking from `from` to `to` (ms). Only the times are kept. */
    thinking(from, to) {
      if (Number.isFinite(from) && Number.isFinite(to) && to > from) thinking.push([from, to]);
    },
    /** Nothing happened from `from` to `to`, but the app still waited (Kimi's quiet wait): not model time. */
    idle(from, to) {
      if (Number.isFinite(from) && Number.isFinite(to) && to > from) idle.push([from, to]);
    },
    agentStart(at = Date.now()) {
      windows.push([at, null]);
      if (windows.length === 1) safely(() => markAgentStart.run(iso(at), runId));
    },
    /**
     * The adapter handed its first prompt to the agent (the CLI has started and loaded its session): the agent's time
     * starts here, and what came before it in this adapter call counts as setup. Later calls change nothing.
     */
    promptSent(at = Date.now()) {
      const i = windows.length - 1;
      if (i < 0 || windows[i][1] != null || promptedWindow === i) return;
      windows[i][0] = Math.max(windows[i][0], at);
      promptedWindow = i;
      if (i === 0) safely(() => markAgentStart.run(iso(windows[0][0]), runId));
    },
    /** The agent adapter returned (`result`: what it returned, with its usage). */
    agentEnd(result = null, at = Date.now()) {
      const window = windows.at(-1);
      if (window && window[1] == null) window[1] = at;
      steps.closeOpen(at);
      if (result?.usage) addUsage(usage, result.usage);
      if (result?.usageUnknown) usageUnknown = true;
      if (result && result.sessionUsage !== undefined) sessionUsage = result.sessionUsage;
    },
    facts() {
      return { windows: windows.map(([a, b]) => [a, b ?? Date.now()]), thinking: [...thinking], idle: [...idle], usage: usageUnknown ? {} : { ...usage }, sessionUsage };
    },
  };
  return steps;
}

/** For code paths without a run (and adapters called without one): records nothing. */
export const NO_STEPS = {
  turn: 1,
  countTurns: (fn) => fn,
  start: () => null,
  describe() {},
  end() {},
  isOpen: () => false,
  closeOpen() {},
  thinking() {},
  idle() {},
  agentStart() {},
  promptSent() {},
  agentEnd() {},
  facts: () => ({ windows: [], thinking: [], idle: [], usage: {}, sessionUsage: undefined }),
};

/** Thinking bursts of an ACP agent: from the first to the last agent_thought_chunk before the next other update. */
export function acpThinking(steps) {
  let first = null;
  let last = null;
  const flush = () => {
    if (first != null) steps.thinking(first, last);
    first = last = null;
  };
  return {
    see(sessionUpdate, at = Date.now()) {
      if (sessionUpdate === 'agent_thought_chunk') {
        first ??= at;
        last = at;
      } else {
        flush();
      }
    },
    flush,
  };
}

// ---------- Run timing ----------

const STOP_REASONS = { stopped: 'stopped', timeout: 'time_limit', stuck: 'stuck', looping: 'loop', shutdown: 'interrupted' };
// The runner's own messages for a missing key or sign-in (runner.js executeRun).
const AUTH_PROBLEMS = [/^No Claude API key is set\b/, /^No OpenRouter key is saved\b/, /^No .+ account is signed in\b/];

/** end_reason for a stop request (null: none). */
export const stopEndReason = (stopReason) => STOP_REASONS[stopReason] ?? null;

/**
 * Why a run ended: success, error, auth, usage_limit, credit, refused, step_limit, budget, stopped, time_limit, stuck,
 * loop, interrupted or skipped. outage (feat/agent-stand-in, runner.js): 'credit' when the agent reported it is out of
 * credit (the adapter's errorKind: Claude's billing_error, OpenRouter's HTTP 402), 'refused' when OpenAI refuses coding
 * agents on the key's organization; the run then ends as limit_reached.
 */
export function runEndReason({ status, stopReason = null, quotaMessage = null, outcome = null, error = null, outage = null }) {
  const stop = stopEndReason(stopReason);
  if (stop) return stop;
  if (status === 'interrupted' || status === 'success' || status === 'stopped' || status === 'skipped') return status;
  if (quotaMessage) return 'usage_limit';
  if (status === 'limit_reached' && (outage === 'credit' || outage === 'refused')) return outage;
  if (status === 'limit_reached') return outcome === 'max_turns' ? 'step_limit' : outcome === 'max_budget' ? 'budget' : 'error';
  if (AUTH_PROBLEMS.some((pattern) => pattern.test(String(error ?? '')))) return 'auth';
  return 'error';
}

const setReason = db.prepare('UPDATE runs SET end_reason = ? WHERE id = ?');
/** Records why a run ended, for runs that end outside executeRun (skipped runs, runs let go of at shutdown). */
export function setEndReason(runId, reason) {
  safely(() => setReason.run(reason, runId));
}

const runSteps = db.prepare('SELECT started_at, ended_at, is_test, status FROM run_steps WHERE run_id = ?');
const firstDelivery = db.prepare('SELECT queued_at, delivered_at, held_ms FROM chat_queue_deliveries WHERE run_id = ? AND seq = 1');
const writeTiming = db.prepare(`UPDATE runs SET agent_started_at = ?, agent_ended_at = ?, setup_ms = ?, tool_ms = ?, test_ms = ?,
  thinking_ms = ?, model_ms = ?, tool_calls = ?, tool_errors = ?, queue_wait_ms = ? WHERE id = ?`);
const writeOutcome = db.prepare(`UPDATE runs SET input_tokens = ?, output_tokens = ?, reasoning_tokens = ?, cached_tokens = ?,
  end_reason = ? WHERE id = ?`);
const writeSessionUsage = db.prepare('UPDATE projects SET session_usage_json = ? WHERE id = ?');

/** How long the message that started a run waited in the queue, without the time it was held (null: not queued). */
function queueWait(runId) {
  const row = firstDelivery.get(runId);
  const queued = ms(row?.queued_at);
  const delivered = ms(row?.delivered_at);
  if (queued == null || delivered == null) return null;
  return Math.max(0, Math.round(delivered - queued - (row.held_ms ?? 0)));
}

/**
 * The timing parts of a run from its steps: the agent windows (the adapter calls), the thinking and idle times.
 * Unions are clipped to [first agent start, last agent end]. thinking = null: not known for this agent.
 */
function timing(runId, { startedMs, windows, thinking = null, idle = [] }) {
  const queue_wait_ms = queueWait(runId);
  if (!windows.length) {
    return { agent_started_at: null, agent_ended_at: null, setup_ms: null, tool_ms: null, test_ms: null, thinking_ms: null, model_ms: null, tool_calls: null, tool_errors: null, queue_wait_ms };
  }
  const from = windows[0][0];
  const to = Math.max(from, windows.at(-1)[1]);
  const rows = runSteps.all(runId);
  const ended = rows.filter((r) => r.ended_at);
  const toolIntervals = ended.map((r) => [ms(r.started_at), ms(r.ended_at)]);
  const tool = unionMs(toolIntervals, from, to);
  const test = unionMs(ended.filter((r) => r.is_test).map((r) => [ms(r.started_at), ms(r.ended_at)]), from, to);
  const waited = unionMs(idle, from, to);
  const agentMs = Math.max(0, windows.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0) - waited);
  const model = Math.max(0, agentMs - tool);
  // Thinking time spent while a tool was running is not thinking time: |thinking ∪ tools| − |tools|.
  const think = thinking == null ? null : Math.min(model, Math.max(0, unionMs([...thinking, ...toolIntervals], from, to) - tool));
  return {
    agent_started_at: iso(from),
    agent_ended_at: iso(to),
    setup_ms: Number.isFinite(startedMs) ? Math.max(0, Math.round(from - startedMs)) : null,
    tool_ms: tool,
    test_ms: test,
    thinking_ms: think,
    model_ms: Math.round(model),
    tool_calls: rows.length,
    tool_errors: rows.filter((r) => r.status === 'failed').length,
    queue_wait_ms,
  };
}

function saveTiming(runId, t) {
  writeTiming.run(t.agent_started_at, t.agent_ended_at, t.setup_ms, t.tool_ms, t.test_ms, t.thinking_ms, t.model_ms, t.tool_calls, t.tool_errors, t.queue_wait_ms, runId);
}

/**
 * Called right after a run's final update: writes its timing parts, token counts and end reason, and keeps the
 * session's token counters for the next run that resumes it. Never throws.
 */
export function finishRunActivity(runId, { steps = NO_STEPS, startedMs, projectId = null, agent = null, endReason = null, keepSession = false } = {}) {
  safely(() => {
    steps.agentEnd();
    const f = steps.facts();
    const t = timing(runId, { startedMs, windows: f.windows, thinking: agent === 'openrouter' ? null : f.thinking, idle: f.idle });
    const u = f.usage;
    transaction(() => {
      saveTiming(runId, t);
      writeOutcome.run(u.input ?? null, u.output ?? null, u.reasoning ?? null, u.cached ?? null, endReason, runId);
      if (keepSession && projectId != null && f.sessionUsage !== undefined) {
        writeSessionUsage.run(f.sessionUsage ? JSON.stringify(f.sessionUsage) : null, projectId);
      }
    });
  });
}

const seconds = (value) => (value == null || !Number.isFinite(Number(value)) ? undefined : Math.round(Number(value) / 100) / 10);
/**
 * A finished session's timing parts in seconds, for its replies (MCP sessionFacts): setup, tools, thinking, the
 * model's own time, tests and the wait in the queue. undefined when none is known (older or unfinished sessions).
 */
export function sessionTiming(run) {
  const timing = Object.fromEntries(Object.entries({
    setup_s: seconds(run?.setup_ms),
    tool_s: seconds(run?.tool_ms),
    thinking_s: seconds(run?.thinking_ms),
    model_s: seconds(run?.model_ms),
    test_s: seconds(run?.test_ms),
    queue_wait_s: seconds(run?.queue_wait_ms),
  }).filter(([, v]) => v !== undefined));
  return Object.keys(timing).length ? timing : undefined;
}

const stepTimes = db.prepare(`SELECT log_seq, kind, label, is_test, started_at, ended_at, duration_ms, status FROM run_steps
  WHERE run_id = ? ORDER BY id`);
/**
 * A run's steps for the owner's own pages (the chat and the session page): the log line each belongs to (log_seq),
 * its kind, label, start, end, duration and status. Not for Claude Code or scripts: labels are conversation text.
 * labels false: without the label (the chat shows the log line itself and needs only the times).
 */
export function runStepTimes(runId, { labels = true } = {}) {
  return stepTimes.all(runId).map(({ label, ...step }) => ({ ...step, ...(labels ? { label } : {}), is_test: Boolean(step.is_test) }));
}

/** The saved token counters of a project's agent session ({session, input, output, reasoning, cached}) or null. */
export function sessionUsageOf(project) {
  try {
    const saved = JSON.parse(project?.session_usage_json ?? 'null');
    return saved && typeof saved === 'object' && saved.session ? saved : null;
  } catch {
    return null;
  }
}

// ---------- After a restart ----------

const cutRuns = db.prepare(`
  SELECT id, status, started_at, ended_at, agent_started_at, agent_ended_at FROM runs
  WHERE status = 'running' OR (agent_started_at IS NOT NULL AND agent_ended_at IS NULL)
    OR id IN (SELECT run_id FROM run_steps WHERE ended_at IS NULL)
`);
const openSteps = db.prepare('SELECT id, started_at FROM run_steps WHERE run_id = ? AND ended_at IS NULL');
const lastLog = db.prepare('SELECT ts FROM run_logs WHERE run_id = ? ORDER BY seq DESC LIMIT 1');
const closeStep = db.prepare("UPDATE run_steps SET ended_at = ?, duration_ms = ?, status = 'interrupted' WHERE id = ? AND ended_at IS NULL");

let startupBeatValue;
/** The app's last heartbeat before this start (read at start-up), or the stored one. */
export function startupBeat() {
  return startupBeatValue !== undefined ? startupBeatValue : getSetting('heartbeat') || null;
}

/**
 * At start-up, before interrupted runs are resumed: closes every step that is still open as 'interrupted', at the
 * last sign of life of its run instead of the restart time. The last sign of life is the later of the app's last
 * heartbeat and the run's last log entry, but never after the run's recorded end. Runs that were still marked as
 * running get the same time as their agent end, and end_reason 'interrupted'.
 */
export function closeInterruptedSteps(lastBeat = startupBeat()) {
  safely(() => {
    const beat = ms(lastBeat);
    transaction(() => {
      for (const run of cutRuns.all()) {
        const started = ms(run.started_at);
        const signs = [beat, ms(lastLog.get(run.id)?.ts)].filter((v) => v != null);
        let life = signs.length ? Math.max(...signs) : null;
        const ended = run.status === 'running' ? null : ms(run.ended_at);
        if (ended != null) life = life == null ? ended : Math.min(life, ended);
        life ??= started ?? Date.now();
        for (const step of openSteps.all(run.id)) {
          const begun = ms(step.started_at) ?? life;
          const end = Math.max(begun, life);
          closeStep.run(iso(end), Math.round(end - begun), step.id);
        }
        const agentStart = ms(run.agent_started_at);
        if (agentStart != null && !run.agent_ended_at) {
          saveTiming(run.id, timing(run.id, { startedMs: started, windows: [[agentStart, Math.max(agentStart, life)]] }));
        }
        if (run.status === 'running') setReason.run('interrupted', run.id);
      }
    }, 'IMMEDIATE');
  });
}

// ---------- App up and down ----------

const insertAppEvent = db.prepare('INSERT INTO app_events (at, kind, detail) VALUES (?, ?, ?)');
// Longer than this between two heartbeats (60 s apart) means the app or the computer was not running.
const gapMs = () => Number(process.env.RUNNER_APP_GAP_MS) || 180_000;

export function recordAppEvent(kind, detail = null, at = now()) {
  safely(() => insertAppEvent.run(at, kind, detail == null ? null : JSON.stringify(detail)));
}

/** At start-up, with the heartbeat the app left before this start: app_start, plus app_gap when it is old. */
export function recordAppStart(lastBeat, nowMs = Date.now()) {
  startupBeatValue = lastBeat || null;
  const beat = ms(lastBeat);
  if (beat != null && nowMs - beat > gapMs()) recordAppEvent('app_gap', { from: iso(beat) }, iso(nowMs));
  recordAppEvent('app_start', beat != null ? { last_beat: iso(beat) } : null, iso(nowMs));
}

let previousBeat = null;
/** Each heartbeat: a long pause since the previous beat of this process (sleep, hibernate) is an app_gap. */
export function noteBeat(nowMs = Date.now()) {
  if (previousBeat != null && nowMs - previousBeat > gapMs()) recordAppEvent('app_gap', { from: iso(previousBeat) }, iso(nowMs));
  previousBeat = nowMs;
}

/** In shutdown(), before the database closes. */
export function recordAppStop() {
  recordAppEvent('app_stop');
}
