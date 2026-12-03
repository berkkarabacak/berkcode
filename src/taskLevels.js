import { getSetting } from './settings.js';
import { monthlyCapReached } from './projects.js';
import { subscriptionStatus } from './accounts.js';
import { listModels } from './anthropicApi.js';
import { listOpenRouterModels } from './openrouterApi.js';
import { agentProblem, AGENT_PROBLEMS, EFFORTS } from '../public/js/agents.js';
import {
  LEVELS, LEVEL_LABELS, MEANINGS, parseTaskLevels, taskAgent, taskBackupNote,
  taskDefaultModel, taskDefaultEffort, validTaskBackup, validTaskEffort, validTaskModel,
} from '../public/js/taskLevels.js';

export { LEVELS, MEANINGS };

export const getTaskLevels = () => parseTaskLevels(getSetting('task_levels'));
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

export async function acceptsAntigravityEffort(effort) {
  if (!validTaskEffort('antigravity', effort)) return false;
  if (effort === '' || EFFORTS.antigravity.options.includes(effort)) return true;
  const status = await subscriptionStatus('antigravity').catch(() => null);
  return Boolean(status?.thinkingLevels?.some(({ id }) => id === effort));
}

/** Match the model checks used by create_project when the provider's list is known. */
export async function knownModels(agent) {
  if (agent === 'claude') {
    const result = await listModels().catch(() => null);
    return result?.source === 'api' ? result.models.map((model) => model.id) : null;
  }
  if (agent === 'openrouter') {
    const catalog = await listOpenRouterModels().catch(() => null);
    return catalog ? catalog.models.map((model) => model.id) : null;
  }
  const status = await subscriptionStatus(agent).catch(() => null);
  return status?.loggedIn && status.models?.length ? status.models.map((model) => model.id) : null;
}

export async function validateTaskLevels(input) {
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { throw badRequest('Enter valid task levels.'); }
  }
  const levels = {};
  const saved = getTaskLevels();
  for (const level of LEVELS) {
    const { agent, model = '', effort = '', backup = '' } = input?.[level] ?? {};
    const label = LEVEL_LABELS[level];
    if (!taskAgent(agent)) throw badRequest(`Choose an agent for ${label.toLowerCase()} work.`);
    if (!validTaskModel(model)) throw badRequest(`The model for ${label.toLowerCase()} work can be at most 200 characters.`);
    const alreadySaved = saved[level].agent === agent && saved[level].effort === effort;
    if (!validTaskEffort(agent, effort) || (agent === 'antigravity' && !alreadySaved && !(await acceptsAntigravityEffort(effort)))) {
      throw badRequest(`${taskAgent(agent).label} does not offer that thinking effort.`);
    }
    if (!validTaskBackup(agent, backup)) throw badRequest(`Choose a different agent or None for the ${level} backup.`);
    levels[level] = { agent, model: model.trim(), effort, backup };
  }
  const agentsWithModels = new Set(Object.values(levels).filter(({ model }) => model).map(({ agent }) => agent));
  const models = new Map(await Promise.all([...agentsWithModels].map(async (agent) => [agent, await knownModels(agent)])));
  for (const { agent, model } of Object.values(levels)) {
    const known = models.get(agent);
    if (model && known && !known.includes(model)) throw badRequest(`${taskAgent(agent).label} does not offer the model "${model}".`);
  }
  return levels;
}

export function paidAgentStatus(agent) {
  return {
    ready: Boolean(getSetting(agent === 'claude' ? 'api_key' : 'openrouter_key')),
    paused_by_cap: monthlyCapReached(agent),
    ...(agent === 'claude' && { default_model: getSetting('default_model') }),
  };
}

async function loadAgent(agent) {
  return taskAgent(agent).subscription
    ? subscriptionStatus(agent).catch(() => null)
    : paidAgentStatus(agent);
}

function problemWithSettings(agent, problem) {
  const { label } = taskAgent(agent);
  return `${label} ${AGENT_PROBLEMS[problem]} (Settings → ${label})`;
}

/** Choose an available agent and keep its status for reporting the defaults. */
export async function resolveLevel(level) {
  if (!LEVELS.includes(level)) throw badRequest('Choose hard, medium or easy.');
  const { agent, model, effort, backup } = getTaskLevels()[level];
  const status = await loadAgent(agent);
  const problem = agentProblem(agent, status);
  if (!problem) return { agent, model, effort, status };
  const { label } = taskAgent(agent);
  const primary = `${LEVEL_LABELS[level]} work goes to ${label}, which ${AGENT_PROBLEMS[problem]} (Settings → ${label}).`;
  if (!backup) throw badRequest(`${primary} Choose a backup in Settings → Task levels.`);
  const backupStatus = await loadAgent(backup);
  const backupProblem = agentProblem(backup, backupStatus);
  if (backupProblem) throw badRequest(`${primary} Its backup ${problemWithSettings(backup, backupProblem)}.`);
  return { agent: backup, model: '', effort: '', status: backupStatus, note: taskBackupNote(agent, backup, problem) };
}

export function taskLevelFacts(levels, info) {
  return Object.fromEntries(LEVELS.map((level) => {
    const { agent, model, effort, backup } = levels[level];
    const status = info[agent];
    const problem = agentProblem(agent, status);
    return [level, {
      agent, model: model || taskDefaultModel(agent, status), effort: effort || taskDefaultEffort(agent, status, model),
      backup, ready: !problem, ...(problem && { problem: `${problemWithSettings(agent, problem)}.` }), meaning: MEANINGS[level],
    }];
  }));
}
