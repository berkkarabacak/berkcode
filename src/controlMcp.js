// Claude Code (or any other MCP client) can use this app as its team of sub-agents: an MCP server at /api/mcp with
// tools to manage projects and to chat with their agents, back and forth. The agents' work is paid by this app (its
// Claude API key or the owner's Kimi, ChatGPT and Gemini accounts).
//
// Waiting for replies: an agent can work for many minutes. A tool call waits for the reply for up to wait_seconds
// while its answer streams, so the client does not give up on it: a keep-alive comment every 15 seconds (an SSE line
// ": keepalive" that SSE readers skip), and progress notifications for clients that ask for them. When the agent is not
// done in time, the call returns a ticket that wait_for_reply takes up again.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { db } from './db.js';
import { attributionText, requestAttribution } from './attribution.js';
import { workingNow } from './usage.js';
import { bus, emit } from './events.js';
import { appVersion, isInside } from './paths.js';
import { getSetting } from './settings.js';
import { AGENTS, listProjects, getProject, monthCost, openRouterMonthCost, budgetPaused, isSubscription, KIMI_EFFORTS, CODEX_EFFORTS } from './projects.js';
import { checkOpenRouterKey, listOpenRouterModels } from './openrouterApi.js';
import {
  sendMessage, startRun, stopRun, activeRunId, queuedMessages, releaseQueued, removeQueued, clearQueue, queueDelivery, MAX_MESSAGE_LENGTH,
} from './runner.js';
import { listConversations, recentConversations, conversationRuns, conversationTitle } from './conversations.js';
import { listEntries, getEntry, memoryStore, ensureStandardEntries, normalizePath, parsePlan } from './memory.js';
import { listFiles } from './restorePoints.js';
import { finalMessage } from './replies.js';
import { repeatLimit } from './stuck.js';
import { listModels } from './anthropicApi.js';
import { subscriptionStatus } from './accounts.js';
import { MCP_PATH } from './auth.js';
import { SERVER_MODE } from './serverMode.js';

// Claude Code gives up on a call after 5 minutes without a progress notification (keep-alives do not count), and
// Claude's desktop and web apps after 240 seconds. Progress is only possible when the client asks for it, so longer
// waits are only for those clients. RUNNER_MCP_SILENT_MAX_WAIT (seconds) is for tests.
export const DEFAULT_WAIT = 200;
export const MAX_WAIT = 600;
const SILENT_MAX_WAIT = Number(process.env.RUNNER_MCP_SILENT_MAX_WAIT) || 280;
/**
 * How often an open answer gets a keep-alive comment, so that nothing in between (a proxy, a router, fetch's 300
 * seconds without a byte) takes a quiet wait for a dead one. RUNNER_MCP_KEEPALIVE_MS is for tests.
 */
const KEEP_ALIVE_MS = Number(process.env.RUNNER_MCP_KEEPALIVE_MS) || 15_000;
/** After its reply an agent may still be busy for a moment (its progress note): wait this long for the session's end. */
const SETTLE_MS = 30_000;
const PROGRESS_MS = 10_000;
const READ_LIMIT = 256 * 1024;
const LIST_LIMIT = 500;

const INSTRUCTIONS = `Claude Agent Runner gives you AI coding agents that work on projects for you. Choose Claude (Anthropic API key), Kimi (Kimi Code CLI), ChatGPT (Codex CLI, agent "codex"), Gemini (Google account, agent "gemini"), or OpenRouter (agent "openrouter", paid from the owner's OpenRouter credits). Their work uses the app's accounts. Use status to see which OpenRouter models support tools and pass the model ID to create_project.

A project is a folder that one agent works in, plus a memory (brief, plan, progress notes) that carries over between its sessions.

- Start with list_projects. Use create_project for new work, with the goal described in its brief.
- send_message gives a project's agent a task, an answer or a follow-up, and waits for its reply. If the agent is not done within the wait, you get a ticket: call wait_for_reply with it until the status is no longer "working" or "queued".
- A message continues the project's current conversation, so the agent remembers what was said; new_chat starts a fresh one. Messages sent while the agent works wait in its queue and are handed over in order.
- Never send a message again because a call failed, timed out or was cut off (for example "terminated"): it may have arrived, and the agent keeps working. Check with wait_for_reply (with the ticket or the project) or get_conversation first.
- Check the work: files (list and read the project's files), get_conversation (everything the agent said; a reply holds only its final message), and memory (the plan and the progress notes).
- For a GitHub project, a finished session's github field gives the pull request or explains why publishing failed. Use publish to retry or save edits made outside a session.
- stop interrupts an agent; undo puts a project folder back to how it was before a session.
- delete_project deletes a project: only one you created or the user named, and ask the user first unless they asked for it. Its files stay unless delete_files is true, and even then only a folder the app made itself is deleted.
- Agents work in their project folder with step and time limits per session (set_limits changes them). Claude and OpenRouter also have a budget per session and separate monthly caps. The app stops sessions that seem stuck or keep repeating the same work. Use status to see the checks and this month's spending against each cap.
- The app is shared by its owner with family and friends: only work on projects the user named or that you created, and ask the user before undo or turning a schedule on.

The full guide: CLAUDE_CODE.md in https://github.com/berkkarabacak/berkcode`;

const asText = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const clip = (s, max) => (s && s.length > max ? `${s.slice(0, max)}… (${s.length - max} more characters)` : s);
const drop = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const clampWait = (s) => Math.max(0, Math.min(MAX_WAIT, Number.isFinite(Number(s)) ? Number(s) : DEFAULT_WAIT));
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const scheduleText = (s) => `${s.schedule_text}${s.enabled ? '' : ' (off)'}`;
const OUTCOMES = { success: 'done', running: 'working' };
const outcome = (status) => OUTCOMES[status] ?? status;
const queueItem = (m) => drop({ id: m.id, text: clip(m.text, 300), starts_new_chat: m.new_conversation || undefined, held: m.held_reason });

const projectRef = z.union([z.number().int(), z.string().min(1)]).describe('The project: its id, or its name');
const waitField = z
  .number()
  .min(0)
  .max(MAX_WAIT)
  .optional()
  .describe(
    `How long to wait for the reply, in seconds (default ${DEFAULT_WAIT}, at most ${MAX_WAIT}; at most ${SILENT_MAX_WAIT} for a client that asks for no progress notifications). The call returns as soon as the reply is there, or with a ticket for wait_for_reply when the time is up: the agent keeps working.`
  );
const scheduleField = z
  .union([
    z.object({ type: z.literal('interval'), minutes: z.number().int().describe('15, 30, 60, 120, 180, 240, 360, 480 or 720') }),
    z.object({ type: z.literal('hours'), every: z.number().int().min(1).max(24), minute: z.number().int().min(0).max(59).optional() }),
    z.object({ type: z.literal('daily'), time: z.string().describe('HH:MM, 24-hour clock') }),
    z.object({ type: z.literal('weekdays'), days: z.array(z.number().int().min(0).max(6)).describe('0 = Sunday … 6 = Saturday'), time: z.string().describe('HH:MM') }),
    z.object({ type: z.literal('cron'), expr: z.string().describe('A five-field cron expression') }),
  ])
  .describe("When the agent works on the project by itself (in the project's time zone, Europe/Istanbul unless changed in the app)");

// The same ranges as the app's own defaults (src/settings.js); 0 means no limit.
const stepsField = z.number().int().min(0).max(500);
const minutesField = z.number().int().min(0).max(24 * 60);
const NO_LIMIT = 'no limit';
/** A project's limits per session, including a budget for billed agents. */
const limitsOf = (agent, limits) =>
  drop({ steps: limits.maxTurns ?? NO_LIMIT, minutes: limits.maxMinutes ?? NO_LIMIT, budget_usd: isSubscription(agent) ? undefined : limits.budgetUsd ?? NO_LIMIT });
const LIMIT_NEXT =
  'Its changes so far are in the folder. Send a message such as "Continue where you stopped." to let it go on; set_limits gives the next sessions more steps or minutes.';
const STUCK_NEXT =
  'Its changes so far are in the folder. Look at get_conversation to see where it got stuck, then send a message that tells it what to do differently (for example: give a long command a timeout, do not start a server that keeps running, or try another way).';
/** What to do after a session stopped at a limit, or because it seemed stuck. */
function nextAfter(row) {
  if (row.status !== 'limit_reached') return undefined;
  if (/seemed stuck/.test(row.error ?? '')) return STUCK_NEXT;
  return /^(Step|Time) limit/.test(row.error ?? '') ? LIMIT_NEXT : undefined;
}

/** Why delete_project did not delete a project (err.refusal from deleteProjectFromApp in server.js), and what to do. */
const DELETE_REFUSALS = {
  working: {
    reason: 'Its agent is working.',
    next: (p) => `Wait for it with wait_for_reply (project ${p.id}), or stop it with stop; then delete the project.`,
  },
  queued: {
    reason: 'Messages wait in its queue.',
    next: (p) =>
      `See them with queue (project ${p.id}, action "list"). Send held ones with "send_held" and wait for the replies, or take them out with "remove" or "clear" (ask the user first for messages you did not send); then delete the project.`,
  },
  in_use: {
    reason: 'Its folder is in use by a window or program, so nothing was deleted.',
    next: () => 'Try again once nothing has the folder open, or delete the project with delete_files false: its files then stay.',
  },
};

/**
 * A project by its id, its name, or a unique part of its name. A number is never a part of a name: a project that was
 * deleted, or got a new number in a restore, must not lead to another project whose name holds those digits.
 */
function resolveProject(ref) {
  const all = listProjects();
  const wanted = String(ref ?? '').trim();
  const names = (list) => list.map((x) => `${x.id} "${x.name}"`).join(', ');
  const number = /^\d+$/.test(wanted);
  let p = number ? all.find((x) => x.id === Number(wanted)) : null;
  if (!p && wanted) {
    const name = wanted.toLowerCase();
    let matches = all.filter((x) => x.name.toLowerCase() === name);
    if (number && !matches.length) {
      throw new Error(`There is no project ${wanted}: it was deleted, or it got a new number when a backup was restored. Projects: ${names(all) || 'none yet'}.`);
    }
    if (!matches.length) matches = all.filter((x) => x.name.toLowerCase().includes(name));
    if (matches.length > 1) throw new Error(`Several projects match "${wanted}": ${names(matches)}. Use the id.`);
    [p] = matches;
  }
  if (!p) throw new Error(`There is no project "${wanted}". Projects: ${names(all) || 'none yet'}.`);
  return getProject(p.id);
}

function itemsIn(folder) {
  try {
    return fs.readdirSync(folder).length;
  } catch {
    return 0;
  }
}

function filesChanged(changed) {
  if (!changed) return undefined;
  const list = (k) => (changed[k]?.length ? changed[k].slice(0, 50) : undefined);
  const out = drop({ added: list('added'), changed: list('changed'), removed: list('removed') });
  return Object.keys(out).length ? out : 'none';
}

// ---------- Sessions and replies ----------

const getRun = db.prepare('SELECT * FROM runs WHERE id = ?');
const lastRun = db.prepare("SELECT * FROM runs WHERE project_id = ? AND status != 'skipped' ORDER BY id DESC LIMIT 1");
const runLogs = db.prepare('SELECT seq, ts, type, content FROM run_logs WHERE run_id = ? ORDER BY seq');
const firstUserSeq = db.prepare("SELECT MIN(seq) AS seq FROM run_logs WHERE run_id = ? AND type = 'user'");

/** What a caller wants to know about a session (one run of an agent). */
function sessionFacts(run, helpers) {
  const by = { started_by: attributionText(run) };
  if (run.status === 'running') return { id: run.id, status: 'still running', conversation_id: run.conversation_id ?? undefined, ...by };
  const row = helpers.runRow(run);
  return drop({
    id: run.id,
    status: outcome(run.status),
    ...by,
    conversation_id: run.conversation_id,
    duration_seconds: row.duration_ms == null ? undefined : Math.round(row.duration_ms / 1000),
    steps: row.turns,
    cost_usd: isSubscription(row.agent) ? undefined : row.cost_usd,
    files_changed: filesChanged(row.changed_files),
    github: row.github ?? undefined,
    error: row.status === 'success' ? undefined : row.error,
    next: nextAfter(row),
  });
}

/**
 * The agent's part of a session after the message at log entry `seq`: up to its finished reply (both agents log a
 * result starting with "Finished" when a reply is complete) or the next message. `more`: a later message follows.
 */
function turnAfter(logs, seq) {
  const after = logs.filter((l) => l.seq > seq);
  for (let i = 0; i < after.length; i++) {
    if (after[i].type === 'user') return { turn: after.slice(0, i), answered: true, more: true };
    if (after[i].type === 'result' && after[i].content.startsWith('Finished')) {
      return { turn: after.slice(0, i + 1), answered: true, more: after.slice(i + 1).some((l) => l.type === 'user') };
    }
  }
  return { turn: after, answered: false, more: false };
}

/** The reply is only the agent's final message (src/replies.js); `earlier` counts what it said before it. */
function describeTurn(turn) {
  const { text, earlier } = finalMessage(turn);
  return {
    reply: text,
    earlier,
    toolCalls: turn.filter((l) => l.type === 'tool' || l.type === 'memory').length,
    notes: turn.filter((l) => l.type === 'warning' || l.type === 'error').map((l) => clip(l.content, 1000)),
  };
}

/** A session on the standing task has no message: its first turn starts at the beginning of its log. */
const firstTurn = (logs) => turnAfter(logs, 0).turn;

/** Tells the client that `field` holds only the agent's final message, when the agent said more before it. */
const earlierMessages = (field, earlier) =>
  earlier ? { earlier_messages: earlier, note: `${field} is only the agent's final message. get_conversation shows the whole turn, with what it said while it worked.` } : {};

// ---------- Waiting ----------

// A ticket: { id, kind, projectId, ... }. kind "message": a message that started run `runId`, or waited in the queue
// as item `queueId`. kind "run": a session on the standing task (`runId`). kind "idle" (no id): the project's agent
// until it has nothing left to do.
const tickets = new Map();

function newTicket(data) {
  const id = `t_${crypto.randomBytes(5).toString('hex')}`;
  tickets.set(id, { id, ...data });
  if (tickets.size > 1000) tickets.delete(tickets.keys().next().value);
  return tickets.get(id);
}

/**
 * Where the work behind a ticket stands. state "final": nothing changes any more without the caller doing something;
 * "settling": the reply is complete, but the session is still finishing; "waiting": the agent is not done yet.
 */
function checkTicket(t, helpers) {
  const p = getProject(t.projectId);
  if (!p) return { state: 'final', data: { status: 'gone', note: 'The project was deleted.' } };
  const base = { project: p.name, project_id: p.id };
  const final = (data) => ({ state: 'final', data: drop({ ...base, ...data }) });
  const waiting = (data) => ({
    state: 'waiting',
    data: drop({ ...base, ...data, ticket: t.id, next: t.id ? `Call wait_for_reply with ticket "${t.id}".` : `Call wait_for_reply with project ${p.id} again.` }),
  });

  if (t.kind === 'message') {
    const at = t.queueId != null ? queueDelivery(t.queueId) : { runId: t.runId, seq: firstUserSeq.get(t.runId)?.seq };
    const run = at?.seq != null ? getRun.get(at.runId) : null;
    if (run) {
      const { turn, answered, more } = turnAfter(runLogs.all(run.id), at.seq);
      const { reply, earlier, toolCalls, notes } = describeTurn(turn);
      if (p.github_repo && run.status === 'running' && answered) {
        return waiting({ status: 'working', latest_message: reply, note: 'The agent replied. The session and GitHub save are still finishing.' });
      }
      if (answered || run.status !== 'running') {
        const data = drop({
          ...base,
          status: answered ? 'done' : outcome(run.status),
          reply: reply || (answered ? '(the agent gave no text reply)' : undefined),
          ...earlierMessages('reply', earlier),
          tool_calls: toolCalls || undefined,
          notes,
          session: sessionFacts(run, helpers),
        });
        return { state: answered && run.status === 'running' && !more ? 'settling' : 'final', data };
      }
      // Only the latest message: the whole reply comes once it is complete, so waiting does not repeat it.
      const latest = turn.filter((l) => l.type === 'assistant').at(-1)?.content;
      return waiting({ status: 'working', tool_calls_so_far: toolCalls, latest_message: clip(latest, 1500), session: { id: run.id, status: 'running' } });
    }
    if (t.queueId != null) {
      const queue = queuedMessages(p.id);
      const item = queue.find((m) => m.id === t.queueId);
      if (item?.held_reason) {
        return final({
          status: 'held',
          queue_item_id: item.id,
          reason: item.held_reason,
          next: `Send it with the queue tool (action "send_held", item_id ${item.id}) and then call wait_for_reply with the same ticket, or remove it.`,
        });
      }
      if (item) {
        const position = queue.filter((m) => !m.held_reason).findIndex((m) => m.id === item.id) + 1;
        return waiting({ status: 'queued', position_in_queue: position, note: 'The agent is busy; the message waits in its queue and is handed over in order.' });
      }
      return final({ status: 'removed', note: 'The message was taken out of the queue before the agent got it (in the app, or with the queue tool).' });
    }
    return final({ status: 'unknown', note: 'The message was not found. Look with get_conversation.' });
  }

  if (t.kind === 'run') {
    const run = getRun.get(t.runId);
    if (!run) return final({ status: 'unknown', note: 'The session was not found.' });
    const logs = runLogs.all(run.id);
    if (run.status === 'running') {
      return waiting({ status: 'working', latest_message: clip(logs.filter((l) => l.type === 'assistant').at(-1)?.content, 2000), session: { id: run.id, status: 'running' } });
    }
    // An agent's summary is only its very last text (Kimi's maybe just the last piece of it): the log comes first.
    const { reply, earlier } = describeTurn(firstTurn(logs));
    return final({ status: outcome(run.status), reply: reply || run.summary || '(no text reply)', ...earlierMessages('reply', earlier), session: sessionFacts(run, helpers) });
  }

  // "idle": the project's agent, until it has nothing left to do.
  const activeId = activeRunId(p.id);
  const queue = queuedMessages(p.id);
  const waitingCount = queue.filter((m) => !m.held_reason).length;
  if (activeId || waitingCount) {
    const run = activeId ? getRun.get(activeId) : null;
    const latest = run ? runLogs.all(run.id).filter((l) => l.type === 'assistant').at(-1)?.content : undefined;
    return waiting({ status: 'working', latest_message: clip(latest, 2000), queued_messages: waitingCount || undefined, session: run ? { id: run.id, status: 'running' } : undefined });
  }
  const last = lastRun.get(p.id);
  if (!last) return final({ status: 'idle', note: 'The agent has not worked on this project yet.' });
  const logs = runLogs.all(last.id);
  const lastMessage = logs.filter((l) => l.type === 'user').at(-1);
  const { reply, earlier } = describeTurn(lastMessage ? turnAfter(logs, lastMessage.seq).turn : firstTurn(logs));
  return final({
    status: 'idle',
    last_message: clip(lastMessage?.content, 2000),
    last_reply: reply || last.summary || logs.filter((l) => l.type === 'assistant').at(-1)?.content,
    ...earlierMessages('last_reply', earlier),
    session: sessionFacts(last, helpers),
    held_messages: queue.filter((m) => m.held_reason).length || undefined,
  });
}

/** Resolves on the next event of the project (a log line, a session or queue change), after `ms`, or on abort. */
function nextChange(projectId, ms, signal) {
  return new Promise((resolve) => {
    const started = Date.now();
    let timer = null;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bus.off('event', onEvent);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const onEvent = (ev) => {
      if (ev?.data?.projectId !== projectId) return;
      // Let a burst of events (log lines) settle, and look again at most about once a second.
      bus.off('event', onEvent);
      clearTimeout(timer);
      timer = setTimeout(done, Math.max(250, 1000 - (Date.now() - started)));
    };
    timer = setTimeout(done, Math.max(0, ms));
    bus.on('event', onEvent);
    signal?.addEventListener('abort', done);
  });
}

function progressText(data) {
  if (data.status === 'queued') return 'The message waits in the queue.';
  if (data.status === 'done') return 'The agent replied; its session is finishing.';
  const calls = data.tool_calls_so_far;
  return `The agent is working${calls ? ` (${calls} tool call${calls === 1 ? '' : 's'} so far)` : ''}…`;
}

async function waitFor(t, seconds, extra, helpers) {
  const token = extra?._meta?.progressToken;
  const asked = clampWait(seconds);
  const allowed = token === undefined ? Math.min(asked, SILENT_MAX_WAIT) : asked;
  const deadline = Date.now() + allowed * 1000;
  // A shorter wait than asked for is said in the answer, so the client does not take it for a failure.
  const capped = (data) =>
    allowed < asked
      ? { ...data, wait_note: `Waited ${allowed} of the ${asked} seconds asked for: without progress notifications a call waits at most ${SILENT_MAX_WAIT} seconds. The agent keeps working.` }
      : data;
  let progress = 0;
  let lastProgress = 0;
  let settleUntil = null;
  for (;;) {
    const { state, data } = checkTicket(t, helpers);
    if (state === 'final') return data;
    const at = Date.now();
    if (state === 'settling') {
      settleUntil ??= Math.min(deadline, at + SETTLE_MS);
      if (at >= settleUntil) return data;
    }
    if (at >= deadline || extra?.signal?.aborted) return state === 'waiting' ? capped(data) : data;
    if (token !== undefined && at - lastProgress >= 5000) {
      // Tells clients that watch for signs of life (Claude Code) that the call is still working.
      lastProgress = at;
      extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++progress, message: progressText(data) } }).catch(() => {});
    }
    await nextChange(t.projectId, Math.min(PROGRESS_MS, (settleUntil ?? deadline) - at), extra?.signal);
  }
}

// ---------- The tools ----------

async function knownModels(agent) {
  if (agent === 'claude') {
    const r = await listModels().catch(() => null);
    return r?.source === 'api' ? r.models.map((m) => m.id) : null;
  }
  const s = await subscriptionStatus(agent).catch(() => null);
  return s?.loggedIn && s.models?.length ? s.models.map((m) => m.id) : null;
}

/** A subscription agent's readiness, as status shows it. */
const readiness = (s) =>
  s
    ? drop({ ready: Boolean(s.installed && s.loggedIn), default_model: s.preferredModel, models: s.models?.map((m) => m.id), problem: s.installed && s.loggedIn ? undefined : s.message })
    : { ready: false };

function buildServer(helpers) {
  const server = new McpServer({ name: 'agent-runner', version: appVersion() }, { instructions: INSTRUCTIONS });
  const tool = (name, description, inputSchema, run, annotations) =>
    server.registerTool(name, { description, inputSchema, ...(annotations ? { annotations } : {}) }, async (args, extra) => asText(await run(args, extra)));
  const readOnly = { readOnlyHint: true };

  tool(
    'status',
    "Agent readiness, models, monthly spending and caps for Claude and OpenRouter, and which projects are working now.",
    {},
    async () => {
      const [kimi, codex, gemini, claudeModels, openrouter, openRouterModels] = await Promise.all([
        ...['kimi', 'codex', 'gemini'].map((agent) => subscriptionStatus(agent).catch(() => null)), listModels().catch(() => null),
        checkOpenRouterKey(), getSetting('openrouter_key') ? listOpenRouterModels().catch(() => null) : null,
      ]);
      const projects = listProjects();
      return {
        app: `Claude Agent Runner ${appVersion()}${SERVER_MODE ? ' (web version)' : ''}`,
        claude: drop({
          ready: Boolean(getSetting('api_key')),
          default_model: getSetting('default_model'),
          models: claudeModels?.models?.map((m) => m.id),
          spent_this_month_usd: round2(monthCost()),
          monthly_cap_usd: getSetting('monthly_cap_usd'),
          paused_by_cap: budgetPaused() || undefined,
        }),
        kimi: readiness(kimi),
        codex: readiness(codex),
        gemini: readiness(gemini),
        openrouter: drop({
          ready: openrouter.ok && !budgetPaused('openrouter'),
          problem: openrouter.ok ? undefined : openrouter.message,
          default_model: openRouterModels?.default_model,
          models: openRouterModels?.models.map((m) => m.id),
          spent_this_month_usd: openRouterMonthCost(),
          monthly_cap_usd: getSetting('openrouter_monthly_cap_usd'),
          paused_by_cap: budgetPaused('openrouter') || undefined,
          key_limit_remaining_usd: openrouter.remaining,
        }),
        stuck_check: {
          minutes_without_work: getSetting('stuck_minutes') || 'off',
          same_step_times_in_a_row: repeatLimit() || 'off',
        },
        projects: projects.length,
        working_now: workingNow().filter((w) => w.run_id != null).map((w) => ({
          id: w.project_id,
          name: w.project,
          started_at: w.since,
          started_by: w.started_by_label,
        })),
      };
    },
    readOnly
  );

  tool(
    'list_projects',
    'All projects with their agent, model, schedule, queued messages and last session.',
    {},
    async () =>
      listProjects().map((p) => {
        const s = helpers.projectSummary(p);
        return drop({
          id: p.id,
          name: p.name,
          agent: p.agent,
          model: p.agent === 'openrouter' ? p.model || s.last_run?.model : undefined,
          github_repo: p.github_repo ?? undefined,
          github_base: p.github_base ?? undefined,
          working: Boolean(s.active_run_id),
          queued_messages: s.queued.length || undefined,
          schedule: scheduleText(s),
          next_scheduled_session: p.enabled ? s.next_run : undefined,
          last_session: s.last_run ? { id: s.last_run.id, status: outcome(s.last_run.status), started_at: s.last_run.started_at } : undefined,
        });
      }),
    readOnly
  );

  tool(
    'get_project',
    "One project in detail with its agent, model, folder, schedule, limits per session, memory plan, queue and recent conversations.",
    { project: projectRef },
    async ({ project }) => {
      const p = resolveProject(project);
      ensureStandardEntries(p.id);
      const s = helpers.projectSummary(p);
      return drop({
        id: p.id,
        name: p.name,
        agent: p.agent,
        model: p.model || (p.agent === 'openrouter' ? s.last_run?.model : undefined),
        effort: p.effort || undefined,
        github_repo: p.github_repo ?? undefined,
        github_base: p.github_base ?? undefined,
        folder: p.folder,
        working: Boolean(s.active_run_id),
        active_session: s.active_run_id ?? undefined,
        schedule: scheduleText(s),
        paused_reason: p.paused_reason || undefined,
        limits_per_session: limitsOf(p.agent, s.limits),
        spent_this_month_usd: isSubscription(p.agent) ? undefined : round2(s.month_cost),
        plan: parsePlan(getEntry(p.id, '/memories/plan.md')?.content).map((x) => `[${x.status}] ${x.text}`),
        queue: s.queued.map(queueItem),
        current_conversation_id: p.conversation_id ?? undefined,
        conversations: recentConversations(p.id, 8).map((c) => ({ id: c.id, title: c.title, sessions: c.runs, last_active: c.last_active })),
      });
    },
    readOnly
  );

  tool(
    'create_project',
    'Creates a project for an agent to work on. Describe what should be built in the brief: the agent reads it at the start of every session. The agent only works when you send it a message, unless schedule_on is true.',
    {
      name: z.string().min(1).max(80).describe('A short name, for example "Invoice tool"'),
      agent: z
        .enum(Object.keys(AGENTS))
        .describe("claude uses Anthropic. kimi, codex and gemini use the owner's Kimi, ChatGPT and Google accounts. openrouter uses the owner's OpenRouter credits."),
      brief: z.string().min(15).describe('What should be built, in plain words: the goal, the requirements, the constraints'),
      repo: z.string().optional().describe('GitHub owner/name or a github.com URL. The app clones it and publishes changes to a pull request per chat.'),
      base: z.string().optional().describe("Base branch for the pull requests (defaults to the repository's default branch)"),
      folder: z
        .string()
        .optional()
        .describe(SERVER_MODE ? 'Not used in the web version: the app chooses the folder' : "A full path for the project's folder (default: a new folder in the app's projects folder)"),
      schedule: scheduleField.optional(),
      schedule_on: z.boolean().optional().describe('Let the agent also work by itself on the schedule (default false)'),
      model: z.string().optional().describe('A model id from status (default: the best available)'),
      effort: z
        .enum([...new Set([...KIMI_EFFORTS, ...CODEX_EFFORTS])])
        .optional()
        .describe(`Thinking effort for kimi (${KIMI_EFFORTS.join(', ')}, default max) or codex (${CODEX_EFFORTS.join(', ')}, as offered by the model, default high).`),
      steps: stepsField.optional().describe("Steps (tool calls) per session, 1 to 500, or 0 for no limit (default: the app's setting)"),
      minutes: minutesField.optional().describe("Minutes per session, 1 to 1440, or 0 for no limit (default: the app's setting)"),
    },
    async ({ name, agent, brief, folder, repo, base, schedule, schedule_on, model, effort, steps, minutes }) => {
      if (model && agent !== 'openrouter') {
        const known = await knownModels(agent);
        if (known && !known.includes(model)) throw new Error(`There is no ${agent} model "${model}". Available: ${known.join(', ')}.`);
      }
      let created = await helpers.createProjectFromBody(
        { name, agent, brief, folder, repo, base, model, effort, schedule: schedule ?? { type: 'daily', time: '09:00' }, enabled: Boolean(schedule_on) },
        { appFolder: true, changedBy: 'Claude Code', attribution: helpers.attribution }
      );
      if (steps !== undefined || minutes !== undefined) {
        created = await helpers.updateProjectFromBody(getProject(created.id), drop({ turn_limit: steps, max_minutes: minutes }));
      }
      console.log(`Claude Code created the project "${created.name}" (${created.agent}).`);
      // A folder the app chose is always new or empty; a folder given here may hold files already (say, a deleted
      // project's): say so, rather than let the agent start in them unnoticed.
      const found = created.folder_by_app || created.github_repo ? 0 : itemsIn(created.folder);
      return drop({
        created: true,
        id: created.id,
        name: created.name,
        agent: created.agent,
        model: created.agent === 'openrouter' ? created.model : undefined,
        folder: created.folder,
        github_repo: created.github_repo ?? undefined,
        github_base: created.github_base ?? undefined,
        note: found ? `This folder already held ${found} item${found === 1 ? '' : 's'}: the agent works with what is there.` : undefined,
        schedule: scheduleText(created),
        limits_per_session: limitsOf(created.agent, created.limits),
        next: `Give the agent its first task with send_message (project ${created.id}).`,
      });
    }
  );

  tool(
    'set_schedule',
    "Turns a project's schedule on or off, or changes when its agent works on the project by itself.",
    { project: projectRef, on: z.boolean().optional(), schedule: scheduleField.optional() },
    async ({ project, on, schedule }) => {
      const p = resolveProject(project);
      const body = {};
      if (schedule) body.schedule = schedule;
      if (on !== undefined) body.enabled = on;
      if (!Object.keys(body).length) throw new Error('Give "on", "schedule", or both.');
      const s = await helpers.updateProjectFromBody(p, body);
      console.log(`Claude Code changed the schedule of the project "${s.name}": ${scheduleText(s)}.`);
      return drop({ project: s.name, schedule: scheduleText(s), next_scheduled_session: s.enabled ? s.next_run : undefined });
    }
  );

  tool(
    'set_limits',
    "Changes a project's limits per session: how many steps (tool calls) its agent may take, and how many minutes a session may last. A session that reaches a limit stops; its changes stay in the folder and a message lets it go on. 0 means no limit; \"default\" goes back to the app's setting. A session that is working now keeps the limits it started with. The owner changes Claude and OpenRouter budgets in the app.",
    {
      project: projectRef,
      steps: z.union([stepsField, z.literal('default')]).optional().describe('1 to 500, 0 for no limit, or "default"'),
      minutes: z.union([minutesField, z.literal('default')]).optional().describe('1 to 1440, 0 for no limit, or "default"'),
    },
    async ({ project, steps, minutes }) => {
      const p = resolveProject(project);
      const body = {};
      if (steps !== undefined) body.turn_limit = steps === 'default' ? null : steps;
      if (minutes !== undefined) body.max_minutes = minutes === 'default' ? null : minutes;
      if (!Object.keys(body).length) throw new Error('Give "steps", "minutes", or both.');
      const s = await helpers.updateProjectFromBody(p, body);
      const limits = limitsOf(p.agent, s.limits);
      console.log(`Claude Code changed the limits of the project "${s.name}": ${limits.steps} steps, ${limits.minutes} minutes per session.`);
      return drop({
        project: s.name,
        limits_per_session: limits,
        note: s.active_run_id ? 'The session that is working now keeps the limits it started with; the new ones apply from the next session.' : undefined,
      });
    }
  );

  tool(
    'send_message',
    "Sends a message to a project's agent (a task, an answer to its question, a follow-up) and waits for its reply. It continues the project's current conversation unless new_chat is true. If the agent is busy, the message waits in its queue and is handed over in order. If the reply is not there within wait_seconds, you get a ticket for wait_for_reply.",
    {
      project: projectRef,
      message: z.string().min(1).max(MAX_MESSAGE_LENGTH),
      new_chat: z.boolean().optional().describe('Start a fresh conversation (a fresh agent session; it still knows the project from its memory)'),
      wait_seconds: waitField,
    },
    async ({ project, message, new_chat, wait_seconds }, extra) => {
      const p = resolveProject(project);
      const text = message.trim();
      if (!text) throw new Error('The message is empty.');
      // Starting the agent needs it to be ready; a message that only joins the queue does not.
      if (!activeRunId(p.id)) await helpers.ensureAgentReady(p);
      const r = sendMessage(p.id, text, { newConversation: Boolean(new_chat), attribution: helpers.attribution });
      if (r.status === 'skipped') throw new Error(`The message was not sent: ${r.reason.replace(/^skipped: /, '')}.`);
      console.log(`Claude Code sent a message to the project "${p.name}"${r.queued ? ' (it waits in the queue)' : ''}.`);
      const t = newTicket(r.queued ? { kind: 'message', projectId: p.id, queueId: r.item.id } : { kind: 'message', projectId: p.id, runId: r.runId });
      return waitFor(t, wait_seconds, extra, helpers);
    }
  );

  tool(
    'wait_for_reply',
    "Waits for a reply that was not there yet: give the ticket you got. Without a ticket (for example after a call failed, or after the app restarted), give the project: it waits until the project's agent has nothing left to do, then shows its last reply.",
    { ticket: z.string().optional(), project: projectRef.optional(), wait_seconds: waitField },
    async ({ ticket, project, wait_seconds }, extra) => {
      if (ticket?.trim()) {
        const t = tickets.get(ticket.trim());
        if (!t) throw new Error(`Unknown ticket "${ticket}". Tickets do not survive a restart of the app: call wait_for_reply with the project instead, or read the reply with get_conversation.`);
        return waitFor(t, wait_seconds, extra, helpers);
      }
      if (project == null) throw new Error('Give the ticket you got, or the project.');
      return waitFor({ kind: 'idle', projectId: resolveProject(project).id }, wait_seconds, extra, helpers);
    },
    readOnly
  );

  tool(
    'get_conversation',
    "The messages of a project's conversation (by default the current one), session by session: what was asked, everything the agent said (also while it worked), and each session's starter, outcome, cost and changed files.",
    {
      project: projectRef,
      conversation_id: z.number().int().optional(),
      last_sessions: z.number().int().min(1).max(30).optional().describe('How many of the latest sessions (default 5)'),
    },
    async ({ project, conversation_id, last_sessions }) => {
      const p = resolveProject(project);
      const cid = conversation_id ?? p.conversation_id;
      if (!cid) return { project: p.name, note: 'There is no conversation yet. Start one with send_message.' };
      const { runs, earlier } = conversationRuns(p.id, cid, { limit: last_sessions ?? 5 });
      if (!runs.length) throw new Error(`The project "${p.name}" has no conversation ${cid}.`);
      return drop({
        project: p.name,
        conversation_id: cid,
        title: conversationTitle(cid),
        current: p.conversation_id === cid,
        earlier_sessions_not_shown: earlier || undefined,
        sessions: runs.map((run) =>
          drop({
            ...sessionFacts(run, helpers),
            started_at: run.started_at,
            messages: runLogs
              .all(run.id)
              .filter((l) => l.type === 'user' || l.type === 'assistant')
              .map((l) => ({ from: l.type === 'user' ? 'user' : 'agent', text: clip(l.content, 6000) })),
          })
        ),
      });
    },
    readOnly
  );

  tool(
    'stop',
    'Stops the agent of a project right away. Its changes so far stay (undo reverts them); messages waiting in its queue are kept, but held until you send them.',
    { project: projectRef },
    async ({ project }) => {
      const p = resolveProject(project);
      const stopped = stopRun(p.id);
      if (stopped) console.log(`Claude Code stopped the agent of the project "${p.name}".`);
      return { project: p.name, stopped, note: stopped ? 'The agent stops within a few seconds.' : 'The agent was not working.' };
    }
  );

  tool(
    'run_now',
    "Starts a session on the project's standing task (what the schedule would do: continue the plan), without a message, and waits for it like send_message.",
    { project: projectRef, wait_seconds: waitField },
    async ({ project, wait_seconds }, extra) => {
      const p = resolveProject(project);
      if (activeRunId(p.id)) throw new Error(`The agent of "${p.name}" is already working. Wait for it with wait_for_reply (project ${p.id}), or stop it.`);
      await helpers.ensureAgentReady(p);
      const r = startRun(p.id, 'manual', { attribution: helpers.attribution });
      if (r.status === 'skipped') throw new Error(`Not started: ${r.reason.replace(/^skipped: /, '')}.`);
      console.log(`Claude Code started a session on the project "${p.name}".`);
      return waitFor(newTicket({ kind: 'run', projectId: p.id, runId: r.runId }), wait_seconds, extra, helpers);
    }
  );

  tool(
    'queue',
    "The messages waiting for a project's agent. list: show them. send_held: send messages that were held (after Stop, a failure or a restart of the app), all of them or the one with item_id. remove: take one out. clear: remove all.",
    { project: projectRef, action: z.enum(['list', 'send_held', 'remove', 'clear']), item_id: z.number().int().optional() },
    async ({ project, action, item_id }) => {
      const p = resolveProject(project);
      if (action === 'send_held') {
        if (!activeRunId(p.id)) await helpers.ensureAgentReady(p);
        if (!releaseQueued(p.id, item_id ?? null)) throw new Error(item_id == null ? 'There is no held message to send.' : 'That message is not held: it was sent or removed.');
      } else if (action === 'remove') {
        if (item_id == null) throw new Error('Give the item_id of the message to remove.');
        if (!removeQueued(p.id, item_id)) throw new Error('That message is no longer in the queue: the agent already has it.');
      } else if (action === 'clear') {
        clearQueue(p.id);
      }
      return {
        project: p.name,
        queue: queuedMessages(p.id).map(queueItem),
        ...(action === 'send_held' ? { note: 'Wait for the replies with wait_for_reply (the tickets you got, or the project).' } : {}),
      };
    }
  );

  tool(
    'memory',
    "The agent's memory for a project: /memories/brief.md (what to build), /memories/plan.md (the checklist), /memories/progress.md (a note per session), /memories/decisions.md, and notes. read without a path lists the entries. write replaces an entry: use it to steer the agent, for example by changing the brief or the plan.",
    { project: projectRef, action: z.enum(['read', 'write']), path: z.string().optional().describe('For example /memories/plan.md'), content: z.string().optional() },
    async ({ project, action, path: entryPath, content }) => {
      const p = resolveProject(project);
      ensureStandardEntries(p.id);
      if (action === 'read' && !entryPath) {
        return { project: p.name, entries: listEntries(p.id).map((e) => ({ path: e.path, characters: e.content.length, updated_at: e.updated_at })) };
      }
      const target = normalizePath(entryPath ?? '');
      if (action === 'read') {
        const entry = getEntry(p.id, target);
        if (!entry) throw new Error(`There is no memory entry ${target}.`);
        return { project: p.name, path: target, content: entry.content };
      }
      if (content == null) throw new Error('Give the new content.');
      memoryStore(p.id, { changedBy: 'Claude Code' }).save(target, content);
      emit('memory-changed', { projectId: p.id });
      return { project: p.name, path: target, saved: true, characters: content.length };
    }
  );

  tool(
    'files',
    `The files in a project's folder (dependency and cache folders such as node_modules and .git are left out). list: all paths with sizes. read: one text file (at most ${READ_LIMIT / 1024} KB).`,
    { project: projectRef, action: z.enum(['list', 'read']), path: z.string().optional().describe('For read: the path inside the project folder, for example src/index.html') },
    async ({ project, action, path: rel }) => {
      const p = resolveProject(project);
      if (!fs.existsSync(p.folder)) throw new Error('The project folder does not exist (yet).');
      if (action === 'list') {
        const { files } = listFiles(p.folder);
        files.sort((a, b) => a.rel.localeCompare(b.rel));
        return {
          project: p.name,
          files: files.slice(0, LIST_LIMIT).map((f) => ({ path: f.rel, bytes: f.size })),
          ...(files.length > LIST_LIMIT ? { not_shown: files.length - LIST_LIMIT } : {}),
        };
      }
      if (!rel?.trim()) throw new Error('Give the path of the file to read.');
      let full;
      let stat;
      try {
        // The real location, so that a link inside the folder cannot lead outside it.
        full = fs.realpathSync(path.resolve(p.folder, rel.trim()));
        stat = fs.statSync(full);
      } catch {
        throw new Error(`There is no file ${rel} in the project.`);
      }
      if (!isInside(full, fs.realpathSync(p.folder))) throw new Error('Only files inside the project folder can be read.');
      if (!stat.isFile()) throw new Error(`${rel} is not a file.`);
      const buffer = Buffer.alloc(Math.min(stat.size, READ_LIMIT));
      const fd = fs.openSync(full, 'r');
      try {
        fs.readSync(fd, buffer, 0, buffer.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (buffer.subarray(0, 8192).includes(0)) return { project: p.name, path: rel, bytes: stat.size, note: 'This is not a text file.' };
      return drop({
        project: p.name,
        path: rel,
        bytes: stat.size,
        content: buffer.toString('utf8'),
        note: stat.size > READ_LIMIT ? `Only the first ${READ_LIMIT / 1024} KB are shown.` : undefined,
      });
    },
    readOnly
  );

  tool(
    'publish',
    "Saves and pushes the GitHub project's changes and opens a pull request if needed. Use it after an undo, a publishing failure, or manual edits. By default it uses the checked-out chat.",
    {
      project: projectRef,
      conversation_id: z.number().int().positive().optional().describe('Use this chat when the project folder is clean'),
    },
    async ({ project, conversation_id }) => helpers.publishProject(resolveProject(project), conversation_id)
  );

  tool(
    'undo',
    "Puts a project's folder back exactly as it was before a session (its id is in send_message's answer, get_conversation and get_project). Everything changed in the folder since then is lost; the memory stays as it is. Needs confirm: true.",
    { project: projectRef, session_id: z.number().int(), confirm: z.literal(true) },
    async ({ project, session_id }) => {
      const p = resolveProject(project);
      const run = getRun.get(session_id);
      if (!run || run.project_id !== p.id) throw new Error(`Session ${session_id} does not belong to the project "${p.name}".`);
      const r = await helpers.restoreRunFolder(session_id);
      console.log(`Claude Code put the folder of the project "${p.name}" back to before session #${session_id}.`);
      return drop({ project: p.name, restored_to_before_session: session_id, files_that_could_not_be_replaced: r.problems, github: r.github });
    },
    { destructiveHint: true }
  );

  tool(
    'delete_project',
    "Deletes a project from the app: its schedule, sessions, conversations, memory and queue. Only for a project you created or the user named, and ask the user first unless they asked for it. confirm_name must be the project's exact name. The folder stays unless delete_files is true, and even then only a folder the app made itself is deleted, never one that was chosen for the project. Not while its agent works or messages wait in its queue.",
    {
      project: projectRef,
      confirm_name: z.string().min(1).describe("The project's exact name, as list_projects shows it: a check that it is the project you mean"),
      delete_files: z.boolean().optional().describe('Also delete the project folder, if the app made it itself (default false: the files stay)'),
    },
    async ({ project, confirm_name, delete_files }) => {
      const p = resolveProject(project);
      if (confirm_name !== p.name) {
        throw new Error(`Nothing was deleted: project ${p.id} is called "${p.name}", not "${confirm_name}". Check that it is the project you mean; confirm_name must be its exact name.`);
      }
      let r;
      try {
        r = await helpers.deleteProjectFromApp(p, { deleteFiles: Boolean(delete_files) });
      } catch (err) {
        const refused = DELETE_REFUSALS[err.refusal];
        if (!refused) throw err;
        return { deleted: false, id: p.id, name: p.name, reason: refused.reason, next: refused.next(p) };
      }
      console.log(`Claude Code deleted the project "${p.name}"; its files: ${r.files}.`);
      return drop(r);
    },
    { destructiveHint: true }
  );

  return server;
}

/** POST /api/mcp: the MCP server for Claude Code. Stateless: every request gets a fresh server. */
export function mountControlMcp(app, helpers) {
  app.post(MCP_PATH, async (req, res) => {
    const server = buildServer({ ...helpers, attribution: requestAttribution(req) });
    // Streamed answers (not one JSON body at the end), so long waits do not run into the client's timeouts. The SDK
    // writes the keep-alive comment on the open answer, only between whole messages; it is set here and checked by the
    // tests, so an update of the SDK cannot drop it unnoticed.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false, keepAliveMs: KEEP_ALIVE_MS });
    // A proxy in front (nginx on the server) must pass the stream on at once.
    res.setHeader('X-Accel-Buffering', 'no');
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('Claude Code connection error:', err.message);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  const notAllowed = (req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  app.get(MCP_PATH, notAllowed);
  app.delete(MCP_PATH, notAllowed);
}
