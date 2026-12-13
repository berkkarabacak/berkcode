import crypto from 'node:crypto';
import { db, transaction } from './db.js';
import { requireBrowser } from './auth.js';
import { requestAttribution } from './attribution.js';
import { getSetting, DEFAULTS, SIGN_IN_SETTINGS } from './settings.js';
import { AGENTS, EFFORTS, currentMonthKey, getProject, listProjects, openAiMonthCost, setProjectOrder } from './projects.js';
import { getTaskLevels, validateTaskLevels } from './taskLevels.js';
import { LEVEL_LABELS, parseTaskLevels, validTaskBackup } from '../public/js/taskLevels.js';
import { SETTINGS_PAGES } from '../public/js/settingsCatalog.js';
import { SETTINGS_RANGES } from '../public/js/settingsRanges.js';
import { statusFacts, projectFacts, projectListFacts, ownerRequest, withoutOwnerFields } from './publicApi.js';
import { agentAvailability, STAND_IN_AGENTS } from './availability.js';
import { outWords } from '../public/js/availability.js';
import { getFolder, listFolders } from './sidebarFolders.js';
import { sendMessageTicket } from './controlMcp.js';
import { emit } from './events.js';
import { openAiRealtimeUsageCost } from './openaiApi.js';

export const VOICE_NO_KEY = 'Add your OpenAI API key under Settings → OpenAI API to talk to the assistant.';
export const VOICE_CAP = 'The OpenAI API monthly cap is reached. Raise it under Settings → OpenAI API or wait until next month.';
export const VOICE_OFF = 'The voice assistant is off. Set Voice minutes per day above zero under Settings → OpenAI API.';
export const VOICE_LIMIT = 'Today’s voice minutes are used up. You can change the daily limit under Settings → OpenAI API.';
const PROPOSAL_MS = 5 * 60_000;
const conversations = new Map();
const sessions = new Map();
const httpError = (status, message) => Object.assign(new Error(message), { status });
const cleanObject = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

const SETTING_ROWS = {
  claude_default_choice: ['claude', 'default-model'], default_turn_limit: ['limits', 'step-limit'],
  default_budget_usd: ['claude', 'run-budget'], default_max_minutes: ['limits', 'time-limit'],
  monthly_cap_usd: ['claude', 'monthly-cap'], openrouter_monthly_cap_usd: ['openrouter', 'monthly-cap'],
  openrouter_default_budget_usd: ['openrouter', 'run-budget'], openai_monthly_cap_usd: ['openai', 'monthly-cap'],
  openai_default_budget_usd: ['openai', 'run-budget'], voice_minutes_per_day: ['openai', 'voice-minutes'],
  stuck_minutes: ['limits', 'stuck-minutes'], loop_repeats: ['limits', 'loop-repeats'],
  start_with_windows: ['general', 'start-with-windows'],
  catch_up_missed: ['general', 'catch-up'], switch_accounts_on_limit: ['general', 'switch-accounts'],
  auto_stand_in: ['task-levels', 'auto-stand-in'], stand_in_order: ['task-levels', 'stand-in-order'],
  keep_going_sessions_per_day: ['limits', 'keep-going-sessions'], keep_going_gap_minutes: ['limits', 'keep-going-gap'],
  keep_going_max_failures: ['limits', 'keep-going-failures'], keep_going_max_parallel: ['limits', 'keep-going-parallel'],
  keep_going_paid: ['limits', 'keep-going-paid'], backup_size_limit_mb: ['limits', 'restore-size'],
  tray_icon: ['general', 'tray-icon'],
};
const INTERNAL_SETTINGS = new Set([
  'default_model', // Proposals use the choice so undo can restore automatic updates.
  'api_key', 'github_token', 'openrouter_key', 'openai_key', 'api_key_source', 'key_file_hash', 'budget_paused_month',
  'heartbeat', 'db_recovered', 'autostart_prompted', 'copy_settings_hash', 'access_password_hash', 'guest_password_hash', 'signup_mode', 'web_address',
  // A wrong port by voice could lock the owner out of the app; it stays a by-hand setting.
  'port',
  // GitHub, Google and email (web version): owners change them only under Settings → Sign-in and email.
  ...SIGN_IN_SETTINGS,
]);
const FORBIDDEN_SETTING = /(?:^|_)(?:api_?key|key|token|password|secret)(?:$|_)/i;
const PAGE_ALIASES = { home: '#/', usage: '#/usage', schedules: '#/schedules', new: '#/new', new_project: '#/new', settings: '#/settings' };
const CHANGE_TYPES = new Set(['settings', 'task_level', 'project', 'create_project', 'send_message', 'turn_on', 'appearance']);
const PROJECT_FIELDS = new Set(['agent', 'model', 'effort', 'turn_limit', 'max_minutes', 'enabled', 'schedule', 'keep_going', 'sidebar_folder', 'sidebar_folder_id']);

function dayKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function voiceUsage(day = dayKey()) {
  return db.prepare('SELECT seconds, cost_usd FROM voice_usage WHERE day = ?').get(day) ?? { seconds: 0, cost_usd: 0 };
}

export function voiceStatus() {
  const used = voiceUsage();
  const limitMinutes = Number(getSetting('voice_minutes_per_day'));
  const spent = openAiMonthCost();
  const cap = Number(getSetting('openai_monthly_cap_usd'));
  let reason = null;
  if (!getSetting('openai_key')) reason = VOICE_NO_KEY;
  else if (spent >= cap - 1e-9) reason = VOICE_CAP;
  else if (limitMinutes <= 0) reason = VOICE_OFF;
  else if (used.seconds >= limitMinutes * 60) reason = VOICE_LIMIT;
  return {
    available: !reason, reason, has_key: Boolean(getSetting('openai_key')),
    used_seconds: Math.round(used.seconds), limit_seconds: Math.max(0, limitMinutes * 60),
    remaining_seconds: Math.max(0, Math.round(limitMinutes * 60 - used.seconds)),
    spent_this_month_usd: spent, monthly_cap_usd: cap,
  };
}

function requireVoice() {
  const status = voiceStatus();
  if (status.reason) throw httpError(400, status.reason);
  return status;
}

function conversationKey(req, id) {
  const clean = String(id ?? 'default');
  if (!/^[\w-]{1,80}$/.test(clean)) throw httpError(400, 'Invalid voice conversation.');
  return `${req.session.token_hash}:${clean}`;
}

function conversation(req, id) {
  const key = conversationKey(req, id);
  if (!conversations.has(key)) conversations.set(key, { proposals: new Map(), lastApplied: null });
  return conversations.get(key);
}

function resolveProject(ref) {
  const projects = listProjects();
  const wanted = String(ref ?? '').trim();
  const lower = wanted.toLowerCase();
  let found = /^\d+$/.test(wanted) ? projects.find((p) => p.id === Number(wanted)) : null;
  if (!found && wanted) {
    const exact = projects.filter((p) => p.name.toLowerCase() === lower);
    const partial = projects.filter((p) => p.name.toLowerCase().includes(lower));
    if (exact.length > 1 || (!exact.length && partial.length > 1)) {
      throw httpError(400, `Several projects match “${wanted}”. Use its project number.`);
    }
    found = exact[0] ?? partial[0];
  }
  if (!found) throw httpError(404, `There is no project “${wanted}”.`);
  return found;
}

function settingDescription(key) {
  const location = SETTING_ROWS[key];
  const row = location && SETTINGS_PAGES[location[0]]?.rows.find((item) => item.id === location[1]);
  return {
    label: row?.name ?? key.replaceAll('_', ' '), description: row?.description ?? '',
    page: location ? `#/settings/${location[0]}/${location[1]}` : '#/settings',
  };
}

function allowedSettings(key) {
  if (key === 'claude_default_choice') return { type: 'string', note: 'Use newest-sonnet for the newest Sonnet, or a Claude model ID from get_status.', current_model: getSetting('default_model') };
  if (Object.hasOwn(SETTINGS_RANGES, key)) return { type: 'number', minimum: SETTINGS_RANGES[key][0], maximum: SETTINGS_RANGES[key][1] };
  if (['start_with_windows', 'catch_up_missed', 'switch_accounts_on_limit', 'tray_icon', 'auto_stand_in', 'keep_going_paid'].includes(key)) {
    return { type: 'boolean', allowed_values: [true, false] };
  }
  if (key === 'stand_in_order') return { type: 'array', allowed_values: Object.keys(AGENTS), description: 'Agent IDs in the order to try them.' };
  if (key === 'task_levels') return { type: 'object', levels: ['easy', 'medium', 'hard'], agents: Object.keys(AGENTS), efforts: EFFORTS };
  return { type: 'string', note: key.includes('model') ? 'Use a model ID returned by get_status.' : undefined };
}

export function voiceSettings() {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (INTERNAL_SETTINGS.has(key) || FORBIDDEN_SETTING.test(key)) continue;
    out[key] = { value: key === 'task_levels' ? getTaskLevels() : getSetting(key), ...settingDescription(key), ...allowedSettings(key) };
  }
  out.appearance = {
    value: 'Read the current browser value in the assistant panel.', label: SETTINGS_PAGES.general.rows.find((row) => row.id === 'appearance').name,
    description: 'Choose the colour scheme for this browser.', allowed_values: ['system', 'light', 'dark'], page: '#/settings/general/appearance',
  };
  return out;
}

function labelSetting(key) {
  return settingDescription(key).label;
}

function agentLabel(agent) {
  return AGENTS[agent]?.label ?? agent;
}

function modelText(agent, model) {
  return `${agentLabel(agent)}${model ? ` ${model}` : ''}`;
}

function projectRefText(p) {
  return `${p.name} (#${p.id})`;
}

function cleanProjectFields(fields) {
  const input = cleanObject(fields);
  for (const key of Object.keys(input)) if (!PROJECT_FIELDS.has(key)) throw httpError(400, `“${key}” cannot be changed on a project by voice.`);
  if (Object.hasOwn(input, 'agent') && !Object.hasOwn(AGENTS, input.agent)) throw httpError(400, 'Choose a known project agent.');
  return input;
}

function normalizeChange(raw, context) {
  const change = cleanObject(raw);
  const type = change.type ?? change.kind;
  if (!CHANGE_TYPES.has(type)) {
    if (/delete|restore|password|token|api.?key|sign.?in|sign.?out|undo/i.test(String(type ?? ''))) {
      throw httpError(400, 'That action must be done by hand in the app. I can open its page, but cannot do it by voice.');
    }
    throw httpError(400, `Unsupported voice change: ${type ?? 'missing type'}.`);
  }
  if (type === 'settings') {
    const values = { ...cleanObject(change.values ?? change.settings) };
    // Older voice clients send the concrete setting name.
    if (Object.hasOwn(values, 'default_model')) {
      values.claude_default_choice ??= values.default_model;
      delete values.default_model;
    }
    if (/^newest[ -]sonnet$/i.test(values.claude_default_choice)) values.claude_default_choice = 'newest-sonnet';
    if (!Object.keys(values).length) throw httpError(400, 'Choose at least one setting to change.');
    for (const [key, value] of Object.entries(values)) {
      if (INTERNAL_SETTINGS.has(key) || FORBIDDEN_SETTING.test(key) || /password|token|secret/i.test(key)) {
        throw httpError(400, `“${key}” is private or reserved and cannot be changed by voice. Open its Settings page to do it by hand.`);
      }
      if (!Object.hasOwn(DEFAULTS, key) || key === 'task_levels') throw httpError(400, `“${key}” cannot be changed by this voice tool.`);
      if (Object.hasOwn(SETTINGS_RANGES, key) && (!Number.isFinite(Number(value)) || Number(value) < SETTINGS_RANGES[key][0] || Number(value) > SETTINGS_RANGES[key][1])) {
        throw httpError(400, `${labelSetting(key)} must be between ${SETTINGS_RANGES[key][0]} and ${SETTINGS_RANGES[key][1]}.`);
      }
    }
    return { type, values };
  }
  if (type === 'task_level') {
    if (!Object.hasOwn(LEVEL_LABELS, change.level)) throw httpError(400, 'Choose easy, medium or hard.');
    const current = getTaskLevels()[change.level];
    const given = cleanObject(change.value ?? change.values);
    const entry = { ...current, ...given };
    for (const key of Object.keys(entry)) if (!['agent', 'model', 'effort', 'backup'].includes(key)) throw httpError(400, `Unknown task-level field “${key}”.`);
    if (entry.agent !== current.agent) {
      // A new agent starts on its own default model and effort, and never keeps itself as its own backup.
      if (!Object.hasOwn(given, 'model')) entry.model = '';
      if (!Object.hasOwn(given, 'effort')) entry.effort = '';
      if (!Object.hasOwn(given, 'backup') && !validTaskBackup(entry.agent, entry.backup)) entry.backup = replacementBackup(entry.agent, current.agent);
    }
    return { type, level: change.level, entry };
  }
  if (type === 'project') {
    const project = resolveProject(change.project ?? change.project_id);
    const fields = cleanProjectFields(change.fields ?? change.values);
    const folder = fields.sidebar_folder_id ?? fields.sidebar_folder;
    delete fields.sidebar_folder_id;
    if (Object.hasOwn(fields, 'sidebar_folder') || folder != null) {
      if (folder == null || folder === '') fields.sidebar_folder = null;
      else if (typeof folder === 'number' || /^\d+$/.test(String(folder))) {
        if (!getFolder(Number(folder))) throw httpError(404, 'That sidebar folder no longer exists.');
        fields.sidebar_folder = Number(folder);
      } else {
        const matches = listFolders().filter((item) => item.name.toLowerCase() === String(folder).toLowerCase());
        if (matches.length !== 1) throw httpError(404, `There is no sidebar folder “${folder}”.`);
        fields.sidebar_folder = matches[0].id;
      }
    }
    if (fields.agent) {
      fields.model ??= null;
      fields.effort ??= '';
    }
    return { type, project: project.id, fields };
  }
  if (type === 'create_project') {
    const input = cleanObject(change.project ?? change.values);
    if (!String(input.name ?? '').trim() || !Object.hasOwn(AGENTS, input.agent)) throw httpError(400, 'A new project needs a name and a known agent.');
    return { type, values: input };
  }
  if (type === 'send_message') {
    const project = resolveProject(change.project ?? change.project_id);
    const message = String(change.message ?? '').trim();
    if (!message || message.length > 20_000) throw httpError(400, 'Give a project message of 1 to 20,000 characters.');
    return { type, project: project.id, message, new_chat: Boolean(change.new_chat) };
  }
  if (type === 'turn_on') {
    if (!STAND_IN_AGENTS.includes(change.agent)) throw httpError(400, 'Choose an agent that has a Turn back on action.');
    return { type, agent: change.agent };
  }
  const value = String(change.value ?? '');
  if (!['system', 'light', 'dark'].includes(value)) throw httpError(400, 'Appearance must be system, light or dark.');
  return { type, value, before: ['system', 'light', 'dark'].includes(context.appearance) ? context.appearance : 'system' };
}

/**
 * The backup for a level whose new agent was its backup: the old agent when it can take work now, otherwise the first
 * other agent that can, otherwise the old agent anyway. The proposal card shows the choice before anything is saved.
 */
function replacementBackup(agent, oldAgent) {
  const candidates = [...new Set([oldAgent, ...Object.keys(AGENTS)])].filter((item) => validTaskBackup(agent, item));
  return candidates.find((item) => agentAvailability(item).available) ?? candidates[0] ?? '';
}

function summarize(change) {
  if (change.type === 'settings') return Object.entries(change.values).map(([key, value]) => `${labelSetting(key)} will change from ${JSON.stringify(getSetting(key))} to ${JSON.stringify(value)}.`).join(' ');
  if (change.type === 'task_level') {
    const old = getTaskLevels()[change.level];
    const next = change.entry;
    return `${LEVEL_LABELS[change.level]} tasks: ${modelText(old.agent, old.model)} → ${modelText(next.agent, next.model)}. Backup: ${next.backup ? agentLabel(next.backup) : 'none'}.`;
  }
  if (change.type === 'project') return `${projectRefText(getProject(change.project))}: ${Object.entries(change.fields).map(([key, value]) => `${key.replaceAll('_', ' ')} → ${JSON.stringify(value)}`).join(', ')}.`;
  if (change.type === 'create_project') return `Create project “${change.values.name}” with ${modelText(change.values.agent, change.values.model)}.`;
  if (change.type === 'send_message') return `Send this message to ${projectRefText(getProject(change.project))}: “${change.message}”`;
  if (change.type === 'turn_on') return `Turn ${agentLabel(change.agent)} back on now.`;
  return `Appearance: ${change.before} → ${change.value} in this browser.`;
}

/**
 * "out of usage until Thu 10 Dec, 12:24" for an agent that cannot take new work now, or null. A refusal does not end
 * at its hold's end, as the pages say: "not allowed to run coding agents (the app tries again Thu 10 Dec, 12:24)".
 */
function unavailableText(agent) {
  const status = agentAvailability(agent);
  if (status.available) return null;
  const reason = status.reason === 'cap' ? 'at its monthly cap' : outWords(status.reason).replace(/^is /, '');
  const when = status.until ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(status.until)) : null;
  const until = when == null ? '' : status.reason === 'refused' ? ` (the app tries again ${when})` : ` until ${when}`;
  return `${reason}${until}`;
}

function availabilityWarnings(changes) {
  const warnings = [];
  for (const change of changes) {
    const agent = change.type === 'task_level' ? change.entry.agent : change.type === 'project' ? change.fields.agent : change.type === 'create_project' ? change.values.agent : null;
    if (!agent) continue;
    const backup = change.type === 'task_level' ? change.entry.backup : '';
    const backupOut = backup ? unavailableText(backup) : null;
    const out = unavailableText(agent);
    if (out) warnings.push(`${agentLabel(agent)} is ${out}.${backup && !backupOut ? ` New ${change.level} tasks use their backup ${agentLabel(backup)} until then.` : ''}`);
    if (backupOut) warnings.push(`The backup ${agentLabel(backup)} is ${backupOut}.`);
  }
  return [...new Set(warnings)];
}

async function validateProposal(changes) {
  const levels = getTaskLevels();
  for (const change of changes) {
    if (change.type === 'task_level') levels[change.level] = change.entry;
    if (change.type === 'project' && !Object.keys(change.fields).length) throw httpError(400, 'Choose at least one project field to change.');
  }
  if (changes.some((change) => change.type === 'task_level')) await validateTaskLevels(levels);
}

async function beforeFor(changes, context) {
  const before = [];
  for (const change of changes) {
    if (change.type === 'settings') before.push({ type: 'settings', values: Object.fromEntries(Object.keys(change.values).map((key) => [key, getSetting(key)])) });
    else if (change.type === 'task_level') before.push({ type: 'task_level', level: change.level, entry: getTaskLevels()[change.level] });
    else if (change.type === 'project') {
      const p = getProject(change.project);
      if (!p) throw httpError(404, 'The project was deleted. Make a new proposal.');
      const values = Object.fromEntries(Object.keys(change.fields).map((key) => [key, key === 'sidebar_folder' ? p.sidebar_folder_id : p[key]]));
      before.push({ type: 'project', project: p.id, fields: values });
    } else if (change.type === 'appearance') before.push({ type: 'appearance', value: change.before ?? context.appearance ?? 'system' });
    else before.push(null);
  }
  return before;
}

async function propose(req, body) {
  const raw = Array.isArray(body.changes) ? body.changes : [];
  if (!raw.length || raw.length > 10) throw httpError(400, 'Propose between 1 and 10 changes.');
  const context = cleanObject(body.context);
  const changes = raw.map((change) => normalizeChange(change, context));
  await validateProposal(changes);
  const state = conversation(req, body.session_id);
  const id = `change_${crypto.randomBytes(16).toString('hex')}`;
  const summary = [...changes.map(summarize), ...availabilityWarnings(changes)].join(' ');
  const proposal = { id, changes, summary, before: await beforeFor(changes, context), expires: Date.now() + PROPOSAL_MS, applied: false };
  state.proposals.set(id, proposal);
  for (const [key, value] of state.proposals) if (value.expires < Date.now() || value.applied) state.proposals.delete(key);
  return { change_id: id, summary, expires_in_seconds: PROPOSAL_MS / 1000, card: { id, title: 'Proposed change', summary, status: 'proposed' } };
}

function addAppliedUndo(state, proposal, before, result) {
  state.lastApplied = { changes: proposal.changes, before, summary: result.summary };
}

async function applyChanges(changes, req, helpers) {
  const results = [];
  const ui = [];
  for (const change of changes) {
    if (change.type === 'settings') {
      const settings = await helpers.updateSettingsFromBody(change.values);
      results.push({ type: change.type, values: Object.fromEntries(Object.keys(change.values).map((key) => [key, settings[key]])) });
    } else if (change.type === 'task_level') {
      const levels = getTaskLevels();
      levels[change.level] = change.entry;
      const valid = await validateTaskLevels(levels);
      const settings = await helpers.updateSettingsFromBody({ task_levels: valid });
      results.push({ type: change.type, level: change.level, value: parseTaskLevels(settings.task_levels)[change.level] });
    } else if (change.type === 'project') {
      const p = getProject(change.project);
      if (!p) throw httpError(404, 'The project was deleted. Make a new proposal.');
      const fields = { ...change.fields };
      const sidebar = fields.sidebar_folder;
      delete fields.sidebar_folder;
      let updated = p;
      if (Object.keys(fields).length) updated = await helpers.updateProjectFromBody(p, fields, { allowAgentChange: true });
      if (Object.hasOwn(change.fields, 'sidebar_folder')) {
        if (sidebar != null && !getFolder(sidebar)) throw httpError(404, 'That sidebar folder no longer exists.');
        setProjectOrder(listProjects().map((project) => project.id), { project: p.id, folder: sidebar });
        emit('sidebar-changed', {});
        updated = getProject(p.id);
      }
      results.push({ type: change.type, project: { id: updated.id, name: updated.name }, values: Object.fromEntries(Object.keys(change.fields).map((key) => [key, key === 'sidebar_folder' ? updated.sidebar_folder_id : updated[key]])) });
    } else if (change.type === 'create_project') {
      const values = { ...change.values };
      const steps = values.steps;
      const minutes = values.minutes;
      delete values.steps;
      delete values.minutes;
      const created = await helpers.createProjectFromBody({ ...values, turn_limit: steps, max_minutes: minutes }, {
        appFolder: true, changedBy: 'Voice assistant', attribution: requestAttribution(req),
      });
      results.push({ type: change.type, project: { id: created.id, name: created.name }, note: 'Project creation cannot be undone by voice because deleting a project is not allowed.' });
      ui.push({ navigate: `#/project/${created.id}` });
    } else if (change.type === 'send_message') {
      const p = getProject(change.project);
      if (!p) throw httpError(404, 'The project was deleted.');
      const ticket = await sendMessageTicket(p, { message: change.message, new_chat: change.new_chat }, {
        ensureAgentReady: helpers.ensureAgentReady, attribution: requestAttribution(req),
      });
      results.push({ type: change.type, project: { id: p.id, name: p.name }, ticket: ticket.id, status: ticket.queueId ? 'queued' : 'working' });
    } else if (change.type === 'turn_on') {
      results.push({ type: change.type, ...(await helpers.turnOnAgent(change.agent)) });
    } else if (change.type === 'appearance') {
      ui.push({ appearance: change.value });
      results.push({ type: change.type, value: change.value });
    }
  }
  return { results, ui };
}

async function apply(req, body, helpers) {
  const state = conversation(req, body.session_id);
  const proposal = state.proposals.get(String(body.change_id ?? ''));
  if (!proposal || proposal.applied || proposal.applying || proposal.expires < Date.now()) throw httpError(400, 'This proposal is unknown, used or expired. Ask for a new proposal first.');
  proposal.applying = true;
  try {
    const before = await beforeFor(proposal.changes, {});
    const { results, ui } = await applyChanges(proposal.changes, req, helpers);
    proposal.applied = true;
    const result = { applied: true, change_id: proposal.id, summary: proposal.summary, results, ui, card: { id: proposal.id, title: 'Change applied', summary: proposal.summary, status: 'applied' } };
    addAppliedUndo(state, proposal, before, result);
    return result;
  } finally {
    proposal.applying = false;
  }
}

async function undo(req, body, helpers) {
  const state = conversation(req, body.session_id);
  const last = state.lastApplied;
  if (!last) throw httpError(400, 'There is no applied change to undo in this conversation.');
  const reversible = [];
  for (let i = last.changes.length - 1; i >= 0; i--) {
    if (last.before[i]) reversible.push(last.before[i]);
  }
  if (!reversible.length) throw httpError(400, 'The last action cannot be undone by voice. Project creation and sending a message are not reversible.');
  const { results, ui } = await applyChanges(reversible, req, helpers);
  state.lastApplied = null;
  return { undone: true, summary: 'The last reversible change was put back.', results, ui, card: { id: `undo_${Date.now()}`, title: 'Change undone', summary: 'The previous values were restored.', status: 'undone' } };
}

function navigation(page, project) {
  if (project != null) {
    const p = resolveProject(project);
    const suffix = page && page !== 'project' && page !== 'chat' ? `/${String(page).replace(/^project\//, '')}` : '';
    if (suffix && !['memory', 'runs', 'files', 'setup'].includes(suffix.slice(1))) throw httpError(400, 'Unknown project page.');
    return `#/project/${p.id}${suffix}`;
  }
  const name = String(page ?? '').replace(/^#\//, '').replace(/^settings\//, '');
  if (Object.hasOwn(PAGE_ALIASES, name)) return PAGE_ALIASES[name];
  const [settingsPage, row] = name.split('/');
  if (Object.hasOwn(SETTINGS_PAGES, settingsPage) && (!row || SETTINGS_PAGES[settingsPage].rows.some((item) => item.id === row))) {
    return `#/settings/${settingsPage}${row ? `/${row}` : ''}`;
  }
  throw httpError(400, 'Unknown page. Choose settings, task-levels, limits, OpenAI, usage, schedules, new, home, or a project page.');
}

const changeSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: [...CHANGE_TYPES] },
    values: { type: 'object', description: 'For settings: setting names and values. For create_project: name, agent, brief, model, effort, steps, minutes, schedule and enabled.' },
    level: { type: 'string', enum: ['easy', 'medium', 'hard'] },
    project: { type: ['string', 'number'], description: 'Project ID or exact name. For create_project, an object with its details may be used instead.' },
    fields: { type: 'object', description: 'Project fields: agent, model, effort, turn_limit, max_minutes, enabled, schedule, keep_going, sidebar_folder (folder ID, exact name or null).' },
    message: { type: 'string' }, new_chat: { type: 'boolean' }, agent: { type: 'string', enum: Object.keys(AGENTS) },
    value: { description: 'For task_level: only the fields the owner asked to change (agent, model, effort, backup). Leave backup out unless the owner names one; the server keeps it or picks one that can work now. For appearance: system, light or dark.' },
  },
  required: ['type'],
};

export const VOICE_TOOLS = [
  { type: 'function', name: 'get_status', description: 'Read agents, models, availability, task levels, spending and caps.', parameters: { type: 'object', properties: {} } },
  { type: 'function', name: 'get_settings', description: 'Read every voice-changeable setting, current value, allowed values and a plain description. Never contains secrets.', parameters: { type: 'object', properties: {} } },
  { type: 'function', name: 'list_projects', description: 'List projects with agent, model, schedule and current state.', parameters: { type: 'object', properties: {} } },
  { type: 'function', name: 'get_project', description: 'Read one project by ID or exact name.', parameters: { type: 'object', properties: { project: { type: ['string', 'number'] } }, required: ['project'] } },
  { type: 'function', name: 'propose_change', description: 'Prepare one or more changes. Never changes anything. Read the returned summary aloud and ask Shall I?', parameters: { type: 'object', properties: { changes: { type: 'array', items: changeSchema, minItems: 1, maxItems: 10 } }, required: ['changes'] } },
  { type: 'function', name: 'apply_change', description: 'Apply an unexpired proposal only after the owner clearly says yes, do it or okay. Use its change_id once.', parameters: { type: 'object', properties: { change_id: { type: 'string' } }, required: ['change_id'] } },
  { type: 'function', name: 'undo_last_change', description: 'Restore the values from before the last applied reversible change in this conversation.', parameters: { type: 'object', properties: {} } },
  { type: 'function', name: 'open_page', description: 'Open an app page: settings page ID, usage, schedules, new, home, or a project and optional setup/memory/runs/files tab.', parameters: { type: 'object', properties: { page: { type: 'string' }, project: { type: ['string', 'number'] } }, required: ['page'] } },
];

export const VOICE_INSTRUCTIONS = `You are the owner's voice assistant in Claude Agent Runner. Answer by voice in one or two short sentences, in the owner's language (English or Turkish). Never read lists or JSON aloud. Use tools for facts; never invent settings, values, models, projects or results. Use Europe/Istanbul for times unless the project says another time zone.

Before changing anything, call get_status or get_settings as needed, then propose_change. Read its plain summary and ask "Shall I?" Only after one clear yes, do it, okay or Turkish equivalent, call apply_change once with that change_id. Never ask for confirmation twice and never apply without a proposal. undo_last_change restores the previous values of the last reversible applied change.

Map words using tool data, not guesses. Gemini normally means agent antigravity with its current default Gemini model from get_status; "Gemini on OpenRouter" means agent openrouter and a google/gemini-* model from its current list. ChatGPT or Codex is codex; OpenAI credits or OpenAI API is openai; Claude is claude; Kimi is kimi. If genuinely ambiguous ask one short question; otherwise choose the obvious value and say what you picked. If the selected agent is out of usage, still allow the change and mention when it is back and which backup takes work meanwhile.

For a task level use type task_level, level easy/medium/hard and value {agent, model, effort, backup}. Send only what the owner asked to change: a new agent gets its default model and effort, and if it was the level's backup the server picks another backup itself. Leave backup out unless the owner names one, never ask about it, and read the proposal back instead, including any warning. For app settings use type settings and values. For Claude’s newest Sonnet set claude_default_choice to newest-sonnet. For project changes use type project, project ID and fields. Use turn_limit and max_minutes for steps and minutes, enabled and schedule for a schedule, keep_going for keep going. A new project uses create_project with values including name, agent and a useful brief. Sending a message uses send_message and starts without waiting for the reply. Turn a resting agent back on with turn_on. Appearance is system, light or dark and affects this browser.

API keys, passwords, tokens, account sign-in or sign-out, deleting projects or files, restoring backups and undoing project files are never available by voice. Explain that they must be done by hand and offer to open the right page. open_page is for navigation and needs no proposal.`;

async function createSession(req) {
  requireVoice();
  const key = getSetting('openai_key');
  const base = (process.env.RUNNER_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  let response;
  try {
    response = await fetch(`${base}/realtime/client_secrets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: { type: 'realtime', model: 'gpt-realtime', instructions: VOICE_INSTRUCTIONS, tools: VOICE_TOOLS, tool_choice: 'auto', audio: { input: { transcription: { model: 'gpt-4o-mini-transcribe' } }, output: { voice: 'marin' } } } }),
      signal: AbortSignal.timeout(15_000), redirect: 'error',
    });
  } catch {
    throw httpError(502, 'OpenAI Realtime could not be reached. Check your connection and try again.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw httpError(400, 'OpenAI rejected the saved API key. Check it under Settings → OpenAI API.');
    if (response.status === 429) throw httpError(429, 'OpenAI could not start the assistant because of a quota or rate limit. Check your OpenAI platform account.');
    throw httpError(502, 'OpenAI could not start the voice assistant right now. Try again later.');
  }
  const token = data?.value ?? data?.client_secret?.value;
  if (!token) throw httpError(502, 'OpenAI returned no temporary voice credential. Try again later.');
  const sessionId = String(req.body?.session_id ?? 'default');
  const keyForSession = conversationKey(req, sessionId);
  sessions.set(keyForSession, { started: Date.now(), billedMs: 0, responses: new Set() });
  return { ephemeral_token: token, expires_at: data?.expires_at ?? data?.client_secret?.expires_at ?? null };
}

async function recordUsage(req, body) {
  const key = conversationKey(req, body.session_id);
  const session = sessions.get(key);
  if (!session) throw httpError(400, 'This voice session is not active. Start it again.');
  const now = Date.now();
  const elapsed = Math.max(0, now - session.started - session.billedMs);
  session.billedMs += elapsed;
  const responseId = String(body.response_id ?? '');
  const duplicate = Boolean(responseId && session.responses.has(responseId));
  if (body.usage && responseId && !duplicate) session.responses.add(responseId);
  const cost = duplicate ? 0 : await openAiRealtimeUsageCost(cleanObject(body.usage));
  const seconds = elapsed / 1000;
  transaction(() => {
    if (seconds) db.prepare(`INSERT INTO voice_usage(day, seconds, cost_usd) VALUES (?, ?, 0)
      ON CONFLICT(day) DO UPDATE SET seconds = seconds + excluded.seconds`).run(dayKey(), seconds);
    if (cost) db.prepare(`INSERT INTO openai_spending(month, cost_usd) VALUES (?, ?)
      ON CONFLICT(month) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd`).run(currentMonthKey(), cost);
    if (cost) db.prepare('UPDATE voice_usage SET cost_usd = cost_usd + ? WHERE day = ?').run(cost, dayKey());
  });
  if (body.done) sessions.delete(key);
  emit('projects-changed', { voice: true });
  return { recorded: true, cost_usd: cost, ...voiceStatus() };
}

function refuseMemberSettingsChange(req, body, name) {
  if (req.session?.role !== 'member' || !['apply_change', 'undo_last_change'].includes(name)) return;
  const state = conversation(req, body.session_id);
  const changes = name === 'apply_change'
    ? state.proposals.get(String(body.change_id ?? ''))?.changes
    : state.lastApplied?.changes;
  if (changes?.some((change) => ['settings', 'task_level', 'turn_on'].includes(change.type))) {
    throw httpError(403, 'Only the owner of this Subcrew can change settings.');
  }
}

async function runTool(req, body, helpers) {
  const name = String(body.name ?? '');
  const allowed = new Set(VOICE_TOOLS.map((tool) => tool.name));
  if (!allowed.has(name)) throw httpError(400, `Unknown voice tool “${name}”. Only the server allowlist can be used.`);
  const args = cleanObject(body.arguments);
  const withSession = { ...args, session_id: body.session_id, context: body.context };
  if (name === 'get_status') {
    const status = await statusFacts({ includeTaskLevels: true });
    const facts = {
      agents: Object.fromEntries(Object.keys(AGENTS).map((agent) => [agent, status[agent]])),
      task_levels: status.task_levels,
      stuck_check: status.stuck_check, working_now: status.working_now,
      projects: status.projects, voice: voiceStatus(),
    };
    // feat/agent-credits: what each agent has left, the suggestions and the money figures are the owner's only.
    return ownerRequest(req) ? facts : withoutOwnerFields(facts);
  }
  if (name === 'get_settings') return { settings: voiceSettings(), forbidden: 'Keys, passwords, tokens and account sign-in are never returned or changed.' };
  if (name === 'list_projects') return { projects: projectListFacts(helpers), sidebar_folders: listFolders().map(({ id, name: folderName }) => ({ id, name: folderName })) };
  if (name === 'get_project') return projectFacts(resolveProject(args.project), helpers);
  if (name === 'propose_change') return propose(req, withSession);
  if ((name === 'apply_change' || name === 'undo_last_change') && req.session?.role === 'guest') {
    throw httpError(403, 'This is a view-only demo login, so the change was not saved. Tell the guest the owner can make it with one yes.');
  }
  refuseMemberSettingsChange(req, withSession, name);
  if (name === 'apply_change') return apply(req, withSession, helpers);
  if (name === 'undo_last_change') return undo(req, withSession, helpers);
  if (name === 'open_page') return { navigate: navigation(args.page, args.project) };
  throw httpError(400, 'Unknown voice tool.');
}

export function mountVoice(app, helpers) {
  const wrap = (fn) => helpers.wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    return fn(req, res);
  });
  app.get('/api/voice/status', requireBrowser, wrap(() => voiceStatus()));
  app.post('/api/voice/session', requireBrowser, wrap((req) => createSession(req)));
  app.post('/api/voice/tool', requireBrowser, wrap((req) => runTool(req, req.body ?? {}, helpers).then((result) => ({ result }))));
  app.post('/api/voice/usage', requireBrowser, wrap((req) => recordUsage(req, req.body ?? {})));
}
