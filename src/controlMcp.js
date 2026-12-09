// Claude Code (or any other MCP client) can use this app as its team of sub-agents: an MCP server at /api/mcp with
// tools to manage projects and to chat with their agents, back and forth. The agents' work is paid by this app (its
// Claude API key, OpenAI API key, OpenRouter credits or the owner's ChatGPT, Kimi and Antigravity accounts).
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
import { bus, emit } from './events.js';
import { appVersion, isInside } from './paths.js';
import { getSetting } from './settings.js';
import { AGENTS, listProjects, getProject, isSubscription, KIMI_EFFORTS, CODEX_EFFORTS, EFFORTS } from './projects.js';
import {
  sendMessage, startRun, stopRun, activeRunId, queuedMessages, releaseQueued, removeQueued, clearQueue,
  queueDelivery, restartedRun, restartRequest, MAX_MESSAGE_LENGTH,
} from './runner.js';
import { listConversations, conversationRuns, conversationTitle } from './conversations.js';
import { listEntries, getEntry, memoryStore, ensureStandardEntries, normalizePath } from './memory.js';
import { listFiles } from './restorePoints.js';
import { finalMessage } from './replies.js';
import { LEVELS, knownModels, resolveLevel } from './taskLevels.js';
// feat/agent-credits: create_project with agent "suggested".
import { topSuggestion } from './credits.js';
import { MAX_EFFORT_ID_LENGTH, taskDefaultEffort, taskDefaultModel, taskAgent, validEffortId, validTaskEffort } from '../public/js/taskLevels.js';
import { listOpenRouterModels } from './openrouterApi.js';
// feat/agent-stand-in: messages that wait until an agent is back, and the agent that does a project's work meanwhile.
import { HELD_WAITING_PREFIX, agentAvailability, availabilityFacts, newProjectNote, plannedAgent, reasonWords } from './availability.js';
// feat/idle-projects: wait_for_idle, for keeping the agents busy.
import { idleFacts } from './idle.js';
// feat/idle-projects: Stop turns keep going off.
import { keepGoingBlock, keepGoingOff, KEEP_GOING_NOTES } from './keepGoing.js';
import { attributionFields } from './attribution.js';
import { appOrigin, bearerChallenge, MCP_PATH } from './auth.js';
import { hasWriteScope } from './oauthStore.js';
import { SERVER_MODE } from './serverMode.js';
import {
  drop, clip, scheduleText, outcome, queueItem, limitsOf, filesChanged, statusFacts, projectListFacts, projectFacts,
} from './publicApi.js';
// feat/activity-log: the activity report and each session's timing.
import { activityReport, ACTIVITY_PERIODS } from './dailyStats.js';
import { sessionTiming } from './activity.js';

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
const PROGRESS_MS = 5000;
const READ_LIMIT = 256 * 1024;
const LIST_LIMIT = 500;

const INSTRUCTIONS = `Claude Agent Runner gives you AI coding agents that work on projects for you. Choose ChatGPT (Codex CLI, agent "codex"), Kimi (Kimi Code CLI), Antigravity (personal Google AI plan, agent "antigravity"), OpenAI API (Codex CLI with an OpenAI platform key, agent "openai"), Claude (Anthropic API key), or OpenRouter (agent "openrouter", paid from the owner's OpenRouter credits). Their work uses the app's accounts. status shows each agent's default model and model_count (models: true lists them); pass a model ID to create_project.

A project is a folder that one agent works in, plus a memory (brief, plan, progress notes) that carries over between its sessions.

- Start with list_projects. Use create_project for new work, with the goal described in its brief.
- To choose an agent, give create_project a level (easy, medium or hard) instead of an agent. The owner sets in Settings → Task levels which agent does each level, with a backup. status shows the current choices.
- Before you choose an agent, read status: each agent's credits (left_percent, left_usd for paid agents, resets_at, and confidence: exact, reported, estimate or unknown; an estimate is a guess) and each task level's suggested_order (best first, each with why; not_suggested says why the others are left out). Prefer the subscriptions (ChatGPT, Kimi, Antigravity: no per-use cost) and use the one that refills soonest first; use paid agents (OpenAI API, Claude, OpenRouter) only when no subscription fits. create_project with agent "suggested" and a level takes the top suggestion and says which agent it took and why. The suggestions are advice: the owner's task levels and backups still decide create_project with only a level.
- Never switch a project to another agent yourself in the middle of a conversation: only the app does that, while an agent is out (see below). To use another agent, start a new project, or a new chat (new_chat) in a project made for that agent.
- send_message gives a project's agent a task, an answer or a follow-up, and waits for its reply. If the agent is not done within the wait, you get a ticket: call wait_for_reply with it until the status is no longer "working" or "queued".
- For independent work, use send_to_projects to send up to 10 messages in one call. Set wait_seconds to 0 to get the tickets immediately. Call wait_for_reply with those tickets and wait_for "any", then repeat with still_waiting until it is empty. Use "all" to wait for every ticket or until the time is up. Batch calls return a results entry for each item, with the full reply for finished work and an error for an item that could not be sent or a ticket that was not found.
- A message continues the project's current conversation, so the agent remembers what was said; new_chat starts a fresh one. Messages sent while the agent works wait in its queue and are handed over in order.
- Never send a message again because a call failed, timed out or was cut off (for example "terminated"): it may have arrived, and the agent keeps working. Check with wait_for_reply (with the ticket or the project) or get_conversation first.
- Check the work: files (list and read the project's files), get_conversation (everything the agent said; a reply holds only its final message), and memory (the plan and the progress notes).
- For a GitHub project, a finished session's github field gives the pull request or explains why publishing failed. Use publish to retry or save edits made outside a session.
- stop interrupts an agent; undo puts a project folder back to how it was before a session.
- delete_project deletes a project: only one you created or the user named, and ask the user first unless they asked for it. Its files stay unless delete_files is true, and even then only a folder the app made itself is deleted.
- Agents work in their project folder with step and time limits per session (set_limits changes them). Claude, OpenRouter and OpenAI API also have a budget per session and separate monthly caps. The app stops sessions that seem stuck or keep repeating the same work. status shows what each agent has left (credits); status with detail: true also shows the checks and this month's spending against each cap.
- When an agent runs out or can't take work, another agent may do its projects' new work for a while, in the same conversation; the project's own agent takes it back by itself. status shows which agents are available, when they are back and projects_on_stand_in. A message that waits for an agent answers "waiting_for_agent": it starts by itself, so do not send it again.
- To keep agents busy: send_to_projects with wait_seconds 0, then wait_for_idle. Give each project that became idle its next job. Pass the previous reply's checked_at as since. status counts the idle projects (detail: true lists them as idle_projects), and list_projects shows idle_since, idle_reason and open_plan_steps.
- Keep going (set_schedule keep_going, off by default): when nothing waits, the project's agent continues its plan by itself, within the limits the owner sets. keep_going_note says why it does not continue now. Ask the user before turning it on.
- activity shows how the agents spent their time, day by day for up to 90 days: sessions, how busy the app was, time in tools, tests and thinking, why sessions ended, the slowest steps, waits in the queue and idle time between sessions. A finished session's timing field splits its own time the same way. The parts nest: tests are part of the tool time and thinking is part of the model time; tools + model = the agent's time. So the shares overlap and do not add up to 1. Its availability part shows, per agent, whether it takes new work now and how many hours it was out of usage, credit or its monthly cap.
- The app is shared by its owner with family and friends: only work on projects the user named or that you created, and ask the user before undo or turning a schedule or keep going on.

The full guide: CLAUDE_CODE.md in https://github.com/berkkarabacak/berkcode`;

const asText = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const clampWait = (s) => Math.max(0, Math.min(MAX_WAIT, Number.isFinite(Number(s)) ? Number(s) : DEFAULT_WAIT));

const projectRef = z.union([z.number().int(), z.string().min(1)]).describe('The project: its id, or its name');
const waitField = z
  .number()
  .min(0)
  .max(MAX_WAIT)
  .optional()
  .describe(
    `How long to wait, in seconds (default ${DEFAULT_WAIT}, at most ${MAX_WAIT}; at most ${SILENT_MAX_WAIT} for a client that asks for no progress notifications). Set to 0 to get the current status immediately. When the time is up, the agent keeps working and you can follow its ticket with wait_for_reply.`
  );
const waitMode = z.enum(['any', 'all']).default('any').describe('Return when any ticket finishes, or wait for all tickets. Either mode returns when the time is up.');
const messageFields = {
  project: projectRef,
  message: z.string().min(1).max(MAX_MESSAGE_LENGTH),
  new_chat: z.boolean().optional().describe('Start a fresh conversation (a fresh agent session; it still knows the project from its memory)'),
};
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
    // feat/activity-log: how the session spent its time, and why it ended.
    timing: sessionTiming(run),
    end_reason: run.end_reason,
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

/**
 * feat/agent-stand-in: a session done by another agent than the project's own (its own was out of usage or credit):
 * { agent, note }, with the note added to `note` (if any). Nothing for the project's own agent.
 */
const OUT_WORDS = { usage: 'is out of usage', cap: 'reached its monthly cap', credit: 'is out of credit' };
function standInFacts(p, run, note) {
  const own = p.home_agent || p.agent;
  if (!run?.agent || run.agent === own || !AGENTS[run.agent] || !AGENTS[own]) return note ? { note } : {};
  const state = agentAvailability(own);
  const why = state.available ? 'was not available' : OUT_WORDS[state.reason] ?? `is ${reasonWords(state.reason)}`;
  const back = p.home_agent ? 'takes the work back by itself' : 'has taken the work back';
  const text = `${AGENTS[run.agent].label} answered because ${AGENTS[own].label}, the project's own agent, ${why}. ${AGENTS[own].label} ${back}.`;
  return { agent: run.agent, note: note ? `${note} ${text}` : text };
}

// ---------- Waiting ----------

// A ticket: { id, kind, projectId, ... }. kind "message": a message that started run `runId`, or waited in the queue
// as item `queueId`. kind "run": a session on the standing task (`runId`). kind "idle" (no id): the project's agent
// until it has nothing left to do.
const insertTicket = db.prepare('INSERT INTO mcp_tickets (id, kind, project_id, run_id, queue_id) VALUES (?, ?, ?, ?, ?)');
const getTicket = db.prepare('SELECT id, kind, project_id AS projectId, run_id AS runId, queue_id AS queueId FROM mcp_tickets WHERE id = ?');

function newTicket({ kind, projectId, runId = null, queueId = null }) {
  const id = `t_${crypto.randomBytes(16).toString('hex')}`;
  insertTicket.run(id, kind, projectId, runId, queueId);
  return { id, kind, projectId, runId, queueId };
}

export async function sendMessageTicket(p, { message, new_chat }, helpers) {
  const text = message.trim();
  if (!text) throw new Error('The message is empty.');
  // Starting the agent needs it to be ready; a message that only joins the queue does not.
  if (!activeRunId(p.id)) await helpers.ensureAgentReady(p);
  const r = sendMessage(p.id, text, { newConversation: Boolean(new_chat), attribution: helpers.attribution });
  if (r.status === 'skipped') throw new Error(`The message was not sent: ${r.reason.replace(/^skipped: /, '')}.`);
  console.log(`Claude Code sent a message to the project "${p.name}"${r.queued ? ' (it waits in the queue)' : ''}.`);
  return newTicket(r.queued ? { kind: 'message', projectId: p.id, queueId: r.item.id } : { kind: 'message', projectId: p.id, runId: r.runId });
}

const unknownTicket = (ticket) => `Unknown ticket "${ticket}". Call wait_for_reply with the project, or read the reply with get_conversation.`;

/** Follow this turn across restarts. Earlier replies in the same run keep their original result. */
function ticketTurn(runId, seq) {
  let run = getRun.get(runId);
  while (run) {
    const turn = turnAfter(runLogs.all(run.id), seq);
    if (run.status !== 'interrupted' || turn.answered) return { run, ...turn };
    const next = restartedRun(run.id, seq);
    if (!next) return { run, ...turn };
    run = getRun.get(next);
    seq = 0;
  }
  return null;
}

/**
 * Where the work behind a ticket stands. state "final": nothing changes any more without the caller doing something;
 * "settling": the reply is complete, but the session is still finishing; "waiting": the agent is not done yet.
 */
function checkTicket(t, helpers) {
  // feat/agent-stand-in: a request cut off by a usage limit moves to a new queue item (runner.js requeueAfterOutage
  // points its tickets there), also while a call waits on it: read where the ticket points now, every time.
  if (t.id) t = getTicket.get(t.id) ?? t;
  const p = getProject(t.projectId);
  if (!p) return { state: 'final', data: drop({ ticket: t.id, status: 'gone', note: 'The project was deleted.' }) };
  const base = { project: p.name, project_id: p.id, ticket: t.id };
  const final = (data) => ({ state: 'final', data: drop({ ...base, ...data }) });
  const follow = t.id ? `Call wait_for_reply with ticket "${t.id}".` : `Call wait_for_reply with project ${p.id} again.`;
  const waiting = (data) => ({
    state: 'waiting',
    data: drop({ ...base, ...data, ticket: t.id, next: data.next ? `${data.next} ${follow}` : follow }),
  });

  if (t.kind === 'message') {
    const at = t.queueId != null ? queueDelivery(t.queueId) : { runId: t.runId, seq: firstUserSeq.get(t.runId)?.seq };
    const found = at?.seq != null ? ticketTurn(at.runId, at.seq) : null;
    if (found) {
      const { run, turn, answered, more } = found;
      const { reply, earlier, toolCalls, notes } = describeTurn(turn);
      const progress = { tool_calls_so_far: toolCalls, latest_message: clip(turn.filter((l) => l.type === 'assistant').at(-1)?.content, 1500) };
      if (p.github_repo && run.status === 'running' && answered) {
        return waiting({ status: 'working', ...progress, latest_message: reply, note: 'The agent replied. The session and GitHub save are still finishing.' });
      }
      if (run.status === 'interrupted' && !answered) return waiting({ status: 'working', ...progress, note: run.error });
      if (answered || run.status !== 'running') {
        const earlierNote = earlierMessages('reply', earlier);
        const data = drop({
          ...base,
          status: answered ? 'done' : outcome(run.status),
          reply: reply || (answered ? '(the agent gave no text reply)' : undefined),
          ...earlierNote,
          ...standInFacts(p, run, earlierNote.note),
          tool_calls: toolCalls || undefined,
          notes,
          session: sessionFacts(run, helpers),
        });
        return { state: answered && run.status === 'running' && !more ? 'settling' : 'final', data };
      }
      // Only the latest message: the whole reply comes once it is complete, so waiting does not repeat it.
      return waiting({ status: 'working', ...progress, ...standInFacts(p, run), session: { id: run.id, status: 'running' } });
    }
    if (t.queueId != null) {
      const queue = queuedMessages(p.id);
      const item = queue.find((m) => m.id === t.queueId);
      // feat/agent-stand-in: a message that waits for its agent to be back is not final: it starts by itself.
      if (item?.held_reason?.startsWith(HELD_WAITING_PREFIX)) return { ...waiting(waitingForAgent(p, item)), parked: true };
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
    const found = ticketTurn(t.runId, 0);
    if (!found) return final({ status: 'unknown', note: 'The session was not found.' });
    const { run, turn, answered } = found;
    if (run.status === 'interrupted' && !answered) {
      const { toolCalls } = describeTurn(turn);
      return waiting({ status: 'working', tool_calls_so_far: toolCalls, latest_message: clip(turn.filter((l) => l.type === 'assistant').at(-1)?.content, 2000), note: run.error });
    }
    if (run.status === 'running') {
      const logs = runLogs.all(run.id);
      return waiting({
        status: 'working',
        latest_message: clip(logs.filter((l) => l.type === 'assistant').at(-1)?.content, 2000),
        tool_calls_so_far: logs.filter((l) => l.type === 'tool' || l.type === 'memory').length,
        session: { id: run.id, status: 'running' },
      });
    }
    // An agent's summary is only its very last text (Kimi's maybe just the last piece of it): the log comes first.
    const { reply, earlier } = describeTurn(turn);
    const status = run.status === 'interrupted' && answered ? 'done' : outcome(run.status);
    const earlierNote = earlierMessages('reply', earlier);
    return final({ status, reply: reply || run.summary || '(no text reply)', ...earlierNote, ...standInFacts(p, run, earlierNote.note), session: sessionFacts(run, helpers) });
  }

  // "idle": the project's agent, until it has nothing left to do.
  const activeId = activeRunId(p.id);
  const queue = queuedMessages(p.id);
  const waitingCount = queue.filter((m) => !m.held_reason).length;
  // feat/agent-stand-in: messages that wait for an agent start by themselves later; they are not work for now.
  const forAgent = queue.filter((m) => m.held_reason?.startsWith(HELD_WAITING_PREFIX));
  if (activeId || waitingCount) {
    const run = activeId ? getRun.get(activeId) : null;
    const latest = run ? runLogs.all(run.id).filter((l) => l.type === 'assistant').at(-1)?.content : undefined;
    return waiting({ status: 'working', latest_message: clip(latest, 2000), queued_messages: waitingCount || undefined, session: run ? { id: run.id, status: 'running' } : undefined });
  }
  const last = lastRun.get(p.id);
  if (!last) {
    const forLater = waitingForAgentCount(p, forAgent);
    return final({ status: 'idle', ...forLater, note: [forLater.note, 'The agent has not worked on this project yet.'].filter(Boolean).join(' ') });
  }
  const logs = runLogs.all(last.id);
  const lastMessage = logs.filter((l) => l.type === 'user').at(-1);
  const { reply, earlier } = describeTurn(lastMessage ? turnAfter(logs, lastMessage.seq).turn : firstTurn(logs));
  // As in a reply: the last session done by another agent says so (agent, note); the notes add up.
  const earlierNote = earlierMessages('last_reply', earlier);
  const byOther = standInFacts(p, last, earlierNote.note);
  const forLater = waitingForAgentCount(p, forAgent);
  return final({
    status: 'idle',
    last_message: clip(lastMessage?.content ?? restartRequest(last), 2000),
    last_reply: reply || last.summary || logs.filter((l) => l.type === 'assistant').at(-1)?.content,
    ...earlierNote,
    ...byOther,
    session: sessionFacts(last, helpers),
    held_messages: queue.filter((m) => m.held_reason && !m.held_reason.startsWith(HELD_WAITING_PREFIX)).length || undefined,
    ...forLater,
    note: [byOther.note, forLater.note].filter(Boolean).join(' ') || undefined,
  });
}

/**
 * feat/agent-stand-in: what a ticket says while its message waits for an agent (not final: it starts by itself when
 * the agent is back or another agent can take it).
 */
function waitingForAgent(p, item) {
  const plan = plannedAgent(p);
  const who = plan.waiting ? (AGENTS[plan.waiting.agent]?.label ?? plan.waiting.agent) : null;
  return {
    status: 'waiting_for_agent',
    queue_item_id: item.id,
    reason: item.held_reason,
    until: plan.waiting?.until == null ? undefined : new Date(plan.waiting.until).toISOString(),
    next: plan.waiting
      ? `It starts by itself when ${who} is back, or when another agent can take it. Do not send it again.`
      : 'An agent can take it again: it starts within a minute by itself. Do not send it again.',
  };
}

/** The idle answer's count of messages that wait for an agent. */
function waitingForAgentCount(p, items) {
  if (!items.length) return {};
  const plan = plannedAgent(p);
  const until = plan.waiting?.until == null ? null : new Date(plan.waiting.until).toISOString();
  return {
    waiting_for_agent: items.length,
    note: `${items.length === 1 ? 'One message waits' : `${items.length} messages wait`} for an agent to be back${until ? ` (${until})` : ''}. ${items.length === 1 ? 'It starts' : 'They start'} by themselves; do not send them again.`,
  };
}

/** Resolves on an event from any of the projects (a log, session or queue change), after `ms`, or on abort. */
function nextChange(projectIds, ms, signal) {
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
      if (!projectIds.has(ev?.data?.projectId)) return;
      // Let a burst of events (log lines) settle, and look again at most about once a second.
      bus.off('event', onEvent);
      clearTimeout(timer);
      const elapsed = Date.now() - started;
      timer = setTimeout(done, Math.min(ms - elapsed, Math.max(250, 1000 - elapsed)));
    };
    timer = setTimeout(done, Math.max(0, ms));
    bus.on('event', onEvent);
    signal?.addEventListener('abort', done);
  });
}

function progressText(data) {
  if (data.status === 'queued') return 'The message waits in the queue.';
  if (data.status === 'waiting_for_agent') return 'The message waits until an agent can take it.';
  if (data.status === 'done') return 'The agent replied; its session is finishing.';
  const calls = data.tool_calls_so_far;
  return `The agent is working${calls ? ` (${calls} tool call${calls === 1 ? '' : 's'} so far)` : ''}…`;
}

/**
 * `returnWhenParked` (sending): a message that waits for its agent to be back (`parked`) can take hours, so it does
 * not keep the call waiting: the call returns once everything else is done. wait_for_reply waits for it as usual.
 * feat/idle-projects: `check(ticket, helpers)` says where an entry stands (default checkTicket); wait_for_idle gives
 * its own (checkIdle).
 */
async function waitForTickets(tickets, seconds, mode, extra, helpers, formatProgress, { returnWhenParked = false, check: checkEntry = checkTicket } = {}) {
  const token = extra?._meta?.progressToken;
  const asked = clampWait(seconds);
  const allowed = token === undefined ? Math.min(asked, SILENT_MAX_WAIT) : asked;
  const deadline = Date.now() + allowed * 1000;
  const projectIds = new Set(tickets.map((t) => t.projectId));
  const settleUntil = [];
  const finished = (check) => check.state === 'final';
  const settled = (check) => finished(check) || (returnWhenParked && check.parked);
  let progress = 0;
  let nextProgress = token === undefined ? Infinity : 0;
  for (;;) {
    const at = Date.now();
    let wakeAt = deadline;
    const checks = tickets.map((t, i) => {
      const check = checkEntry(t, helpers);
      if (check.state !== 'settling') return check;
      settleUntil[i] ??= at + SETTLE_MS;
      if (at >= settleUntil[i]) return { ...check, state: 'final' };
      wakeAt = Math.min(wakeAt, settleUntil[i]);
      return check;
    });
    if (!checks.length || checks.every(settled) || (mode !== 'all' && checks.some(finished))) return { checks };
    if (at >= deadline || extra?.signal?.aborted) {
      const wait_note = allowed < asked && checks.some((check) => check.state === 'waiting')
        ? `Waited ${allowed} of the ${asked} seconds asked for: without progress notifications a call waits at most ${SILENT_MAX_WAIT} seconds. The agent keeps working.`
        : undefined;
      return { checks, wait_note };
    }
    if (at >= nextProgress) {
      // Tells clients that watch for signs of life (Claude Code) that the call is still working.
      nextProgress = at + PROGRESS_MS;
      extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++progress, message: formatProgress(checks) } }).catch(() => {});
    }
    await nextChange(projectIds, Math.min(wakeAt, nextProgress, at + PROGRESS_MS) - Date.now(), extra?.signal);
  }
}

async function waitFor(t, seconds, extra, helpers, options) {
  const { checks: [check], wait_note } = await waitForTickets([t], seconds, 'any', extra, helpers, ([current]) => progressText(current.data), options);
  return wait_note ? { ...check.data, wait_note } : check.data;
}

function batchProgress(checks) {
  const replied = checks.filter(({ data }) => data.status === 'done').length;
  const working = checks.filter(({ state }) => state === 'waiting').length;
  return `${replied} of ${checks.length} replied; ${working} working…`;
}

async function waitForBatch(entries, seconds, mode, extra, helpers, options) {
  const tickets = entries.filter((entry) => !entry.error);
  const { checks, wait_note } = await waitForTickets(tickets, seconds, mode, extra, helpers, batchProgress, options);
  const still_waiting = [];
  let index = 0;
  const results = entries.map((entry) => {
    if (entry.error) return entry;
    const { state, data } = checks[index++];
    const result = { ...data, project: data.project ?? entry.projectId, ticket: entry.id };
    if (state !== 'waiting') return result;
    still_waiting.push(entry.id);
    return { ...result, latest_message: data.latest_message ?? null, tool_calls_so_far: data.tool_calls_so_far ?? 0 };
  });
  return { results, still_waiting, ...(wait_note ? { wait_note } : {}) };
}

// ---------- feat/idle-projects: waiting until projects have nothing left to do ----------

const DAY = 86_400_000;
// The projects a caller works with: it started a session in them or made them in the last 7 days, or a message of
// its own still waits in their queue (it has no session yet). Most recent first.
const callerProjects = db.prepare(`
  SELECT x.project_id AS id, MAX(x.at) AS at FROM (
    SELECT project_id, started_at AS at FROM runs
      WHERE started_by_kind IS ? AND started_by_id IS ? AND started_at >= ? AND status != 'skipped'
    UNION ALL
    SELECT project_id, created_at AS at FROM chat_queue WHERE started_by_kind IS ? AND started_by_id IS ?
    UNION ALL
    SELECT id AS project_id, created_at AS at FROM projects WHERE created_by_kind IS ? AND created_by_id IS ? AND created_at >= ?
  ) x JOIN projects p ON p.id = x.project_id
  GROUP BY x.project_id ORDER BY at DESC, x.project_id DESC LIMIT 20`);

function defaultIdleProjects(attribution) {
  const by = attributionFields(attribution);
  const weekAgo = new Date(Date.now() - 7 * DAY).toISOString();
  return callerProjects
    .all(by.started_by_kind, by.started_by_id, weekAgo, by.started_by_kind, by.started_by_id, by.started_by_kind, by.started_by_id, weekAgo)
    .map((row) => row.id);
}

/**
 * Where a project stands for wait_for_idle. state "final" only when it is idle and became idle after `sinceMs` (or,
 * with `includeAlready`, whenever it is idle); otherwise "waiting", with no ticket and no next step (the reply covers
 * all projects at once). `became`: it became idle after `sinceMs`.
 */
function checkIdle(projectId, sinceMs, includeAlready) {
  const p = getProject(projectId);
  if (!p) return { state: 'final', gone: true, data: { id: projectId, note: 'The project was deleted.' } };
  const facts = idleFacts(p);
  const became = facts.idle && Date.parse(facts.idle_since) > sinceMs;
  return { state: facts.idle && (became || includeAlready) ? 'final' : 'waiting', became, project: p, facts, data: { id: p.id, name: p.name, ...facts } };
}

/** The project's last session and its final message (like wait_for_reply's idle answer), for a project that is idle. */
function lastWork(p, helpers) {
  const last = lastRun.get(p.id);
  if (!last) return {};
  const logs = runLogs.all(last.id);
  const lastMessage = logs.filter((l) => l.type === 'user').at(-1);
  const { reply } = describeTurn(lastMessage ? turnAfter(logs, lastMessage.seq).turn : firstTurn(logs));
  return drop({
    last_reply: clip(reply || last.summary || logs.filter((l) => l.type === 'assistant').at(-1)?.content, 4000),
    last_session: sessionFacts(last, helpers),
  });
}

/** A project that still works: its session and the messages that wait for their turn. */
function stillWorking(p, facts) {
  const runId = activeRunId(p.id);
  const latest = runId ? runLogs.all(runId).filter((l) => l.type === 'assistant').at(-1)?.content : undefined;
  return drop({
    id: p.id,
    name: p.name,
    working: facts.working,
    session: runId ? { id: runId, status: 'running' } : undefined,
    queued_messages: queuedMessages(p.id).filter((m) => !m.held_reason).length || undefined,
    latest_message: clip(latest, 1000),
  });
}

/**
 * The answer of wait_for_idle, as things stand now. checked_at is a millisecond before this look: a session that ends
 * in the same millisecond is then not missed by the next call (at worst one project is reported twice).
 */
function idleReply(projectIds, sinceMs, includeAlready, helpers) {
  const at = Date.now();
  const reply = { checked_at: new Date(at - 1).toISOString(), became_idle: [], still_working: [], already_idle: [] };
  const gone = [];
  for (const id of projectIds) {
    const check = checkIdle(id, sinceMs, includeAlready);
    if (check.gone) {
      gone.push(check.data);
      continue;
    }
    const { project: p, facts } = check;
    if (!facts.idle) {
      reply.still_working.push(stillWorking(p, facts));
      continue;
    }
    const entry = drop({ id: p.id, name: p.name, ...facts });
    if (check.became) reply.became_idle.push({ ...entry, ...lastWork(p, helpers) });
    else reply.already_idle.push(includeAlready ? { ...entry, ...lastWork(p, helpers) } : entry);
  }
  return gone.length ? { ...reply, gone } : reply;
}

function idleProgress(checks) {
  const idle = checks.filter((check) => check.facts?.idle).length;
  return `${idle} of ${checks.length} idle; ${checks.length - idle} working…`;
}

/**
 * feat/idle-projects: why keep going does not start a session of the project now (the same checks as its next look),
 * or undefined when it is off or a session starts at once. set_schedule answers with it, before the look has run.
 */
function keepGoingNow(projectId) {
  const p = getProject(projectId);
  if (!p?.keep_going) return undefined;
  try {
    return keepGoingBlock(p)?.text;
  } catch {
    return undefined;
  }
}

// ---------- The tools ----------

function buildServer(helpers, viewOnly) {
  const instructions = viewOnly ? 'View project status, conversations, files and memory in Claude Agent Runner.' : INSTRUCTIONS;
  const server = new McpServer({ name: 'agent-runner', version: appVersion() }, { instructions });
  const deniedTools = new Set();
  const tool = (name, description, inputSchema, run, annotations) => {
    if (viewOnly && !annotations?.readOnlyHint) {
      deniedTools.add(name);
      return;
    }
    server.registerTool(name, { description, inputSchema, ...(annotations ? { annotations } : {}) }, async (args, extra) => asText(await run(args, extra)));
  };
  const readOnly = { readOnlyHint: true };

  tool(
    'status',
    "Each agent's readiness and credits (how much it has left, when it refills, and how sure that is), the task levels with suggested_order (the agents to use now, best first, each with why), which projects are working now and how many have nothing to do. Compact by default; detail: true adds every model list, the idle projects (idle_projects), the projects that keep going, monthly spending and the stuck check.",
    {
      detail: z.boolean().optional().describe('Everything, as status answered before: every model list (OpenRouter has hundreds), idle_projects, keep_going, spending and the stuck check (default false)'),
      models: z.boolean().optional().describe('Only add the model lists (and Antigravity thinking levels) to the compact answer (default false)'),
    },
    ({ detail, models } = {}) => statusFacts({ includeTaskLevels: true, detail: Boolean(detail), models: Boolean(models) }),
    readOnly
  );

  // feat/activity-log: how the agents spent their time, from the daily history.
  tool(
    'activity',
    "How the agents spent their time: sessions, agent-hours, how busy the app was, time in tools, tests and thinking, why sessions ended, day by day, the slowest steps, waits in the queue, idle time between sessions, and how long each agent was out of usage, credit or its monthly cap (availability). Tests are part of the tool time and thinking is part of the model time; tools + model = the agent's time, so the shares overlap. Default: the last 7 days.",
    {
      period: z.enum(Object.keys(ACTIVITY_PERIODS)).optional().describe('today, 7d, 30d or 90d (default 7d)'),
      project: projectRef.optional(),
      agent: z.enum(Object.keys(AGENTS)).optional().describe('Only this agent'),
    },
    async ({ period, project, agent }) =>
      activityReport({ period: period ?? '7d', projectId: project == null ? null : resolveProject(project).id, agent: agent ?? null, labels: 'mcp', availabilityNow: availabilityFacts() }),
    readOnly
  );

  tool(
    'list_projects',
    'All projects with their agent, model, schedule, queued messages, last session, and since when and why a project is idle.',
    {},
    async () => projectListFacts(helpers),
    readOnly
  );

  tool(
    'get_project',
    "One project in detail with its agent, model, folder, schedule, limits per session, memory plan, queue and recent conversations.",
    { project: projectRef },
    async ({ project }) => projectFacts(resolveProject(project), helpers, { initializeMemory: !viewOnly }),
    readOnly
  );

  tool(
    'create_project',
    'Creates a project from a task level or an agent you choose. Describe what should be built in the brief. The agent reads it at the start of every session and works when asked, or on its schedule if enabled.',
    {
      name: z.string().min(1).max(80).describe('A short name, for example "Invoice tool"'),
      agent: z
        .enum([...Object.keys(AGENTS), 'suggested'])
        .optional()
        .describe(`Give this when choosing an agent directly, or "suggested" for the top of the level's suggested_order in status (with level; default medium). For the owner's task settings, give only level. codex is ChatGPT.`),
      level: z.enum(LEVELS).optional().describe("Give this when using the owner's Settings → Task levels choices, including the backup, or with agent \"suggested\"."),
      brief: z.string().min(15).describe('What should be built, in plain words: the goal, the requirements, the constraints'),
      repo: z.string().optional().describe('GitHub owner/name or a github.com URL. The app clones it and publishes changes to a pull request per chat.'),
      base: z.string().optional().describe("Base branch for the pull requests (defaults to the repository's default branch)"),
      folder: z
        .string()
        .optional()
        .describe(SERVER_MODE ? 'Not used in the web version: the app chooses the folder' : "A full path for the project's folder (default: a new folder in the app's projects folder)"),
      schedule: scheduleField.optional(),
      schedule_on: z.boolean().optional().describe('Let the agent also work by itself on the schedule (default false)'),
      model: z.string().optional().describe('A model ID from status. Overrides the model chosen by the level.'),
      effort: z
        .string().min(1).max(MAX_EFFORT_ID_LENGTH).refine(validEffortId)
        .optional()
        .describe(`Thinking effort for Kimi (${KIMI_EFFORTS.join(', ')}, default max), ChatGPT and OpenAI API (${CODEX_EFFORTS.join(', ')}, default high), or Antigravity (${EFFORTS.antigravity.options.join(', ')}, plus other levels shown in status).`),
      steps: stepsField.optional().describe("Steps (tool calls) per session, 1 to 500, or 0 for no limit (default: the app's setting)"),
      minutes: minutesField.optional().describe("Minutes per session, 1 to 1440, or 0 for no limit (default: the app's setting)"),
    },
    async ({ name, agent, level, brief, folder, repo, base, schedule, schedule_on, model, effort, steps, minutes }) => {
      // feat/agent-credits: agent "suggested" takes the top suggestion for the level now (status suggested_order).
      const wantsSuggestion = agent === 'suggested';
      if (!wantsSuggestion && Boolean(agent) === Boolean(level)) throw new Error('Give either agent or level.');
      if (wantsSuggestion) level ??= 'medium';
      let suggestion = null;
      let choice = null;
      if (wantsSuggestion) {
        suggestion = await topSuggestion(level);
        if (suggestion.agent) {
          choice = { agent: suggestion.agent, model: suggestion.model ?? '', effort: suggestion.effort ?? '', status: suggestion.status };
        } else {
          // No agent qualifies now: the owner's choice for the level, as with level alone.
          choice = await resolveLevel(level);
          choice.note = [`No agent qualified as a suggestion (${suggestion.not_suggested.map((item) => item.why).join(' ')}), so the owner's choice for ${level} work is used.`, choice.note].filter(Boolean).join(' ');
        }
      } else if (level) choice = await resolveLevel(level);
      if (choice) {
        agent = choice.agent;
        model ??= choice.model;
        effort ??= choice.effort;
        if (!validTaskEffort(agent, effort)) throw new Error(`${taskAgent(agent).label} does not offer that thinking effort.`);
      }
      if (model && agent !== 'openrouter') {
        const known = await knownModels(agent);
        if (known && !known.includes(model)) throw new Error(`There is no ${agent} model "${model}". Available: ${known.join(', ')}.`);
      }
      let created = await helpers.createProjectFromBody(
        { name, agent, brief, folder, repo, base, model, effort, schedule: schedule ?? { type: 'daily', time: '09:00' }, enabled: Boolean(schedule_on), task_level: level },
        { appFolder: true, changedBy: 'Claude Code', attribution: helpers.attribution }
      );
      if (steps !== undefined || minutes !== undefined) {
        created = await helpers.updateProjectFromBody(getProject(created.id), drop({ turn_limit: steps, max_minutes: minutes }));
      }
      console.log(`Claude Code created the project "${created.name}" (${created.agent}).`);
      // A folder the app chose is always new or empty; a folder given here may hold files already (say, a deleted
      // project's): say so, rather than let the agent start in them unnoticed.
      const found = created.folder_by_app || created.github_repo ? 0 : itemsIn(created.folder);
      const folderNote = found ? `This folder already held ${found} item${found === 1 ? '' : 's'}: the agent works with what is there.` : '';
      // feat/agent-stand-in: its agent is out of usage or credit now: who does the work until it is back.
      const outNote = newProjectNote(getProject(created.id)) ?? '';
      const result = drop({
        created: true,
        id: created.id,
        name: created.name,
        agent: created.agent,
        model: !level && ['openrouter', 'openai'].includes(created.agent) ? created.model : undefined,
        folder: created.folder,
        github_repo: created.github_repo ?? undefined,
        github_base: created.github_base ?? undefined,
        note: [choice?.note, outNote, folderNote].filter(Boolean).join(' '),
        schedule: scheduleText(created),
        limits_per_session: limitsOf(created.agent, created.limits),
        next: `Give the agent its first task with send_message (project ${created.id}).`,
      });
      if (!choice) return result;
      const agentStatus = agent === 'openrouter' && !created.model ? await listOpenRouterModels().catch(() => null) : choice.status;
      return {
        ...result, level,
        model: created.model || taskDefaultModel(agentStatus),
        effort: created.effort || taskDefaultEffort(agent, agentStatus, created.model),
        ...(suggestion?.agent && { suggested: { agent: suggestion.agent, why: suggestion.why } }),
      };
    }
  );

  tool(
    'set_schedule',
    "Turns a project's schedule on or off, or changes when its agent works on the project by itself. keep_going: when nothing waits, the agent continues the plan by itself (a few sessions a day, with the limits in the app's Settings → Runs and limits; it turns itself off after Stop, failures or sessions that change nothing). Ask the user before turning the schedule or keep_going on.",
    {
      project: projectRef,
      on: z.boolean().optional(),
      schedule: scheduleField.optional(),
      keep_going: z.boolean().optional().describe('When nothing waits, continue the plan by itself (default off)'),
    },
    async ({ project, on, schedule, keep_going }) => {
      const p = resolveProject(project);
      const body = {};
      if (schedule) body.schedule = schedule;
      if (on !== undefined) body.enabled = on;
      // feat/idle-projects: "keep going".
      if (keep_going !== undefined) body.keep_going = keep_going;
      if (!Object.keys(body).length) throw new Error('Give "on", "schedule", "keep_going", or more of them.');
      const s = await helpers.updateProjectFromBody(p, body);
      console.log(`Claude Code changed the schedule of the project "${s.name}": ${scheduleText(s)}${keep_going === undefined ? '' : `, keep going ${s.keep_going ? 'on' : 'off'}`}.`);
      return drop({
        project: s.name,
        schedule: scheduleText(s),
        next_scheduled_session: s.enabled ? s.next_run : undefined,
        keep_going: s.keep_going,
        // On: why it does not start a session now (none: it starts at once). Off: why the app turned it off, if it did.
        keep_going_note: s.keep_going ? keepGoingNow(s.id) : s.keep_going_note || undefined,
      });
    }
  );

  tool(
    'set_limits',
    "Changes a project's limits per session: how many steps (tool calls) its agent may take, and how many minutes a session may last. A session that reaches a limit stops; its changes stay in the folder and a message lets it go on. 0 means no limit; \"default\" goes back to the app's setting. A session that is working now keeps the limits it started with. The owner changes Claude, OpenRouter and OpenAI API budgets in the app.",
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
    { ...messageFields, wait_seconds: waitField },
    async ({ project, wait_seconds, ...message }, extra) => {
      const t = await sendMessageTicket(resolveProject(project), message, helpers);
      return waitFor(t, wait_seconds, extra, helpers, { returnWhenParked: true });
    }
  );

  tool(
    'send_to_projects',
    'Sends messages to up to 10 projects using the same queue rules as send_message. Results are in input order, including full replies for finished tickets and an error for each message that could not be sent. Pass still_waiting to wait_for_reply to keep waiting.',
    { messages: z.array(z.object(messageFields)).min(1).max(10), wait_seconds: waitField, wait_for: waitMode },
    async ({ messages, wait_seconds, wait_for }, extra) => {
      // Check readiness in parallel across projects, while keeping messages to the same project in order.
      const pending = new Map();
      const entries = await Promise.all(messages.map(({ project, ...message }) => {
        let p;
        try {
          p = resolveProject(project);
        } catch (err) {
          return { project, error: err.message };
        }
        const sent = (pending.get(p.id) ?? Promise.resolve())
          .then(() => sendMessageTicket(p, message, helpers))
          .catch((err) => ({ project, error: err.message }));
        pending.set(p.id, sent);
        return sent;
      }));
      return waitForBatch(entries, wait_seconds, wait_for, extra, helpers, { returnWhenParked: true });
    }
  );

  tool(
    'wait_for_reply',
    "Waits for one ticket or a list of up to 10 tickets, including after an app restart. With a list, results are in input order and still_waiting holds the tickets to follow. You can also give the project to wait until its agent has nothing left to do and see its last reply.",
    { ticket: z.string().optional(), tickets: z.array(z.string()).max(10).optional(), project: projectRef.optional(), wait_seconds: waitField, wait_for: waitMode },
    async ({ ticket, tickets, project, wait_seconds, wait_for }, extra) => {
      if (tickets) {
        const entries = tickets.map((id) => getTicket.get(id.trim()) ?? { ticket: id, error: unknownTicket(id) });
        return waitForBatch(entries, wait_seconds, wait_for, extra, helpers);
      }
      if (ticket?.trim()) {
        const t = getTicket.get(ticket.trim());
        if (!t) throw new Error(unknownTicket(ticket));
        return waitFor(t, wait_seconds, extra, helpers);
      }
      if (project == null) throw new Error('Give the ticket or tickets you got, or the project.');
      return waitFor({ kind: 'idle', projectId: resolveProject(project).id }, wait_seconds, extra, helpers);
    },
    readOnly
  );

  // feat/idle-projects: keeps the agents busy. Send work with send_to_projects (wait_seconds 0), then wait here for the
  // first project that has nothing left to do, and give it its next job.
  tool(
    'wait_for_idle',
    "Waits until one of the projects becomes idle: no session runs and no message waits for its turn (held messages do not count). Returns at once when none of them is working. The answer: checked_at (pass it as since next time), became_idle (with each project's last_reply and last_session), still_working and already_idle (idle before since). Give each project that became idle its next job.",
    {
      projects: z.array(projectRef).max(20).optional()
        .describe('Up to 20 projects. Default: the projects you started a session in, sent a message to or made in the last 7 days (at most 20, the most recent first).'),
      since: z.string().optional()
        .describe("A time (ISO 8601): only projects that became idle after it count. Pass the previous answer's checked_at. Default: the start of this call."),
      wait_seconds: waitField,
      include_already_idle: z.boolean().optional()
        .describe('Also return at once when a project is idle already, with its last reply (default false).'),
    },
    async ({ projects, since, wait_seconds, include_already_idle }, extra) => {
      let sinceMs = Date.now();
      if (since != null && String(since).trim()) {
        sinceMs = Date.parse(String(since).trim());
        if (!Number.isFinite(sinceMs)) throw new Error(`"${since}" is not a time. Give since as an ISO time, for example the checked_at of the previous answer.`);
      }
      const ids = projects?.length ? [...new Set(projects.map((ref) => resolveProject(ref).id))] : defaultIdleProjects(helpers.attribution);
      if (!ids.length) throw new Error('Give projects: you have not started a session in the last 7 days.');
      const includeAlready = Boolean(include_already_idle);
      const check = (entry) => checkIdle(entry.projectId, sinceMs, includeAlready);
      const entries = ids.map((projectId) => ({ projectId }));
      let waited = {};
      // Nothing works now (all idle, or deleted): nothing would change by waiting.
      if (entries.map(check).some((c) => c.facts && !c.facts.idle)) {
        waited = await waitForTickets(entries, wait_seconds, 'any', extra, helpers, idleProgress, { check });
      }
      const reply = idleReply(ids, sinceMs, includeAlready, helpers);
      return waited.wait_note ? { ...reply, wait_note: waited.wait_note } : reply;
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
              .map((l) => ({ from: l.type === 'user' ? 'user' : 'agent', text: clip(l.content, 6000), at: l.ts })), // at: feat/activity-log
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
      if (stopped) keepGoingOff(p.id, KEEP_GOING_NOTES.stopped);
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
      // feat/agent-stand-in: no agent can take the work now; a session without a message is not queued.
      if (r.status === 'waiting') {
        return drop({
          project: p.name, status: 'waiting', until: r.until ?? undefined, reason: r.note,
          note: 'No session was started, and this one does not start by itself. Call run_now again when the agent is back.',
        });
      }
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
    "The agent's memory for a project: /memories/brief.md (what to build), /memories/plan.md (the checklist), /memories/progress.md (a note per session), /memories/decisions.md, and notes. read without a path lists the entries." +
      (viewOnly ? '' : ' write replaces an entry: use it to steer the agent, for example by changing the brief or the plan.'),
    {
      project: projectRef,
      action: viewOnly ? z.literal('read') : z.enum(['read', 'write']),
      path: z.string().optional().describe('For example /memories/plan.md'),
      ...(viewOnly ? {} : { content: z.string().optional() }),
    },
    async ({ project, action, path: entryPath, content }) => {
      const p = resolveProject(project);
      if (!viewOnly) ensureStandardEntries(p.id);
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
    },
    viewOnly ? readOnly : undefined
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

  return { server, deniedTools };
}

/** POST /api/mcp: the MCP server for Claude Code. Stateless: every request gets a fresh server. */
export function mountControlMcp(app, helpers) {
  app.post(MCP_PATH, async (req, res) => {
    const viewOnly = Boolean(req.oauthGrant && !hasWriteScope(req.oauthGrant.scope));
    const { server, deniedTools } = buildServer({ ...helpers, attribution: requestAttribution(req) }, viewOnly);
    if (viewOnly && req.body?.method === 'tools/call') {
      const { id, params } = req.body;
      if ((typeof id === 'number' || typeof id === 'string') &&
        (deniedTools.has(params?.name) || (params?.name === 'memory' && params.arguments?.action === 'write'))) {
        const resource = new URL(MCP_PATH, appOrigin(req));
        return res.status(403).set('WWW-Authenticate', bearerChallenge(resource, 'read write', 'insufficient_scope')).json({
          jsonrpc: '2.0', id,
          error: { code: -32001, message: 'This connection can only view data. This action requires write access.' },
        });
      }
    }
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
