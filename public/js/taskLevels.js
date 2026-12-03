import { AGENTS, EFFORTS, agentProblem, AGENT_PROBLEMS } from './agents.js';

export const LEVELS = ['hard', 'medium', 'easy'];
export const LEVEL_LABELS = { hard: 'Hard', medium: 'Medium', easy: 'Easy' };
export const MEANINGS = {
  hard: 'New features, changes across many files, tricky bugs and design work.',
  medium: 'Ordinary features and fixes in a few files.',
  easy: 'Small fixes, text changes, tests and simple checks.',
};
export const DEFAULT_TASK_LEVELS = {
  hard: { agent: 'codex', model: '', effort: 'high', backup: 'kimi' },
  medium: { agent: 'codex', model: '', effort: 'medium', backup: 'kimi' },
  easy: { agent: 'kimi', model: '', effort: '', backup: 'codex' },
};

export const taskAgent = (id) => AGENTS.find((agent) => agent.id === id);
export const validTaskModel = (model) => typeof model === 'string' && model.length <= 200;
export const MAX_EFFORT_ID_LENGTH = 200;
export const validEffortId = (id) => typeof id === 'string' && id.length <= MAX_EFFORT_ID_LENGTH &&
  Boolean(id.trim()) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(id);
// Keep saved Antigravity choices when the CLI is unavailable or the current account has a different list.
export const validTaskEffort = (agent, effort) => effort === '' ||
  (agent === 'antigravity' ? validEffortId(effort) : Boolean(EFFORTS[agent]?.options.includes(effort)));
export const validTaskBackup = (agent, backup) => backup === '' || (backup !== agent && Boolean(taskAgent(backup)));

export function parseTaskLevels(stored) {
  let parsed;
  try { parsed = JSON.parse(stored); } catch { /* use the defaults */ }
  return Object.fromEntries(LEVELS.map((level) => {
    const defaults = DEFAULT_TASK_LEVELS[level];
    const entry = parsed?.[level];
    const agent = taskAgent(entry?.agent)?.id ?? defaults.agent;
    const compatible = entry?.agent == null || entry.agent === agent;
    const model = compatible && validTaskModel(entry?.model) ? entry.model.trim() : defaults.model;
    const defaultEffort = validTaskEffort(agent, defaults.effort) ? defaults.effort : '';
    const effort = compatible && validTaskEffort(agent, entry?.effort) ? entry.effort : defaultEffort;
    const defaultBackup = defaults.backup === agent ? '' : defaults.backup;
    const backup = validTaskBackup(agent, entry?.backup) ? entry.backup : defaultBackup;
    return [level, { agent, model, effort, backup }];
  }));
}

export function taskDefaultModel(agent, status) {
  return status?.default_model || status?.preferredModel || (agent === 'gemini' ? 'auto' : null);
}

export function taskDefaultEffort(agent, status, model) {
  if (agent === 'antigravity') return status?.defaultEffort ?? null;
  const effort = EFFORTS[agent]?.default ?? null;
  if (agent !== 'codex') return effort;
  const choice = status?.models?.find((item) => item.id === (model || taskDefaultModel(agent, status)));
  return choice?.efforts?.length && !choice.efforts.includes(effort) ? choice.defaultEffort ?? null : effort;
}

export function taskBackupNote(agent, backup, problem) {
  return `${taskAgent(agent).label} ${AGENT_PROBLEMS[problem]}, so its backup ${taskAgent(backup).label} is selected.`;
}

export function pickTaskLevel(entry, info) {
  const { agent, model, effort, backup } = entry;
  const problem = agentProblem(agent, info?.[agent]);
  if (problem && backup && !agentProblem(backup, info?.[backup])) {
    return { agent: backup, model: '', effort: '', note: taskBackupNote(agent, backup, problem) };
  }
  return { agent, model, effort };
}
