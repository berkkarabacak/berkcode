// feat/activity-log: the daily history (daily_stats), kept forever, and the activity report built on it.
//
// Each day has three kinds of rows:
// - detail rows (project, agent, account): sessions, outcomes, time and what the sessions used;
// - project rows (project, '', ''): the project's busy time and its idle time (the app was up, its agent was not
//   working), for every project that worked that day or in the 7 days before it, and every project that has "keep
//   going" on (feat/idle-projects; from the time it was turned on);
// - the app row (0, '', ''): the app's up and down time, the time no agent worked, and the sums of every detail row.
// snapshotDay() rewrites a day's rows from runs, run_steps, the queue deliveries and app_events. Rows of deleted
// projects stay (their runs are gone), and the app row keeps counting them: their sums, and their busy times (a project
// row keeps them in busy_spans). Those rows are marked (deleted = 1) and kept under the negative of the project's id,
// so a project that gets the same id again (from a backup) has rows of its own. Days use the app's local time zone.
import { db, now, transaction } from './db.js';
import { redact } from './redact.js';
import { usageRange } from './usage.js';

const DAY_MS = 86_400_000;
const ELIGIBLE_DAYS = 7;
const CATCH_UP_DAYS = 35;
// The agents a report can be filtered by (src/projects.js AGENTS; not imported, because projects.js imports this).
const AGENT_IDS = ['codex', 'kimi', 'antigravity', 'claude', 'openrouter'];

const iso = (ms) => new Date(ms).toISOString();
const ms = (text) => {
  const value = Date.parse(text ?? '');
  return Number.isFinite(value) ? value : null;
};
const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---------- Days ----------

const pad = (n) => String(n).padStart(2, '0');

/** The local day (YYYY-MM-DD, in the app's time zone) of a time. Never toISOString(), which gives the UTC date. */
export function dayKey(at = Date.now()) {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A local day's start and end (ms): from its midnight to the next one, so a day can be 23 or 25 hours long. */
export function dayBounds(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!match) throw new Error(`Not a day: ${day}`);
  const [y, m, d] = match.slice(1).map(Number);
  const start = new Date(y, m - 1, d);
  const end = new Date(y, m - 1, d);
  end.setDate(end.getDate() + 1);
  return { start: start.getTime(), end: end.getTime() };
}

const previousDay = (day) => dayKey(dayBounds(day).start - 1);
const nextDay = (day) => dayKey(dayBounds(day).end);

/** The days from the day of `fromMs` to the day of `toMs`, oldest first. */
function daysBetween(fromMs, toMs) {
  const out = [];
  const last = dayKey(toMs);
  for (let day = dayKey(fromMs); out.length < 400; day = nextDay(day)) {
    out.push(day);
    if (day >= last) break;
  }
  return out;
}

// ---------- Intervals ----------

/** Sorted, merged [start, end] intervals with end > start. */
function merge(intervals) {
  const parts = intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of parts) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
const total = (list) => list.reduce((sum, [a, b]) => sum + (b - a), 0);
const clip = (list, from, to) => merge(list.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]));
/** `list` without the parts covered by `cut` (both merged). */
function subtract(list, cut) {
  const out = [];
  for (const [a, b] of list) {
    let start = a;
    for (const [c, d] of cut) {
      if (d <= start || c >= b) continue;
      if (c > start) out.push([start, c]);
      start = Math.max(start, d);
      if (start >= b) break;
    }
    if (start < b) out.push([start, b]);
  }
  return out;
}

// ---------- App up and down ----------

const firstStart = db.prepare("SELECT at FROM app_events WHERE kind = 'app_start' ORDER BY at, id LIMIT 1");
const eventsBetween = db.prepare('SELECT at, kind, detail FROM app_events WHERE at >= ? AND at < ? ORDER BY at, id');
const stateBefore = db.prepare("SELECT at, kind FROM app_events WHERE at < ? AND kind IN ('app_stop', 'app_start') ORDER BY at DESC, id DESC LIMIT 1");
const eventsAfter = db.prepare("SELECT at, kind, detail FROM app_events WHERE at >= ? AND kind IN ('app_start', 'app_gap') ORDER BY at, id LIMIT 3");

/** Since when the app records when it is up and down (its first app_start), or null. */
function knownSince() {
  return ms(firstStart.get()?.at);
}

/**
 * When the app was not running between `from` and `to`: from each app_stop to the next app_start, and each app_gap
 * (from its last heartbeat to when it noticed). Overlaps count once.
 */
export function downIntervals(from, to, nowMs = Date.now()) {
  const before = stateBefore.get(iso(from));
  const events = [...(before?.kind === 'app_stop' ? [before] : []), ...eventsBetween.all(iso(from), iso(to)), ...eventsAfter.all(iso(to))];
  const down = [];
  let stoppedAt = null;
  for (const event of events) {
    const at = ms(event.at);
    if (at == null) continue;
    if (event.kind === 'app_stop') {
      stoppedAt ??= at;
    } else if (event.kind === 'app_start') {
      if (stoppedAt != null) down.push([stoppedAt, at]);
      stoppedAt = null;
    } else if (event.kind === 'app_gap') {
      let gapFrom = null;
      try {
        gapFrom = ms(JSON.parse(event.detail ?? 'null')?.from);
      } catch {
        /* no detail */
      }
      if (gapFrom != null) down.push([gapFrom, at]);
    }
  }
  if (stoppedAt != null) down.push([stoppedAt, nowMs]);
  return clip(down, from, to);
}

/**
 * Up and down time in [from, to), and what of it was idle (up, and not covered by `busy`). null fields: not known
 * (before the app first recorded an app_start).
 */
function upDown(from, to, busy, nowMs, since = knownSince()) {
  const start = since == null ? to : Math.max(from, since);
  if (start >= to) return { up: null, down: null, idle: null };
  const down = downIntervals(start, to, nowMs);
  const up = subtract([[start, to]], down);
  return { up: Math.round(total(up)), down: Math.round(total(down)), idle: Math.round(total(subtract(up, merge(busy)))) };
}

// ---------- Why a run ended ----------

const AUTH_PROBLEM = /^No (?:Claude API key is set|OpenRouter key is saved|.+ account is signed in)\b/;

/** A run's end_reason, worked out from its status and error for runs from before the activity log. null: running. */
export function endReasonOf(run) {
  if (run.end_reason) return run.end_reason;
  const error = String(run.error ?? '');
  switch (run.status) {
    case 'success':
    case 'stopped':
    case 'interrupted':
    case 'skipped':
      return run.status;
    case 'limit_reached':
      if (/^Step limit|own step limit/.test(error)) return 'step_limit';
      if (/^Time limit/.test(error)) return 'time_limit';
      if (/stuck in a loop/.test(error)) return 'loop';
      if (/seemed stuck/.test(error)) return 'stuck';
      // Integration: the app restarted while the session's agent was out and nothing could take it (feat/agent-stand-in,
      // "Waiting for …"), or during an automatic keep going session (feat/idle-projects). Before the cap and usage words.
      if (/^Waiting for |^The app restarted during this automatic session/.test(error)) return 'interrupted';
      // feat/agent-stand-in: a credit outage (sessions of a version without the activity log have no end_reason).
      if (/or until you add credit and turn it back on\.$/.test(error)) return 'credit';
      if (/usage limit/i.test(error)) return 'usage_limit';
      if (/budget|cap\b/i.test(error)) return 'budget';
      if (/stopping when the app restarted/.test(error)) return 'interrupted';
      return 'error';
    case 'failed':
      return AUTH_PROBLEM.test(error) ? 'auth' : 'error';
    default:
      return null;
  }
}

// ---------- One day ----------

// Every run that started on the day or in the 7 days before it: the day's sessions, the runs still busy at its start,
// and which projects count as active (eligible for idle time). Indexed by runs_started_at.
const RUN_ROWS = `
  SELECT r.id, r.project_id, p.name AS project_name, p.created_at AS project_created_at,
         COALESCE(r.agent, p.agent) AS agent, COALESCE(r.account_label, '') AS account_label,
         r.status, r.started_at, r.ended_at, r.duration_ms, r.agent_started_at, r.agent_ended_at, r.end_reason, r.error,
         r.setup_ms, r.tool_ms, r.test_ms, r.thinking_ms, r.model_ms, r.turns, r.tool_errors,
         r.input_tokens, r.output_tokens, r.reasoning_tokens, r.cost_usd, r.changed_files,
         EXISTS (SELECT 1 FROM runs c WHERE c.restart_from = r.id) AS restarted
  FROM runs r JOIN projects p ON p.id = r.project_id
  WHERE r.status != 'skipped' AND COALESCE(r.agent, p.agent) != 'gemini'`;
const runsAround = db.prepare(`${RUN_ROWS} AND r.started_at >= ? AND r.started_at < ? ORDER BY r.started_at, r.id`);
// All of one project's sessions, read once when it is deleted (one query instead of one per day).
const projectRunRows = db.prepare(`${RUN_ROWS} AND r.project_id = ? ORDER BY r.started_at, r.id`);
// Integration with feat/idle-projects: projects with "keep going" on are meant to work, so they count as active (their
// idle time is counted) also without a session in the 7 days before, from the time keep going was turned on.
const keepGoingProjects = db.prepare(`SELECT id, name, created_at, keep_going_since FROM projects
  WHERE keep_going = 1 AND (keep_going_since IS NULL OR keep_going_since < ?)`);
const lastLog =db.prepare('SELECT ts FROM run_logs WHERE run_id = ? ORDER BY seq DESC LIMIT 1');
const testSteps = db.prepare("SELECT COUNT(*) AS n FROM run_steps WHERE run_id = ? AND is_test = 1 AND COALESCE(status, '') != 'interrupted'");
const deliveries = db.prepare('SELECT queued_at, delivered_at, held_ms FROM chat_queue_deliveries WHERE run_id = ?');
// The kept rows of deleted projects (detail and project rows): marked ones, and any whose project is gone but that were
// not marked yet.
const keptRows = db.prepare(`SELECT * FROM daily_stats WHERE day = ? AND project_id != 0
  AND (deleted = 1 OR project_id NOT IN (SELECT id FROM projects))`);

/**
 * When a run was busy: from its start for its duration. A running run counts up to now. An interrupted run without
 * a duration ends at its last sign of life (its agent's end, else its last log entry), never at the restart time.
 */
export function runSpan(run, nowMs = Date.now()) {
  const start = ms(run.started_at);
  if (start == null) return null;
  let end;
  if (run.status === 'running') end = nowMs;
  else if (run.duration_ms != null) end = start + Number(run.duration_ms);
  else if (run.status === 'interrupted' || endReasonOf(run) === 'interrupted') {
    end = ms(run.agent_ended_at) ?? ms(lastLog.get(run.id)?.ts) ?? start;
    const ended = ms(run.ended_at);
    if (ended != null) end = Math.min(end, ended);
  } else end = ms(run.ended_at) ?? start;
  return [start, Math.max(start, Math.min(end, nowMs))];
}

export function filesCount(json) {
  try {
    const changed = JSON.parse(json ?? 'null');
    if (!changed || typeof changed !== 'object') return null;
    return ['added', 'changed', 'removed'].reduce((n, k) => n + (Array.isArray(changed[k]) ? changed[k].length : 0), 0);
  } catch {
    return null;
  }
}

const COUNTS = ['sessions', 'success', 'failed', 'limit_reached', 'stopped', 'interrupted'];
// Sums that stay NULL when nothing on that day had them (older runs have no step fields).
const SUMS = ['setup_ms', 'tool_ms', 'model_ms', 'thinking_ms', 'test_ms', 'test_runs', 'queue_wait_ms', 'queue_waits', 'steps', 'tool_errors',
  'input_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd', 'files_changed', 'timed_sessions'];
const COLUMNS = ['day', 'project_id', 'project_name', 'agent', 'account_label', ...COUNTS, 'busy_ms', 'setup_ms', 'tool_ms', 'model_ms',
  'thinking_ms', 'test_ms', 'test_runs', 'queue_wait_ms', 'queue_waits', 'queue_wait_max_ms', 'idle_ms', 'app_up_ms', 'app_down_ms',
  'steps', 'tool_errors', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd', 'files_changed', 'timed_sessions',
  'end_reasons', 'computed_at', 'busy_spans'];

/** A project row's busy times ([start, end] ms pairs) as stored in busy_spans; null when none or unreadable. */
function spansOf(row) {
  try {
    const spans = JSON.parse(row?.busy_spans ?? 'null');
    return Array.isArray(spans) ? spans.filter((s) => Array.isArray(s) && s.length === 2 && s.every(Number.isFinite)) : null;
  } catch {
    return null;
  }
}

const addTo = (row, field, value) => {
  if (value == null || value === '') return;
  const n = Number(value);
  if (Number.isFinite(n)) row[field] = (row[field] ?? 0) + n;
};
const maxInto = (row, field, value) => {
  if (value == null) return;
  row[field] = row[field] == null ? value : Math.max(row[field], value);
};
const reasonsOf = (row) => {
  try {
    const parsed = typeof row.end_reasons === 'string' ? JSON.parse(row.end_reasons) : row.end_reasons;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};
const emptyRow = (day, projectId, projectName, agent, account) => ({
  day, project_id: projectId, project_name: projectName, agent, account_label: account,
  ...Object.fromEntries(COUNTS.map((c) => [c, 0])), busy_ms: 0, end_reasons: {},
});

/** Adds the sums of detail rows (fresh or kept) into `into` (the app row). */
function sumInto(into, rows) {
  for (const row of rows) {
    for (const c of COUNTS) into[c] += Number(row[c]) || 0;
    for (const s of SUMS) addTo(into, s, row[s]);
    maxInto(into, 'queue_wait_max_ms', row.queue_wait_max_ms);
    for (const [reason, n] of Object.entries(reasonsOf(row))) into.end_reasons[reason] = (into.end_reasons[reason] ?? 0) + (Number(n) || 0);
  }
}

const isDetail = (row) => Number(row.project_id) !== 0 && row.agent !== '';
const isProjectRow = (row) => Number(row.project_id) !== 0 && row.agent === '' && row.account_label === '';
const isAppRow = (row) => Number(row.project_id) === 0 && row.agent === '' && row.account_label === '';

/**
 * A day's rows, worked out from what the database holds now: `rows` (detail, project and app rows; the app row also
 * counts `kept`) and `kept` (the stored detail and project rows of projects deleted since). Nothing is written.
 * projectRuns: only the rows of the project these sessions are of (all its sessions, as projectRunRows reads them),
 * without the app row and the kept rows.
 */
export function computeDay(day, nowMs = Date.now(), { projectRuns = null } = {}) {
  const { start, end } = dayBounds(day);
  const until = Math.min(end, nowMs);
  if (until <= start) return { rows: [], kept: [] };
  const computedAt = iso(nowMs);
  const details = new Map();
  const projects = new Map();
  const allBusy = [];
  const from = iso(start - ELIGIBLE_DAYS * DAY_MS);
  const to = iso(end);
  const runs = projectRuns ? projectRuns.filter((r) => r.started_at >= from && r.started_at < to) : runsAround.all(from, to);
  for (const run of runs) {
    const span = runSpan(run, nowMs);
    const project = projects.get(run.project_id) ?? { name: run.project_name, created: ms(run.project_created_at), busy: [] };
    projects.set(run.project_id, project);
    const startedToday = ms(run.started_at) >= start;
    const busy = span ? Math.max(0, Math.min(span[1], until) - Math.max(span[0], start)) : 0;
    if (!startedToday && busy <= 0) continue;
    if (busy > 0) {
      project.busy.push(span);
      allBusy.push(span);
    }
    const key = `${run.project_id}\u0000${run.agent}\u0000${run.account_label}`;
    const row = details.get(key) ?? emptyRow(day, run.project_id, run.project_name, run.agent || 'unknown', run.account_label);
    details.set(key, row);
    row.busy_ms += busy;
    if (!startedToday) continue;
    // An interrupted run that the app resumed after a restart is one session with its restart: the restart counts.
    if (!(run.status === 'interrupted' && run.restarted)) {
      row.sessions++;
      if (COUNTS.includes(run.status)) row[run.status]++;
      const reason = endReasonOf(run);
      if (reason && run.status !== 'running') row.end_reasons[reason] = (row.end_reasons[reason] ?? 0) + 1;
      if (run.agent_started_at) addTo(row, 'timed_sessions', 1);
    }
    for (const field of ['setup_ms', 'tool_ms', 'model_ms', 'thinking_ms', 'test_ms', 'tool_errors', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd']) {
      addTo(row, field, run[field]);
    }
    addTo(row, 'steps', run.turns); // the steps a session shows (runs.turns), known for older days too
    addTo(row, 'files_changed', filesCount(run.changed_files));
    if (run.agent_started_at) addTo(row, 'test_runs', testSteps.get(run.id).n);
    for (const d of deliveries.all(run.id)) {
      const queued = ms(d.queued_at);
      const delivered = ms(d.delivered_at);
      if (queued == null || delivered == null) continue;
      const wait = Math.max(0, Math.round(delivered - queued - (Number(d.held_ms) || 0)));
      addTo(row, 'queue_wait_ms', wait);
      addTo(row, 'queue_waits', 1);
      maxInto(row, 'queue_wait_max_ms', wait);
    }
  }

  // Integration with feat/idle-projects: a project with keep going on is active from the time it was turned on (its
  // idle time counts from then), even with no session in the 7 days before. Not for the rows of a project being deleted.
  if (!projectRuns) {
    for (const p of keepGoingProjects.all(iso(end))) {
      if (projects.has(p.id)) continue;
      const created = ms(p.created_at);
      const on = ms(p.keep_going_since);
      projects.set(p.id, { name: p.name, created: Math.max(created ?? start, on ?? start), busy: [] });
    }
  }

  const since = knownSince();
  const rows = [];
  for (const row of details.values()) {
    row.busy_ms = Math.round(row.busy_ms);
    rows.push(row);
  }
  for (const [id, project] of projects) {
    const busy = clip(project.busy, start, until);
    const created = Math.max(start, project.created ?? start);
    const time = upDown(created, until, busy, nowMs, since);
    rows.push({
      ...emptyRow(day, id, project.name, '', ''),
      busy_ms: Math.round(total(busy)), idle_ms: time.idle, app_up_ms: time.up, app_down_ms: time.down,
      // When it worked, so the app row stays right after the project is deleted (its runs go with it).
      busy_spans: busy.length ? JSON.stringify(busy.map(([a, b]) => [Math.round(a), Math.round(b)])) : null,
    });
  }
  if (projectRuns) return finish(rows, computedAt, []);

  // Deleted projects' rows: their sums count, and their busy times join the union. A kept project row without busy
  // times (written before they were kept) adds its busy time, at most up to the time that is left.
  const kept = keptRows.all(day);
  const keptSpans = [];
  let keptBusyOnly = 0;
  for (const row of kept.filter(isProjectRow)) {
    const spans = spansOf(row);
    if (spans) keptSpans.push(...spans);
    else keptBusyOnly += Number(row.busy_ms) || 0;
  }
  const busy = clip([...allBusy, ...keptSpans], start, until);
  const time = upDown(start, until, busy, nowMs, since);
  let busyMs = Math.round(total(busy));
  if (keptBusyOnly > 0) {
    const added = Math.min(keptBusyOnly, time.idle ?? Math.max(0, until - start - busyMs));
    busyMs += added;
    if (time.idle != null) time.idle -= added;
  }
  const app = { ...emptyRow(day, 0, null, '', ''), busy_ms: busyMs, idle_ms: time.idle, app_up_ms: time.up, app_down_ms: time.down };
  sumInto(app, [...details.values(), ...kept.filter(isDetail)]);
  rows.push(app);
  return finish(rows, computedAt, kept);
}

/** Rounds a day's fresh rows and stamps them with the time they were computed. */
function finish(rows, computedAt, kept) {
  for (const row of rows) {
    for (const field of ['setup_ms', 'tool_ms', 'model_ms', 'thinking_ms', 'test_ms', 'queue_wait_ms']) if (row[field] != null) row[field] = Math.round(row[field]);
    if (row.cost_usd != null) row.cost_usd = Math.round(row.cost_usd * 1e6) / 1e6;
    row.end_reasons = Object.keys(row.end_reasons).length ? JSON.stringify(row.end_reasons) : null;
    row.computed_at = computedAt;
  }
  return { rows, kept };
}

// Marked rows (deleted = 1) are never deleted here: a project that got a deleted project's id again is another project.
const deleteDay = db.prepare('DELETE FROM daily_stats WHERE day = ? AND deleted = 0 AND (project_id = 0 OR project_id IN (SELECT id FROM projects))');
const deleteProjectDay = db.prepare('DELETE FROM daily_stats WHERE day = ? AND project_id = ? AND deleted = 0');
const insertRow = db.prepare(`INSERT OR REPLACE INTO daily_stats (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`);
const insertKept = db.prepare(`INSERT OR REPLACE INTO daily_stats (${COLUMNS.join(', ')}, deleted) VALUES (${COLUMNS.map(() => '?').join(', ')}, 1)`);

/**
 * Rewrites a day's rows in one transaction: the rows of projects that still exist and the app row go, fresh ones
 * come in. Rows of deleted projects stay, and the new app row still counts them. Returns the number of rows written.
 */
export function snapshotDay(day, nowMs = Date.now()) {
  return transaction(() => {
    const { rows } = computeDay(day, nowMs);
    if (!rows.length) return 0;
    deleteDay.run(day);
    for (const row of rows) insertRow.run(...COLUMNS.map((c) => row[c] ?? null));
    return rows.length;
  }, 'IMMEDIATE');
}

/** Rewrites one project's rows of a day (not the app row), for a day the history does not hold yet. In a transaction. */
function writeProjectDay(day, projectId, projectRuns, nowMs) {
  const { rows } = computeDay(day, nowMs, { projectRuns });
  deleteProjectDay.run(day, projectId);
  for (const row of rows) insertRow.run(...COLUMNS.map((c) => row[c] ?? null));
}

let reported = false;
function report(err) {
  if (!reported) console.error('The daily history could not be updated:', redact(err.message));
  reported = true;
}

/**
 * The hourly update: yesterday (so it is complete after midnight), today, and any day of the week before that is due
 * again (a session that ran past midnight ended since it was computed). Never throws.
 */
export function snapshotRecentDays(nowMs = Date.now()) {
  try {
    const today = dayKey(nowMs);
    const days = new Set([previousDay(today), today, ...daysDue(nowMs, ELIGIBLE_DAYS + 1)]);
    for (const day of [...days].sort()) snapshotDay(day, nowMs);
  } catch (err) {
    report(err);
  }
}

const appRowsSince = db.prepare("SELECT day, computed_at FROM daily_stats WHERE project_id = 0 AND agent = '' AND account_label = '' AND day >= ?");
// A session the day counts (it started on the day or in the 7 days before) that was still running when the day was
// computed: it ended since, or it is running now.
const endedSince = db.prepare(`SELECT 1 FROM runs WHERE started_at >= ? AND started_at < ?
  AND (status = 'running' OR ended_at > ?) LIMIT 1`);

const firstRunAt = db.prepare('SELECT MIN(started_at) AS at FROM runs');
const firstEventAt = db.prepare('SELECT at FROM app_events ORDER BY id LIMIT 1');
const firstStoredDay = db.prepare('SELECT MIN(day) AS day FROM daily_stats');

/** The first day the app knows anything about (its first session, app event or stored day), or null. */
function firstKnownDay() {
  const days = [firstRunAt.get()?.at, firstEventAt.get()?.at].map(ms).filter((at) => at != null).map((at) => dayKey(at));
  const stored = firstStoredDay.get()?.day;
  if (stored) days.push(stored);
  return days.sort()[0] ?? null;
}

/**
 * The days of the last `days` (today included) whose app row is missing, was computed before the day ended, or was
 * computed while one of the day's sessions was still running (it ended since, or still runs). Days before the app's
 * first known day have nothing to compute: the report works them out as empty.
 */
export function daysDue(nowMs = Date.now(), days = CATCH_UP_DAYS) {
  const first = firstKnownDay();
  if (!first) return [];
  const keys = [];
  for (let day = dayKey(nowMs); keys.length < days && day >= first; day = previousDay(day)) keys.push(day);
  if (!keys.length) return [];
  const computed = new Map(appRowsSince.all(keys.at(-1)).map((row) => [row.day, row.computed_at]));
  return keys.reverse().filter((day) => {
    const at = computed.get(day);
    const { start, end } = dayBounds(day);
    if (ms(at) == null || ms(at) < end) return true;
    return Boolean(endedSince.get(iso(start - ELIGIBLE_DAYS * DAY_MS), iso(end), at));
  });
}

/**
 * At start-up: marks the rows of deleted projects that are not marked yet, and brings the last 35 days up to date,
 * one day per setImmediate so the app stays responsive. Resolves with the number of days computed.
 */
export function catchUpDays({ nowMs, days = CATCH_UP_DAYS } = {}) {
  let due;
  keepDeletedProjectRows(); // rows of a project deleted while marking them failed
  try {
    due = daysDue(nowMs ?? Date.now(), days);
  } catch (err) {
    report(err);
    return Promise.resolve(0);
  }
  let done = 0;
  return new Promise((resolve) => {
    const next = () => {
      const day = due.shift();
      if (!day) return resolve(done);
      try {
        snapshotDay(day, nowMs ?? Date.now());
        done++;
      } catch (err) {
        report(err);
        return resolve(done);
      }
      setImmediate(next);
    };
    setImmediate(next);
  });
}

const appRowOf = db.prepare("SELECT computed_at FROM daily_stats WHERE day = ? AND project_id = 0 AND agent = '' AND account_label = ''");
const projectRowOf = db.prepare("SELECT busy_ms, busy_spans FROM daily_stats WHERE day = ? AND project_id = ? AND agent = '' AND account_label = ''");

/**
 * Before a project is deleted (its runs go with it): every day it worked is written into the history. A day the
 * history holds complete, computed after the project's sessions of that day ended, is left as it is (only the
 * project's own rows are written again when they lack its busy times). A day it does not hold yet gets only the
 * project's own rows (the rest of the day is still in `runs`). Returns the number of days written. Never throws.
 */
export function snapshotProjectDays(projectId, nowMs = Date.now()) {
  try {
    const id = Number(projectId);
    const runs = projectRunRows.all(id);
    // Per day the project worked: when its last session of that day ended (Infinity: one still runs).
    const lastEnd = new Map();
    for (const run of runs) {
      const span = runSpan(run, nowMs);
      if (!span) continue;
      const ended = run.status === 'running' ? Infinity : Math.max(span[1], ms(run.ended_at) ?? span[1]);
      for (const day of daysBetween(span[0], span[1])) lastEnd.set(day, Math.max(lastEnd.get(day) ?? -Infinity, ended));
    }
    let written = 0;
    const ownRows = [];
    for (const day of [...lastEnd.keys()].sort()) {
      const stored = appRowOf.get(day);
      const at = ms(stored?.computed_at);
      if (stored && at >= dayBounds(day).end && at >= lastEnd.get(day)) {
        // Complete. Its project row needs its busy times too (rows written before they were kept have none).
        const own = projectRowOf.get(day, id);
        if (own && (own.busy_spans != null || !Number(own.busy_ms))) continue;
        ownRows.push(day);
      } else if (!stored) {
        ownRows.push(day);
      } else {
        snapshotDay(day, nowMs);
        written++;
      }
    }
    if (ownRows.length) transaction(() => ownRows.forEach((day) => writeProjectDay(day, id, runs, nowMs)), 'IMMEDIATE');
    return written + ownRows.length;
  } catch (err) {
    report(err);
    return 0;
  }
}

const orphanRows = db.prepare(`SELECT rowid AS row_id, * FROM daily_stats WHERE deleted = 0 AND project_id > 0
  AND (? IS NULL OR project_id = ?) AND project_id NOT IN (SELECT id FROM projects)`);
const keptTwin = db.prepare('SELECT rowid AS row_id, * FROM daily_stats WHERE day = ? AND project_id = ? AND agent = ? AND account_label = ?');
const markRow = db.prepare('UPDATE daily_stats SET project_id = -project_id, deleted = 1 WHERE rowid = ?');
const dropRow = db.prepare('DELETE FROM daily_stats WHERE rowid = ?');

/** Two kept rows of the same day, project id, agent and account (a project id deleted twice) as one. */
function mergeKept(a, b) {
  const row = { ...emptyRow(a.day, a.project_id, b.project_name ?? a.project_name, a.agent, a.account_label), busy_ms: 0 };
  sumInto(row, [a, b]);
  const spansA = spansOf(a);
  const spansB = spansOf(b);
  const spans = merge([...(spansA ?? []), ...(spansB ?? [])]);
  const exact = (spansA || !Number(a.busy_ms)) && (spansB || !Number(b.busy_ms));
  row.busy_ms = exact ? Math.round(total(spans)) : (Number(a.busy_ms) || 0) + (Number(b.busy_ms) || 0);
  row.busy_spans = spans.length ? JSON.stringify(spans) : null;
  if (isProjectRow(a)) {
    for (const field of ['app_up_ms', 'app_down_ms']) row[field] = a[field] == null && b[field] == null ? null : Math.max(Number(a[field]) || 0, Number(b[field]) || 0);
    row.idle_ms = row.app_up_ms == null ? null : Math.max(0, row.app_up_ms - row.busy_ms);
  }
  row.end_reasons = Object.keys(row.end_reasons).length ? JSON.stringify(row.end_reasons) : null;
  row.computed_at = [a.computed_at, b.computed_at].sort().at(-1);
  return row;
}

/**
 * After a project is deleted: its rows in the history are marked as kept (deleted = 1) and move to the negative of
 * its id, so that they stay when a day is computed again, also once a project with the same id comes back from a
 * backup. projectId null: every unmarked row of a project that is gone. Returns the number of rows. Never throws.
 */
export function keepDeletedProjectRows(projectId = null) {
  try {
    const id = projectId == null ? null : Number(projectId);
    return transaction(() => {
      const rows = orphanRows.all(id, id);
      for (const row of rows) {
        const twin = keptTwin.get(row.day, -row.project_id, row.agent, row.account_label);
        if (!twin) {
          markRow.run(row.row_id);
          continue;
        }
        const merged = mergeKept(twin, { ...row, project_id: -row.project_id });
        dropRow.run(row.row_id);
        insertKept.run(...COLUMNS.map((c) => merged[c] ?? null));
      }
      return rows.length;
    }, 'IMMEDIATE');
  } catch (err) {
    report(err);
    return 0;
  }
}

// ---------- The activity report ----------

/** The report's periods (v1 and MCP names) and the usage.js names they stand for. */
export const ACTIVITY_PERIODS = { today: 'today', '7d': '7days', '30d': '30days', '90d': '90days' };
const PERIOD_NAMES = { '7days': '7d', '30days': '30d', '90days': '90d' };

/**
 * The period, project id and agent of a REST query (?period=7d&project=3&agent=kimi). Bad values: a 400 error.
 * history: also read ?days=N (1-90), the number of days the report's `days` list covers (the owner's Usage page).
 */
export function activityQuery(query = {}, { history = false } = {}) {
  const raw = String(query.period ?? '7d');
  const period = PERIOD_NAMES[raw] ?? raw;
  if (!Object.hasOwn(ACTIVITY_PERIODS, period)) throw httpError(400, 'The period must be today, 7d, 30d or 90d.');
  let projectId = null;
  if (query.project != null && query.project !== '') {
    if (!/^\d+$/.test(String(query.project))) throw httpError(400, 'The project must be a project id (a whole number).');
    projectId = Number(query.project);
  }
  let agent = null;
  if (query.agent != null && query.agent !== '') {
    agent = String(query.agent);
    if (!AGENT_IDS.includes(agent)) throw httpError(400, `The agent must be one of ${AGENT_IDS.join(', ')}.`);
  }
  if (!history || query.days == null || query.days === '') return { period, projectId, agent };
  const historyDays = Number(query.days);
  if (!/^\d+$/.test(String(query.days)) || historyDays < 1 || historyDays > 90) throw httpError(400, 'The days must be a whole number from 1 to 90.');
  return { period, projectId, agent, historyDays };
}

const LABEL_MAX = 120;
// A command option's value: quoted, or up to the next space.
const VALUE = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'][^\s]*)`;
// Options that take a password or a secret, with a space or =: --password X, --db-pass=X, -storepass X, --client-secret X.
const SECRET_OPTION = new RegExp(String.raw`(\s--?[\w-]*(?:passw(?:or)?d|pass|pwd|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth)(?:[ \t]+|=))${VALUE}`, 'gi');
// user:password after -u or --user (curl -u admin:pw, --user=admin:pw); not a web address (redis-cli -u redis://host).
const USER_PASSWORD = /(\s(?:-u[ \t]*|--user(?:[ \t]+|=)))(["']?)([^\s:"']*):(?!\/\/)[^\s"']+\2/g;

/**
 * Whether a long run of letters, digits and _+/=- looks like a key or a token. File paths (folders with a plain word,
 * or a file name before its extension), git commit ids and names made of words (test_user_flow_step2) do not.
 */
function opaqueWord(word, next) {
  if (!/\d/.test(word) || !/[A-Za-z]/.test(word)) return false;
  if (/^[0-9a-f]{40}$/.test(word)) return false; // a git commit id
  if (word.includes('/')) {
    const parts = word.split('/').filter(Boolean);
    const path = !/[+=]/.test(word) && parts.length >= 2 && (next === '.' || parts.some((part) => /^[a-z][a-z_-]{2,}$/.test(part)));
    return !path && /[A-Z]/.test(word) && /[a-z]/.test(word);
  }
  const parts = word.split(/[-_]+/).filter(Boolean);
  return !(parts.length >= 2 && parts.every((part) => part.length <= 20 && /^(?:[A-Za-z]+\d*|\d+)$/.test(part)));
}

/**
 * A step label that leaves the app (MCP): on top of redact(), the user name and password of any address
 * (postgres://user:pw@host) are removed and web addresses keep only their host; Bearer or Basic credentials, key=value
 * secrets, password options (--password X, mysql -pX, sshpass -p X, docker login -p X, curl -u user:pw) and long
 * opaque strings are removed. At most 120 characters.
 */
export function scrubLabel(text) {
  if (text == null) return null;
  const out = redact(String(text))
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/"'`<>]*@/gi, '$1')
    .replace(/\b(?:https?|wss?|ftp):\/\/[^\s<>"'`]+/gi, (url) => {
      try {
        const u = new URL(url);
        return `${u.protocol}//${u.host}${u.pathname.length > 1 || u.search ? '/…' : ''}`;
      } catch {
        return '[URL removed]';
      }
    })
    .replace(/\b(bearer|basic|token)\s+[^\s"',;<>|&]+/gi, '$1 [redacted]')
    .replace(/\b((?:[\w-]*(?:token|secret|passw(?:or)?d|pwd|credential|api[_-]?key|authorization|cookie|private[_-]?key)[\w-]*)["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1[redacted]')
    .replace(SECRET_OPTION, '$1[redacted]')
    .replace(USER_PASSWORD, '$1$2$3:[redacted]$2')
    // -p takes a password in some commands only (elsewhere it is a port, a folder…): one command is up to ; & | or a line end.
    .replace(/[^;&|\r\n]+/g, (command) => {
      let out = command;
      if (/\b(?:mysql\w*|mariadb[\w-]*)\b/.test(out)) out = out.replace(new RegExp(String.raw`(\s-p)(?=\S)${VALUE}`, 'g'), '$1[redacted]');
      if (/\b(?:sshpass|login)\b/.test(out)) out = out.replace(new RegExp(String.raw`(\s-p(?:[ \t]+|=)?)${VALUE}`, 'g'), '$1[redacted]');
      return out;
    })
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\bAIza[\w-]{20,}|\bxox[abprs]-[\w-]+|\bya29\.[\w.-]+/g, '[redacted]')
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, (word, at, all) => (opaqueWord(word, all[at + word.length]) ? '[redacted]' : word));
  return out.length > LABEL_MAX ? `${out.slice(0, LABEL_MAX - 1)}…` : out;
}

const storedRows = db.prepare('SELECT * FROM daily_stats WHERE day >= ? AND day <= ? ORDER BY day');
const projectNames = db.prepare('SELECT id, name FROM projects');
const stepFilters = `
  FROM run_steps s JOIN runs r ON r.id = s.run_id JOIN projects p ON p.id = r.project_id
  WHERE s.started_at >= ? AND s.started_at <= ? AND s.duration_ms IS NOT NULL AND COALESCE(s.status, '') != 'interrupted'
    AND (? IS NULL OR r.project_id = ?) AND (? IS NULL OR COALESCE(r.agent, p.agent) = ?)`;
const slowestSteps = db.prepare(`SELECT s.kind, s.label, s.duration_ms, s.is_test, s.status, p.name AS project ${stepFilters}
  ORDER BY s.duration_ms DESC, s.id LIMIT 10`);
const slowestTest = db.prepare(`SELECT s.kind, s.label, s.duration_ms, s.is_test, s.status, p.name AS project ${stepFilters}
  AND s.is_test = 1 ORDER BY s.duration_ms DESC, s.id LIMIT 1`);
const periodRuns = db.prepare(`
  SELECT r.id, r.project_id, p.name AS project, COALESCE(r.agent, p.agent) AS agent, r.status, r.started_at, r.ended_at,
         r.duration_ms, r.agent_ended_at, r.end_reason
  FROM runs r JOIN projects p ON p.id = r.project_id
  WHERE r.started_at >= ? AND r.started_at <= ? AND r.status != 'skipped' AND COALESCE(r.agent, p.agent) != 'gemini'
    AND (? IS NULL OR r.project_id = ?) AND (? IS NULL OR COALESCE(r.agent, p.agent) = ?)
  ORDER BY r.project_id, r.started_at, r.id
`);

const round = (n, places) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10 ** places) / 10 ** places);
const minutes = (msValue) => round(msValue == null ? null : msValue / 60_000, 1);
const hours = (msValue) => round(msValue == null ? null : msValue / 3_600_000, 2);
const share = (part, whole) => (part == null || !whole ? null : round(part / whole, 3));
/** Leaves out null and undefined fields. */
const compact = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Sums of detail rows: counts, busy time, timing parts, tokens, cost, queue waits and end reasons. */
function sumRows(rows) {
  const sum = { ...emptyRow(null, null, null, null, null) };
  for (const row of rows) sum.busy_ms += Number(row.busy_ms) || 0;
  sumInto(sum, rows);
  return sum;
}

/** The shared fields of totals, by_agent and by_project. */
function workFacts(sum) {
  const timed = (sum.tool_ms ?? 0) + (sum.model_ms ?? 0);
  return {
    sessions: sum.sessions,
    timed_sessions: sum.timed_sessions ?? 0,
    agent_hours: hours(sum.busy_ms) ?? 0,
    average_session_min: sum.sessions ? minutes(sum.busy_ms / sum.sessions) : null,
    success: sum.success,
    failed: sum.failed,
    limit_reached: sum.limit_reached,
    stopped: sum.stopped,
    interrupted: sum.interrupted,
    setup_min: minutes(sum.setup_ms),
    tool_min: minutes(sum.tool_ms),
    test_min: minutes(sum.test_ms),
    thinking_min: minutes(sum.thinking_ms),
    model_min: minutes(sum.model_ms),
    tool_share: share(sum.tool_ms, timed),
    test_share: share(sum.test_ms, timed),
    thinking_share: share(sum.thinking_ms, timed),
    model_share: share(sum.model_ms, timed),
    steps: sum.steps,
    tool_errors: sum.tool_errors,
    input_tok: sum.input_tokens,
    output_tok: sum.output_tokens,
    reasoning_tok: sum.reasoning_tokens,
    cost_usd: round(sum.cost_usd, 4),
  };
}

/** Up, down and idle time of a set of app or project rows, and the busy share of the up time (days known only). */
function timeFacts(rows) {
  const known = rows.filter((row) => row.app_up_ms != null && row.idle_ms != null);
  if (!known.length) return {};
  const up = known.reduce((n, row) => n + Number(row.app_up_ms), 0);
  const idle = known.reduce((n, row) => n + Number(row.idle_ms), 0);
  const down = known.reduce((n, row) => n + (Number(row.app_down_ms) || 0), 0);
  return { busy_share: up ? round(Math.max(0, up - idle) / up, 3) : null, idle_hours: hours(idle), app_up_hours: hours(up), app_down_hours: hours(down) };
}

const stepFact = (step, labels) => {
  if (labels === 'none') return { kind: step.kind, duration_ms: step.duration_ms };
  return compact({
    project: step.project,
    kind: step.kind,
    label: labels === 'owner' ? redact(step.label) : scrubLabel(step.label),
    duration_ms: step.duration_ms,
    is_test: Boolean(step.is_test),
    status: step.status,
  });
};

/** When the app's up and down times are known only from a day inside the period: since when (else nothing). */
function uptimeNote(fromMs) {
  const since = knownSince();
  if (since == null) return 'not recorded yet';
  return since > fromMs ? iso(since) : undefined;
}

/**
 * Per project, the idle gaps between one session's end and the next one's start in the period, without the time the
 * app was down. Only gaps after the app began recording its up and down times count.
 */
function idleBetweenSessions(range, projectId, agent, nowMs) {
  const since = knownSince();
  if (since == null) return [];
  const fromMs = Math.max(Date.parse(range.start), since);
  const down = downIntervals(fromMs, nowMs, nowMs);
  const gaps = new Map();
  let previous = null;
  for (const run of periodRuns.all(range.start, range.end, projectId, projectId, agent, agent)) {
    const span = runSpan(run, nowMs);
    if (!span) continue;
    if (previous && previous.project_id === run.project_id && previous.end >= fromMs && span[0] > previous.end) {
      const gap = [[previous.end, span[0]]];
      const idle = total(subtract(gap, down));
      if (!gaps.has(run.project_id)) gaps.set(run.project_id, { project: run.project, values: [] });
      gaps.get(run.project_id).values.push(idle);
    }
    if (!previous || previous.project_id !== run.project_id || span[1] > previous.end) previous = { project_id: run.project_id, end: span[1] };
  }
  return [...gaps].map(([id, { project, values }]) => ({
    project_id: id,
    project,
    gaps: values.length,
    median_min: minutes(median(values)),
    max_min: minutes(Math.max(...values)),
  })).sort((a, b) => b.median_min - a.median_min || a.project.localeCompare(b.project));
}

// ---------- Integration with feat/agent-stand-in: when agents took no new work ----------

// The words of src/availability.js reasonWords (not imported: it imports projects.js, which imports this file).
const OUT_WORDS = { usage: 'out of usage', cap: 'monthly cap reached', credit: 'out of credit', refused: 'not allowed to run coding agents' };
// The agent-level outage events (src/availability.js writes usage_out and cap_reached, setCreditHold credit_out, or
// refused_out while OpenAI refuses coding agents to the API key).
const OUT_KINDS = { usage_out: 'usage', credit_out: 'credit', refused_out: 'refused', cap_reached: 'cap' };
// An outage that is still on at the start of a period began at most this long before it (a monthly cap lasts a month
// at most; usage rests and credit holds are shorter).
const OUTAGE_LOOKBACK_MS = 35 * DAY_MS;
const agentEventsBetween = db.prepare('SELECT at, agent, account_label, kind, until FROM agent_events WHERE at >= ? AND at < ? ORDER BY at, id');
const accountLabels = db.prepare('SELECT agent, label FROM agent_accounts');
// From when the watcher wrote each agent's agent-level usage events (its first watch_start or usage_out).
const usageEventsSince = db.prepare("SELECT agent, MIN(at) AS at FROM agent_events WHERE kind IN ('watch_start', 'usage_out') GROUP BY agent");

/** The parts that both lists of merged intervals cover. */
function intersect(a, b) {
  const out = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const start = Math.max(a[i][0], b[j][0]);
    const end = Math.min(a[i][1], b[j][1]);
    if (end > start) out.push([start, end]);
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return out;
}

/** Each interval ends at the first of `cuts` after its start (the agent was available again then). */
const cutAt = (spans, cuts) => spans.map(([start, end]) => [start, Math.min(end, cuts.find((at) => at > start) ?? end)]);

/**
 * Agent-level outage events of one kind (in time order) as [start, end]: each runs to its `until` (or toMs), and ends
 * early at the next event of its kind (the watcher writes a new one when the end moves) or the first `back` time.
 */
const outageSpans = (starts, back, toMs) => starts.map(({ at, until }, i) =>
  [at, Math.min(Math.max(at, until ?? toMs), starts[i + 1]?.at ?? Infinity, back.find((time) => time > at) ?? Infinity)]);

/**
 * When each agent took no new work between fromMs and toMs, read from agent_events (feat/agent-stand-in). An outage
 * runs from its agent-level event to its `until`, or to the first "available_again" or "turned_on" after it (or to
 * the agent's next event of the same kind, which has the newer end):
 * - usage (ChatGPT, Kimi, Antigravity): usage_out, written by the availability watcher while every account it could use
 *   rested. Only for the time before the watcher wrote these events (its first watch_start or usage_out), the outage
 *   is worked out from the per-account rests instead (usage_limit, one per account: while every account the agent
 *   has now rested; a rest ends early only when the owner turned the agent back on);
 * - credit (credit_out: a credit hold) and cap (cap_reached: the monthly cap) for Claude and OpenRouter, and refused
 *   (refused_out: OpenAI refusing coding agents to the OpenAI API key; the same hold, counted apart).
 * Returns Map agent -> { usage, credit, refused, cap: merged [start, end] lists clipped to the period, stoodIn: how
 * often it took over another agent's project (stand_in events) }.
 */
export function agentOutages(fromMs, toMs) {
  const labelsNow = new Map();
  for (const { agent, label } of accountLabels.all()) {
    if (!labelsNow.has(agent)) labelsNow.set(agent, new Set());
    labelsNow.get(agent).add(String(label).toLowerCase());
  }
  const watchedSince = new Map(usageEventsSince.all().map((row) => [row.agent, ms(row.at)]));
  const seen = new Map();
  const of = (agent) => {
    if (!seen.has(agent)) seen.set(agent, { rests: new Map(), usage: [], credit: [], refused: [], cap: [], back: [], turnedOn: [], stoodIn: 0 });
    return seen.get(agent);
  };
  for (const event of agentEventsBetween.all(iso(fromMs - OUTAGE_LOOKBACK_MS), iso(toMs))) {
    const at = ms(event.at);
    if (at == null) continue;
    const a = of(event.agent);
    const reason = OUT_KINDS[event.kind];
    if (reason) a[reason].push({ at, until: ms(event.until) });
    else if (event.kind === 'usage_limit') {
      const account = String(event.account_label ?? '').toLowerCase();
      if (!a.rests.has(account)) a.rests.set(account, []);
      a.rests.get(account).push([at, Math.max(at, ms(event.until) ?? toMs)]);
    } else if (event.kind === 'available_again') a.back.push(at);
    else if (event.kind === 'turned_on') a.turnedOn.push(at);
    else if (event.kind === 'stand_in' && at >= fromMs) a.stoodIn++;
  }
  const out = new Map();
  for (const [agent, a] of seen) {
    const back = [...a.back, ...a.turnedOn].sort((x, y) => x - y);
    let usage = outageSpans(a.usage, back, toMs);
    if (a.rests.size) {
      // Before the agent-level events: the accounts the agent has now; an agent without any (all removed) is judged by
      // the accounts in its events.
      const accounts = labelsNow.get(agent)?.size ? [...labelsNow.get(agent)] : [...a.rests.keys()];
      const lists = accounts.map((account) => merge(cutAt(a.rests.get(account) ?? [], a.turnedOn)));
      const before = merge(cutAt(lists.reduce((all, list) => intersect(all, list)), back));
      usage = [...usage, ...clip(before, -Infinity, watchedSince.get(agent) ?? Infinity)];
    }
    out.set(agent, {
      usage: clip(usage, fromMs, toMs),
      credit: clip(outageSpans(a.credit, back, toMs), fromMs, toMs),
      refused: clip(outageSpans(a.refused, back, toMs), fromMs, toMs),
      cap: clip(outageSpans(a.cap, back, toMs), fromMs, toMs),
      stoodIn: a.stoodIn,
    });
  }
  return out;
}

/**
 * The report's availability block: per agent, whether it takes new work now (`now`: src/availability.js
 * availabilityFacts, given by the caller) and how long it took none in the period: out_hours (the reasons together,
 * counted once), times_out, out_hours_by_reason, and stood_in (how often it took over another agent's project).
 */
function availabilityBlock(now, outages, agent) {
  const facts = new Map((now ?? []).map((fact) => [fact.agent, fact]));
  const agents = [...new Set([...facts.keys(), ...outages.keys()])].filter((name) => agent == null || name === agent);
  return agents.map((name) => {
    const fact = facts.get(name);
    const o = outages.get(name) ?? { usage: [], credit: [], refused: [], cap: [], stoodIn: 0 };
    const all = merge([...o.usage, ...o.credit, ...o.refused, ...o.cap]);
    const byReason = compact(Object.fromEntries(['usage', 'credit', 'refused', 'cap'].map((r) => [r, o[r].length ? hours(total(o[r])) : null])));
    return compact({
      agent: name,
      available: fact ? Boolean(fact.available) : undefined,
      unavailable_reason: fact && !fact.available ? OUT_WORDS[fact.reason] ?? 'not available' : undefined,
      available_again_at: fact && !fact.available ? fact.until : undefined,
      takes_new_work_instead: fact && !fact.available ? fact.takes_new_work_instead : undefined,
      out_hours: hours(total(all)) ?? 0,
      times_out: all.length,
      out_hours_by_reason: Object.keys(byReason).length ? byReason : undefined,
      stood_in: o.stoodIn || undefined,
    });
  });
}

/**
 * How the agents spent their time in a period: totals, by agent, by project, why sessions ended, day by day (the
 * stored history plus today, worked out live), the slowest steps, tests, queue waits and the idle time between
 * sessions. labels: 'owner' (the web app: step labels), 'mcp' (labels scrubbed and clipped) or 'none' (v1: steps
 * are only kind and duration). Filters: projectId, agent. historyDays: `days` covers that many days (up to today)
 * when it is more than the period has; everything else stays the period's. availabilityNow: src/availability.js
 * availabilityFacts() (given by the caller): the availability block then also says whether each agent takes new work
 * now. The availability block is for every agent (or the asked one), also when a project is asked for.
 */
export function activityReport({ period = '7d', projectId = null, agent = null, labels = 'none', nowMs = Date.now(), historyDays = null, availabilityNow = null } = {}) {
  if (!Object.hasOwn(ACTIVITY_PERIODS, period)) throw httpError(400, 'The period must be today, 7d, 30d or 90d.');
  const range = usageRange(ACTIVITY_PERIODS[period], new Date(nowMs));
  const fromMs = Date.parse(range.start);
  const today = dayKey(nowMs);
  const periodDays = daysBetween(fromMs, nowMs);
  let days = periodDays;
  if (historyDays > periodDays.length) {
    const first = new Date(nowMs);
    first.setHours(0, 0, 0, 0);
    first.setDate(first.getDate() - (Math.min(90, historyDays) - 1));
    days = daysBetween(first.getTime(), nowMs);
  }
  const stored = new Map();
  for (const row of storedRows.all(days[0], days.at(-1))) {
    if (!stored.has(row.day)) stored.set(row.day, []);
    stored.get(row.day).push(row);
  }
  // Today, and any day not in the history yet, is worked out live (nothing is written).
  const history = days.map((day) => {
    let rows = stored.get(day);
    if (day === today || !rows?.some(isAppRow)) {
      const live = computeDay(day, nowMs);
      rows = [...live.rows, ...live.kept];
    }
    return { day, rows };
  });
  const perDay = history.filter(({ day }) => day >= periodDays[0]);

  // A deleted project's rows are kept under the negative of its id: asking for its id finds them too.
  const wanted = (row) => isDetail(row) && (projectId == null || Math.abs(Number(row.project_id)) === projectId) && (agent == null || row.agent === agent);
  const projectRow = (rows, id) => rows.find((row) => isProjectRow(row) && Number(row.project_id) === id) ?? null;
  // Up, down and idle time: the app's, or the project's when one is asked for; none for one agent.
  const timeRowOf = (rows) => (agent != null ? null : projectId == null ? rows.find(isAppRow) ?? null : projectRow(rows, projectId) ?? projectRow(rows, -projectId));
  const allDetails = perDay.flatMap(({ rows }) => rows.filter(wanted));
  const sum = sumRows(allDetails);
  const names = new Map(projectNames.all().map((p) => [p.id, p.name]));

  const groups = (keyOf) => {
    const out = new Map();
    for (const row of allDetails) {
      const key = keyOf(row);
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(row);
    }
    return [...out];
  };
  const byAgent = groups((row) => row.agent).map(([name, rows]) => compact({
    agent: name,
    accounts: [...new Set(rows.map((row) => row.account_label).filter(Boolean))].sort(),
    ...workFacts(sumRows(rows)),
  })).sort((a, b) => b.agent_hours - a.agent_hours || a.agent.localeCompare(b.agent));
  const byProject = groups((row) => Number(row.project_id)).map(([id, rows]) => compact({
    project_id: Math.abs(id),
    project: (id > 0 && names.get(id)) || rows.at(-1).project_name,
    deleted: id > 0 && names.has(id) ? undefined : true,
    ...workFacts(sumRows(rows)),
    ...(agent == null ? timeFacts(perDay.map((d) => projectRow(d.rows, id)).filter(Boolean)) : {}),
  })).sort((a, b) => b.agent_hours - a.agent_hours || String(a.project).localeCompare(String(b.project)));

  const stepArgs = [range.start, range.end, projectId, projectId, agent, agent];
  const slowTest = slowestTest.get(...stepArgs);
  const testCount = sum.test_runs ?? 0;

  return compact({
    period,
    period_start: range.start,
    project_id: projectId ?? undefined,
    agent: agent ?? undefined,
    uptime_known_since: uptimeNote(fromMs),
    totals: compact({ ...workFacts(sum), ...timeFacts(perDay.map((d) => timeRowOf(d.rows)).filter(Boolean)) }),
    by_agent: byAgent,
    by_project: byProject,
    end_reasons: sum.end_reasons,
    days: history.map(({ day, rows }) => {
      const s = sumRows(rows.filter(wanted));
      const timeRow = timeRowOf(rows);
      return compact({
        day,
        sessions: s.sessions,
        agent_hours: hours(s.busy_ms) ?? 0,
        ...(timeRow ? timeFacts([timeRow]) : {}),
        failed: s.failed,
        limit_reached: s.limit_reached,
        tool_min: minutes(s.tool_ms),
        test_min: minutes(s.test_ms),
        thinking_min: minutes(s.thinking_ms),
        model_min: minutes(s.model_ms),
        steps: s.steps,
        cost_usd: round(s.cost_usd, 4),
      });
    }),
    slowest_steps: slowestSteps.all(...stepArgs).map((step) => stepFact(step, labels)),
    tests: compact({
      count: testCount,
      total_min: minutes(sum.test_ms) ?? 0,
      average_s: testCount && sum.test_ms != null ? round(sum.test_ms / testCount / 1000, 1) : null,
      slowest: slowTest ? stepFact(slowTest, labels) : null,
    }),
    queue_wait: compact({
      count: sum.queue_waits ?? 0,
      average_s: sum.queue_waits ? round(sum.queue_wait_ms / sum.queue_waits / 1000, 1) : null,
      max_s: sum.queue_wait_max_ms == null ? null : round(sum.queue_wait_max_ms / 1000, 1),
    }),
    idle_between_sessions: idleBetweenSessions(range, projectId, agent, nowMs),
    // Integration with feat/agent-stand-in: each agent's state now, and the time it took no new work in the period.
    availability: availabilityBlock(availabilityNow, agentOutages(fromMs, nowMs), agent),
  });
}
