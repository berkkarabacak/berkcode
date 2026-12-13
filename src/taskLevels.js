import { getSetting } from './settings.js';
import { monthlyCapReached } from './projects.js';
import { subscriptionStatus } from './accounts.js';
import { listModels, claudeDefaultModel } from './anthropicApi.js';
import { listOpenRouterModels } from './openrouterApi.js';
import { openAiStatus } from './agents/codexInfo.js';
import { agentProblem, AGENT_PROBLEMS, EFFORTS } from '../public/js/agents.js';
import {
  LEVELS, LEVEL_LABELS, MEANINGS, parseTaskLevels, taskAgent, taskBackupNote,
  taskDefaultModel, taskDefaultEffort, validTaskBackup, validTaskEffort, validTaskModel,
} from '../public/js/taskLevels.js';
// feat/agent-stand-in: agents out of usage or credit, and who would take a new project's work now.
import { agentAvailability, plannedAgent } from './availability.js';

export { LEVELS, MEANINGS };

/** Problems that pass by themselves: another agent may do the work meanwhile (src/availability.js). */
const OUT_FOR_NOW = new Set(['usage', 'cap', 'credit', 'refused']);
const drop = (obj) => Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

/** Why `agent` cannot take a new project's work now (agentProblem, or a credit hold), or null. */
export function levelProblem(agent, status, now = Date.now()) {
  const problem = agentProblem(agent, status);
  if (problem) return problem;
  const state = agentAvailability(agent, now);
  return state.available ? null : state.reason;
}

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
  if (agent === 'openai') {
    const status = await openAiStatus().catch(() => null);
    return status?.loggedIn && status.models?.length ? status.models.map((model) => model.id) : null;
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
  const key = agent === 'claude' ? 'api_key' : agent === 'openai' ? 'openai_key' : 'openrouter_key';
  return {
    ready: Boolean(getSetting(key)),
    paused_by_cap: monthlyCapReached(agent),
    ...(agent === 'claude' && { default_model: claudeDefaultModel() }),
  };
}

export async function loadAgent(agent) {
  if (agent === 'openai') {
    const status = await openAiStatus().catch(() => null);
    return { ...status, ...paidAgentStatus(agent), ready: Boolean(status?.installed && status.loggedIn && getSetting('openai_key')) };
  }
  return taskAgent(agent).subscription
    ? subscriptionStatus(agent).catch(() => null)
    : paidAgentStatus(agent);
}

function problemWithSettings(agent, problem) {
  const { label } = taskAgent(agent);
  return `${label} ${AGENT_PROBLEMS[problem]} (Settings → ${label})`;
}

/**
 * Choose an available agent and keep its status for reporting the defaults. An agent that is out of usage, at its
 * monthly cap or out of credit counts as not ready. feat/agent-stand-in: when neither the level's agent nor its backup
 * is ready, but the level's agent is only out for now, the project still gets it as its own agent (`out: true`):
 * another agent does its work meanwhile, or its messages wait (create_project says which).
 */
export async function resolveLevel(level) {
  if (!LEVELS.includes(level)) throw badRequest('Choose hard, medium or easy.');
  const { agent, model, effort, backup } = getTaskLevels()[level];
  const status = await loadAgent(agent);
  const problem = levelProblem(agent, status);
  if (!problem) return { agent, model, effort, status };
  const { label } = taskAgent(agent);
  const primary = `${LEVEL_LABELS[level]} work goes to ${label}, which ${AGENT_PROBLEMS[problem]} (Settings → ${label}).`;
  let backupProblem = null;
  if (backup) {
    const backupStatus = await loadAgent(backup);
    backupProblem = levelProblem(backup, backupStatus);
    if (!backupProblem) return { agent: backup, model: '', effort: '', status: backupStatus, note: taskBackupNote(agent, backup, problem) };
  }
  if (OUT_FOR_NOW.has(problem) && getSetting('auto_stand_in')) return { agent, model, effort, status, out: true };
  if (!backup) throw badRequest(`${primary} Choose a backup in Settings → Task levels.`);
  throw badRequest(`${primary} Its backup ${problemWithSettings(backup, backupProblem)}.`);
}

/**
 * Who does the work of a project made at this level now: the level's agent, its backup, or (while the level's agent
 * is only out for now) the agent that takes its work meanwhile, or the level's agent itself when its messages wait.
 * Undefined when create_project would refuse.
 */
function effectiveAgent(level, entry, problem, backupProblem, now) {
  if (!problem) return entry.agent;
  if (entry.backup && !backupProblem) return entry.backup;
  if (!OUT_FOR_NOW.has(problem) || !getSetting('auto_stand_in')) return undefined;
  const project = { agent: entry.agent, model: entry.model || null, effort: entry.effort || null, task_level: level, home_agent: null, timezone: null };
  return plannedAgent(project, now).agent;
}

export function taskLevelFacts(levels, info, now = Date.now()) {
  return Object.fromEntries(LEVELS.map((level) => {
    const { agent, model, effort, backup } = levels[level];
    const status = info[agent];
    const problem = levelProblem(agent, status, now);
    const backupProblem = backup ? levelProblem(backup, info[backup], now) : null;
    const main = agentAvailability(agent, now);
    return [level, {
      agent, model: model || taskDefaultModel(status), effort: effort || taskDefaultEffort(agent, status, model),
      backup, ready: !problem, ...(problem && { problem: `${problemWithSettings(agent, problem)}.` }),
      // feat/agent-stand-in: who a new project at this level gets now, and when the level's agent is back.
      ...drop({
        effective_agent: effectiveAgent(level, levels[level], problem, backupProblem, now),
        main_available_again_at: main.available || main.until == null ? undefined : new Date(main.until).toISOString(),
        backup_ready: backup ? !backupProblem : undefined,
      }),
      meaning: MEANINGS[level],
    }];
  }));
}
