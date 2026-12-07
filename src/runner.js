// The run lifecycle shared by all agents: lock, checks, restore point, prompt, limits, progress check,
// change tracking and bookkeeping. The conversation itself is done by an agent adapter (src/agents/*).
// A run is started by the schedule, by "Run now", or by a message the owner types in the chat.
import fs from 'node:fs';
import { db, now, checkpoint, transaction } from './db.js';
import { attributionFields, attributionFromRow, attributionText, defaultAttribution, COMPUTER_ATTRIBUTION } from './attribution.js';
import { emit } from './events.js';
import { samePath } from './paths.js';
import { getSetting, setSetting } from './settings.js';
import { redact, redactOpenRouter } from './redact.js';
import { prepareGitHubRun, saveToGitHub } from './github.js';
import { finalMessage } from './replies.js';
import { getProject, setProjectFields, effectiveLimits, monthCost, budgetPaused, monthlyCapReached, currentMonthKey, AGENTS, isSubscription, projectRunBlock } from './projects.js';
import { ensureStandardEntries, getEntry, memoryStore, parsePlan } from './memory.js';
import { buildPrompt, buildChatPrompt, chatTurnPrompt, progressFollowUp, sessionStamp, SYSTEM_APPEND, CHAT_SYSTEM_APPEND } from './prompt.js';
import { createRestorePoint, fingerprintFolder, diffFingerprints } from './restorePoints.js';
// feat/activity-log: step records, run timing and why a run ended.
import { createSteps, finishRunActivity, closeInterruptedSteps, runEndReason, setEndReason, stopEndReason, sessionUsageOf } from './activity.js';
import { runClaudeConversation } from './agents/claude.js';
import { runKimiConversation, KIMI_RULES } from './agents/kimi.js';
import { runCodexConversation } from './agents/codex.js';
import { runAntigravityConversation } from './agents/antigravity.js';
import { runOpenRouterConversation } from './agents/openrouter.js';
import { OPENROUTER_NO_KEY } from './openrouterApi.js';
import { quietLimitMs, repeatLimit, loopWatcher, loopWarning, loopError, quietWarning, quietError, unlessAbandoned } from './stuck.js';
import { accountsFor, extraAccountHome, isResting, restAccount, selectAccount } from './accounts.js';

const HARD_STOP_MS = 20_000;
// A session that has still not ended this long after its agent was killed is let go of (unlessAbandoned).
const ABANDON_MS = 60_000;
const hardStopMs = () => Number(process.env.RUNNER_HARD_STOP_MS) || HARD_STOP_MS;
const abandonMs = () => Number(process.env.RUNNER_ABANDON_MS) || ABANDON_MS;
export const PLAN_DONE_NOTE = 'All plan steps are done, so the schedule was paused. Add new steps to the plan, then turn the schedule on again under Scheduled tasks.';
const ADAPTERS = { claude: runClaudeConversation, kimi: runKimiConversation, codex: runCodexConversation, antigravity: runAntigravityConversation, openrouter: runOpenRouterConversation };
export const MAX_MESSAGE_LENGTH = 20_000;

/** projectId -> run context */
const active = new Map();
const folderOperations = new Set();
let stopping = false;
const MAX_RESTARTS = 2;
const RESTART_PROMPT = 'The app restarted while you were working. Continue the task from where you stopped; check the files first.';
const RESTART_NOTE = 'The app restarted during this run and continued automatically.';
const INTERRUPTED = 'Interrupted by restart.';

export function projectFolderBusy(projectId) {
  return active.has(Number(projectId)) || folderOperations.has(Number(projectId));
}

/** Keeps publishing and undo from changing the checkout while a run is starting or working. */
export async function withIdleProject(projectId, operation) {
  projectId = Number(projectId);
  if (projectFolderBusy(projectId)) {
    throw Object.assign(new Error('The project folder is busy. Wait until the current operation finishes.'), { status: 409 });
  }
  folderOperations.add(projectId);
  try {
    return await operation();
  } finally {
    folderOperations.delete(projectId);
    sendNextQueued(projectId);
  }
}

class RunError extends Error {}

export function activeRunId(projectId) {
  return active.get(Number(projectId))?.runId ?? null;
}

export function activeRunCount() {
  return active.size;
}

/** The conversation the active run of a project belongs to (or null). */
export function activeConversationId(projectId) {
  return active.get(Number(projectId))?.conversationId ?? null;
}

// ---------- The queue: messages waiting for their turn ----------
// A message the owner sends while the agent is busy waits in the queue (in the database, so a restart does not lose
// it). The agent gets the messages one at a time and in order: each one when it finishes its current reply, in the
// same session; whatever still waits when the run is over starts the next run. A message that starts a new
// conversation waits until the current run is over. After Stop or a failed run, waiting messages are
// held: they stay in the queue, but are only sent when the owner says so.

export const HELD_STOPPED = 'Not sent, because you pressed Stop.';
export const HELD_FAILED = 'Not sent, because the session before it ended with a problem.';

const queueRows = db.prepare('SELECT * FROM chat_queue WHERE project_id = ? ORDER BY id');
const firstWaiting = db.prepare('SELECT * FROM chat_queue WHERE project_id = ? AND held_reason IS NULL ORDER BY id LIMIT 1');
const holdWaiting = db.prepare('UPDATE chat_queue SET held_reason = ? WHERE project_id = ? AND held_reason IS NULL');
const deleteQueued = db.prepare('DELETE FROM chat_queue WHERE id = ?');
const queueItem = (r) => ({
  id: r.id,
  text: r.text,
  at: r.created_at,
  new_conversation: Boolean(r.new_conversation),
  held_reason: r.held_reason ?? null,
  started_by_kind: r.started_by_kind ?? null,
  started_by: r.started_by ?? null,
  started_by_id: r.started_by_id ?? null,
  started_by_label: attributionText(r),
});
const queueChanged = (projectId, extra = {}) => emit('chat-queued', { projectId: Number(projectId), ...extra });

export function queuedMessages(projectId) {
  return queueRows.all(Number(projectId)).map(queueItem);
}

/**
 * Puts a message at the end of the queue. `newConversation`: it starts a new conversation. Messages for that new
 * chat written before it has started continue it, instead of starting yet another one. `attribution` stays with the message.
 */
export function queueMessage(projectId, text, { newConversation = false, attribution = COMPUTER_ATTRIBUTION } = {}) {
  projectId = Number(projectId);
  const startsNew =
    newConversation && !db.prepare('SELECT 1 FROM chat_queue WHERE project_id = ? AND new_conversation = 1 AND held_reason IS NULL').get(projectId);
  const by = attributionFields(attribution);
  const res = db
    .prepare('INSERT INTO chat_queue(project_id, text, created_at, new_conversation, started_by_kind, started_by, started_by_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(projectId, redactOpenRouter(text), now(), startsNew ? 1 : 0, by.started_by_kind, by.started_by, by.started_by_id);
  queueChanged(projectId);
  return queueItem(db.prepare('SELECT * FROM chat_queue WHERE id = ?').get(Number(res.lastInsertRowid)));
}

/** Holds the waiting messages (or the one with `id`). */
function holdQueued(projectId, reason, id = null) {
  const res = id
    ? db.prepare('UPDATE chat_queue SET held_reason = ? WHERE id = ? AND held_reason IS NULL').run(reason, id)
    : holdWaiting.run(reason, projectId);
  if (res.changes) queueChanged(projectId);
}

/** Starts a run with the first waiting message if the agent is free. Returns the run, or null. */
export function sendNextQueued(projectId) {
  projectId = Number(projectId);
  if (stopping || projectFolderBusy(projectId)) return null;
  const next = firstWaiting.get(projectId);
  if (!next) return null;
  let r;
  try {
    r = startRun(projectId, 'chat', {
      message: next.text,
      newConversation: Boolean(next.new_conversation),
      queueId: next.id,
      attribution: attributionFromRow(next),
    });
  } catch (err) {
    holdQueued(projectId, `Not sent: ${err.message}`, next.id);
    return null;
  }
  if (r.status === 'skipped') {
    holdQueued(projectId, `Not sent: ${r.reason.replace(/^skipped: /, '')}.`, next.id);
    return null;
  }
  queueChanged(projectId, { started: { id: next.id, runId: r.runId, conversationId: r.conversationId, newConversation: Boolean(next.new_conversation) } });
  return r;
}

/**
 * A message from the owner: it starts the agent when the agent is free and nothing else waits, otherwise it joins
 * the queue. Returns the started run ({ runId, conversationId, status }) or { queued: true, item }.
 */
export function sendMessage(projectId, text, { newConversation = false, attribution = COMPUTER_ATTRIBUTION } = {}) {
  requireRunningApp();
  projectId = Number(projectId);
  if (projectFolderBusy(projectId) || firstWaiting.get(projectId)) {
    const reason = projectRunBlock(getProject(projectId)?.agent);
    if (reason) throw new Error(reason);
    const item = queueMessage(projectId, text, { newConversation, attribution });
    sendNextQueued(projectId);
    return { queued: true, item };
  }
  return startRun(projectId, 'chat', { message: String(text), newConversation, attribution });
}

/** "Send" for held messages (one, or all of them): they wait for their turn again; the agent starts if it is free. */
export function releaseQueued(projectId, id = null) {
  projectId = Number(projectId);
  const res = id
    ? db.prepare('UPDATE chat_queue SET held_reason = NULL WHERE project_id = ? AND id = ? AND held_reason IS NOT NULL').run(projectId, Number(id))
    : db.prepare('UPDATE chat_queue SET held_reason = NULL WHERE project_id = ? AND held_reason IS NOT NULL').run(projectId);
  if (!res.changes) return false;
  queueChanged(projectId);
  sendNextQueued(projectId);
  return true;
}

export function removeQueued(projectId, id) {
  const res = db.prepare('DELETE FROM chat_queue WHERE project_id = ? AND id = ?').run(Number(projectId), Number(id));
  if (res.changes) queueChanged(projectId);
  return res.changes > 0;
}

export function clearQueue(projectId) {
  const res = db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(Number(projectId));
  if (res.changes) queueChanged(projectId);
}

// Where each queued message was handed to the agent: queue item id -> { runId, seq } of its entry in the run's log.
const delivery = db.prepare('SELECT run_id AS runId, seq FROM chat_queue_deliveries WHERE queue_id = ?');
const insertDelivery = db.prepare('INSERT INTO chat_queue_deliveries (queue_id, run_id, seq) VALUES (?, ?, ?)');

export function queueDelivery(id) {
  return delivery.get(Number(id)) ?? null;
}

// Called in the same transaction that writes the user log entry.
function noteDelivery(id, runId, seq) {
  insertDelivery.run(id, runId, seq);
  deleteQueued.run(id);
}

// ---------- Starting and stopping ----------

const insertRun = db.prepare(`INSERT INTO runs(project_id, trigger, started_at, status, ended_at, error, agent, model, started_by_kind, started_by, started_by_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const insertLog = db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)');
const recordSession = db.prepare('UPDATE runs SET session_id = ?, session_account_id = ? WHERE id = ?');
const runSession = db.prepare('SELECT session_id FROM runs WHERE id = ?');
const restartForTurn = db.prepare('SELECT id FROM runs WHERE restart_from = ? AND restart_seq = ?');
const lastUser = db.prepare("SELECT seq, content FROM run_logs WHERE run_id = ? AND type = 'user' ORDER BY seq DESC LIMIT 1");
const turnStarted = db.prepare(`
  SELECT 1 FROM run_logs WHERE run_id = ? AND seq > ?
  AND (type IN ('assistant', 'tool', 'tool_result', 'tool_error', 'memory')
    OR (type = 'result' AND content LIKE 'Finished%'))
  LIMIT 1
`);
const initialRequest = db.prepare("SELECT content FROM run_logs WHERE run_id = ? AND seq = ? AND type = 'user'");
const restartSource = db.prepare('SELECT restart_from, restart_seq FROM runs WHERE id = ?');
const recordRunAccounts = db.prepare('UPDATE runs SET account_label = ? WHERE id = ?');
const recordRunCost = db.prepare('UPDATE runs SET cost_usd = ? WHERE id = ?');
const addOpenRouterSpend = db.prepare(`INSERT INTO openrouter_spending(month, cost_usd) VALUES (?, ?)
  ON CONFLICT(month) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd`);
const handoffMessages = db.prepare(`
  SELECT l.type, SUBSTR(l.content, 1, 1000) AS content
  FROM runs r JOIN run_logs l ON l.run_id = r.id
  WHERE r.project_id = ? AND r.conversation_id = ?
    AND l.type IN ('user', 'assistant') AND (r.id <> ? OR l.seq <> ?)
  ORDER BY r.id DESC, l.seq DESC LIMIT 10
`);

export function restartedRun(runId, seq) {
  return restartForTurn.get(runId, seq)?.id;
}

/** Look up the owner message behind a continuation without adding another user bubble to the chat. */
export function restartRequest(run) {
  for (let source = run; source?.restart_from; source = restartSource.get(source.restart_from)) {
    const message = initialRequest.get(source.restart_from, source.restart_seq)?.content;
    if (message) return message;
  }
  return null;
}

function requireRunningApp() {
  if (stopping) throw Object.assign(new Error('The app is shutting down. Try again after it starts.'), { status: 503 });
}

function handoffContext(projectId, ctx, requestSeq) {
  const recent = handoffMessages.all(projectId, ctx.conversationId, ctx.runId, requestSeq).reverse()
    .map((entry) => `${entry.type === 'user' ? 'Owner' : 'Agent'}: ${entry.content}`).join('\n\n');
  return '\n\n# Continuing with a new agent session\n\nFiles may already be changed. Look before repeating any work. The most recent request is above.\n' +
    (recent ? `\nRecent messages for context:\n\n${recent}\n` : '');
}

function accountLimitMessage(agent, account, timezone) {
  const when = account.reset_known ? sessionStamp(timezone, new Date(account.rest_until)).slice(11) : null;
  return `${agent.label} account ${account.label} reached its usage limit. ${when ? `It resets at ${when}.` : 'Reset time unknown.'}`;
}

function recordSkipped(project, trigger, reason, by) {
  const ts = now();
  const res = insertRun.run(project.id, trigger, ts, 'skipped', ts, reason, project.agent, effectiveLimits(project).model, by.started_by_kind, by.started_by, by.started_by_id);
  const runId = Number(res.lastInsertRowid);
  setEndReason(runId, 'skipped'); // feat/activity-log
  emit('run-updated', { projectId: project.id, runId, status: 'skipped' });
  return { runId, status: 'skipped', reason };
}

function failureFields(project, error, sessionId) {
  const fields = { consecutive_failures: project.consecutive_failures + 1 };
  // After a failure, start the next session fresh in case the agent's session caused the problem.
  if (sessionId) fields.fresh_pending = 2;
  if (fields.consecutive_failures >= 3 && project.enabled) {
    fields.enabled = 0;
    fields.paused_reason = `The schedule was paused after 3 failed runs in a row. Last problem: ${redact(error ?? 'unknown').slice(0, 300)}`;
  }
  return fields;
}

/**
 * The dollar budget of a run: its own limit or, with no limit per run (0 in Settings), what is left of the monthly
 * cap, so that the cap holds in the middle of a long run too. Only for agents billed per use (Claude).
 */
export function sessionBudget(project, limits = effectiveLimits(project)) {
  if (project.agent !== 'claude' || limits.budgetUsd != null) return { budgetUsd: limits.budgetUsd, fromCap: false };
  const left = getSetting('monthly_cap_usd') - monthCost();
  return { budgetUsd: Math.max(0.01, Math.round(left * 100) / 100), fromCap: true };
}

/** A chat keeps its session this many times longer than scheduled runs do (see freshSessionReason). */
const CHAT_SESSION_FACTOR = 3;

/**
 * Why the next run should start a fresh session instead of continuing the previous one (or null). A message from
 * the owner (`chat`) keeps its conversation going longer: a fresh start in the middle of a chat would make the agent
 * forget what was just said. The run limit still applies to chats, only higher, so a session cannot grow forever.
 */
function deletedConversation(conversationId) {
  return Boolean(conversationId && db.prepare('SELECT 1 FROM conversation_meta WHERE conversation_id = ? AND deleted_at IS NOT NULL').get(conversationId));
}

export function freshSessionReason(project, limits = effectiveLimits(project), { chat = false } = {}) {
  if (!project.session_id) return 'no previous session';
  if (deletedConversation(project.conversation_id)) return 'the previous chat was deleted';
  if (project.fresh_pending) return project.fresh_after_failure ? 'the previous session ended with a problem' : 'a fresh session was requested';
  // The previous session knows the old location; continuing it could make the agent work in the old folder.
  if (project.session_folder && !samePath(project.session_folder, project.folder)) return 'the project folder has moved';
  const maxRuns = chat ? project.fresh_every * CHAT_SESSION_FACTOR : project.fresh_every;
  if (project.runs_on_session >= maxRuns) return `${project.runs_on_session} runs on the previous session`;
  // These agents bind the model to the session. Subscription agents also bind the thinking level.
  if (isSubscription(project.agent) || project.agent === 'openrouter') {
    const last = db
      .prepare('SELECT model, effort FROM runs WHERE project_id = ? AND session_id = ? AND model IS NOT NULL ORDER BY id DESC LIMIT 1')
      .get(project.id, project.session_id);
    if (last && project.model && last.model !== project.model) return 'the model was changed';
    if (last && limits.effort && last.effort && last.effort !== limits.effort) return 'the thinking effort was changed';
  }
  return null;
}

/**
 * The conversation a new run belongs to: the current one when the agent session continues, a new one (named
 * after this run) when it starts fresh or the current one was deleted. A fresh start whose previous attempt never got
 * a session (for example because Kimi was logged out) stays in that conversation, so retries do not leave empty ones.
 */
function pickConversation(project, runId, freshReason, forceNew, chat) {
  const current = project.conversation_id;
  if (!current || forceNew || deletedConversation(current)) return runId;
  if (!freshReason || (project.github_repo && chat && (!project.fresh_pending || project.fresh_after_failure))) return current;
  const started = db.prepare('SELECT 1 FROM runs WHERE conversation_id = ? AND session_id IS NOT NULL LIMIT 1').get(current);
  return started ? runId : current;
}

/**
 * Starts a run unless one is already active for the project. Returns immediately.
 * `message` (chat): the owner's message for the agent. `newConversation`: start a new conversation with it.
 * `queueId`: the queue item the message comes from. `attribution`: who originally asked for it (kept by queued messages).
 */
export function startRun(projectId, trigger = 'manual', { message = null, newConversation = false, queueId = null, attribution, restart = null } = {}) {
  requireRunningApp();
  projectId = Number(projectId);
  let project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const reason = projectRunBlock(project.agent);
  if (reason) throw new Error(reason);
  const by = attributionFields(attribution === undefined ? defaultAttribution(trigger) : attribution);

  if (active.has(projectId)) return recordSkipped(project, trigger, 'skipped: previous run still active', by);
  if (folderOperations.has(projectId)) return recordSkipped(project, trigger, 'skipped: project folder is busy', by);
  if (monthlyCapReached(project.agent)) {
    const reason = project.agent === 'openrouter'
      ? 'OpenRouter reached its monthly budget cap'
      : 'skipped: monthly budget cap reached';
    return recordSkipped(project, trigger, reason, by);
  }

  message = message ? redactOpenRouter(String(message)) : null;
  const { runId, conversationId, freshReason, initialLog } = transaction(() => {
    if (newConversation && (!project.fresh_pending || project.fresh_after_failure)) {
      setProjectFields(projectId, { fresh_pending: 1 });
      project = getProject(projectId);
    }
    const freshReason = restart
      ? (restart.sessionId ? null : 'no saved agent session for the interrupted run')
      : freshSessionReason(project, undefined, { chat: Boolean(message) });
    const res = insertRun.run(projectId, trigger, now(), 'running', null, null, project.agent, effectiveLimits(project).model, by.started_by_kind, by.started_by, by.started_by_id);
    const runId = Number(res.lastInsertRowid);
    const conversationId = restart?.conversationId ?? pickConversation(project, runId, freshReason, newConversation, Boolean(message));
    db.prepare(`UPDATE runs SET conversation_id = ?, user_message = ?, restart_from = ?, restart_seq = ?, restart_count = ?
      WHERE id = ?`).run(conversationId, restart ? null : message, restart?.runId ?? null, restart?.seq ?? null, restart?.count ?? 0, runId);
    if (project.conversation_id !== conversationId) setProjectFields(projectId, { conversation_id: conversationId });
    if (!freshReason) {
      recordSession.run(restart ? restart.sessionId : project.session_id, restart ? restart.accountId : project.session_account_id, runId);
    }
    let initialLog = null;
    if (restart || message) {
      initialLog = { runId, projectId, seq: 1, ts: now(), type: restart ? 'system' : 'user', content: restart ? RESTART_NOTE : redact(message) };
      insertLog.run(runId, initialLog.seq, initialLog.ts, initialLog.type, initialLog.content);
      if (queueId != null) noteDelivery(queueId, runId, initialLog.seq);
    }
    return { runId, conversationId, freshReason, initialLog };
  });

  const ctx = {
    runId,
    conversationId,
    freshReason,
    message,
    restart,
    abort: new AbortController(),
    stopReason: null,
    conversation: null,
    hardStopTimer: null,
    abandonTimer: null,
    abandon: null,
    lastActivity: Date.now(),
    /** The agent shows a sign of work, so the check for a stuck agent starts counting again. */
    touch() {
      this.lastActivity = Date.now();
    },
    requestStop(reason) {
      if (this.stopReason) return;
      this.stopReason = reason;
      this.conversation?.interrupt();
      this.hardStopTimer = setTimeout(() => {
        this.abort.abort();
        this.abandonTimer = setTimeout(() => this.abandon?.(), abandonMs());
      }, hardStopMs());
    },
  };
  active.set(projectId, ctx);
  emit('run-updated', { projectId, runId, conversationId, status: 'running' });
  if (initialLog) emit('log', { ...initialLog, conversationId });
  console.log(`Run #${runId} started for project "${project.name}" (${AGENTS[project.agent].label}, ${trigger}).`);

  executeRun(project, runId, ctx, initialLog).catch((err) => console.error(`Run ${runId} crashed:`, redact(err.stack ?? err.message)));
  return { runId, conversationId, status: 'running' };
}

export function stopRun(projectId) {
  const ctx = active.get(Number(projectId));
  if (!ctx) return false;
  ctx.requestStop('stopped');
  return true;
}

/** Record the interruption before signalling the agent, so even a forced exit can recover the run. */
export async function stopAllRuns(timeoutMs = 20_000) {
  stopping = true;
  const mark = db.prepare("UPDATE runs SET status = 'interrupted', ended_at = ?, error = ? WHERE id = ?");
  transaction(() => {
    for (const ctx of active.values()) {
      if (!ctx.stopReason) mark.run(now(), INTERRUPTED, ctx.runId);
    }
  });
  for (const ctx of active.values()) ctx.requestStop('shutdown');
  const deadline = Date.now() + timeoutMs;
  while (active.size && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(100, Math.max(0, deadline - Date.now()))));
  }
  for (const [projectId, ctx] of active) {
    ctx.abort.abort();
    setEndReason(ctx.runId, stopEndReason(ctx.stopReason) ?? 'interrupted'); // feat/activity-log: let go of at shutdown
    if (ctx.stopReason === 'stopped') {
      transaction(() => {
        db.prepare("UPDATE runs SET status = 'stopped', ended_at = ?, error = 'Stopped by the owner.' WHERE id = ?").run(now(), ctx.runId);
        holdWaiting.run(HELD_STOPPED, projectId);
      });
    } else if (ctx.stopReason !== 'shutdown') {
      db.prepare("UPDATE runs SET status = 'limit_reached', ended_at = ?, error = 'The agent was stopping when the app restarted.' WHERE id = ?").run(now(), ctx.runId);
    }
  }
}

// ---------- One run ----------

async function executeRun(project, runId, ctx, initialLog) {
  const projectId = project.id;
  const agent = AGENTS[project.agent];
  const limits = effectiveLimits(project);
  const budget = sessionBudget(project, limits);
  const subscription = isSubscription(project.agent);
  const chat = Boolean(ctx.message);
  const startedMs = Date.now();
  let seq = initialLog?.seq ?? 0;
  // A stuck agent stops by itself (src/stuck.js): no sign of work for a long time, or the same steps over and over.
  const quietMs = quietLimitMs();
  const repeats = repeatLimit();
  const loops = loopWatcher(repeats);
  let loopFound = null;
  const publishLog = (entry) => {
    emit('log', { ...entry, conversationId: ctx.conversationId });
    ctx.touch();
    const found = loops.see(entry.type, entry.content);
    if (found && !ctx.stopReason) {
      loopFound = found;
      ctx.requestStop('looping');
      log('warning', loopWarning(found, repeats));
    }
  };
  const log = (type, content, queueId = null) => {
    const entry = { runId, projectId, seq: ++seq, ts: now(), type, content: redact(content) };
    const write = () => {
      insertLog.run(runId, entry.seq, entry.ts, entry.type, entry.content);
      if (queueId != null) noteDelivery(queueId, runId, entry.seq);
    };
    if (queueId != null) transaction(write);
    else write();
    publishLog(entry);
    return entry;
  };
  // feat/activity-log: the step records of this run, and what the agent returned (for its timing and end reason).
  const steps = createSteps({ runId, projectId, ctx });
  let agentOutcome = null;
  let inFlight = { message: ctx.message, seq: chat && !ctx.restart ? initialLog.seq : 0, limited: true };

  let status = 'failed';
  let error = null;
  let summary = null;
  let turns = 0;
  let replied = false;
  let cost = null;
  let lastTotalCost = null;
  let sessionId = null;
  let sessionAccount = null;
  let sessionWorked = false;
  let sessionMode = null;
  let model = limits.model;
  let before = null;
  let progressBefore = '';
  let quotaMessage = null;
  let githubRun = null;
  let githubError = null;
  const memoryWritten = new Set();

  // No time limit (0 in Settings): no timer.
  const timer = limits.maxMinutes ? setTimeout(() => ctx.requestStop('timeout'), limits.maxMinutes * 60_000) : null;
  const watchdog = quietMs
    ? setInterval(() => {
        if (ctx.stopReason || Date.now() - ctx.lastActivity < quietMs) return;
        ctx.requestStop('stuck');
        log('warning', quietWarning(quietMs));
      }, Math.min(15_000, Math.max(200, Math.floor(quietMs / 5))))
    : null;
  const progressContent = () => getEntry(projectId, '/memories/progress.md')?.content ?? '';
  const progressWritten = () => {
    const after = progressContent();
    return memoryWritten.has('/memories/progress.md') && after !== progressBefore && after.length > progressBefore.length;
  };
  const changesSoFar = () => {
    try {
      return before ? diffFingerprints(before, fingerprintFolder(project.folder)) : null;
    } catch {
      return null;
    }
  };
  const filesChanged = () => {
    const c = changesSoFar();
    return Boolean(c && c.added.length + c.changed.length + c.removed.length);
  };

  try {
    if (project.agent === 'claude' && !getSetting('api_key')) throw new RunError('No Claude API key is set. Open Settings and enter your API key.');
    if (project.agent === 'openrouter' && !getSetting('openrouter_key')) throw new RunError(OPENROUTER_NO_KEY);
    let stat = null;
    try {
      stat = fs.statSync(project.folder);
    } catch {
      /* missing */
    }
    if (!stat?.isDirectory()) throw new RunError(`The project folder does not exist any more: ${project.folder}. Check the folder in the Setup tab.`);

    const attempted = new Set();
    const pickAccount = (preferredId = null) => unlessAbandoned(selectAccount(project.agent, { attempted, preferredId, stopped: () => ctx.stopReason }), ctx);
    let account = subscription ? await pickAccount(ctx.restart?.accountId) : null;
    if (ctx.stopReason) throw new RunError('Stopped before the agent started.');
    if (subscription && !account) {
      const resting = accountsFor(project.agent).find((candidate) => isResting(candidate));
      if (!resting) throw new RunError(`No ${agent.label} account is signed in. Open Settings to check your sign-in.`);
      quotaMessage = `${accountLimitMessage(agent, resting, project.timezone)} All signed-in ${agent.label} accounts are resting.`;
      status = 'limit_reached';
      error = quotaMessage;
      return;
    }

    ensureStandardEntries(projectId);
    progressBefore = progressContent();

    if (project.github_repo) {
      try {
        githubRun = await prepareGitHubRun(project, ctx.conversationId, runId, log);
      } catch (err) {
        githubError = redact(err.message);
        log('warning', 'Not saved to GitHub: ' + githubError);
        throw new RunError('The GitHub chat branch could not be prepared. ' + githubError);
      }
    }
    if (ctx.stopReason) throw new RunError('Stopped before the agent started.');

    log('system', 'Saving a restore point of the project folder…');
    const restoreRef = await createRestorePoint(project, runId, getSetting('backup_size_limit_mb'));
    if (restoreRef.type === 'git') log('system', `Restore point saved: git commit ${restoreRef.commit.slice(0, 10)}`);
    else if (restoreRef.type === 'zip') log('system', `Restore point saved (${restoreRef.files} files).`);
    if (restoreRef.warning) log('warning', restoreRef.warning);
    db.prepare('UPDATE runs SET restore_ref = ? WHERE id = ?').run(JSON.stringify(restoreRef), runId);
    if (ctx.stopReason) throw new RunError('Stopped before the agent started.');

    before = fingerprintFolder(project.folder);

    const fresh = getProject(projectId);
    const freshReason = ctx.freshReason;
    const previousSession = freshReason ? null : (ctx.restart ? ctx.restart.sessionId : fresh.session_id);
    const previousAccount = ctx.restart ? ctx.restart.accountId : fresh.session_account_id;
    let accountChanged = Boolean(previousSession && account &&
      (previousAccount == null ? !account.is_main : previousAccount !== account.id));
    let resumeId = accountChanged ? null : previousSession;
    const baseline = resumeId && resumeId === fresh.session_id ? fresh.session_cost_total || 0 : 0;

    // Claude gets the standing rules through its system prompt and ChatGPT as developer instructions; Kimi has no such
    // channel, so they lead the first prompt of a session (and every scheduled prompt, as before).
    const systemAppend = chat ? CHAT_SYSTEM_APPEND : SYSTEM_APPEND;
    const kimiRules = `${systemAppend.trim()}\n${KIMI_RULES}\n\n`;
    let followUpSent = false;
    // Between turns: first hand over messages the owner typed meanwhile, then make sure progress was recorded.
    const onTurnEnd = () => {
      if (ctx.stopReason) return null;
      const queued = firstWaiting.get(projectId);
      if (queued && !queued.new_conversation) {
        const entry = log('user', queued.text, queued.id);
        queueChanged(projectId);
        inFlight = { message: queued.text, seq: entry.seq, limited: true };
        return { text: chatTurnPrompt(getProject(projectId) ?? project, queued.text), limited: true };
      }
      if (followUpSent || progressWritten()) return null;
      if (chat && !filesChanged()) return null; // a question that changed nothing needs no progress note
      followUpSent = true;
      log('warning', 'The agent finished without writing a progress entry. Asking it to write one now.');
      inFlight = { message: progressFollowUp(sessionStamp(project.timezone)), seq: 0, limited: false };
      return { text: inFlight.message, limited: false };
    };

    const usedLabels = [];
    let initialTurnSteps = 0;
    let r;
    do {
      sessionMode = resumeId ? 'resumed' : accountChanged ? 'fresh (account changed)' : 'fresh';
      log('system', resumeId
        ? `Continuing the previous ${agent.label} session (run ${fresh.runs_on_session + 1} on this session).`
        : `Starting a fresh ${agent.label} session (${accountChanged ? `account ${account.label}` : freshReason}). The agent relies on its memory.`);
      if (account) {
        attempted.add(account.id);
        usedLabels.push(account.label);
        recordRunAccounts.run(usedLabels.join(' → '), runId);
      }
      ctx.rememberSession = (id) => recordSession.run(id, account?.id ?? null, runId);
      ctx.rememberSession(resumeId);

      const restartTurn = () => ctx.restart && inFlight.seq === 0 && inFlight.limited;
      let restartPrompt = RESTART_PROMPT;
      if (ctx.restart?.repeatRequest) {
        restartPrompt += ctx.message ? `\n\nOriginal request:\n${ctx.message}` : `\n\nProject's standing task:\n${fresh.task_prompt}`;
      }
      const githubNote = githubRun ? githubRun.prompt + '\n\n' : '';
      const buildFreshPrompt = (current) => {
        const restarting = restartTurn();
        const handoff = accountChanged || restarting ? handoffContext(projectId, ctx, inFlight.seq) : '';
        const request = restarting && inFlight.message ? `${RESTART_PROMPT}\n\nOriginal request:\n${inFlight.message}` : inFlight.message;
        const task = request ? buildChatPrompt(current, request) : buildPrompt(current);
        return githubNote + (project.agent === 'kimi' ? kimiRules : '') +
          (restarting && !request ? RESTART_PROMPT + '\n\n' : '') + task + handoff;
      };
      const freshPrompt = buildFreshPrompt(fresh);
      const prompt = resumeId && restartTurn() ? restartPrompt
        : resumeId && chat ? githubNote + chatTurnPrompt(fresh, ctx.message) : freshPrompt;
      log('prompt', prompt);
      steps.agentStart(); // feat/activity-log
      r = await unlessAbandoned(ADAPTERS[project.agent]({
        ctx, projectId, folder: project.folder, limits: { ...limits, budgetUsd: budget.budgetUsd }, prompt, freshPrompt,
        freshPromptForTurn: () => buildFreshPrompt(getProject(projectId) ?? fresh),
        resumeId, runId, log, memoryWritten, onTurnEnd: steps.countTurns(onTurnEnd), systemAppend, home: account ? extraAccountHome(account) : undefined,
        steps, usageBaseline: sessionUsageOf(fresh), // feat/activity-log
        initialTurnSteps, initialTurnLimited: inFlight.limited,
        onCost: (total, added) => {
          const wasPaused = budgetPaused('openrouter');
          transaction(() => {
            recordRunCost.run(total, runId);
            addOpenRouterSpend.run(currentMonthKey(), added);
          });
          if (!wasPaused && budgetPaused('openrouter')) emit('budget-paused', { agent: 'openrouter' });
        },
      }), ctx).catch((err) => {
        steps.agentEnd(); // feat/activity-log: an adapter that threw ends its agent time now, not in the finally block
        throw err;
      });
      steps.agentEnd(r); // feat/activity-log: steps still open end now
      if (!r) {
        log('warning', 'The agent had still not ended a minute after it was stopped, so the app let go of it.');
        r = { sessionId: null, resumed: Boolean(resumeId), outcomes: ['cancelled'], turns: 0 };
      }

      sessionAccount = account;
      turns += r.turns;
      if (!account || !r.usageLimit || ctx.stopReason) break;
      const resting = restAccount(account, r.usageLimit.resetAt);
      quotaMessage = accountLimitMessage(agent, resting, project.timezone);
      if (!getSetting('switch_accounts_on_limit')) break;

      const next = await pickAccount();
      if (ctx.stopReason || !getSetting('switch_accounts_on_limit')) break;
      if (!next) {
        quotaMessage += ` All signed-in ${agent.label} accounts are resting.`;
        break;
      }
      log('warning', `${quotaMessage} Continuing with ${next.label}.`);
      quotaMessage = null;
      account = next;
      accountChanged = true;
      resumeId = null;
      initialTurnSteps = r.interruptedSteps ?? 0;
    } while (!ctx.stopReason);

    sessionId = r.sessionId;
    replied = r.outcomes.includes('success');
    sessionWorked = r.turns > 0 || replied;
    model = r.model ?? model;
    if (resumeId && !r.resumed && !r.usageLimit) {
      sessionMode = 'fresh (resume failed)';
      // Regular runs start a new conversation when the old session could not be continued.
      if (!project.github_repo && !ctx.restart && !ctx.stopReason) {
        ctx.conversationId = runId;
        db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(runId, runId);
        setProjectFields(projectId, { conversation_id: runId });
        emit('run-updated', { projectId, runId, conversationId: runId, status: 'running' });
      }
    }

    if (project.agent === 'openrouter') {
      cost = r.costTotal ?? null;
    } else if (agent.billing === 'api') {
      lastTotalCost = r.costTotal;
      const base = sessionMode === 'resumed' ? baseline : 0;
      if (lastTotalCost != null) cost = lastTotalCost >= base - 1e-9 ? lastTotalCost - base : lastTotalCost;
      else if (turns > 0) log('warning', 'The cost of this run could not be read because it ended abruptly.');
    }

    const main = project.agent === 'openrouter' ? r.outcomes.at(-1) : r.outcomes[0];
    agentOutcome = main; // feat/activity-log
    if (ctx.stopReason) {
      // status set in finally
    } else if (quotaMessage) {
      status = 'limit_reached';
      error = quotaMessage;
    } else if (r.fatal) {
      throw new RunError(r.error);
    } else if (main === 'success') {
      summary = r.summary;
      if (progressWritten() || chat) {
        status = 'success';
      } else {
        status = 'failed';
        error = 'The session ended without writing a progress entry, even after being asked.';
      }
    } else if (main === 'max_turns' || main === 'max_budget') {
      status = 'limit_reached';
      if (main === 'max_turns') error = limits.maxTurns ? `Step limit reached (${limits.maxTurns} steps).` : 'The agent stopped at its own step limit.';
      else if (r.monthlyLimit) error = 'OpenRouter reached its monthly budget cap. Raise it under Settings → OpenRouter or wait until next month.';
      else error = budget.fromCap ? `This month's cap for Claude ($${getSetting('monthly_cap_usd')}) was reached during the run.` : `Budget limit for one run reached ($${limits.budgetUsd}).`;
    } else {
      status = 'failed';
      error = r.error || 'The agent stopped unexpectedly.';
    }
  } catch (err) {
    status = 'failed';
    error = err instanceof RunError ? err.message : `Unexpected error: ${err.message}`;
    if (!(err instanceof RunError)) console.error(redact(err.stack ?? err.message));
  } finally {
    clearTimeout(timer);
    clearInterval(watchdog);
    if (ctx.stopReason === 'stopped') {
      status = 'stopped';
      error = 'Stopped by the owner.';
    } else if (ctx.stopReason === 'timeout') {
      status = 'limit_reached';
      error = `Time limit reached (${limits.maxMinutes} minutes).`;
    } else if (ctx.stopReason === 'stuck') {
      status = 'limit_reached';
      error = quietError(quietMs);
    } else if (ctx.stopReason === 'looping') {
      status = 'limit_reached';
      error = loopError(loopFound, repeats);
    }

    const changedFiles = changesSoFar();
    const anyChange = Boolean(changedFiles && changedFiles.added.length + changedFiles.changed.length + changedFiles.removed.length);

    let agentNote = null;
    try {
      // Scheduled sessions must leave a note; chat sessions only when they changed files.
      const needsNote = ctx.stopReason !== 'shutdown' && (chat ? anyChange : status !== 'success');
      if (needsNote && turns > 0 && !progressWritten()) {
        const what = status === 'success' ? 'Chat session changed files' : `Session ended early (run #${runId}, ${status.replace('_', ' ')})`;
        agentNote = `## ${sessionStamp(project.timezone)} — ${what}\n` +
          `- Done: not recorded by the agent. See run #${runId} in the app for the full conversation.\n` +
          (status === 'success' ? `- Files changed: ${[...changedFiles.added, ...changedFiles.changed, ...changedFiles.removed].slice(0, 12).join(', ')}\n` : `- Problem: ${(error ?? 'unknown').split('\n')[0]}\n`) +
          `- Next step: check the project folder against the plan, then continue the step that was in progress.\n`;
        const current = progressContent();
        memoryStore(projectId, { changedBy: 'app', onWrite: (p) => memoryWritten.add(p) }).save('/memories/progress.md', `${current.replace(/\s*$/, '')}\n\n${agentNote}`);
      }
    } catch (err) {
      console.error('Could not write the automatic progress note:', err.message);
    }

    let github = null;
    if (project.github_repo && ctx.stopReason !== 'shutdown') {
      if (githubRun) {
        const logs = db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(runId);
        const turn = logs.slice(logs.findLastIndex((line) => line.type === 'user') + 1);
        github = await saveToGitHub(project, ctx.conversationId, githubRun.branch, {
          id: runId, user_message: ctx.message, agent: project.agent, model, summary: finalMessage(turn).text || summary,
        });
        if (githubRun.warning && !github.error && !github.pushed) github.error = githubRun.warning;
      } else {
        github = githubError ? { pushed: false, error: githubError } : {};
      }
    }

    // Shutdown can also arrive while saving a finished agent's work to GitHub.
    if (ctx.stopReason === 'shutdown') {
      status = 'interrupted';
      error = INTERRUPTED;
      sessionId = runSession.get(runId).session_id ?? sessionId;
    }
    clearTimeout(ctx.hardStopTimer);
    clearTimeout(ctx.abandonTimer);
    if (error && status !== 'interrupted') log(status === 'stopped' ? 'warning' : 'error', error);

    let planFinished = false;
    if (status === 'success') {
      const steps = parsePlan(getEntry(projectId, '/memories/plan.md')?.content);
      planFinished = steps.length > 0 && steps.every((s) => s.status === 'done');
      if (planFinished && getProject(projectId)?.enabled) {
        log('system', 'Every step of the plan is done, so the schedule was paused. Add new steps to the plan (or just ask in the chat) and turn the schedule on again under Scheduled tasks when you want more scheduled work.');
      }
    }

    db.prepare(
      `UPDATE runs SET ended_at = ?, status = ?, session_id = ?, session_mode = ?, turns = ?, cost_usd = ?, duration_ms = ?,
       summary = ?, changed_files = ?, memory_written = ?, error = ?, agent_note = ?, agent = ?, model = ?, effort = ?, github = ? WHERE id = ?`
    ).run(
      now(), status, sessionId, sessionMode, turns, cost == null || project.agent === 'openrouter' ? cost : Math.round(cost * 10000) / 10000, Date.now() - startedMs,
      summary ? redact(summary) : null, changedFiles ? JSON.stringify(changedFiles) : null,
      JSON.stringify([...memoryWritten].sort()), error ? redact(error) : null, agentNote, project.agent, model ?? null, limits.effort ?? null,
      github ? JSON.stringify(github) : null, runId
    );
    // feat/activity-log: timing parts, tokens and why the run ended, in the activity log's own update.
    finishRunActivity(runId, {
      steps, startedMs, projectId, agent: project.agent, keepSession: Boolean(sessionId && sessionWorked),
      endReason: runEndReason({ status, stopReason: ctx.stopReason, quotaMessage, outcome: agentOutcome, error }),
    });

    const latest = getProject(projectId);
    if (latest) {
      const fields = {};
      // A session that did work or replied is continued next time. (Kimi counts only tool calls as steps, so a plain
      // answer has none; its session must still be kept, or the next message would forget the conversation.)
      if (sessionId && sessionWorked) {
        fields.session_id = sessionId;
        if (sessionAccount) fields.session_account_id = sessionAccount.id;
        fields.session_folder = project.folder;
        fields.runs_on_session = sessionMode?.startsWith('fresh') ? 1 : latest.runs_on_session + 1;
        fields.fresh_pending = 0;
        if (lastTotalCost != null) fields.session_cost_total = lastTotalCost;
      }
      if (status === 'failed') {
        Object.assign(fields, failureFields(latest, error, sessionId));
      } else if (status === 'success') {
        fields.consecutive_failures = 0;
        if (planFinished && latest.enabled) {
          fields.enabled = 0;
          fields.paused_reason = PLAN_DONE_NOTE;
        }
      }
      setProjectFields(projectId, fields);
    }

    active.delete(projectId);
    if (!active.size) checkpoint();
    console.log(redact(`Run #${runId} finished: ${status}${error ? ` (${error.split('\n')[0]})` : ''}, ${turns} steps${cost != null ? `, $${cost.toFixed(4)}` : ''}.`));

    const cap = getSetting('monthly_cap_usd');
    if (project.agent === 'claude' && cap > 0 && monthCost() >= cap && !budgetPaused()) {
      setSetting('budget_paused_month', currentMonthKey());
      emit('budget-paused', { cap });
    }
    emit('run-updated', { projectId, runId, conversationId: ctx.conversationId, status });
    emit('projects-changed', {});

    // Messages still waiting start the next run. Shutdown leaves them waiting for startup.
    if (status !== 'interrupted' && firstWaiting.get(projectId)) {
      if (ctx.stopReason === 'stopped') holdQueued(projectId, HELD_STOPPED);
      else if (quotaMessage) holdQueued(projectId, 'Not sent because the previous session reached the account’s usage limit.');
      else if (status === 'failed') holdQueued(projectId, HELD_FAILED);
      else if (!stopping) {
        setTimeout(() => {
          try {
            sendNextQueued(projectId);
          } catch (err) {
            console.error(`The next queued message for project ${projectId} could not be sent:`, err.message);
          }
        }, 300);
      }
    }
  }
}

/** Resume the last turn of every interrupted run that has no replacement yet. */
export function recoverInterruptedRuns() {
  if (stopping) return;
  // feat/activity-log: steps cut off by the restart end at their run's last sign of life, not now.
  closeInterruptedSteps();
  // A crash or forced process exit can leave a run marked as running.
  db.prepare("UPDATE runs SET status = 'interrupted', ended_at = ?, error = ? WHERE status = 'running'").run(now(), INTERRUPTED);
  const interrupted = db.prepare(`
    SELECT r.* FROM runs r WHERE r.status = 'interrupted'
    AND NOT EXISTS (SELECT 1 FROM runs next WHERE next.restart_from = r.id)
    ORDER BY r.id
  `).all();
  for (const run of interrupted) {
    const last = lastUser.get(run.id);
    const seq = last?.seq ?? 0;
    // A queued user message logged in a resumed run starts its own restart allowance.
    const count = (last ? 0 : run.restart_count) + 1;
    const project = getProject(run.project_id);
    let error = count > MAX_RESTARTS ? 'The app restarted again after two automatic resumes of this request.' : null;
    if (!error && monthlyCapReached(project.agent)) error = 'The interrupted run could not resume because the monthly budget cap was reached.';
    if (!error) {
      const message = last?.content ?? run.user_message ?? restartRequest(run);
      try {
        const started = startRun(run.project_id, run.trigger, {
          message,
          attribution: attributionFromRow(run),
          restart: {
            runId: run.id, conversationId: run.conversation_id ?? run.id, seq, count,
            // The app may have persisted the user turn just before the CLI received it.
            repeatRequest: !turnStarted.get(run.id, seq),
            sessionId: run.agent === project.agent ? run.session_id : null,
            accountId: run.agent === project.agent ? run.session_account_id : null,
          },
        });
        if (started.status === 'running') continue;
        error = started.reason;
      } catch (err) {
        error = redact(err.message);
      }
    }
    const held = transaction(() => {
      db.prepare("UPDATE runs SET status = 'failed', error = ? WHERE id = ?").run(error, run.id);
      setProjectFields(project.id, failureFields(project, error, run.session_id));
      return holdWaiting.run(HELD_FAILED, run.project_id).changes;
    });
    if (held) queueChanged(run.project_id);
  }
  for (const { project_id } of db.prepare('SELECT DISTINCT project_id FROM chat_queue WHERE held_reason IS NULL ORDER BY project_id').all()) {
    sendNextQueued(project_id);
  }
}
