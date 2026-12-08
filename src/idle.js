// feat/idle-projects: whether a project has nothing to do now, since when, and why, in plain words. Claude Code sees
// it in list_projects, get_project and status (idle_projects), and waits for it with wait_for_idle.
// Reads only: the runs, the queue, the plan and the plan of who does the project's work (src/availability.js).
import { db } from './db.js';
import { AGENTS } from './projects.js';
import { getEntry, parsePlan } from './memory.js';
import { PLAN_TEMPLATE } from './templates.js';
import { activeRunId, queuedMessages } from './runner.js';
import { HELD_WAITING_PREFIX, plannedAgent, untilText } from './availability.js';

const MINUTE = 60_000;
const label = (agent) => AGENTS[agent]?.label ?? agent;

const lastEnded = db.prepare(`SELECT MAX(ended_at) AS at FROM runs
  WHERE project_id = ? AND status NOT IN ('running', 'skipped') AND ended_at IS NOT NULL`);
const lastSession = db.prepare("SELECT status FROM runs WHERE project_id = ? AND status != 'skipped' ORDER BY id DESC LIMIT 1");

const sameText = (a, b) => String(a ?? '').replace(/\r\n/g, '\n').trim() === String(b ?? '').replace(/\r\n/g, '\n').trim();

/**
 * The project's plan in numbers: { open (todo or in progress), blocked, done, total, starter }. The starter plan every
 * new project gets (PLAN_TEMPLATE, untouched) counts as no plan (`starter: true`, all counts 0).
 */
export function planCounts(projectId) {
  const content = getEntry(projectId, '/memories/plan.md')?.content;
  const none = { open: 0, blocked: 0, done: 0, total: 0, starter: false };
  if (!content) return none;
  if (sameText(content, PLAN_TEMPLATE)) return { ...none, starter: true };
  const steps = parsePlan(content);
  const count = (...states) => steps.filter((step) => states.includes(step.status)).length;
  return { open: count('todo', 'in_progress'), blocked: count('blocked'), done: count('done'), total: steps.length, starter: false };
}

/** The first reason that applies, in plain words. */
function idleReason(project, { held, waiting, plan, last }, now) {
  if (held.length) return `messages are held: ${held[0].held_reason}`;
  const out = plannedAgent(project, now).waiting;
  if (out || waiting.length) {
    const agent = out?.agent ?? project.home_agent ?? project.agent;
    let when = '';
    if (out?.until != null) when = out.until_known ? ` (until ${untilText(out.until, project.timezone, now)})` : ` (the app tries again ${untilText(out.until, project.timezone, now)})`;
    return `waiting for ${label(agent)} to be back${when}`;
  }
  if (plan.total && !plan.open && !plan.blocked) return 'plan is done';
  if (plan.total && !plan.open) return 'only blocked plan steps';
  if (last?.status === 'failed') return 'last session failed';
  if (last?.status === 'stopped') return 'last session was stopped';
  if (last?.status === 'limit_reached') return 'last session hit a limit';
  return 'waiting for a task';
}

/**
 * Where `project` stands: { working, idle, idle_since (ISO or null), idle_minutes, idle_reason, open_plan_steps,
 * blocked_plan_steps, held_messages, waiting_messages }.
 * - working: a session runs now. idle: no session runs and no message waits for its turn (held messages do not count).
 * - idle_since: when its last session ended (a skipped one does not count), or when the project was made. Null while
 *   it is not idle; idle_minutes likewise.
 * - waiting_messages: messages held until an agent is back (HELD_WAITING_PREFIX); held_messages: all other held ones.
 * `queue`: the project's queue, when the caller has it already.
 */
export function idleFacts(project, { now = Date.now(), queue = null } = {}) {
  const items = queue ?? queuedMessages(project.id);
  const working = activeRunId(project.id) != null;
  const forTurn = items.filter((m) => !m.held_reason).length;
  const waiting = items.filter((m) => m.held_reason?.startsWith(HELD_WAITING_PREFIX));
  const held = items.filter((m) => m.held_reason && !m.held_reason.startsWith(HELD_WAITING_PREFIX));
  const plan = planCounts(project.id);
  const idle = !working && !forTurn;
  let since = null;
  let reason = null;
  if (idle) {
    since = lastEnded.get(project.id)?.at ?? project.created_at ?? null;
    reason = idleReason(project, { held, waiting, plan, last: lastSession.get(project.id) }, now);
  }
  const sinceMs = since == null ? NaN : Date.parse(since);
  return {
    working,
    idle,
    idle_since: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
    idle_minutes: Number.isFinite(sinceMs) ? Math.max(0, Math.floor((now - sinceMs) / MINUTE)) : null,
    idle_reason: reason,
    open_plan_steps: plan.open,
    blocked_plan_steps: plan.blocked,
    held_messages: held.length,
    waiting_messages: waiting.length,
  };
}

const recentlyRun = db.prepare("SELECT DISTINCT project_id AS id FROM runs WHERE started_at >= ? AND status != 'skipped'");

/**
 * The projects that may want a next job: a session in the last 14 days (or keep going on), not working now, longest
 * idle first, at most 20: [{ id, name, ...idleFacts }].
 */
export function idleProjects(projects, { now = Date.now(), limit = 20 } = {}) {
  const recent = new Set(recentlyRun.all(new Date(now - 14 * 24 * 60 * MINUTE).toISOString()).map((row) => row.id));
  return projects
    .filter((p) => recent.has(p.id) || Boolean(p.keep_going))
    .map((p) => ({ id: p.id, name: p.name, ...idleFacts(p, { now }), keep_going: Boolean(p.keep_going), keep_going_note: p.keep_going_note ?? null }))
    .filter((facts) => facts.idle)
    .sort((a, b) => (Date.parse(a.idle_since) || 0) - (Date.parse(b.idle_since) || 0) || a.id - b.id)
    .slice(0, limit);
}
