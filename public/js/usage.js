// The Usage page: who started work, which agent and project it used, and the newest sessions.
import { $$, esc, api, toast, fmtTime, fmtCost, runCost, timeAgo, agentBadge, statusChip } from './util.js';
import { AGENTS } from './agents.js';
// feat/idle-projects: the "Idle projects" section.
import { idleProjectsHtml, loadIdleProjects, wireIdleProjects } from './idle.js';
// feat/activity-log: How the work went, Day by day and Slowest steps.
import { usageTime, workHtml, daysHtml, slowestHtml, historyDaysFor, activityProblemHtml } from './activity.js';

let timer = null;
const PERIODS = [['today', 'Today'], ['7days', '7 days'], ['30days', '30 days']];
const cost = (value) => (value == null ? '—' : esc(fmtCost(value)));
const agentCost = (row) => ['antigravity', 'openai'].includes(row.agent) ? esc(runCost(row.agent, row.cost_usd)) : cost(row.cost_usd);
const model = (row) => row.model || 'Model not recorded';
const account = (row) => row.account_label ? ` · ${esc(row.account_label)}` : '';
const agentAccount = (row) => `${agentBadge(row.agent)}${account(row)}`;
const workingModel = (row) => row.model || 'Model chosen when the session starts';
const sessionHref = (row) => row.conversation_id ? `#/project/${row.project_id}/chat/${row.conversation_id}/run/${row.id}` : null;

export function closeUsage() {
  clearInterval(timer);
  timer = null;
}

/** "1 h 20 min", "5 min", "30 s" (activity.js shares it with the Usage page's step times). */
export const usageDuration = usageTime;

function tableHtml(title, headings, rows, cells, card) {
  return `<section class="panel usage-panel"><h2>${esc(title)}</h2>${rows.length ? `
    <table class="usage-table"><thead><tr>${headings.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((row) => `<tr>${cells(row).map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>
    <div class="runs-cards usage-cards">${rows.map(card).join('')}</div>` : '<p class="muted small">No sessions in this period.</p>'}</section>`;
}

const cardTop = (title, fact) => `<div class="run-card-top"><span class="usage-card-title">${title}</span><span class="usage-card-fact">${fact}</span></div>`;
const cardDetails = (facts) => `<div class="run-card-details">${facts.filter(Boolean).map((fact) => `<span>${fact}</span>`).join('')}</div>`;

function workingHtml(rows) {
  return `<section class="panel usage-panel"><h2>Working now</h2>${rows.length ? `<div class="usage-working-list">${rows.map((row) => `
    <div class="usage-working-item">
      <div class="usage-working-title"><a href="#/project/${row.project_id}">${esc(row.project)}</a>${agentBadge(row.agent)}${statusChip(row.status)}</div>
      <div class="muted small">${esc(workingModel(row))}${row.queued ? ` · ${row.queued} waiting message${row.queued === 1 ? '' : 's'}` : ''}</div>
      <div class="usage-working-facts"><span>Started by <b>${esc(row.started_by_label)}</b></span><span>Since <span title="${esc(fmtTime(row.since))}" data-since="${esc(row.since)}">${esc(timeAgo(row.since))}</span></span></div>
    </div>`).join('')}</div>` : '<p class="muted small">Nothing is working or waiting right now.</p>'}</section>`;
}

function peopleHtml(rows) {
  return tableHtml('By person', ['Started by', 'Sessions', 'Total time', 'Cost'], rows,
    (row) => [esc(row.started_by_label), row.sessions, esc(usageDuration(row.total_ms)), cost(row.cost_usd)],
    (row) => `<div class="run-card">${cardTop(`<b>${esc(row.started_by_label)}</b>`, `${row.sessions} session${row.sessions === 1 ? '' : 's'}`)}${cardDetails([`Time ${esc(usageDuration(row.total_ms))}`, `Cost ${cost(row.cost_usd)}`])}</div>`);
}

function agentsHtml(rows) {
  const order = new Map(AGENTS.map(({ id }, index) => [id, index]));
  const rank = (agent) => order.get(agent) ?? AGENTS.length;
  const sorted = rows.toSorted((a, b) => rank(a.agent) - rank(b.agent));
  return tableHtml('By agent', ['Agent / model', 'Sessions', 'Total time', 'Cost'], sorted,
    (row) => [`${agentBadge(row.agent)}${account(row)}<div class="muted small">${esc(model(row))}</div>`, row.sessions, esc(usageDuration(row.total_ms)), agentCost(row)],
    (row) => `<div class="run-card">${cardTop(`<b>${agentAccount(row)}</b>`, `${row.sessions} session${row.sessions === 1 ? '' : 's'}`)}${cardDetails([esc(model(row)), `Time ${esc(usageDuration(row.total_ms))}`, `Cost ${agentCost(row)}`])}</div>`);
}

function projectsHtml(rows) {
  return tableHtml('By project', ['Project', 'Sessions', 'Total time', 'Cost', 'Last used'], rows,
    (row) => [`<a href="#/project/${row.project_id}">${esc(row.project)}</a>`, row.sessions, esc(usageDuration(row.total_ms)), cost(row.cost_usd), esc(timeAgo(row.last_used))],
    (row) => `<a class="run-card clickable" href="#/project/${row.project_id}">${cardTop(`<b>${esc(row.project)}</b>`, `${row.sessions} session${row.sessions === 1 ? '' : 's'}`)}${cardDetails([`Time ${esc(usageDuration(row.total_ms))}`, `Cost ${cost(row.cost_usd)}`, `Last used ${esc(timeAgo(row.last_used))}`])}</a>`);
}

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const chatTitle = (text) => {
  const clean = oneLine(text) || 'Chat';
  return clean.length > 100 ? `${clean.slice(0, 99).trimEnd()}…` : clean;
};

function latestHtml(rows) {
  return tableHtml('Latest sessions', ['Started', 'Project', 'Chat', 'Started by', 'Agent / model', 'Duration', 'Cost', 'Outcome'], rows,
    (row) => {
      const href = sessionHref(row);
      return [
        esc(fmtTime(row.started_at)),
        `<a href="#/project/${row.project_id}">${esc(row.project)}</a>`,
        href ? `<a href="${href}">${esc(chatTitle(row.chat))}</a>` : esc(chatTitle(row.chat)),
        esc(row.started_by_label),
        `${agentAccount(row)}<div class="muted small">${esc(model(row))}</div>`,
        esc(usageDuration(row.duration_ms)),
        agentCost(row),
        statusChip(row.status),
      ];
    },
    (row) => {
      const href = sessionHref(row);
      const content = `${cardTop(`<b>${esc(row.project)}</b>`, statusChip(row.status))}${cardDetails([
        esc(chatTitle(row.chat)), esc(fmtTime(row.started_at)), `Started by ${esc(row.started_by_label)}`,
        `${agentAccount(row)} · ${esc(model(row))}`, `Duration ${esc(usageDuration(row.duration_ms))}`,
        row.cost_usd == null && row.agent !== 'antigravity' ? null : `Cost ${agentCost(row)}`,
      ])}`;
      return href ? `<a class="run-card clickable" href="${href}">${content}</a>` : `<div class="run-card">${content}</div>`;
    });
}

export async function renderUsage(el, period = 'today', { stale = () => false, onPeriod = null } = {}) {
  closeUsage();
  const [data, idle, activity] = await Promise.all([
    api('GET', `/api/usage?period=${encodeURIComponent(period)}`),
    loadIdleProjects(),
    api('GET', `/api/activity?period=${encodeURIComponent(period)}&days=${historyDaysFor(period)}`).catch((err) => ({ problem: err.message })),
  ]);
  if (stale()) return;
  const timed = !activity.problem;
  el.innerHTML = `
    <div class="page-head"><h1>Usage</h1><p class="muted">See who started each session, how long it took, how the agents spent their time, the recorded API cost for Claude and OpenRouter, and estimated OpenAI API costs.</p></div>
    ${workingHtml(data.working_now)}
    ${idleProjectsHtml(idle)}
    <div class="usage-period" role="group" aria-label="Usage period">${PERIODS.map(([key, label]) => `<button type="button" class="small ${key === data.period ? 'primary' : ''}" data-period="${key}" aria-pressed="${key === data.period}">${label}</button>`).join('')}</div>
    ${timed ? `${workHtml(activity)}${daysHtml(activity)}` : activityProblemHtml(activity.problem)}
    ${peopleHtml(data.by_person)}
    ${agentsHtml(data.by_agent)}
    ${projectsHtml(data.by_project)}
    ${timed ? slowestHtml(activity) : ''}
    ${latestHtml(data.latest)}`;
  $$('[data-period]', el).forEach((button) => button.addEventListener('click', async () => {
    try {
      await onPeriod?.(button.dataset.period);
    } catch (err) {
      toast(err.message, 'error');
    }
  }));
  wireIdleProjects(el, { onChange: () => onPeriod?.(data.period) });
  const updateTimes = () => $$('[data-since]', el).forEach((span) => { span.textContent = timeAgo(span.dataset.since); });
  timer = setInterval(updateTimes, 30_000);
  return data;
}
