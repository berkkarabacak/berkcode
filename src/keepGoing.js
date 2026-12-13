// feat/idle-projects: "keep going". A project the owner switched it on for continues its plan by itself when nothing
// waits: a sweep every minute (RUNNER_KEEP_GOING_TICK_MS) and whenever a project becomes idle starts a session without
// a message on it (trigger 'continue': "do the next open plan step"), unless keepGoingBlock says why not.
// Some reasons switch keep going off (Stop, failures, a stuck session, a budget, sessions that change nothing): the owner
// turns it on again. The others only wait, and keep_going_note says why in plain words.
import { db } from './db.js';
import { bus, emit } from './events.js';
import { getSetting, pausedSince } from './settings.js';
import { AGENTS, getProject, setProjectFields, effectiveLimits, monthlyCapReached, projectRunBlock } from './projects.js';
import { projectFolderBusy, startRun, LIMIT_CONTINUABLE, LIMIT_STUCK_OR_LOOP, LIMIT_BUDGET } from './runner.js';
import { agentAvailability, plannedAgent, untilText } from './availability.js';
import { planCounts } from './idle.js';
import { redact } from './redact.js';

const MINUTE = 60_000;
const PAID = new Set(['claude', 'openrouter', 'openai']);
const label = (agent) => AGENTS[agent]?.label ?? agent;

/** Who a keep-going session is started by: its own line under Usage → By person (not the schedule's). */
export const KEEP_GOING_ATTRIBUTION = Object.freeze({ kind: 'schedule', name: 'Keep going', id: 'keep-going' });
/** No progress: this many automatic sessions in a row changed no file and no memory entry but the progress notes. */
export const NO_PROGRESS_RUNS = 3;

export const KEEP_GOING_NOTES = {
  stopped: 'Turned off because you pressed Stop.',
  undone: 'Turned off because you undid a session.',
  noProgress: `Stopped: the last ${NO_PROGRESS_RUNS} automatic sessions changed nothing.`,
  paid: 'Keep going does not use paid agents. Turn it on under Settings → Runs and limits.',
};

// Sessions of the project since keep going was last turned on, newest first (skipped ones never count).
const runsSince = db.prepare(`SELECT id, trigger, status, error, changed_files, memory_written, restart_from, started_at, ended_at
  FROM runs WHERE project_id = ? AND status != 'skipped' AND started_at > ? ORDER BY id DESC LIMIT 50`);
const lastEnd = db.prepare("SELECT MAX(ended_at) AS at FROM runs WHERE project_id = ? AND status NOT IN ('running', 'skipped') AND ended_at IS NOT NULL");
const anyQueued = db.prepare('SELECT 1 FROM chat_queue WHERE project_id = ? LIMIT 1');
// Automatic sessions since the start of the day, also those from before keep going was last turned on (switching it
// off and on does not start a new day).
const automaticToday = db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND trigger = 'continue' AND status != 'skipped'
  AND restart_from IS NULL AND started_at >= ?`);
const automaticRunning = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE trigger = 'continue' AND status = 'running'");
// Longest without a session first, so that the parallel cap does not always favour the same projects.
const keepGoingProjects = db.prepare(`SELECT p.id FROM projects p
  LEFT JOIN (SELECT project_id, MAX(ended_at) AS ended FROM runs WHERE status != 'skipped' GROUP BY project_id) r ON r.project_id = p.id
  WHERE p.keep_going = 1 ORDER BY COALESCE(r.ended, ''), p.id`);

/**
 * The start of the day of `now` in the time zone `tz` (the project's: its schedule and the times in its notes, such as
 * "until tomorrow 09:00", use it too), as an ISO time. An unknown time zone: the server's day.
 */
export function dayStart(now, tz) {
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz || undefined, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    const parts = (ms) => Object.fromEntries(format.formatToParts(new Date(ms)).map(({ type, value }) => [type, Number(value)]));
    // How far the zone's clock is ahead of UTC at `ms`.
    const offset = (ms) => {
      const p = parts(ms);
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
    };
    const today = parts(now);
    const midnight = Date.UTC(today.year, today.month - 1, today.day);
    // The zone's midnight, with the offset of that moment (a change of summer time during the day is allowed for).
    const guess = midnight - offset(now);
    return new Date(midnight - offset(guess)).toISOString();
  } catch {
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    return day.toISOString();
  }
}

const parseList = (text) => {
  try {
    const value = JSON.parse(text ?? 'null');
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
};

/**
 * An automatic session that changed no file and wrote no memory entry other than its progress note. Without a record of
 * the files (the session ended before the agent started, or the folder could not be read) it is not known: not counted.
 */
function changedNothing(run) {
  const files = parseList(run.changed_files);
  if (!files) return false;
  const fileCount = ['added', 'changed', 'removed'].reduce((n, key) => n + (Array.isArray(files[key]) ? files[key].length : 0), 0);
  const memory = Array.isArray(parseList(run.memory_written)) ? parseList(run.memory_written) : [];
  return fileCount === 0 && memory.every((entry) => entry === '/memories/progress.md');
}

const isAutomatic = (run) => run.trigger === 'continue' && run.restart_from == null;

/**
 * Whether an automatic session tells anything about progress. Not one that the app's restart interrupted, nor one that
 * ended at a usage or credit limit (or another limit than steps or time): its agent may not have had a chance to work.
 */
const showsProgress = (run) => {
  if (run.status === 'interrupted') return false;
  if (run.status === 'limit_reached') return LIMIT_CONTINUABLE.test(run.error ?? '');
  return true;
};

/** "(until today 17:30)", or "(the app tries again …)" when the time is a guess. */
function backText(state, tz, now) {
  if (state?.until == null) return '';
  return state.until_known === false ? ` (the app tries again ${untilText(state.until, tz, now)})` : ` (until ${untilText(state.until, tz, now)})`;
}

const block = (check, text, { off = false, lasting = true } = {}) => ({ check, text, off, lasting });

/**
 * Why keep going does not start a session of `p` now, or null when it may. Returns { check, text, off, lasting }:
 * `text` is the plain reason (the note), `off`: keep going is switched off for it, `lasting`: the note is kept (the
 * short waits, such as a session working or the gap between sessions, leave the note as it is).
 * Only sessions started after keep going was last turned on count for the checks that look at earlier sessions (the
 * sessions per day count from midnight).
 */
export function keepGoingBlock(p, now = Date.now()) {
  const result = keepGoingCheck(p, now);
  return result.check ? result : null;
}

/** keepGoingBlock's checks. When it may start: { check: null, agent }, the agent the checks approved (paid rules). */
function keepGoingCheck(p, now) {
  // 1. Busy: a session works, a folder operation runs, or a message is in the queue (held ones too).
  if (projectFolderBusy(p.id)) return block('busy', 'A session is working.', { lasting: false });
  if (anyQueued.get(p.id)) return block('queued', 'Messages are in the queue.', { lasting: false });

  const runs = runsSince.all(p.id, p.keep_going_since ?? '');
  const last = runs[0];
  // 2. The owner pressed Stop.
  if (last?.status === 'stopped') return block('stopped', KEEP_GOING_NOTES.stopped, { off: true });
  // 3. Failed sessions in a row (an interrupted one neither counts nor breaks the row).
  const maxFailures = getSetting('keep_going_max_failures');
  let failures = 0;
  for (const run of runs) {
    if (run.status === 'interrupted') continue;
    if (run.status !== 'failed') break;
    failures++;
  }
  if (failures >= maxFailures) {
    const problem = runs.find((run) => run.status === 'failed')?.error;
    return block('failures', `Turned off after ${failures} failed sessions in a row.${problem ? ` Last problem: ${redact(problem).split('\n')[0].slice(0, 200)}` : ''}`, { off: true });
  }
  // 4. The last session seemed stuck or looped, or reached a budget. (A step or time limit continues; a usage limit or
  //    a credit outage waits for the agent, check 6.)
  if (last?.status === 'limit_reached' && LIMIT_STUCK_OR_LOOP.test(last.error ?? '')) {
    return block('stuck', 'Turned off because the last session seemed stuck.', { off: true });
  }
  if (last?.status === 'limit_reached' && LIMIT_BUDGET.test(last.error ?? '')) {
    return block('budget', 'Turned off because the last session reached its budget.', { off: true });
  }
  // 12. No progress (checked here, with the other reasons that switch it off).
  const automatic = runs.filter((run) => isAutomatic(run) && showsProgress(run)).slice(0, NO_PROGRESS_RUNS);
  if (automatic.length === NO_PROGRESS_RUNS && automatic.every(changedNothing)) return block('no_progress', KEEP_GOING_NOTES.noProgress, { off: true });

  // 5. The plan has no open step.
  const plan = planCounts(p.id);
  if (!plan.open) {
    if (plan.starter) return block('plan', 'The plan is still the starter plan: send the first task.');
    if (!plan.total) return block('plan', 'The plan has no steps yet: send the first task.');
    if (plan.blocked) return block('plan', 'Only blocked plan steps are left; it continues when new steps are added.');
    return block('plan', 'Plan is done; it continues when new steps are added.');
  }
  // 6. No agent can take the work now.
  const planned = plannedAgent(p, now);
  if (planned.waiting) {
    return block('waiting', `Waiting for ${label(planned.waiting.agent)} to be back${backText(planned.waiting, p.timezone, now)}.`);
  }
  const state = agentAvailability(planned.agent, now);
  if (!state.available) return block('waiting', `Waiting for ${label(planned.agent)} to be back${backText(state, p.timezone, now)}.`);
  // 7. Paid agents: only when the owner allows it, only the project's own agent, and only with a budget per session.
  const own = p.home_agent || p.agent;
  if (PAID.has(planned.agent)) {
    if (!getSetting('keep_going_paid')) return block('paid', KEEP_GOING_NOTES.paid);
    if (planned.agent !== own) {
      return block('paid', `Keep going does not use ${label(planned.agent)} while it takes over for ${label(own)}; it continues when ${label(own)} is back.`);
    }
    if (effectiveLimits({ ...p, agent: planned.agent }).budgetUsd == null) {
      return block('paid', `Keep going needs a budget per session for ${label(planned.agent)}: set one in the Setup tab or under Settings → ${label(planned.agent)}.`);
    }
  }
  // 8. The monthly cap.
  if (monthlyCapReached(planned.agent)) return block('cap', `${label(planned.agent)} reached its monthly cap; it continues when the cap allows.`);
  // 9. Automatic sessions today.
  const perDay = getSetting('keep_going_sessions_per_day');
  const today = automaticToday.get(p.id, dayStart(now, p.timezone)).n;
  if (today >= perDay) return block('per_day', `It did ${today} automatic session${today === 1 ? '' : 's'} today, the most for one day; it continues tomorrow.`);
  // 10. The gap after the project's last session (any session: the owner or Claude Code may want to send a message).
  const gapMs = getSetting('keep_going_gap_minutes') * MINUTE;
  const ended = Date.parse(lastEnd.get(p.id)?.at ?? '');
  if (gapMs > 0 && Number.isFinite(ended) && now - ended < gapMs) {
    return { ...block('gap', 'It waits a moment after the last session.', { lasting: false }), retryAt: ended + gapMs };
  }
  // 11. Automatic sessions working at once, in the whole app.
  const parallel = getSetting('keep_going_max_parallel');
  if (automaticRunning.get().n >= parallel) return block('parallel', `Other projects keep going now (at most ${parallel} at once).`, { lasting: false });
  return { check: null, agent: planned.agent };
}

function setNote(p, note) {
  if ((p.keep_going_note ?? null) === (note ?? null)) return false;
  setProjectFields(p.id, { keep_going_note: note ?? null });
  return true;
}

/** Switches keep going off for a project, with the reason as its note (the owner turns it on again). */
export function keepGoingOff(projectId, note) {
  const p = getProject(projectId);
  if (!p?.keep_going) return false;
  setProjectFields(p.id, { keep_going: 0, keep_going_note: note });
  console.log(redact(`Keep going was turned off for project "${p.name}": ${note}`));
  emit('projects-changed', {});
  return true;
}

let sweeping = false;

/**
 * One look at every project with keep going on: starts a session on those that may continue, writes the note of those
 * that wait, and switches it off for those that must stop. Synchronous. Returns { started: [projectId], blocked:
 * [{ id, check, text }] }.
 */
export function keepGoingSweep({ now = Date.now() } = {}) {
  const result = { started: [], blocked: [] };
  if (sweeping || pausedSince()) return result;
  sweeping = true;
  let changed = false;
  let retryAt = null;
  try {
    for (const { id } of keepGoingProjects.all()) {
      const p = getProject(id);
      if (!p?.keep_going) continue;
      let why;
      let approved = null;
      try {
        const checked = projectRunBlock(p.agent) ? block('retired', projectRunBlock(p.agent)) : keepGoingCheck(p, now);
        why = checked.check ? checked : null;
        approved = checked.agent ?? null;
      } catch (err) {
        console.error(redact(`Keep going could not check project "${p.name}": ${err.message}`));
        continue;
      }
      if (why) {
        result.blocked.push({ id: p.id, check: why.check, text: why.text });
        if (why.retryAt != null) retryAt = Math.min(retryAt ?? Infinity, why.retryAt);
        if (why.off) {
          setProjectFields(p.id, { keep_going: 0, keep_going_note: why.text });
          console.log(redact(`Keep going was turned off for project "${p.name}": ${why.text}`));
          changed = true;
        } else if (why.lasting) {
          changed = setNote(p, why.text) || changed;
        }
        continue;
      }
      let r;
      try {
        // Only on the agent the checks approved: if another one would do it now, the next look decides again.
        r = startRun(p.id, 'continue', { attribution: KEEP_GOING_ATTRIBUTION, onlyAgent: approved });
      } catch (err) {
        // The app is shutting down: nothing to note.
        if (err.status === 503) break;
        result.blocked.push({ id: p.id, check: 'error', text: err.message });
        changed = setNote(p, redact(`Could not start: ${err.message}`)) || changed;
        continue;
      }
      if (r.status === 'running') {
        result.started.push(p.id);
        changed = setNote(p, null) || changed;
        console.log(redact(`Keep going started session #${r.runId} of project "${p.name}".`));
      } else if (r.status === 'agent_changed') {
        // A short wait: no note.
        result.blocked.push({ id: p.id, check: 'agent_changed', text: r.note });
      } else if (r.status === 'waiting') {
        result.blocked.push({ id: p.id, check: 'waiting', text: r.note });
        changed = setNote(p, `Waiting for ${label(r.agent)} to be back${backText({ until: r.until ? Date.parse(r.until) : null, until_known: r.until_known }, p.timezone, now)}.`) || changed;
      } else {
        // Skipped (for example a credit outage while no other agent may take the work): its row says why.
        const text = String(r.reason ?? 'skipped').replace(/^skipped: /, '');
        result.blocked.push({ id: p.id, check: 'skipped', text });
        changed = setNote(p, `Not started: ${text}.`) || changed;
      }
    }
  } finally {
    sweeping = false;
  }
  if (changed) emit('projects-changed', {});
  if (retryAt != null) sweepAt(retryAt);
  return result;
}

// ---------- When to look ----------
// Every RUNNER_KEEP_GOING_TICK_MS (default a minute, read when it starts), when a project becomes idle or an agent's
// availability changes, when the gap after a project's last session ends, and right after the owner turns keep going on.
// Never two looks at once.

let timer = null;
let soon = null;
let at = null;
let atTimer = null;
let listener = null;

function runSweep() {
  try {
    keepGoingSweep();
  } catch (err) {
    console.error(redact(`Keep going failed: ${err.message}`));
  }
}

/** A look as soon as the current work is done (never inside the code that ended a session). */
export function sweepSoon() {
  if (!timer || soon) return;
  soon = setImmediate(() => {
    soon = null;
    runSweep();
  });
}

function sweepAt(ms) {
  if (!timer) return;
  if (at != null && at <= ms) return;
  clearTimeout(atTimer);
  at = ms;
  atTimer = setTimeout(() => {
    at = null;
    atTimer = null;
    runSweep();
  }, Math.max(0, ms - Date.now()) + 50);
  atTimer.unref?.();
}

/** Starts keep going: a look every RUNNER_KEEP_GOING_TICK_MS (default 60 s), the first one interval from now. */
export function startKeepGoing() {
  stopKeepGoing();
  const ms = Math.max(50, Number(process.env.RUNNER_KEEP_GOING_TICK_MS) || 60_000);
  timer = setInterval(runSweep, ms);
  timer.unref?.();
  listener = (ev) => {
    // A project has nothing left to do, or an agent may take work again.
    if (ev.type === 'project-idle' || ev.type === 'agents-changed') sweepSoon();
  };
  bus.on('event', listener);
}

export function stopKeepGoing() {
  clearInterval(timer);
  clearImmediate(soon);
  clearTimeout(atTimer);
  if (listener) bus.off('event', listener);
  timer = null;
  soon = null;
  at = null;
  atTimer = null;
  listener = null;
}
