// feat/idle-projects: projects with nothing to do, and "keep going" on the pages: the grey ring in the sidebar, the
// toggle in a project's Setup tab, its limits under Settings → Runs and limits, and the Usage page's "Idle projects".
import { $, $$, esc, api, toast, agentBadge, fmtTime, icon } from './util.js';
import { instantRow, settingsSection } from './settingsUi.js';
import { AGENTS } from './agents.js';

const MINUTE = 60_000;
/** The standard "Continue the plan" message: the chat's suggestion and the Usage page's button send it. */
export const CONTINUE_PLAN_MESSAGE = 'Continue with the next step of the plan.';
const plural = (n, word, words = `${word}s`) => `${n} ${n === 1 ? word : words}`;
const agentName = (agent) => AGENTS.find(({ id }) => id === agent)?.label ?? agent;

/** "5 min", "2 h", "3 days": how long a project has been idle. */
export function idleDuration(ms) {
  const minutes = Math.max(0, Math.floor(Number(ms) / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return plural(Math.floor(hours / 24), 'day');
}

/** What is left to do for an idle project: "plan has 3 steps left", "1 message is held", … (empty: nothing). */
function workLeft(project) {
  const left = [];
  const steps = Number(project.open_plan_steps) || 0;
  const held = Number(project.held_messages) || 0;
  const waiting = Number(project.waiting_messages) || 0;
  if (steps) left.push(`plan has ${plural(steps, 'step')} left`);
  if (held) left.push(`${plural(held, 'message')} ${held === 1 ? 'is' : 'are'} held`);
  if (waiting) left.push(`${plural(waiting, 'message')} ${waiting === 1 ? 'waits' : 'wait'} for the agent`);
  return left;
}

/**
 * The sidebar's grey ring: the project is idle while work is left (open plan steps, or held messages).
 * { kind: 'idle', label: 'Idle for 2 h; plan has 3 steps left' }, or null. It ranks below every other state.
 */
export function idleIndicator(project, now = Date.now()) {
  if (!project?.idle || project.active_run_id) return null;
  const left = workLeft(project);
  if (!left.length) return null;
  const since = Date.parse(project.idle_since ?? '');
  const prefix = Number.isFinite(since) ? `Idle for ${idleDuration(now - since)}` : 'Idle';
  return { kind: 'idle', label: `${prefix}; ${left.join('; ')}` };
}

// ---------- The Setup tab ----------

/** The "Keep going" part of a project's Setup tab (a checkbox the Save button sends as keep_going). */
export function keepGoingFieldHtml(project, settings = {}, { disabled = false } = {}) {
  const perDay = settings.keep_going_sessions_per_day ?? 8;
  const failures = settings.keep_going_max_failures ?? 2;
  const own = project.home_agent || project.agent;
  const paid = own === 'claude' || own === 'openrouter' || own === 'openai';
  const notes = [
    `When nothing is waiting, ${esc(agentName(own))} does the next open step of the plan, up to ${plural(perDay, 'session')} a day.`,
    `It turns itself off when you press Stop, after ${plural(failures, 'failed session')} in a row, or when 3 sessions in a row change nothing.`,
    project.github_repo ? 'Each session updates the pull request.' : '',
    paid ? `${esc(agentName(own))} costs money: it keeps going only when Settings → Runs and limits allows paid agents and the project has a budget per run.` : '',
    'Change the limits under <a href="#/settings/limits/keep-going-sessions">Settings → Runs and limits</a>.',
  ].filter(Boolean).join(' ');
  return `<h2>Keep going</h2>
      <label class="inline-choice"><input type="checkbox" name="keep_going"${disabled ? ' disabled' : project.keep_going ? ' checked' : ''}/> When nothing is waiting, continue the plan by itself</label>
      <div class="muted small">${notes}</div>
      <div class="field-msg" data-keep-going-note${project.keep_going_note ? '' : ' hidden'}>${esc(project.keep_going_note ?? '')}</div>`;
}

/**
 * Shows the project's keep going as the app has it now in the Setup form: after Save, and when it changed elsewhere
 * (Stop turns it off, the app switches it off or writes a new note). The note always follows; the checkbox only when
 * the owner has not changed it since it was last saved (`saved`), so an edit in progress stays. Returns the value that
 * now counts as saved: the app's.
 */
export function syncKeepGoingField(form, project, saved) {
  const box = form?.querySelector?.('input[name="keep_going"]');
  if (!box || !project) return saved;
  const note = form.querySelector('[data-keep-going-note]');
  if (note) {
    note.textContent = project.keep_going_note ?? '';
    note.hidden = !project.keep_going_note;
  }
  // A project that cannot run shows the box off and disabled, and Save never sends it.
  if (box.disabled) return saved;
  const now = Boolean(project.keep_going);
  if (box.checked === saved) box.checked = now;
  return now;
}

// ---------- Settings → Runs and limits ----------

/** The "Keep going" section of Settings → Runs and limits. */
export function keepGoingSettingsHtml(settings = {}) {
  const field = (id, key, unit) => instantRow('limits', id, key, settings[key], { unit });
  return settingsSection('Keep going', [
    field('keep-going-sessions', 'keep_going_sessions_per_day', 'sessions'),
    field('keep-going-gap', 'keep_going_gap_minutes', 'minutes'),
    field('keep-going-failures', 'keep_going_max_failures', 'sessions'),
    field('keep-going-parallel', 'keep_going_max_parallel', 'sessions'),
    field('keep-going-paid', 'keep_going_paid'),
  ].join(''), 'Turn keep going on in a project’s Setup tab: when nothing is waiting, its agent continues the plan by itself.');
}

// ---------- The Usage page ----------

/** The idle projects (GET /api/idle-projects); an empty list when they cannot be read. */
export async function loadIdleProjects() {
  try {
    return await api('GET', '/api/idle-projects');
  } catch {
    return [];
  }
}

const keepGoingText = (row) => (row.keep_going ? `On${row.keep_going_note ? `: ${row.keep_going_note}` : ''}` : row.keep_going_note ? `Off: ${row.keep_going_note}` : 'Off');
const sinceHtml = (row, now) => {
  const since = Date.parse(row.idle_since ?? '');
  return Number.isFinite(since) ? `<span title="${esc(fmtTime(row.idle_since))}">${esc(idleDuration(now - since))}</span>` : '—';
};
const continueButton = (row) => row.run_blocked_reason ? '' :
  `<button type="button" class="small" data-continue="${esc(row.id)}" title="Sends “${esc(CONTINUE_PLAN_MESSAGE)}” in the project’s chat">Continue the plan</button>`;

/** Whether the list is open: the page is drawn again at every change in the app, and must not fold it away. */
let listOpen = false;

/** The "Idle projects" section: projects that worked lately and have nothing to do, the longest idle first. */
export function idleProjectsHtml(rows = [], now = Date.now()) {
  const about = '<p class="muted small">Projects that worked in the last 14 days (or keep going) and have nothing to do now, the longest idle first.</p>';
  if (!rows.length) return `<section class="panel usage-panel" id="idle-projects"><h2>Idle projects</h2>${about}<p class="muted small">No project is idle right now.</p></section>`;
  const cells = (row) => [
    `<a href="#/project/${esc(row.id)}">${esc(row.name)}</a> ${agentBadge(row.agent)}`,
    sinceHtml(row, now),
    esc(row.idle_reason ?? ''),
    String(row.open_plan_steps ?? 0),
    esc(keepGoingText(row)),
    continueButton(row),
  ];
  return `<section class="panel usage-panel" id="idle-projects"><details${listOpen ? ' open' : ''}>
    <summary>${icon('chevron')}<h2>Idle projects</h2><span class="muted small">${esc(plural(rows.length, 'project'))} with nothing to do now</span></summary>${about}
    <table class="usage-table"><thead><tr>${['Project', 'Idle for', 'Why', 'Plan steps left', 'Keep going', ''].map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((row) => `<tr>${cells(row).map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>
    <div class="runs-cards usage-cards">${rows.map((row) => `<div class="run-card">
      <div class="run-card-top"><span class="usage-card-title"><a href="#/project/${esc(row.id)}"><b>${esc(row.name)}</b></a> ${agentBadge(row.agent)}</span><span class="usage-card-fact">Idle for ${sinceHtml(row, now)}</span></div>
      <div class="run-card-details"><span>${esc(row.idle_reason ?? '')}</span><span>${esc(plural(row.open_plan_steps ?? 0, 'plan step'))} left</span><span>Keep going: ${esc(keepGoingText(row))}</span></div>
      ${continueButton(row)}
    </div>`).join('')}</div></details></section>`;
}

/**
 * "Continue the plan": sends the standard continue message in the project's chat (as the chat's suggestion does).
 * Returns the words for the toast. `request` is the page's api() (a test gives its own).
 */
export async function continuePlan(projectId, request = api) {
  const r = await request('POST', `/api/projects/${encodeURIComponent(projectId)}/chat`, { message: CONTINUE_PLAN_MESSAGE });
  if (r?.status === 'waiting') return r.note || 'Sent: it starts when the agent is back.';
  if (r?.queued) return 'Sent: it waits in the queue.';
  return 'Sent: the agent continues the plan.';
}

/** The "Continue the plan" buttons; `onChange` redraws the page afterwards. */
export function wireIdleProjects(root, { onChange = null } = {}) {
  const list = $('#idle-projects details', root);
  list?.addEventListener('toggle', () => { listOpen = list.open; });
  for (const button of $$('[data-continue]', root)) {
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        toast(await continuePlan(button.dataset.continue));
        await onChange?.();
      } catch (err) {
        toast(err.message, 'error');
        button.disabled = false;
      }
    });
  }
}
