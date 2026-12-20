// The run lifecycle shared by all agents: lock, checks, restore point, prompt, limits, progress check,
// change tracking and bookkeeping. The conversation itself is done by an agent adapter (src/agents/*).
// A run is started by the schedule, by "Run now", or by a message the owner types in the chat.
import { listModels, newestSonnet, claudeDefaultModel } from './anthropicApi.js';
import fs from 'node:fs';
import { db, now, checkpoint, transaction } from './db.js';
import { attributionFields, attributionFromRow, attributionText, defaultAttribution, COMPUTER_ATTRIBUTION } from './attribution.js';
import { emit } from './events.js';
import { samePath } from './paths.js';
import { getSetting, setSetting, pausedSince, resumeNewWork } from './settings.js';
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
import { openAiStatus } from './agents/codexInfo.js';
import { codexModelChoice, runCodexConversation } from './agents/codex.js';
import { runAntigravityConversation } from './agents/antigravity.js';
import { runOpenRouterConversation } from './agents/openrouter.js';
import { runOpenAiConversation } from './agents/openai.js';
import { OPENROUTER_NO_KEY } from './openrouterApi.js';
import { OPENAI_NO_KEY } from './openaiApi.js';
import { quietLimitMs, repeatLimit, loopWatcher, loopWarning, loopError, quietWarning, quietError, unlessAbandoned } from './stuck.js';
import { accountsFor, sessionAccountStatus, endRestBackOff, extraAccountHome, isResting, restAccount, selectAccount } from './accounts.js';
import { recordCodexReading } from './credits.js';
// feat/agent-stand-in: another agent takes a project's new work while its own is out of usage or credit.
import { plannedAgent, swapNote, agentAvailability, agentHold, setCreditHold, clearCreditHold, untilText, localWhen, outageText, HELD_WAITING_PREFIX, rewordWaiting } from './availability.js';
import { swapProjectAgent, swapProjectHome } from './projects.js';
import { recordAgentEvent } from './agentEvents.js';

const HARD_STOP_MS = 20_000;
// A session that has still not ended this long after its agent was killed is let go of (unlessAbandoned).
const ABANDON_MS = 60_000;
const hardStopMs = () => Number(process.env.RUNNER_HARD_STOP_MS) || HARD_STOP_MS;
const abandonMs = () => Number(process.env.RUNNER_ABANDON_MS) || ABANDON_MS;
// feat/idle-projects: why a session ended as limit_reached, from its error text (for "keep going", src/keepGoing.js).
// A session that seemed stuck or looped, or reached a budget (per run or the month's cap), stops keep going; a step or
// time limit lets it continue (as does anything else, such as a usage limit, which waits for the agent instead).
export const LIMIT_CONTINUABLE = /^(Step|Time) limit|stopped at its own step limit|stopping when the app restarted/;
export const LIMIT_STUCK_OR_LOOP = /seemed stuck/;
export const LIMIT_BUDGET = /Budget limit|budget cap|cap for Claude/;
export const PLAN_DONE_NOTE = 'All plan steps are done, so the schedule was paused. Add new steps to the plan, then turn the schedule on again under Scheduled tasks.';
const ADAPTERS = { claude: runClaudeConversation, kimi: runKimiConversation, codex: runCodexConversation, antigravity: runAntigravityConversation, openrouter: runOpenRouterConversation, openai: runOpenAiConversation };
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

// feat/agent-stand-in: a request taken back from an agent that ran out (front = 1) goes before the others.
const queueRows = db.prepare('SELECT * FROM chat_queue WHERE project_id = ? ORDER BY front DESC, id');
const firstWaiting = db.prepare('SELECT * FROM chat_queue WHERE project_id = ? AND held_reason IS NULL ORDER BY front DESC, id LIMIT 1');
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

/** Holds the waiting messages (or the one with `id`; or all but the one with `except`). */
function holdQueued(projectId, reason, id = null, { except = null } = {}) {
  const res = id
    ? db.prepare('UPDATE chat_queue SET held_reason = ? WHERE id = ? AND held_reason IS NULL').run(reason, id)
    : except != null
      ? db.prepare('UPDATE chat_queue SET held_reason = ? WHERE project_id = ? AND held_reason IS NULL AND id <> ?').run(reason, projectId, except)
      : holdWaiting.run(reason, projectId);
  if (res.changes) queueChanged(projectId);
}

// ---------- feat/agent-stand-in: messages that wait for an agent to be back ----------
// Their held_reason starts with HELD_WAITING_PREFIX. They are let go in order as soon as the project's work can run
// (its own agent is back, or another agent can take it): when a new message comes, when the schedule fires, or by the
// availability watcher.
const WAITING_LIKE = `${HELD_WAITING_PREFIX}%`;
const waitingForAgentRow = db.prepare('SELECT 1 FROM chat_queue WHERE project_id = ? AND held_reason LIKE ? LIMIT 1');
const releaseWaitingRows = db.prepare('UPDATE chat_queue SET held_reason = NULL WHERE project_id = ? AND held_reason LIKE ?');
const insertQueuedFront = db.prepare(`INSERT INTO chat_queue(project_id, text, created_at, new_conversation, held_reason, started_by_kind, started_by, started_by_id, front)
  VALUES (?, ?, ?, 0, ?, ?, ?, ?, 1)`);
// A message handed over between turns that the agent never started on goes back to the queue: it no longer counts as
// delivered to that run (see returnHandOver in executeRun).
const deliveredAt = db.prepare('SELECT queued_at FROM chat_queue_deliveries WHERE run_id = ? AND seq = ?');
const undoDelivery = db.prepare('DELETE FROM chat_queue_deliveries WHERE run_id = ? AND seq = ?');
const repointByDelivery = db.prepare(`UPDATE mcp_tickets SET queue_id = ?, run_id = NULL
  WHERE queue_id IN (SELECT queue_id FROM chat_queue_deliveries WHERE run_id = ? AND seq = ?)`);
const repointByRun = db.prepare("UPDATE mcp_tickets SET queue_id = ?, run_id = NULL WHERE run_id = ? AND kind = 'message'");
const firstUserSeqOf = db.prepare("SELECT MIN(seq) AS seq FROM run_logs WHERE run_id = ? AND type = 'user'");
// The agent of the conversation's last session that did work (it has a session, and steps or a reply). A session that
// saved nothing (stopped at once, failed before its first step) does not count: the next one still needs the hand-over.
const lastWorkingAgent = db.prepare(`SELECT agent FROM runs WHERE conversation_id = ? AND session_id IS NOT NULL
  AND (turns > 0 OR status = 'success') ORDER BY id DESC LIMIT 1`);

/**
 * An idle project that another agent works on goes back to its own agent as soon as plannedAgent says so (its own
 * agent has been back for 10 minutes and the other one had the work for 30, or the owner turned it back on, or the
 * owner turned "let another agent take its new work" off). Only while no session runs, no message is about to start
 * and its folder is free. Its next session continues the same conversation with a hand-over (startRun). Returns
 * whether it did. Called by the availability watcher.
 */
export function swapHomeIfIdle(projectId) {
  projectId = Number(projectId);
  if (stopping || active.has(projectId) || folderOperations.has(projectId) || firstWaiting.get(projectId)) return false;
  const project = getProject(projectId);
  if (!project?.home_agent || project.home_agent === project.agent) return false;
  if (plannedAgent(project).swap !== 'home') return false;
  const from = project.agent;
  const home = swapProjectHome(projectId);
  recordAgentEvent('back_home', home.agent, { projectId, detail: `${AGENTS[from]?.label ?? from} → ${AGENTS[home.agent]?.label ?? home.agent}` });
  emit('projects-changed', {});
  console.log(redact(`Project "${project.name}" is back with ${AGENTS[home.agent]?.label ?? home.agent}.`));
  return true;
}

export function hasWaitingForAgent(projectId) {
  return Boolean(waitingForAgentRow.get(Number(projectId), WAITING_LIKE));
}

/**
 * Lets the messages that wait for an agent go, if the project's work can run now. Returns whether it did. While a
 * session is working they only stop being held: that session hands them over in order, or the next one starts.
 */
export function releaseWaitingForAgent(projectId) {
  projectId = Number(projectId);
  if (stopping || !hasWaitingForAgent(projectId)) return false;
  const project = getProject(projectId);
  if (!project || plannedAgent(project).waiting) return false;
  if (!releaseWaitingRows.run(projectId, WAITING_LIKE).changes) return false;
  queueChanged(projectId);
  if (!active.has(projectId)) sendNextQueued(projectId);
  return true;
}

// feat/idle-projects: "project-idle" tells Claude Code's wait_for_idle (and the pages) that a project has nothing left
// to do: no session runs, its folder is free and no message waits for its turn (held messages do not count). Only sent
// while the app runs, never during shutdown.
export function noteIfIdle(projectId) {
  projectId = Number(projectId);
  if (stopping || projectFolderBusy(projectId) || firstWaiting.get(projectId)) return false;
  emit('project-idle', { projectId });
  return true;
}

function waitingResult(waiting, item = null) {
  return {
    status: 'waiting', queued: Boolean(item), queueId: item?.id ?? null, item, agent: waiting.agent, reason: waiting.reason,
    until: waiting.until == null ? null : new Date(waiting.until).toISOString(), until_known: Boolean(waiting.until_known), note: waiting.text,
  };
}

/**
 * The tickets of Claude Code that wait for the turn `seq` of run `runId` (a restart turn, seq 0, continues a turn of
 * the run it restarted) now wait for queue item `queueId` instead, so their caller gets the reply of whichever agent
 * does that item. Call inside a transaction.
 */
function repointTickets(runId, seq, queueId) {
  for (let guard = 0; runId && guard < 20; guard++) {
    if (seq > 0) {
      repointByDelivery.run(queueId, runId, seq);
      if (firstUserSeqOf.get(runId)?.seq === seq) repointByRun.run(queueId, runId);
      return;
    }
    const source = restartSource.get(runId);
    runId = source?.restart_from;
    seq = source?.restart_seq ?? 0;
  }
}

/**
 * Puts a request at the front of the queue (held with `heldReason`, if given; `queuedAt`: when it was first queued).
 * Call inside a transaction.
 */
function queueAtFront(projectId, text, by, heldReason = null, queuedAt = null) {
  const res = insertQueuedFront.run(projectId, redactOpenRouter(text), queuedAt ?? now(), heldReason, by.started_by_kind ?? null, by.started_by ?? null, by.started_by_id ?? null);
  return Number(res.lastInsertRowid);
}

/** Starts a run with the first waiting message if the agent is free. Returns the run, or null. */
export function sendNextQueued(projectId) {
  projectId = Number(projectId);
  if (stopping || projectFolderBusy(projectId) || pausedSince()) return null;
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
    noteIfIdle(projectId);
    return null;
  }
  if (r.status === 'skipped') {
    holdQueued(projectId, `Not sent: ${r.reason.replace(/^skipped: /, '')}.`, next.id);
    noteIfIdle(projectId);
    return null;
  }
  // feat/agent-stand-in: the message waits (held) until its agent is back or another agent can take it.
  if (r.status === 'waiting') {
    noteIfIdle(projectId);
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
  // feat/agent-stand-in: messages that wait for an agent go first; this one waits behind them.
  if (hasWaitingForAgent(projectId)) {
    const project = getProject(projectId);
    const reason = projectRunBlock(project?.agent);
    if (reason) throw new Error(reason);
    const item = queueMessage(projectId, text, { newConversation, attribution });
    const waiting = project ? plannedAgent(project).waiting : null;
    if (waiting) {
      holdQueued(projectId, waiting.text);
      rewordWaiting(projectId, waiting.text);
      return waitingResult(waiting, queuedMessages(projectId).find((m) => m.id === item.id) ?? item);
    }
    releaseWaitingForAgent(projectId);
    return { queued: true, item };
  }
  if (pausedSince() || projectFolderBusy(projectId) || firstWaiting.get(projectId)) {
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
  // feat/idle-projects: taking out the last message that waited for its turn leaves the project idle.
  const forTurn = db.prepare('SELECT 1 FROM chat_queue WHERE project_id = ? AND id = ? AND held_reason IS NULL').get(Number(projectId), Number(id));
  const res = db.prepare('DELETE FROM chat_queue WHERE project_id = ? AND id = ?').run(Number(projectId), Number(id));
  if (res.changes) {
    queueChanged(projectId);
    if (forTurn) noteIfIdle(projectId);
  }
  return res.changes > 0;
}

export function clearQueue(projectId) {
  const forTurn = firstWaiting.get(Number(projectId));
  const res = db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(Number(projectId));
  if (res.changes) {
    queueChanged(projectId);
    if (forTurn) noteIfIdle(projectId);
  }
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
// Log entries that show the agent working on a turn (the same as turnStarted below, without the result line).
const TURN_WORK = new Set(['assistant', 'tool', 'tool_result', 'tool_error', 'memory']);
const isWork = (type, content) => TURN_WORK.has(type) && (type !== 'assistant' || String(content ?? '').trim() !== '');
// The run's last message from the owner: its first entry, or a message handed over between turns that is still delivered
// to it. One that went back to the queue (the agent never started on it, returnHandOver) is not: the queue repeats it.
const lastUser = db.prepare(`SELECT seq, content FROM run_logs l WHERE run_id = ? AND type = 'user'
  AND (seq = 1 OR EXISTS (SELECT 1 FROM chat_queue_deliveries d WHERE d.run_id = l.run_id AND d.seq = l.seq))
  ORDER BY seq DESC LIMIT 1`);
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
const addOpenAiSpend = db.prepare(`INSERT INTO openai_spending(month, cost_usd) VALUES (?, ?)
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
  if (!account.reset_known) return `${agent.label} account ${account.label} reached its usage limit. Reset time unknown.`;
  // feat/agent-stand-in: a reset on another day says which day.
  const when = localWhen(account.rest_until, timezone);
  const at = when.day === 'today' ? `at ${when.time}` : when.day === 'tomorrow' ? `tomorrow at ${when.time}`
    : `on ${when.weekday}${when.days >= 6 ? ` ${when.date},` : ''} ${when.time}`;
  return `${agent.label} account ${account.label} reached its usage limit. It resets ${at}.`;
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
  if (isSubscription(project.agent) || project.agent === 'openrouter' || project.agent === 'openai') {
    const last = db
      .prepare('SELECT model, effort FROM runs WHERE project_id = ? AND session_id = ? AND model IS NOT NULL ORDER BY id DESC LIMIT 1')
      .get(project.id, project.session_id);
    if (project.agent === 'openrouter' && last && project.model && last.model !== project.model) return 'the model was changed';
    if (last && limits.effort && last.effort && last.effort !== limits.effort) return 'the thinking effort was changed';
  }
  return null;
}

/**
 * The conversation a new run belongs to: the current one when the agent session continues, a new one (named
 * after this run) when it starts fresh or the current one was deleted. A fresh start whose previous attempt never got
 * a session (for example because Kimi was logged out) stays in that conversation, so retries do not leave empty ones.
 */
function pickConversation(project, runId, freshReason, forceNew, chat, agentChanged = false) {
  const current = project.conversation_id;
  if (!current || forceNew || deletedConversation(current)) return runId;
  // feat/agent-stand-in: another agent continues the same conversation (and GitHub chat branch), with a hand-over.
  if (agentChanged) return current;
  if (!freshReason || (project.github_repo && chat && (!project.fresh_pending || project.fresh_after_failure))) return current;
  const started = db.prepare('SELECT 1 FROM runs WHERE conversation_id = ? AND session_id IS NOT NULL LIMIT 1').get(current);
  return started ? runId : current;
}

/**
 * feat/agent-stand-in: no agent can do the project's work now. Creates no run row: the message (an existing queue item,
 * or a new one) waits held, with every other waiting message, until its agent is back or another agent can take it.
 * A run without a message (the schedule, Run now) queues nothing; a restart is queued by recoverInterruptedRuns.
 */
function waitForAgent(project, waiting, { message, newConversation, queueId, attribution, restart }) {
  let id = null;
  if (!restart) {
    if (queueId != null) id = Number(queueId);
    else if (message) id = queueMessage(project.id, message, { newConversation, attribution }).id;
    holdQueued(project.id, waiting.text);
    rewordWaiting(project.id, waiting.text);
  }
  const item = id == null ? null : queuedMessages(project.id).find((m) => m.id === id) ?? null;
  console.log(redact(`Project "${project.name}": ${waiting.text}`));
  return waitingResult(waiting, item);
}

/**
 * Starts a run unless one is already active for the project. Returns immediately.
 * `message` (chat): the owner's message for the agent. `newConversation`: start a new conversation with it.
 * `queueId`: the queue item the message comes from. `attribution`: who originally asked for it (kept by queued messages).
 * `onlyAgent` (keep going): start only on this agent. When another agent would do the session now, nothing starts and
 * no row is written: { status: 'agent_changed', agent, note }.
 */
export function startRun(projectId, trigger = 'manual', { message = null, newConversation = false, queueId = null, attribution, restart = null, onlyAgent = null } = {}) {
  requireRunningApp();
  projectId = Number(projectId);
  let project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const reason = projectRunBlock(project.agent);
  if (reason) throw new Error(reason);
  const by = attributionFields(attribution === undefined ? defaultAttribution(trigger) : attribution);

  const paused = () => {
    if (message && queueId == null && !restart) return { queued: true, item: queueMessage(projectId, message, { newConversation, attribution }) };
    return waitingResult({ agent: project.agent, reason: 'update', text: 'Paused for an update.' });
  };
  if (pausedSince()) return paused();
  if (active.has(projectId)) return recordSkipped(project, trigger, 'skipped: previous run still active', by);
  if (folderOperations.has(projectId)) return recordSkipped(project, trigger, 'skipped: project folder is busy', by);
  // feat/agent-stand-in: while the project's agent is out of usage or credit, another agent does the run, or the
  // request waits (no run row) until one can.
  const plan = plannedAgent(project);
  // feat/idle-projects: keep going checked its rules (paid agents) for one agent; another one now is not approved.
  if (onlyAgent && !plan.waiting && plan.agent !== onlyAgent) {
    const note = `${AGENTS[plan.agent]?.label ?? plan.agent} would do this session instead of ${AGENTS[onlyAgent]?.label ?? onlyAgent}; keep going looks again at its next check.`;
    console.log(redact(`Project "${project.name}": ${note}`));
    return { status: 'agent_changed', agent: plan.agent, note };
  }
  if (plan.waiting) return waitForAgent(project, plan.waiting, { message, newConversation, queueId, attribution: attribution === undefined ? defaultAttribution(trigger) : attribution, restart });
  let agentChanged = null;
  if (plan.swap !== 'none') {
    const from = project.agent;
    const note = swapNote(project, plan);
    project = plan.swap === 'home' ? swapProjectHome(projectId) : swapProjectAgent(projectId, plan);
    recordAgentEvent(plan.swap === 'home' ? 'back_home' : 'stand_in', project.agent, { projectId, detail: `${AGENTS[from].label} → ${AGENTS[project.agent].label}` });
    emit('projects-changed', {});
    agentChanged = { from, to: project.agent, note };
    if (restart) restart = { ...restart, sessionId: null, accountId: null };
  } else if (!restart && !project.session_id && project.conversation_id) {
    // The project's agent has no session of its own in this conversation yet, and another agent did its last work:
    // the availability watcher gave this idle project back to its own agent (swapHomeIfIdle), or the first session
    // after a swap saved nothing (stopped at once, failed before its first step). This session continues the same
    // conversation with a hand-over, as a swap at session start does.
    const last = lastWorkingAgent.get(project.conversation_id)?.agent;
    if (last && last !== project.agent && AGENTS[last] && AGENTS[project.agent]) {
      const onStandIn = project.home_agent && project.home_agent !== project.agent;
      const note = onStandIn
        ? `${AGENTS[project.agent].label} does this project's new work, continuing from ${AGENTS[last].label}.`
        : `${AGENTS[project.agent].label} took this project's work back from ${AGENTS[last].label}.`;
      agentChanged = { from: last, to: project.agent, note };
    }
  }
  const held = agentAvailability(project.agent);
  if (held.reason === 'credit') {
    return recordSkipped(project, trigger, `skipped: ${AGENTS[project.agent].label} is out of credit until ${untilText(held.until, project.timezone)}`, by);
  }
  if (held.reason === 'refused') return recordSkipped(project, trigger, `skipped: ${outageText(project.agent, held, project.timezone)}`, by);
  if (monthlyCapReached(project.agent)) {
    const reason = project.agent === 'openrouter'
      ? 'OpenRouter reached its monthly budget cap'
      : project.agent === 'openai' ? 'OpenAI API reached its monthly budget cap' : 'skipped: monthly budget cap reached';
    return recordSkipped(project, trigger, reason, by);
  }

  message = message ? redactOpenRouter(String(message)) : null;
  // Serialize the last pause check and the running row with pause-new-work in the other process.
  const started = transaction(() => {
    if (pausedSince()) return null;
    if (newConversation && (!project.fresh_pending || project.fresh_after_failure)) {
      setProjectFields(projectId, { fresh_pending: 1 });
      project = getProject(projectId);
    }
    const freshReason = agentChanged ? 'the agent changed'
      : restart ? (restart.sessionId ? null : 'no saved agent session for the interrupted run')
      : freshSessionReason(project, undefined, { chat: Boolean(message) });
    const res = insertRun.run(projectId, trigger, now(), 'running', null, null, project.agent, effectiveLimits(project).model, by.started_by_kind, by.started_by, by.started_by_id);
    const runId = Number(res.lastInsertRowid);
    const conversationId = restart?.conversationId ?? pickConversation(project, runId, freshReason, newConversation, Boolean(message), Boolean(agentChanged));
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
  }, 'IMMEDIATE');
  if (!started) return paused();
  const { runId, conversationId, freshReason, initialLog } = started;

  const ctx = {
    runId,
    conversationId,
    freshReason,
    message,
    restart,
    // feat/agent-stand-in: { from, to, note } when another agent took over (or the project's own took its work back).
    agentChanged,
    // feat/idle-projects: what started the run ('continue': "keep going"), for the prompt of a run without a message.
    trigger,
    attribution: by,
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
  // A queued message handed to this session between turns ({ seq, text, attribution }) is delivered at once (its log
  // entry, so a restart repeats it here), but until the agent works on it, it can still go back to the queue
  // (returnHandOver): a session that is just ending can answer it at once without doing anything (Kimi does, while it is
  // busy with a turn of its own).
  let handOver = null;
  // The queue item of a message handed over that went back to the queue: it is first in line for the next session, so
  // this session hands over no other message.
  let leftOver = null;
  // The agent cannot work now (signed out, or a model it may not use): nothing that waits goes on by itself.
  let unusable = false;
  // Whether the agent did or said anything in this run (a session with no step and no word is not a success).
  let worked = false;
  const log = (type, content, queueId = null) => {
    if (isWork(type, content)) {
      handOver = null;
      worked = true;
    }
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
  /**
   * The agent ended its turn, or the session ended, before it worked on the message handed over (it never started on
   * it, or its turn failed before any step or word): the message goes back to the front of the queue (with its first
   * queue time), its tickets follow it, and it is no longer delivered to this run.
   */
  function returnHandOver() {
    const { seq: handedSeq, text, attribution } = handOver;
    handOver = null;
    leftOver = transaction(() => {
      const id = queueAtFront(projectId, text, attribution, null, deliveredAt.get(runId, handedSeq)?.queued_at);
      repointTickets(runId, handedSeq, id);
      undoDelivery.run(runId, handedSeq);
      return id;
    });
    if (inFlight.seq === handedSeq) inFlight = { message: null, seq: 0, limited: false };
    queueChanged(projectId);
    // Whether it starts the next session or waits (Stop, a usage limit, an agent that cannot work), the queue says.
    log('system', `${agent.label} did not work on this message, so it goes back to the front of the queue.`);
  }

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
  // feat/agent-stand-in: why the agent could not go on ('usage', 'credit', 'refused' or 'cap'), and the steps of the
  // interrupted request (null: not known).
  let outage = null;
  let interruptedSteps = null;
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
    // feat/agent-stand-in: say in the chat why another agent answers.
    if (ctx.agentChanged) log('system', ctx.agentChanged.note);
    if (project.agent === 'claude' && !getSetting('api_key')) throw new RunError('No Claude API key is set. Open Settings and enter your API key.');
    if (project.agent === 'claude') {
      const catalog = await listModels();
      model = project.model || claudeDefaultModel();
      if (catalog.source === 'api' && !catalog.models.some(m => m.id === model)) {
        const fallback = newestSonnet(catalog.models);
        log('warning', `Claude no longer lists "${model}". Using ${fallback} for this session.`);
        model = fallback;
      }
      limits.model = model;
      db.prepare('UPDATE runs SET model = ? WHERE id = ?').run(model, runId);
    }
    if (project.agent === 'openrouter' && !getSetting('openrouter_key')) throw new RunError(OPENROUTER_NO_KEY);
    if (project.agent === 'openai' && !getSetting('openai_key')) throw new RunError(OPENAI_NO_KEY);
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
      outage = 'usage';
      interruptedSteps = 0;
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
    let freshReason = ctx.freshReason;
    const previousSession = freshReason ? null : (ctx.restart ? ctx.restart.sessionId : fresh.session_id);
    const previousAccount = ctx.restart ? ctx.restart.accountId : fresh.session_account_id;
    let accountChanged = Boolean(previousSession && account &&
      (previousAccount == null ? !account.is_main : previousAccount !== account.id));
    let resumeId = accountChanged ? null : previousSession;
    // ACP's loaded session reports its old model. Compare with the current catalog
    // for the selected account, including any fallback for a missing or refused pin.
    let modelChanged = false;
    const acp = ['kimi', 'antigravity'].includes(project.agent);
    const pinnedCodex = limits.model && ['codex', 'openai'].includes(project.agent);
    if (resumeId && (acp || pinnedCodex)) {
      const previous = db.prepare(`SELECT model FROM runs WHERE project_id = ? AND session_id = ?
        AND id < ? AND model IS NOT NULL ORDER BY id DESC LIMIT 1`).get(projectId, resumeId, runId);
      const apiKey = project.agent === 'openai';
      const probe = apiKey ? openAiStatus({ waitForFresh: true }) : sessionAccountStatus(account);
      const status = await unlessAbandoned(probe.catch(() => null), ctx);
      const wanted = pinnedCodex
        ? codexModelChoice(status, limits.model, account ? extraAccountHome(account) : undefined, apiKey).actual
        : status?.models?.some(m => m.id === limits.model) ? limits.model : status?.preferredModel;
      if (previous && wanted && previous.model !== wanted) {
        modelChanged = true;
        freshReason = `the model changed from ${previous.model} to ${wanted}`;
        resumeId = null;
      }
    }
    const baseline = resumeId && resumeId === fresh.session_id ? fresh.session_cost_total || 0 : 0;

    // Claude gets the standing rules through its system prompt and ChatGPT as developer instructions; Kimi has no such
    // channel, so they lead the first prompt of a session (and every scheduled prompt, as before).
    const systemAppend = chat ? CHAT_SYSTEM_APPEND : SYSTEM_APPEND;
    const kimiRules = `${systemAppend.trim()}\n${KIMI_RULES}\n\n`;
    let followUpSent = false;
    // Between turns: first hand over messages the owner typed meanwhile, then make sure progress was recorded.
    const onTurnEnd = () => {
      if (ctx.stopReason) return null;
      // The agent ended its turn without working on the message handed over: it goes back to the queue, and the session
      // goes on to the progress check.
      if (handOver) returnHandOver();
      const queued = leftOver == null && !pausedSince() ? firstWaiting.get(projectId) : null;
      if (queued && !queued.new_conversation) {
        const entry = log('user', queued.text, queued.id);
        queueChanged(projectId);
        const attribution = attributionFields(attributionFromRow(queued));
        handOver = { seq: entry.seq, text: queued.text, attribution };
        inFlight = { message: queued.text, seq: entry.seq, limited: true, attribution };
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
      sessionMode = resumeId ? 'resumed' : accountChanged ? 'fresh (account changed)' : ctx.agentChanged ? 'fresh (agent changed)' : 'fresh';
      log('system', resumeId
        ? `Continuing the previous ${agent.label} session (run ${fresh.runs_on_session + 1} on this session).`
        : `Starting a fresh ${agent.label} session (${accountChanged ? `account ${account.label}` : freshReason}). The agent relies on its memory.`);
      if (account) {
        attempted.add(account.id);
        usedLabels.push(account.label);
        recordRunAccounts.run(usedLabels.join(' → '), runId);
      }
      ctx.rememberModel = id => db.prepare('UPDATE runs SET model = ? WHERE id = ?').run(id, runId);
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
        const handoff = modelChanged || accountChanged || restarting || ctx.agentChanged ? handoffContext(projectId, ctx, inFlight.seq) : '';
        const request = restarting && inFlight.message ? `${RESTART_PROMPT}\n\nOriginal request:\n${inFlight.message}` : inFlight.message;
        const task = request ? buildChatPrompt(current, request) : buildPrompt(current, { trigger: ctx.trigger });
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
        // The session ended while the agent worked on the message handed over where the log cannot show it (Kimi, on a
        // message it kept while busy): the agent has it, so it does not go back to the queue.
        onTaken: () => {
          handOver = null;
        },
        onCost: (total, added) => {
          if (!['openrouter', 'openai'].includes(project.agent)) return;
          const wasPaused = budgetPaused(project.agent);
          transaction(() => {
            recordRunCost.run(total, runId);
            if (project.agent === 'openai') addOpenAiSpend.run(currentMonthKey(), added);
            else addOpenRouterSpend.run(currentMonthKey(), added);
          });
          if (!wasPaused && budgetPaused(project.agent)) emit('budget-paused', { agent: project.agent });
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
      // feat/agent-credits: ChatGPT's latest rate limits (what is left of its usage) for this account.
      if (project.agent === 'codex' && r.rateLimits) recordCodexReading(account?.label ?? '', r.rateLimits);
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

    if (project.agent === 'openrouter' || project.agent === 'openai') {
      cost = r.costTotal ?? null;
    } else if (agent.billing === 'api') {
      lastTotalCost = r.costTotal;
      const base = sessionMode === 'resumed' ? baseline : 0;
      if (lastTotalCost != null) cost = lastTotalCost >= base - 1e-9 ? lastTotalCost - base : lastTotalCost;
      else if (turns > 0) log('warning', 'The cost of this run could not be read because it ended abruptly.');
    }

    const main = project.agent === 'openrouter' || project.agent === 'openai' ? r.outcomes.at(-1) : r.outcomes[0];
    agentOutcome = main; // feat/activity-log
    if (ctx.stopReason) {
      // status set in finally
    } else if (quotaMessage) {
      status = 'limit_reached';
      error = quotaMessage;
      outage = 'usage';
      interruptedSteps = r.interruptedSteps ?? null;
    } else if (r.fatal && (r.errorKind === 'credit' || r.errorKind === 'refused')) {
      // feat/agent-stand-in: out of credit, or refused by OpenAI for coding agents ('refused'), is not a failure of the
      // project: the agent takes no new work for a while.
      const hold = setCreditHold(project.agent, { runId, projectId, detail: r.error, reason: r.errorKind });
      status = 'limit_reached';
      const until = untilText(hold.until, project.timezone);
      error = r.errorKind === 'credit'
        ? `${r.error} ${agent.label} takes no new work until ${until}, or until you add credit and turn it back on.`
        : `${r.error} ${agent.label} takes no new work until ${until}, or until you turn it back on once the benefit is off.`;
      outage = r.errorKind;
      interruptedSteps = r.interruptedSteps ?? null;
    } else if (r.fatal) {
      unusable = true;
      throw new RunError(r.error);
    } else if (r.unfinished) {
      // The agent quit by itself in the middle of a message it had started on (Kimi Code CLI stopped): that message is
      // not done, even if the session's first turn was. It stays with this session (the agent has it).
      status = 'failed';
      error = r.error;
    } else if (main === 'success') {
      summary = r.summary;
      // A later turn of the session ended with a problem (the first one, the session's own work, succeeded).
      if (r.error) log('warning', r.error);
      if (!turns && !worked && !memoryWritten.size) {
        // The agent "finished" without one step, one word or one memory note: nothing was done.
        status = 'failed';
        error = `${agent.label} ended the session without doing any work or replying.`;
      } else if (progressWritten() || chat) {
        status = 'success';
      } else {
        status = 'failed';
        error = 'The session ended without writing a progress entry, even after being asked.';
      }
    } else if (main === 'max_turns' || main === 'max_budget') {
      status = 'limit_reached';
      if (main === 'max_turns') error = limits.maxTurns ? `Step limit reached (${limits.maxTurns} steps).` : 'The agent stopped at its own step limit.';
      else if (r.monthlyLimit) error = project.agent === 'openai'
        ? 'OpenAI API reached its monthly budget cap. Raise it under Settings → OpenAI API or wait until next month.'
        : 'OpenRouter reached its monthly budget cap. Raise it under Settings → OpenRouter or wait until next month.';
      else error = budget.fromCap ? `This month's cap for Claude ($${getSetting('monthly_cap_usd')}) was reached during the run.` : `Budget limit for one run reached ($${limits.budgetUsd}).`;
      // feat/agent-stand-in: the monthly cap (not a per-run budget) ends the agent's new work for this month.
      if (main === 'max_budget' && (r.monthlyLimit || budget.fromCap)) {
        outage = 'cap';
        interruptedSteps = r.interruptedSteps ?? null;
      }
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
    // The session ended before the agent worked on the message handed over to it. At shutdown it stays delivered: the
    // restart repeats it in this conversation.
    if (handOver && ctx.stopReason !== 'shutdown') returnHandOver();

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
      now(), status, sessionId, sessionMode, turns, cost == null || ['openrouter', 'openai'].includes(project.agent) ? cost : Math.round(cost * 10000) / 10000, Date.now() - startedMs,
      summary ? redact(summary) : null, changedFiles ? JSON.stringify(changedFiles) : null,
      JSON.stringify([...memoryWritten].sort()), error ? redact(error) : null, agentNote, project.agent, model ?? null, limits.effort ?? null,
      github ? JSON.stringify(github) : null, runId
    );
    // feat/activity-log: timing parts, tokens and why the run ended, in the activity log's own update.
    finishRunActivity(runId, {
      steps, startedMs, projectId, agent: project.agent, keepSession: Boolean(sessionId && sessionWorked),
      endReason: runEndReason({ status, stopReason: ctx.stopReason, quotaMessage, outcome: agentOutcome, error, outage }),
    });

    const latest = getProject(projectId);
    if (latest) {
      const fields = {};
      // A session that did work or replied is continued next time. (Kimi counts only tool calls as steps, so a plain
      // answer has none; its session must still be kept, or the next message would forget the conversation.)
      // feat/agent-stand-in: not when the project changed agent meanwhile (its session belongs to the other agent).
      if (sessionId && sessionWorked && latest.agent === project.agent) {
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
    // feat/agent-stand-in: a session that started after the agent's credit hold and worked proves the credit is back.
    if (status === 'success' && agentHold(project.agent)) clearCreditHold(project.agent, { startedMs });
    if (status === 'success' && sessionAccount) endRestBackOff(sessionAccount.id);
    emit('run-updated', { projectId, runId, conversationId: ctx.conversationId, status });
    emit('projects-changed', {});

    // feat/agent-stand-in: out of usage, credit or the monthly cap, the request goes back to the front of the queue
    // for another agent, or waits there until its agent is back.
    const handedOn = status === 'limit_reached' && !ctx.stopReason &&
      requeueAfterOutage({ project, runId, ctx, inFlight, outage, didSteps: interruptedSteps != null ? interruptedSteps > 0 : turns > 0 });
    // Messages still waiting start the next run. Shutdown leaves them waiting for startup.
    if (!handedOn && status !== 'interrupted' && firstWaiting.get(projectId)) {
      // The message handed over that went back to the queue says, when held, that it had been handed over (unlike the
      // messages behind it, it was sent). Waiting for its agent (requeueAfterOutage) it keeps that reason, which is true.
      const holdLeftOver = (why) => {
        if (leftOver != null) holdQueued(projectId, `Handed over, but ${why} before ${agent.label} started on it.`, leftOver);
      };
      if (ctx.stopReason === 'stopped') {
        holdLeftOver('you pressed Stop');
        holdQueued(projectId, HELD_STOPPED);
      } else if (quotaMessage) {
        holdLeftOver('the account’s usage limit was reached');
        holdQueued(projectId, 'Not sent because the previous session reached the account’s usage limit.');
      } else if (status === 'failed') {
        // A message the agent never worked on goes on (the problem was not its own), unless the agent cannot work now.
        // The others are held.
        if (unusable) holdLeftOver('the session ended with a problem');
        holdQueued(projectId, HELD_FAILED, null, { except: unusable ? null : leftOver });
      }
      // Whatever still waits for its turn starts the next run.
      if (!stopping && firstWaiting.get(projectId)) {
        setTimeout(() => {
          try {
            sendNextQueued(projectId);
          } catch (err) {
            console.error(`The next queued message for project ${projectId} could not be sent:`, err.message);
          }
        }, 300);
      }
    }
    // feat/idle-projects: nothing waits for its turn after this session: the project is idle now.
    if (status !== 'interrupted') noteIfIdle(projectId);
  }
}

const OUTAGE_WORDS = { usage: 'ran out of usage', credit: 'ran out of credit', refused: 'was not allowed to go on', cap: 'reached its monthly cap' };

/**
 * feat/agent-stand-in: the project's agent could not go on (`outage`). When another agent can take the work, or it
 * must wait for its agent to be back, the interrupted request goes back to the front of the queue (a continuation if
 * the agent had already done steps), and the tickets waiting for it follow it. Returns whether it did; otherwise the
 * queue is handled as before.
 */
function requeueAfterOutage({ project, runId, ctx, inFlight, outage, didSteps }) {
  if (!outage || !getSetting('auto_stand_in')) return false;
  if (outage === 'cap' && !monthlyCapReached(project.agent)) return false;
  const latest = getProject(project.id);
  if (!latest) return false;
  const plan = plannedAgent(latest);
  if (plan.swap === 'none' && !plan.waiting) return false;
  const original = inFlight.limited && inFlight.message ? inFlight.message : null;
  const text = original && didSteps
    ? `The previous agent (${AGENTS[project.agent].label}) ${OUTAGE_WORDS[outage]} in the middle of this task. Check the project folder and memory for what it already did, then finish the task:\n\n${original}`
    : original;
  transaction(() => {
    if (text) repointTickets(runId, inFlight.seq, queueAtFront(project.id, text, inFlight.attribution ?? ctx.attribution ?? {}));
    if (plan.waiting) holdWaiting.run(plan.waiting.text, project.id);
  });
  // The messages that waited already say the same new words at once, not only at the watcher's next look.
  if (plan.waiting) rewordWaiting(project.id, plan.waiting.text);
  queueChanged(project.id);
  if (plan.waiting) {
    console.log(redact(`Project "${project.name}": ${plan.waiting.text}`));
  } else if (!stopping) {
    setTimeout(() => {
      try {
        sendNextQueued(project.id);
      } catch (err) {
        console.error(`The next queued message for project ${project.id} could not be sent:`, err.message);
      }
    }, 300);
  }
  return true;
}

/** Resume the last turn of every interrupted run that has no replacement yet. */
export function recoverInterruptedRuns() {
  if (stopping) return;
  resumeNewWork();
  // feat/activity-log: steps cut off by the restart end at their run's last sign of life, not now.
  closeInterruptedSteps();
  // A crash or forced process exit can leave a run marked as running.
  db.prepare("UPDATE runs SET status = 'interrupted', ended_at = ?, error = ? WHERE status = 'running'").run(now(), INTERRUPTED);
  const interrupted = db.prepare(`
    SELECT r.* FROM runs r WHERE r.status = 'interrupted' AND r.trigger != 'pictures'
    AND NOT EXISTS (SELECT 1 FROM runs next WHERE next.restart_from = r.id)
    ORDER BY r.id
  `).all();
  for (const run of interrupted) {
    const last = lastUser.get(run.id);
    const seq = last?.seq ?? 0;
    // A queued user message logged in a resumed run starts its own restart allowance.
    const count = (last ? 0 : run.restart_count) + 1;
    const project = getProject(run.project_id);
    const message = last?.content ?? run.user_message ?? restartRequest(run);
    // feat/idle-projects: an automatic keep going session (no one's message in it) is not resumed: a resume would skip
    // keep going's checks (it may be off now, or the agent that would resume it may be a paid one it must not use).
    // It ends, and keep going's next look starts a fresh session if it may. A message handed to it meanwhile is resumed.
    if (run.trigger === 'continue' && !message) {
      endAutomaticRun(run, project);
      continue;
    }
    let error = count > MAX_RESTARTS ? 'The app restarted again after two automatic resumes of this request.' : null;
    // feat/agent-stand-in: with another agent allowed to take the work, startRun decides (it may wait instead).
    if (!error && !getSetting('auto_stand_in') && monthlyCapReached(project.agent)) error = 'The interrupted run could not resume because the monthly budget cap was reached.';
    if (!error) {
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
        if (started.status === 'waiting') {
          waitAfterRestart(run, message, seq, started);
          continue;
        }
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
    // feat/idle-projects: the interrupted work could not go on; the project is idle.
    noteIfIdle(run.project_id);
  }
  drainQueues();
}

// A CLI resume or an expired pause has no in-process event to wake waiting messages.
export function drainQueues() {
  if (stopping || pausedSince()) return;
  // A pause can arrive between startup recovery and a restart attempt.
  for (const row of db.prepare("UPDATE chat_queue SET held_reason = NULL WHERE held_reason = 'Paused for an update.' RETURNING project_id").all()) {
    queueChanged(row.project_id);
  }
  for (const { project_id } of db.prepare('SELECT DISTINCT project_id FROM chat_queue WHERE held_reason IS NULL ORDER BY project_id').all()) {
    sendNextQueued(project_id);
  }
}

/** feat/idle-projects: why an automatic session that the app's restart interrupted was not resumed. */
export const KEEP_GOING_RESTARTED = 'The app restarted during this automatic session, so it was not resumed. Keep going starts a fresh session when it may.';

/**
 * feat/idle-projects: an interrupted keep going session ends as limit_reached (not a failure, and not a session that
 * says anything about progress). Marking it ends its recovery, so it is not resumed later either.
 */
function endAutomaticRun(run, project) {
  // Integration: the restart ended it, so its end reason is 'interrupted' (also for a run an older version let go of).
  db.prepare("UPDATE runs SET status = 'limit_reached', ended_at = COALESCE(ended_at, ?), error = ?, end_reason = COALESCE(end_reason, 'interrupted') WHERE id = ?").run(now(), KEEP_GOING_RESTARTED, run.id);
  console.log(redact(`Keep going session #${run.id} of project "${project?.name ?? run.project_id}" was interrupted by the restart and is not resumed.`));
  noteIfIdle(run.project_id);
}

/**
 * feat/agent-stand-in: an interrupted run whose agent is now out (and no other agent can take it) ends as
 * limit_reached (not a failure), and its request waits at the front of the queue, held until an agent can continue it.
 * Marking the run ends its recovery, so it is not resumed again.
 */
function waitAfterRestart(run, message, seq, waiting) {
  transaction(() => {
    // Integration: the restart ended it (end_reason 'interrupted', also for a run an older version let go of).
    db.prepare("UPDATE runs SET status = 'limit_reached', error = ?, end_reason = COALESCE(end_reason, 'interrupted') WHERE id = ?").run(redact(waiting.note), run.id);
    if (message) {
      const id = queueAtFront(run.project_id, `${RESTART_PROMPT}\n\nOriginal request:\n${message}`, attributionFields(attributionFromRow(run)), waiting.note);
      repointTickets(run.id, seq, id);
    }
    holdWaiting.run(waiting.note, run.project_id);
  });
  queueChanged(run.project_id);
  // feat/idle-projects: the interrupted work waits for an agent; the project is idle until then.
  noteIfIdle(run.project_id);
}
