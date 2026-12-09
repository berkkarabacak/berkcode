// feat/activity-log: how the agents spent their time, in the web app.
// - Usage page: "How the work went", "Day by day" and "Slowest steps" (GET /api/activity).
// - Chat: how long each step took, the time a folded group of steps took, and the live "Running a command · 45s" line.
// - A session's page: a timing header and a clock time on every log line. The Runs tab: "Waited" and "Tools".
// Only functions that return text or HTML live here; usage.js, chat.js and app.js own the pages and call them.
import { esc, fmtDuration, fmtTime } from './util.js';

const toMs = (text) => {
  const value = Date.parse(text ?? '');
  return Number.isFinite(value) ? value : null;
};
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const percent = (share) => `${Math.round(Number(share) * 100)}%`;

/** A duration in plain hours, minutes and seconds ("1 h 20 min", "5 min", "30 s"): the Usage page's style. */
export function usageTime(ms) {
  if (ms == null) return '—';
  const seconds = Math.max(0, Math.round(Number(ms) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(Number(ms) / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}
const minutesText = (min) => (min == null ? '—' : usageTime(Number(min) * 60_000));
const secondsText = (s) => (s == null ? '—' : usageTime(Number(s) * 1000));

/** A step's duration in the chat and on a session's page: "<1s", "45s", "2m 10s". */
export const stepDuration = (ms) => (ms == null ? '' : ms < 1000 ? '<1s' : fmtDuration(ms));

/** A log time as a clock time with seconds ("14:03:27"), for a session's log. */
export const clockTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

// ---------- Kinds of steps and why sessions ended ----------

/** What a step was, in a word (slowest steps, longest steps). */
export const STEP_KIND_LABELS = {
  command: 'Command', edit: 'Edit', read: 'Read', search: 'Search', web: 'Web', memory: 'Memory', mcp: 'Tool', other: 'Step',
};
/** What the agent is doing while a step of this kind runs (the live working line). */
const STEP_VERBS = {
  command: 'Running a command', edit: 'Editing a file', read: 'Reading a file', search: 'Searching', web: 'Looking on the web',
  memory: 'Using its memory', mcp: 'Using a tool', other: 'Using a tool',
};

/** Why sessions ended, in plain words (runs.end_reason). */
export const END_REASON_LABELS = {
  success: 'Finished',
  error: 'Error',
  auth: 'Sign-in or key problem',
  credit: 'Out of credit',
  refused: 'Coding agents not allowed',
  usage_limit: 'Usage limit',
  budget: 'Budget cap',
  step_limit: 'Step limit',
  time_limit: 'Time limit',
  stuck: 'Seemed stuck',
  loop: 'Repeated itself',
  stopped: 'Stopped',
  interrupted: 'Cut off by a restart',
  skipped: 'Skipped',
};
const reasonLabel = (reason) => END_REASON_LABELS[reason] ?? String(reason).replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * The kind of step a chat log line is (its first line): command, edit, read, search, web, memory or other. The same
 * rules the folded summary ("Edited 2 files, ran 3 commands") counts with.
 */
export function logStepKind(entry) {
  const line = String(entry?.content ?? '').split('\n')[0].trim();
  if (/^(?:Edit|MultiEdit|Write|Changed|Create|Wrote|Edited|Delete|Removed)\b/i.test(line)) return 'edit';
  if (/^(?:\$|PS>)/.test(line) || /^(?:Bash|Shell|PowerShell)\b/i.test(line)) return 'command';
  if (/^Read\b/i.test(line)) return 'read';
  if (/^(?:Web search|Fetch)\b/i.test(line)) return 'web';
  if (/^(?:Search|Grep|Find files)\b/i.test(line)) return 'search';
  if (entry?.type === 'memory' || /^Memory\b/i.test(line)) return 'memory';
  return 'other';
}

// ---------- Step times in the chat ----------

/** One step record (from the API's run.steps, or a 'step' event) as the chat uses it. */
export function stepTime(step) {
  const startMs = toMs(step?.started_at);
  const endMs = toMs(step?.ended_at);
  const ms = step?.duration_ms ?? (startMs != null && endMs != null ? Math.max(0, endMs - startMs) : null);
  return { kind: step?.kind ?? null, startMs, endMs, ms: endMs == null ? null : ms, status: step?.status ?? null, isTest: Boolean(step?.is_test), label: step?.label ?? null };
}

/** A run's step records by the log line they belong to (log_seq). */
export function stepTimesOf(run) {
  const out = new Map();
  for (const step of run?.steps ?? []) if (step?.log_seq != null) out.set(Number(step.log_seq), stepTime(step));
  return out;
}

/** The total length (ms) of [start, end] intervals; overlapping ones (parallel steps) count once. */
export function unionMs(intervals) {
  const parts = intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let current = null;
  for (const [a, b] of parts) {
    if (!current || a > current[1]) {
      if (current) total += current[1] - current[0];
      current = [a, b];
    } else if (b > current[1]) {
      current[1] = b;
    }
  }
  return current ? total + current[1] - current[0] : total;
}

/**
 * The time a group of chat steps took ({startMs, ms, exact}): the union of their intervals, so parallel steps count
 * once. about: some times were estimated from the gap to the next log line.
 */
export function stepsTime(steps) {
  const timed = steps.filter((s) => s.ms != null && s.startMs != null);
  return { ms: unionMs(timed.map((s) => [s.startMs, s.startMs + s.ms])), about: timed.some((s) => !s.exact) };
}

/** The tool time a folded group of steps adds to its summary: " · 2m 10s", " · about 40s", or nothing. */
export function stepsTimeSuffix(steps) {
  const { ms, about } = stepsTime(steps);
  return ms >= 1000 ? ` · ${about ? 'about ' : ''}${fmtDuration(ms)}` : '';
}

/** A chat step's time text and its tooltip: exact, or "~12s" measured to the next log line. */
export function stepTimeText(step) {
  if (step?.ms == null) return { text: '', title: '' };
  const text = stepDuration(step.ms);
  return step.exact ? { text, title: `Took ${text}` } : { text: `~${text}`, title: `About ${text}: the time until the next line` };
}

/**
 * The live working line's step part ({kind, startMs, endMs} of the newest step): "Running a command · 45s" while it
 * runs, "Working · 12s since the last step" once it ended, nothing before the first step.
 */
export function workingStepText(step, nowMs = Date.now()) {
  if (!step || step.startMs == null) return '';
  if (step.endMs == null) return `${STEP_VERBS[step.kind] ?? STEP_VERBS.other} · ${fmtDuration(Math.max(0, nowMs - step.startMs))}`;
  return `Working · ${fmtDuration(Math.max(0, nowMs - step.endMs))} since the last step`;
}

// ---------- A session's page and the Runs tab ----------

/** The Runs tab's "Waited" (in the queue) and "Tools" cells: "—" when not known. */
export const runWaited = (run) => (run?.queue_wait_ms == null ? '—' : fmtDuration(run.queue_wait_ms));
export const runTools = (run) => (run?.tool_ms == null ? '—' : fmtDuration(run.tool_ms));

/** A run's longest steps (not the ones a restart cut off), longest first. */
export function longestSteps(run, count = 3) {
  return (run?.steps ?? [])
    .filter((s) => s.duration_ms != null && s.status !== 'interrupted')
    .toSorted((a, b) => b.duration_ms - a.duration_ms)
    .slice(0, count);
}

/** A session page's header: total, waited in the queue, setup, tools, tests, thinking, and the longest steps. */
export function runTimingHtml(run) {
  const facts = [
    ['Total', run.status === 'running' ? 'Still working' : run.duration_ms == null ? null : fmtDuration(run.duration_ms)],
    ['Waited in the queue', run.queue_wait_ms],
    ['Setup', run.setup_ms, 'Starting the agent and loading its session'],
    ['Tools', run.tool_ms, 'Commands, edits, reads and other tools, tests included'],
    ['Tests', run.test_ms],
    ['Thinking', run.thinking_ms],
  ].filter(([, value]) => value != null)
    .map(([label, value, title]) => `<div${title ? ` title="${esc(title)}"` : ''}><dt>${esc(label)}</dt><dd>${esc(typeof value === 'number' ? fmtDuration(value) : value)}</dd></div>`);
  const lines = new Map((run.logs ?? []).map((e) => [Number(e.seq), e]));
  const longest = longestSteps(run).map((s) => {
    const label = s.label || String(lines.get(Number(s.log_seq))?.content ?? '').split('\n')[0] || STEP_KIND_LABELS[s.kind] || 'Step';
    const when = s.started_at ? `<span class="muted">${esc(clockTime(s.started_at))}</span>` : '';
    return `<li><span class="run-longest-label">${esc(label)}</span><span class="run-longest-time">${esc(stepDuration(s.duration_ms))}</span>${when}</li>`;
  });
  if (!facts.length && !longest.length) return '';
  return `<div class="run-timing">
    ${facts.length ? `<dl class="run-timing-facts">${facts.join('')}</dl>` : ''}
    ${longest.length ? `<div class="run-longest"><div class="muted small">Longest steps</div><ol>${longest.join('')}</ol></div>` : ''}
  </div>`;
}

/** One line of a session's log, with its clock time (and, for a step, how long it took when known). */
export function runLogLineHtml({ seq, ts, type, content }, step = null) {
  const time = ts ? `<time datetime="${esc(ts)}" title="${esc(fmtTime(ts))}">${esc(clockTime(ts))}</time> · ` : '';
  const took = step?.ms != null ? ` · ${esc(stepDuration(step.ms))}` : '';
  return `<li data-seq="${Number(seq)}"><div class="muted small">${time}${esc(String(type).replaceAll('_', ' '))}${took}</div><pre>${esc(content)}</pre></li>`;
}

// ---------- The Usage page ----------

const panel = (title, body, extra = '') => `<section class="panel usage-panel ${extra}"><h2>${esc(title)}</h2>${body}</section>`;

/** Tools (without tests), tests, thinking and other model time as parts of the agents' time ({key, label, min, share}). */
export function timeSplit(totals = {}) {
  const tool = Math.max(0, Number(totals.tool_min) || 0);
  const test = Math.min(tool, Math.max(0, Number(totals.test_min) || 0));
  const model = Math.max(0, Number(totals.model_min) || 0);
  const thinking = Math.min(model, Math.max(0, Number(totals.thinking_min) || 0));
  const whole = tool + model;
  if (!(whole > 0)) return [];
  return [
    { key: 'tools', label: 'Tools', min: tool - test },
    { key: 'tests', label: 'Tests', min: test },
    { key: 'thinking', label: 'Thinking', min: thinking },
    { key: 'model', label: 'Other model time', min: model - thinking },
  ].map((part) => ({ ...part, min: Math.round(part.min * 10) / 10, share: part.min / whole }));
}

function splitHtml(totals) {
  const parts = timeSplit(totals);
  if (!parts.length) return '<p class="muted small">No step times were recorded in this period.</p>';
  const width = (share) => `${Math.round(share * 1000) / 10}%`;
  const described = parts.map((p) => `${p.label} ${percent(p.share)}`).join(', ');
  return `<div class="activity-split" role="img" aria-label="${esc(`Where the agents' time went: ${described}`)}">${parts
    .filter((p) => p.share > 0)
    .map((p) => `<span class="activity-split-part ${p.key}" style="width:${width(p.share)}" title="${esc(`${p.label}: ${minutesText(p.min)}`)}"></span>`)
    .join('')}</div>
    <ul class="activity-legend">${parts.map((p) => `<li><span class="activity-swatch ${p.key}"></span>${esc(p.label)} <b>${esc(minutesText(p.min))}</b> <span class="muted">${percent(p.share)}</span></li>`).join('')}</ul>`;
}

/** "Did not finish: Error 2 · Usage limit 1", from the period's end reasons (finished and skipped left out). */
export function failuresText(endReasons = {}) {
  const failed = Object.entries(endReasons ?? {})
    .filter(([reason, n]) => reason !== 'success' && reason !== 'skipped' && Number(n) > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return failed.length ? `Did not finish: ${failed.map(([reason, n]) => `${reasonLabel(reason)} ${n}`).join(' · ')}` : 'No failures.';
}

/** "How the work went": agents' time, busy share, average session, where the time went, and why sessions failed. */
export function workHtml(report) {
  const t = report?.totals ?? {};
  const sessions = Number(t.sessions) || 0;
  if (!sessions) return panel('How the work went', '<p class="muted small">No sessions in this period.</p>', 'activity-work');
  const unknownUptime = report.uptime_known_since === 'not recorded yet';
  const facts = [
    [String(sessions), sessions === 1 ? 'Session' : 'Sessions', null],
    [usageTime((Number(t.agent_hours) || 0) * 3_600_000), 'Agents worked', 'The time of every session, added up'],
    [t.busy_share == null ? '—' : percent(t.busy_share), 'Busy while the app was on',
      t.busy_share == null ? (unknownUptime ? 'Not recorded yet' : 'Not known for this period') : 'The share of the time the app was on in which at least one agent worked'],
    [minutesText(t.average_session_min), 'Average session', null],
  ];
  const notes = [];
  if (t.timed_sessions != null && t.timed_sessions < sessions) {
    notes.push(t.timed_sessions
      ? `Step times cover ${t.timed_sessions} of ${plural(sessions, 'session')}; older sessions have none.`
      : 'These sessions have no step times yet.');
  }
  if (report.uptime_known_since && !unknownUptime) notes.push(`The app's on and off times are known since ${fmtTime(report.uptime_known_since)}.`);
  const queue = report.queue_wait ?? {};
  if (queue.count) notes.push(`${plural(queue.count, 'message')} waited in the queue: ${secondsText(queue.average_s)} on average, ${secondsText(queue.max_s)} at most.`);
  const tests = report.tests ?? {};
  if (tests.count) notes.push(`Tests ran ${plural(tests.count, 'time')}: ${minutesText(tests.total_min)} in all${tests.average_s != null ? `, ${secondsText(tests.average_s)} each on average` : ''}.`);
  return panel('How the work went', `
    <div class="activity-facts">${facts.map(([value, label, title]) => `<div class="activity-fact"${title ? ` title="${esc(title)}"` : ''}><b>${esc(value)}</b><span>${esc(label)}</span></div>`).join('')}</div>
    ${splitHtml(t)}
    <p class="activity-failures">${esc(failuresText(report.end_reasons))}</p>
    ${notes.map((note) => `<p class="activity-note muted small">${esc(note)}</p>`).join('')}`, 'activity-work');
}

/** A day key (YYYY-MM-DD) as "Mon 7 Dec"; the newest day of the report is "Today". */
export function dayLabel(day, today = null) {
  if (day === today) return 'Today';
  const [y, m, d] = String(day).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/**
 * "Day by day": each day's sessions, agents' time (with a bar), busy share and problems, newest first. The table
 * shows every day; the cards of a narrow screen only the days with sessions.
 */
export function daysHtml(report) {
  const days = [...(report?.days ?? [])].reverse();
  const title = days.length > 1 ? `Day by day · the last ${days.length} days` : 'Day by day';
  if (!days.some((d) => d.sessions)) return panel(title, '<p class="muted small">No sessions on these days.</p>', 'activity-days');
  const today = report.days.at(-1)?.day ?? null;
  const most = Math.max(...days.map((d) => Number(d.agent_hours) || 0));
  const hoursMs = (d) => (Number(d.agent_hours) || 0) * 3_600_000;
  const bar = (d) => `<span class="activity-bar" aria-hidden="true"><span style="width:${most > 0 ? Math.round(((Number(d.agent_hours) || 0) / most) * 1000) / 10 : 0}%"></span></span>`;
  const problems = (d) => (Number(d.failed) || 0) + (Number(d.limit_reached) || 0);
  const busy = (d) => (d.busy_share == null ? '—' : percent(d.busy_share));
  const rows = days.map((d) => `<tr${d.sessions ? '' : ' class="muted"'}><td>${esc(dayLabel(d.day, today))}</td><td>${d.sessions ?? 0}</td>
      <td><div class="activity-day-time">${bar(d)}<span>${esc(usageTime(hoursMs(d)))}</span></div></td><td>${esc(busy(d))}</td><td>${problems(d) || '—'}</td></tr>`).join('');
  const cards = days.filter((d) => d.sessions).map((d) => `<div class="run-card"><div class="run-card-top"><span class="usage-card-title"><b>${esc(dayLabel(d.day, today))}</b></span><span class="usage-card-fact">${esc(plural(d.sessions ?? 0, 'session'))}</span></div>
      <div class="activity-day-time">${bar(d)}<span>${esc(usageTime(hoursMs(d)))}</span></div>
      <div class="run-card-details"><span>Busy ${esc(busy(d))}</span>${problems(d) ? `<span>Failed or stopped at a limit ${problems(d)}</span>` : ''}</div></div>`).join('');
  return panel(title, `
    <table class="usage-table activity-days-table"><thead><tr><th>Day</th><th>Sessions</th><th>Agents worked</th><th title="The share of the time the app was on in which at least one agent worked">Busy</th><th title="Failed, or stopped at a limit">Problems</th></tr></thead>
      <tbody>${rows}</tbody></table>
    <div class="runs-cards usage-cards">${cards}</div>`, 'activity-days');
}

/** "Slowest steps": the period's ten longest steps, with their project and time. */
export function slowestHtml(report) {
  const steps = report?.slowest_steps ?? [];
  if (!steps.length) return panel('Slowest steps', '<p class="muted small">No steps were timed in this period.</p>', 'activity-slowest');
  const what = (s) => [STEP_KIND_LABELS[s.kind] ?? 'Step', s.is_test ? 'test' : null, s.status === 'failed' ? 'failed' : s.status === 'cancelled' ? 'stopped' : null].filter(Boolean).join(' · ');
  const label = (s) => `<code class="activity-step">${esc(s.label || STEP_KIND_LABELS[s.kind] || 'Step')}</code>`;
  return panel('Slowest steps', `
    <table class="usage-table"><thead><tr><th>Step</th><th>Project</th><th>Time</th></tr></thead>
      <tbody>${steps.map((s) => `<tr><td>${label(s)}<div class="muted small">${esc(what(s))}</div></td><td>${esc(s.project ?? '—')}</td><td>${esc(stepDuration(s.duration_ms))}</td></tr>`).join('')}</tbody></table>
    <div class="runs-cards usage-cards">${steps.map((s) => `<div class="run-card"><div class="run-card-top"><span class="usage-card-title">${label(s)}</span><span class="usage-card-fact">${esc(stepDuration(s.duration_ms))}</span></div>
      <div class="run-card-details"><span>${esc(what(s))}</span><span>${esc(s.project ?? '—')}</span></div></div>`).join('')}</div>`, 'activity-slowest');
}

/** How many days "Day by day" shows for a Usage period: 30 for 30 days, else 14. */
export const historyDaysFor = (period) => (period === '30days' ? 30 : 14);

/** When the activity report could not be loaded, the Usage page says so in place of its three sections. */
export const activityProblemHtml = (message) => panel('How the work went', `<p class="muted small">Step times could not be loaded: ${esc(message)}</p>`, 'activity-work');
