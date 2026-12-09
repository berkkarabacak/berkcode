// feat/agent-stand-in: what the pages show while an agent is out of usage or credit and another agent takes its new
// work: the banners, the Availability row and "Turn back on now" on the agent's Settings page, the Task levels rows
// that choose which agents may take over, and short notes for the Schedules list. The words come from availability.js.
import { $, $$, api, attempt, esc, icon } from './util.js';
import { AGENTS } from './agents.js';
import { agentIcon } from './agentIcons.js';
import { pageRow, switchControl } from './settingsUi.js';
import { parseTaskLevels, LEVEL_LABELS } from './taskLevels.js';
import { fuelHtml, updateFuel } from './credits.js';
import {
  STAND_IN_AGENTS, PAID_AGENTS, parseStandInOrder, availabilitySentence, effectiveLevelAgent, onStandIn, outageText, ownAgent,
} from './availability.js';

const label = (agent) => AGENTS.find(({ id }) => id === agent)?.label ?? agent;
const pageOf = (agent) => AGENTS.find(({ id }) => id === agent)?.page ?? agent;
const autoStandIn = (settings) => settings?.auto_stand_in !== false;

// ---------- Banners ----------

/**
 * One amber banner for each agent that takes no new work now and that has projects or does a task level, with a link
 * to its Settings page. `state`: { agentsAvailability (by agent), settings, budgetPaused }. Returns { html: [banner],
 * agents: Set of the agents with a banner } (their red monthly-cap banners are left out: this one replaces them).
 */
export function availabilityBanners({ agentsAvailability, settings, budgetPaused } = {}) {
  const html = [];
  const agents = new Set();
  const levels = Object.values(parseTaskLevels(settings?.task_levels));
  for (const fact of Object.values(agentsAvailability ?? {})) {
    if (!fact || fact.available) continue;
    const inLevels = levels.some((level) => level.agent === fact.agent || level.backup === fact.agent);
    if (!(fact.projects > 0) && !inLevels) continue;
    const sentence = availabilitySentence(fact.agent, fact, { autoStandIn: autoStandIn(settings) });
    const href = `#/settings/${pageOf(fact.agent)}`;
    const actions = fact.reason === 'cap'
      ? `<a class="btn small" href="${href}/monthly-cap">Change cap</a>${fact.agent === 'claude' && budgetPaused ? '<button class="small" id="resume-budget" data-owner-only>Resume schedules</button>' : ''}`
      : `<a class="btn small" href="${href}/availability">Settings</a>`;
    html.push(`<div class="banner" data-availability-banner="${esc(fact.agent)}"><span>${esc(sentence)}</span>${actions}</div>`);
    agents.add(fact.agent);
  }
  return { html, agents };
}

// ---------- Schedules list ----------

/**
 * " · runs on Kimi while ChatGPT is out" or " · waiting: ChatGPT is out of usage until Wed 10 Dec, 09:00", or ''
 * while the project's own agent takes its work.
 */
export function scheduleAvailabilityNote(project, availability, settings) {
  const own = ownAgent(project);
  const fact = availability?.[own];
  const out = Boolean(fact && !fact.available);
  if (onStandIn(project)) {
    return out ? ` · runs on ${label(project.agent)} while ${label(own)} is out` : ` · runs on ${label(project.agent)} until ${label(own)} takes it back`;
  }
  if (!out) return '';
  if (!autoStandIn(settings)) return fact.reason === 'cap' ? '' : ` · ${outageText(own, fact)}`;
  if (fact.takes_new_work_instead) return ` · runs on ${label(fact.takes_new_work_instead)} while ${label(own)} is out`;
  return ` · waiting: ${outageText(own, fact)}`;
}

// ---------- Settings: the agent's Availability row and "Turn back on now" ----------

const TURN_ON_EXAMPLES = {
  credit: 'you added credit',
  refused: 'the owner of your OpenAI organization cancelled its monthly API credits benefit',
};

/** The Availability row of an agent's Settings page (`page`: its Settings page; `fact`: its availability or null). */
export function availabilityRowHtml(page, agent, fact, settings) {
  if (!fact) return pageRow(page, 'availability', { description: 'Not checked yet.' });
  if (fact.available) {
    return pageRow(page, 'availability', { description: 'It takes new work now.', control: '<span class="field-msg ok">Available</span>' });
  }
  const description = availabilitySentence(agent, fact, { autoStandIn: autoStandIn(settings) });
  if (fact.reason === 'cap') {
    return pageRow(page, 'availability', {
      description, control: `<a class="btn small" href="#/settings/${esc(page)}/monthly-cap">Change cap</a>`,
    });
  }
  return pageRow(page, 'availability', {
    description,
    control: `<button type="button" class="small" data-turn-on="${esc(agent)}">Turn back on now</button>`,
    detail: `<p>Use this when you know ${esc(label(agent))} works again, for example after ${TURN_ON_EXAMPLES[fact.reason] ?? 'its limit ended early'}.</p>`,
  });
}

/** The box the Availability row lives in (refreshed by updateAvailability). */
export function availabilityBoxHtml(page, agent, context) {
  // feat/agent-credits: the fuel gauge line ("About 40% left · refills Thu 12:24 · estimate"), for the owner.
  return `<div data-availability="${esc(agent)}">${availabilityRowHtml(page, agent, context?.agentsAvailability?.[agent] ?? null, context?.settings)}</div>${fuelHtml(agent, context?.credits)}`;
}

/**
 * Shows the latest availability on an open Settings page: the agent's Availability row, or the Task levels lines that
 * say who takes each level's work now. `context`: { agentsAvailability, settings, agents }.
 */
export function updateAvailability(root, page, context) {
  for (const box of $$('[data-availability]', root)) {
    const agent = box.dataset.availability;
    const html = availabilityRowHtml(page, agent, context.agentsAvailability?.[agent] ?? null, context.settings);
    if (box.innerHTML !== html) box.innerHTML = html;
  }
  updateFuel(root, context.credits);
  if (page !== 'task-levels') return;
  const levels = parseTaskLevels(context.settings?.task_levels);
  for (const line of $$('[data-task-now]', root)) {
    const level = line.dataset.taskNow;
    if (levels[level]) line.innerHTML = levelNowHtml(level, levels[level], context.agents, context.agentsAvailability, context.settings);
  }
}

/**
 * "Turn back on now": the agent takes new work again at once (its rests and credit hold end). `refresh` redraws the
 * app's state; `afterTurnOn(agent)` redraws what else the page shows, such as the accounts that were resting.
 */
export function wireAvailability(root, { refresh, afterTurnOn } = {}) {
  root.addEventListener('click', async (event) => {
    const button = event.target.closest?.('[data-turn-on]');
    if (!button || button.disabled) return;
    const agent = button.dataset.turnOn;
    button.disabled = true;
    const done = await attempt(() => api('POST', `/api/agents/${encodeURIComponent(agent)}/turn-on`), `${label(agent)} takes new work again.`);
    if (button.isConnected) button.disabled = false;
    if (!done) return;
    await refresh?.();
    if (root.isConnected !== false) await afterTurnOn?.(agent);
  });
}

// ---------- Task levels: who takes each level's work now ----------

/**
 * The line under a level's agent that says who takes a new project's work now, when that is not simply the level's
 * agent: "New hard work goes to Kimi now." (the line above it already says why). Empty while the level's agent takes
 * it. `info`: /api/agents (null while checking).
 */
export function levelNowHtml(level, entry, info, availability, settings) {
  if (!info) return '';
  const now = effectiveLevelAgent(entry, info, availability, settings);
  const fact = availability?.[entry.agent];
  const work = `New ${LEVEL_LABELS[level].toLowerCase()} work`;
  if (now === entry.agent) {
    return fact && !fact.available ? `<span class="field-msg warn">${esc(work)} waits until ${esc(label(entry.agent))} is back.</span>` : '';
  }
  if (!now) return `<span class="field-msg bad">${esc(work)} cannot start now.</span>`;
  return `<span class="field-msg warn">${esc(work)} goes to ${esc(label(now))} now.</span>`;
}

// ---------- Task levels: let another agent take over, and in which order ----------

/** The rows of "Try these agents, in this order": the chosen agents in their order, then the others. */
export function standInRows(stored) {
  const order = parseStandInOrder(stored);
  return [...order.map((agent) => ({ agent, on: true })), ...STAND_IN_AGENTS.filter((agent) => !order.includes(agent)).map((agent) => ({ agent, on: false }))];
}

/** The order to save: the agents that are on, from the top. */
export const standInOrderOf = (rows) => rows.filter((row) => row.on).map((row) => row.agent);

/** Moves `agent` one place up (delta -1) or down (+1). Returns new rows. */
export function moveStandIn(rows, agent, delta) {
  const from = rows.findIndex((row) => row.agent === agent);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= rows.length) return rows;
  const next = [...rows];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function standInListHtml(rows) {
  return rows.map(({ agent, on }, index) => `<li class="stand-in-agent${on ? '' : ' off'}" data-stand-in="${agent}">
      <label><input type="checkbox" data-stand-in-on="${agent}"${on ? ' checked' : ''}>
        <span class="stand-in-name">${agentIcon(agent, { size: 16, label: false })}${esc(label(agent))}</span>${PAID_AGENTS.includes(agent) ? '<span class="stand-in-cost">costs money</span>' : ''}</label>
      <span class="stand-in-move">
        <button type="button" class="icon-btn up" data-stand-in-move="-1" aria-label="Move ${esc(label(agent))} up" title="Move up"${index === 0 ? ' disabled' : ''}>${icon('chevron', 14)}</button>
        <button type="button" class="icon-btn down" data-stand-in-move="1" aria-label="Move ${esc(label(agent))} down" title="Move down"${index === rows.length - 1 ? ' disabled' : ''}>${icon('chevron', 14)}</button>
      </span>
    </li>`).join('');
}

const saveStatus = (id) => `<div class="field-msg setting-save" id="${id}" data-save-status role="status"></div>`;

/** The Task levels section with the "let another agent take over" switch and the order of the agents. */
export function standInSectionRows(settings) {
  const toggle = pageRow('task-levels', 'auto-stand-in', {
    labelFor: 'auto_stand_in',
    control: switchControl('name="auto_stand_in" id="auto_stand_in" data-instant-setting aria-describedby="setting-auto-stand-in-description setting-auto-stand-in-status"', autoStandIn(settings)),
    status: saveStatus('setting-auto-stand-in-status'),
  });
  const order = pageRow('task-levels', 'stand-in-order', {
    control: `<ol class="stand-in-order" data-stand-in-order aria-label="Agents that may take over, in order" aria-describedby="setting-stand-in-order-description">${standInListHtml(standInRows(settings?.stand_in_order))}</ol>`,
    status: saveStatus('setting-stand-in-order-status'),
  });
  return toggle + order;
}

/** Saves the order when an agent is switched on or off or moved; puts the saved order back when saving fails. */
export function wireStandInOrder(root, { settings, saveSetting = api, onSave } = {}) {
  const list = $('[data-stand-in-order]', root);
  if (!list) return;
  const status = $('#setting-stand-in-order-status', root);
  let saved = standInRows(settings?.stand_in_order);
  let busy = false;
  let timer;
  const message = (text, style = '') => {
    clearTimeout(timer);
    if (!status) return;
    status.className = `field-msg setting-save ${style}`.trim();
    status.textContent = text;
  };
  const save = async (rows, agent, focus) => {
    if (busy) return;
    busy = true;
    list.innerHTML = standInListHtml(rows);
    list.setAttribute?.('aria-busy', 'true');
    message('Saving…');
    try {
      const updated = await saveSetting('PUT', '/api/settings', { stand_in_order: standInOrderOf(rows) });
      const stored = parseStandInOrder(updated?.stand_in_order);
      // The chosen agents in the saved order, the others where the owner put them.
      saved = [...stored.map((agent) => ({ agent, on: true })), ...rows.filter((row) => !stored.includes(row.agent)).map((row) => ({ ...row, on: false }))];
      message('Saved', 'ok');
      timer = setTimeout(() => message(''), 2500);
      timer.unref?.();
      onSave?.('stand_in_order', updated?.stand_in_order);
    } catch (error) {
      message(error.message, 'bad');
    } finally {
      busy = false;
      list.removeAttribute?.('aria-busy');
      if (list.innerHTML !== standInListHtml(saved)) list.innerHTML = standInListHtml(saved);
      // Keep the keyboard where it was (a move button at the end of the list is off: then its agent's checkbox).
      const target = list.querySelector?.(focus);
      (target && !target.disabled ? target : list.querySelector?.(`[data-stand-in-on="${agent}"]`))?.focus?.({ preventScroll: true });
    }
  };
  list.addEventListener('change', (event) => {
    const agent = event.target?.dataset?.standInOn;
    if (!agent || busy) return;
    save(saved.map((row) => (row.agent === agent ? { ...row, on: Boolean(event.target.checked) } : row)), agent, `[data-stand-in-on="${agent}"]`);
  });
  list.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-stand-in-move]');
    if (!button || button.disabled || busy) return;
    const agent = button.closest('[data-stand-in]')?.dataset.standIn;
    const delta = Number(button.dataset.standInMove);
    const rows = moveStandIn(saved, agent, delta);
    if (rows !== saved) save(rows, agent, `[data-stand-in="${agent}"] [data-stand-in-move="${delta}"]`);
  });
}
