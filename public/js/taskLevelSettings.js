import { $, $$, api, esc } from './util.js';
import { AGENTS, EFFORTS, EFFORT_LABELS } from './agents.js';
import { agentStatusHtml } from './newProject.js';
import { openRouterModelHtml, wireOpenRouterModel } from './openrouter.js';
import { pageRow, settingsSection } from './settingsUi.js';
import { LEVELS, parseTaskLevels, taskDefaultModel, taskDefaultEffort } from './taskLevels.js';
// feat/agent-stand-in: who takes each level's work now, and which agents may take over when one runs out.
import { levelNowHtml, standInSectionRows } from './availabilityUi.js';

const option = (value, label, selected) =>
  `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(label)}</option>`;

const agentOptions = (current, exclude) =>
  AGENTS.filter(({ id }) => id !== exclude).map(({ id, label }) => option(id, label, current)).join('');

const defaultLabel = (value) => value ? `Default (${value})` : 'Default';
function defaultEffortLabel(agent, status, model) {
  const label = EFFORT_LABELS[agent]?.[taskDefaultEffort(agent, status, model)];
  return label ? `Default: ${label.split(' (')[0]}` : 'Default';
}

const selectField = (id, name, label, options) =>
  `<label for="${id}">${label}</label><select id="${id}" name="${name}">${options}</select>`;

function modelControls(level, { agent, model, effort }, status) {
  const prefix = `task-${level}`;
  if (agent === 'openrouter') return openRouterModelHtml(model, `${prefix}-model`);
  const models = status?.models ?? [];
  const defaultModel = taskDefaultModel(status);
  const modelOptions = option('', defaultLabel(defaultModel), model) +
    (model && !models.some(({ id }) => id === model) ? option(model, model, model) : '') +
    models.map(({ id, name, display_name }) => option(id, name || display_name || id, model)).join('');
  const efforts = EFFORTS[agent];
  const offered = agent === 'antigravity' ? status?.thinkingLevels : null;
  const choices = [...(offered ?? efforts?.options.map((id) => ({ id, name: EFFORT_LABELS[agent][id] })) ?? [])];
  if (effort && !choices.some(({ id }) => id === effort)) choices.push({ id: effort, name: EFFORT_LABELS[agent][effort] ?? effort });
  const effortOptions = option('', defaultEffortLabel(agent, status, model), effort) +
    choices.map(({ id, name }) => option(id, name, effort)).join('');
  return selectField(`${prefix}-model`, 'model', 'Model', modelOptions) +
    (efforts ? selectField(`${prefix}-effort`, 'effort', 'Thinking effort', effortOptions) : '');
}

const backupOptions = ({ agent, backup }) => option('', 'None', backup) + agentOptions(backup, agent);
const saveStatus = '<div class="field-msg setting-save" data-save-status role="status"></div>';

export function taskLevelsPage({ settings }) {
  const levels = parseTaskLevels(settings.task_levels);
  const levelRows = LEVELS.map((level) => {
    const entry = levels[level];
    return pageRow('task-levels', level, {
      labelFor: `task-${level}-agent`,
      control: `<div class="task-level-controls" data-task-level="${level}">
        <label for="task-${level}-agent">Agent</label>
        <select id="task-${level}-agent" name="agent" aria-describedby="setting-${level}-description">${agentOptions(entry.agent)}</select>
        <div data-task-options>${modelControls(level, entry, entry.agent === 'claude' ? { default_model: settings.default_model } : null)}</div>
        <div class="small task-level-readiness" data-task-readiness>${agentStatusHtml(entry.agent)}</div>
        <div class="small task-level-now" data-task-now="${level}" role="status"></div>
      </div>`,
      status: saveStatus,
    });
  });
  const backupRows = LEVELS.map((level) => pageRow('task-levels', `backup-${level}`, {
    labelFor: `task-${level}-backup`,
    control: `<select id="task-${level}-backup" name="backup" data-task-level="${level}">${backupOptions(levels[level])}</select>`,
    status: saveStatus,
  }));
  return settingsSection('Levels', levelRows.join('')) + settingsSection('Backup', backupRows.join('')) +
    settingsSection('When an agent runs out', standInSectionRows(settings));
}

export function wireTaskLevelSettings(root, { settings, loadTaskAgents, saveSetting = api, onSave, agentsAvailability, getAvailability }) {
  const document = root.ownerDocument;
  let levels = parseTaskLevels(settings.task_levels);
  let info;
  let busy = false;
  let updateModels = false;
  const timers = new Map();
  const controls = (level) => $(`.task-level-controls[data-task-level=${level}]`, root);
  const showModels = (level) => {
    const { agent } = levels[level];
    const box = $('[data-task-options]', controls(level));
    const status = info?.[agent] ?? (agent === 'claude' ? { default_model: settings.default_model } : null);
    box.innerHTML = modelControls(level, levels[level], status);
    wireOpenRouterModel(box);
  };
  const availability = () => getAvailability?.() ?? agentsAvailability;
  const showReadiness = (level) => {
    const { agent } = levels[level];
    $('[data-task-readiness]', controls(level)).innerHTML = agentStatusHtml(agent, info, availability());
    const now = $('[data-task-now]', controls(level));
    if (now) now.innerHTML = levelNowHtml(level, levels[level], info, availability(), settings);
  };
  const refreshModels = () => {
    const focused = document.activeElement?.id;
    for (const level of LEVELS) {
      if (levels[level].agent !== 'openrouter') showModels(level);
    }
    if (focused && document.activeElement === document.body) document.getElementById(focused)?.focus({ preventScroll: true });
    updateModels = false;
  };
  for (const level of LEVELS) wireOpenRouterModel(controls(level));
  loadTaskAgents().then((result) => {
    if (!root.isConnected) return;
    info = result ?? {};
    for (const level of LEVELS) showReadiness(level);
    if (busy) updateModels = true;
    else refreshModels();
  });

  root.addEventListener('change', async (event) => {
    const input = event.target;
    const level = input.closest('[data-task-level]')?.dataset.taskLevel;
    if (!level || !input.matches('select') || busy) return;
    const field = input.name;
    const previous = levels[level];
    if (previous[field] === input.value) return;
    const entry = { ...previous, [field]: input.value };
    const backupSelect = field === 'agent' ? $(`#task-${level}-backup`, root) : null;
    if (backupSelect) {
      entry.model = '';
      entry.effort = '';
      if (entry.backup === entry.agent) entry.backup = previous.agent;
      backupSelect.innerHTML = backupOptions(entry);
    }
    const status = $('[data-save-status]', input.closest('.setting-row'));
    const message = (text, style = '') => {
      clearTimeout(timers.get(status));
      status.className = `field-msg setting-save ${style}`.trim();
      status.textContent = text;
    };
    const lock = (disabled) => {
      for (const select of $$('[data-task-level] select, select[data-task-level]', root)) select.disabled = disabled;
    };
    const restoreFocus = document.activeElement === input;
    busy = true;
    lock(true);
    message('Saving…');
    try {
      const saved = await saveSetting('PUT', '/api/settings', { task_levels: { ...levels, [level]: entry } });
      levels = parseTaskLevels(saved.task_levels);
      if (!root.isConnected) return;
      if (backupSelect) {
        showModels(level);
        showReadiness(level);
        backupSelect.innerHTML = backupOptions(levels[level]);
      } else if (field === 'backup') showReadiness(level);
      if (field === 'model') {
        const effort = $('select[name=effort]', controls(level));
        if (effort) effort.options[0].text = defaultEffortLabel(entry.agent, info?.[entry.agent], entry.model);
      }
      message('Saved', 'ok');
      const timer = setTimeout(() => message(''), 2500);
      timer.unref?.();
      timers.set(status, timer);
      onSave?.('task_levels', saved.task_levels);
    } catch (error) {
      input.value = previous[field];
      if (backupSelect) backupSelect.innerHTML = backupOptions(previous);
      message(error.message, 'bad');
    } finally {
      busy = false;
      if (updateModels) refreshModels();
      lock(false);
      if (restoreFocus && document.activeElement === document.body) root.querySelector(`#${input.id}`)?.focus({ preventScroll: true });
    }
  });
}
