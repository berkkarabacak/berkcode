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
import { getProject, setProjectFields, effectiveLimits, monthCost, budgetPaused, currentMonthKey, AGENTS, isSubscription } from './projects.js';
import { ensureStandardEntries, getEntry, memoryStore, parsePlan } from './memory.js';
import { buildPrompt, buildChatPrompt, chatTurnPrompt, progressFollowUp, sessionStamp, SYSTEM_APPEND, CHAT_SYSTEM_APPEND } from './prompt.js';
import { createRestorePoint, fingerprintFolder, diffFingerprints } from './restorePoints.js';
import { runClaudeConversation } from './agents/claude.js';
import { runKimiConversation, KIMI_RULES } from './agents/kimi.js';
import { runCodexConversation } from './agents/codex.js';
import { runGeminiConversation } from './agents/gemini.js';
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
const ADAPTERS = { claude: runClaudeConversation, kimi: runKimiConversation, codex: runCodexConversation, gemini: runGeminiConversation, openrouter: runOpenRouterConversation };
export const MAX_MESSAGE_LENGTH = 20_000;

/** projectId -> run context */
const active = new Map();
const folderOperations = new Set();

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
// conversation waits until the current run is over. After Stop, a failed run or a restart, waiting messages are
// held: they stay in the queue, but are only sent when the owner says so.

export const HELD_STOPPED = 'Not sent, because you pressed Stop.';
export const HELD_FAILED = 'Not sent, because the session before it ended with a problem.';
export const HELD_RESTART = 'Not sent, because the app was closed before it was its turn.';

const queueRows = db.prepare('SELECT * FROM chat_queue WHERE project_id = ? ORDER BY id');
const firstWaiting = db.prepare('SELECT * FROM chat_queue WHERE project_id = ? AND held_reason IS NULL ORDER BY id LIMIT 1');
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

/** The next waiting message, for the agent's pause; null when there is none or it must start a new conversation. */
function takeForPause(projectId) {
  const next = firstWaiting.get(projectId);
  if (!next || next.new_conversation) return null;
  deleteQueued.run(next.id);
  queueChanged(projectId);
  return next;
}

/** Holds the waiting messages (or the one with `id`). */
function holdQueued(projectId, reason, id = null) {
  const res = id
    ? db.prepare('UPDATE chat_queue SET held_reason = ? WHERE id = ? AND held_reason IS NULL').run(reason, id)
    : db.prepare('UPDATE chat_queue SET held_reason = ? WHERE project_id = ? AND held_reason IS NULL').run(reason, projectId);
  if (res.changes) queueChanged(projectId);
}

/** Starts a run with the first waiting message if the agent is free. Returns the run, or null. */
export function sendNextQueued(projectId) {
  projectId = Number(projectId);
  if (projectFolderBusy(projectId)) return null;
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
  deleteQueued.run(next.id);
  queueChanged(projectId, { started: { id: next.id, runId: r.runId, conversationId: r.conversationId, newConversation: Boolean(next.new_conversation) } });
  return r;
}

/**
 * A message from the owner: it starts the agent when the agent is free and nothing else waits, otherwise it joins
 * the queue. Returns the started run ({ runId, conversationId, status }) or { queued: true, item }.
 */
export function sendMessage(projectId, text, { newConversation = false, attribution = COMPUTER_ATTRIBUTION } = {}) {
  projectId = Number(projectId);
  if (projectFolderBusy(projectId) || firstWaiting.get(projectId)) {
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

/** After a restart nothing is sent by itself: messages that were still waiting are held. */
export function holdQueueAfterRestart() {
  db.prepare('UPDATE chat_queue SET held_reason = ? WHERE held_reason IS NULL').run(HELD_RESTART);
}

// Where each queued message was handed to the agent: queue item id -> { runId, seq } of its entry in the run's log.
// Lets a caller that waits for the reply to a message (src/controlMcp.js) find exactly that reply. Kept in memory,
// like those callers.
const deliveries = new Map();

export function queueDelivery(id) {
  return deliveries.get(Number(id)) ?? null;
}

function noteDelivery(id, runId, seq) {
  deliveries.set(Number(id), { runId, seq });
  if (deliveries.size > 2000) deliveries.delete(deliveries.keys().next().value);
}

// ---------- Starting and stopping ----------

const insertRun = db.prepare(`INSERT INTO runs(project_id, trigger, started_at, status, ended_at, error, agent, model, started_by_kind, started_by, started_by_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const insertLog = db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)');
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
  emit('run-updated', { projectId: project.id, runId, status: 'skipped' });
  return { runId, status: 'skipped', reason };
}

function capReached(project) {
  if (project.agent === 'openrouter') return budgetPaused('openrouter');
  if (AGENTS[project.agent].billing !== 'api') return false;
  const cap = getSetting('monthly_cap_usd');
  return budgetPaused() || (cap > 0 && monthCost() >= cap);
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
export function startRun(projectId, trigger = 'manual', { message = null, newConversation = false, queueId = null, attribution } = {}) {
  projectId = Number(projectId);
  let project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const by = attributionFields(attribution === undefined ? defaultAttribution(trigger) : attribution);

  if (active.has(projectId)) return recordSkipped(project, trigger, 'skipped: previous run still active', by);
  if (folderOperations.has(projectId)) return recordSkipped(project, trigger, 'skipped: project folder is busy', by);
  if (capReached(project)) {
    const reason = project.agent === 'openrouter'
      ? 'OpenRouter reached its monthly budget cap'
      : 'skipped: monthly budget cap reached';
    return recordSkipped(project, trigger, reason, by);
  }

  if (newConversation && (!project.fresh_pending || project.fresh_after_failure)) {
    setProjectFields(projectId, { fresh_pending: 1 });
    project = getProject(projectId);
  }
  const freshReason = freshSessionReason(project, undefined, { chat: Boolean(message) });
  const res = insertRun.run(projectId, trigger, now(), 'running', null, null, project.agent, effectiveLimits(project).model, by.started_by_kind, by.started_by, by.started_by_id);
  const runId = Number(res.lastInsertRowid);
  const conversationId = pickConversation(project, runId, freshReason, newConversation, Boolean(message));
  if (message) message = redactOpenRouter(message);
  db.prepare('UPDATE runs SET conversation_id = ?, user_message = ? WHERE id = ?').run(conversationId, message ? String(message) : null, runId);
  if (project.conversation_id !== conversationId) setProjectFields(projectId, { conversation_id: conversationId });

  const ctx = {
    runId,
    conversationId,
    freshReason,
    message: message ? String(message) : null,
    queueId,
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
  console.log(`Run #${runId} started for project "${project.name}" (${AGENTS[project.agent].label}, ${trigger}).`);

  executeRun(project, runId, ctx).catch((err) => console.error(`Run ${runId} crashed:`, redact(err.stack ?? err.message)));
  return { runId, conversationId, status: 'running' };
}

export function stopRun(projectId) {
  const ctx = active.get(Number(projectId));
  if (!ctx) return false;
  ctx.requestStop('stopped');
  return true;
}

/** Stops every active run (the app is closing) and resolves once all of them have been recorded (or after the timeout). */
export async function stopAllRuns(timeoutMs = 30_000) {
  for (const ctx of active.values()) ctx.requestStop('shutdown');
  const deadline = Date.now() + timeoutMs;
  while (active.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
}

// ---------- One run ----------

async function executeRun(project, runId, ctx) {
  const projectId = project.id;
  const agent = AGENTS[project.agent];
  const limits = effectiveLimits(project);
  const budget = sessionBudget(project, limits);
  const subscription = isSubscription(project.agent);
  const chat = Boolean(ctx.message);
  const startedMs = Date.now();
  let seq = 0;
  // A stuck agent stops by itself (src/stuck.js): no sign of work for a long time, or the same steps over and over.
  const quietMs = quietLimitMs();
  const repeats = repeatLimit();
  const loops = loopWatcher(repeats);
  let loopFound = null;
  const log = (type, content) => {
    const entry = { runId, projectId, seq: ++seq, ts: now(), type, content: redact(content) };
    insertLog.run(runId, entry.seq, entry.ts, type, entry.content);
    emit('log', { ...entry, conversationId: ctx.conversationId });
    ctx.touch();
    const found = loops.see(type, entry.content);
    if (found && !ctx.stopReason) {
      loopFound = found;
      ctx.requestStop('looping');
      log('warning', loopWarning(found, repeats));
    }
    return entry;
  };
  let inFlight = { message: ctx.message, seq: 0, limited: true };
  if (chat) {
    const entry = log('user', ctx.message);
    inFlight.seq = entry.seq;
    if (ctx.queueId) noteDelivery(ctx.queueId, runId, entry.seq);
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
    const pickAccount = () => unlessAbandoned(selectAccount(project.agent, { attempted, stopped: () => ctx.stopReason }), ctx);
    let account = subscription ? await pickAccount() : null;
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
    const previousSession = freshReason ? null : fresh.session_id;
    let accountChanged = Boolean(previousSession && account &&
      (fresh.session_account_id == null ? !account.is_main : fresh.session_account_id !== account.id));
    let resumeId = accountChanged ? null : previousSession;
    const baseline = resumeId ? fresh.session_cost_total || 0 : 0;

    // Claude gets the standing rules through its system prompt and ChatGPT as developer instructions; Kimi has no such
    // channel, so they lead the first prompt of a session (and every scheduled prompt, as before).
    const systemAppend = chat ? CHAT_SYSTEM_APPEND : SYSTEM_APPEND;
    const kimiRules = `${systemAppend.trim()}\n${KIMI_RULES}\n\n`;
    let followUpSent = false;
    // Between turns: first hand over messages the owner typed meanwhile, then make sure progress was recorded.
    const onTurnEnd = () => {
      if (ctx.stopReason) return null;
      const queued = takeForPause(projectId);
      if (queued) {
        const entry = log('user', queued.text);
        noteDelivery(queued.id, runId, entry.seq);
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

      const handoff = accountChanged ? handoffContext(projectId, ctx, inFlight.seq) : '';
      const githubNote = githubRun ? githubRun.prompt + '\n\n' : '';
      const buildFreshPrompt = (current) => githubNote + (project.agent === 'kimi' ? kimiRules : '') +
        (inFlight.message ? buildChatPrompt(current, inFlight.message) : buildPrompt(current)) + handoff;
      const freshPrompt = buildFreshPrompt(fresh);
      const prompt = resumeId && chat ? githubNote + chatTurnPrompt(fresh, ctx.message) : freshPrompt;
      log('prompt', prompt);
      r = await unlessAbandoned(ADAPTERS[project.agent]({
        ctx, projectId, folder: project.folder, limits: { ...limits, budgetUsd: budget.budgetUsd }, prompt, freshPrompt,
        freshPromptForTurn: () => buildFreshPrompt(getProject(projectId) ?? fresh),
        resumeId, runId, log, memoryWritten, onTurnEnd, systemAppend, home: account ? extraAccountHome(account) : undefined,
        initialTurnSteps, initialTurnLimited: inFlight.limited,
        onCost: (total, added) => {
          const wasPaused = budgetPaused('openrouter');
          transaction(() => {
            recordRunCost.run(total, runId);
            addOpenRouterSpend.run(currentMonthKey(), added);
          });
          if (!wasPaused && budgetPaused('openrouter')) emit('budget-paused', { agent: 'openrouter' });
        },
      }), ctx);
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
      // The old session could not be continued, so this run starts a new conversation.
      if (!project.github_repo) {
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
    clearTimeout(ctx.hardStopTimer);
    clearTimeout(ctx.abandonTimer);
    if (ctx.stopReason === 'stopped' || ctx.stopReason === 'shutdown') {
      status = 'stopped';
      error = ctx.stopReason === 'stopped' ? 'Stopped by the owner.' : 'Stopped because the app was closed.';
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
      const needsNote = chat ? anyChange : status !== 'success';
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

    if (error) log(status === 'stopped' ? 'warning' : 'error', error);

    let github = null;
    if (project.github_repo) {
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
        fields.consecutive_failures = latest.consecutive_failures + 1;
        // A session that ended with a problem is not continued: if the session itself is the cause (for example it
        // has grown too long for the model), every later run would fail the same way. Memory carries the state over.
        if (sessionId) fields.fresh_pending = 2;
        if (fields.consecutive_failures >= 3 && latest.enabled) {
          fields.enabled = 0;
          fields.paused_reason = `The schedule was paused after 3 failed runs in a row. Last problem: ${redact(error ?? 'unknown').slice(0, 300)}`;
        }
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

    // Messages still waiting start the next run. After Stop, a failure or when the app closes they are held instead.
    if (firstWaiting.get(projectId)) {
      if (ctx.stopReason === 'stopped') holdQueued(projectId, HELD_STOPPED);
      else if (ctx.stopReason === 'shutdown') holdQueued(projectId, HELD_RESTART);
      else if (quotaMessage) holdQueued(projectId, 'Not sent because the previous session reached the account’s usage limit.');
      else if (status === 'failed') holdQueued(projectId, HELD_FAILED);
      else {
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

/** Marks runs left in "running" state by a crash or power cut as failed. */
export function recoverInterruptedRuns() {
  db.prepare("UPDATE runs SET status = 'failed', ended_at = ?, error = 'The app was closed or the computer was turned off while this run was active.' WHERE status = 'running'").run(now());
}
