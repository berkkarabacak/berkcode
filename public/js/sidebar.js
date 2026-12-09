import { AGENTS } from './agents.js';
// feat/agent-stand-in: the resting ring while the project's own agent is out of usage or credit.
import { backWhen, onStandIn, outWords, ownAgent, waitsForAgent } from './availability.js';
// feat/idle-projects: the grey ring of a project that is idle while work is left.
import { idleIndicator } from './idle.js';

/** Buckets in the owner's folder order, with projects outside a folder under Recents. */
export function projectLists(projects, folders, { sortRecents = true } = {}) {
  const lists = new Map([...folders.map(({ id }) => [id, []]), [0, []]]);
  for (const project of projects) {
    const list = lists.get(project.sidebar_folder_id) ?? lists.get(0);
    list.push(project);
  }
  if (sortRecents) lists.get(0).sort((a, b) => activityOf(b).localeCompare(activityOf(a)));
  return lists;
}

function activityOf(project) {
  return project.last_run?.ended_at ?? project.last_run?.started_at ?? project.created_at ?? '';
}

const failedSessions = {
  failed: 'Last session failed',
  stopped: 'Last session stopped',
  limit_reached: 'Last session reached a limit',
  interrupted: 'Last session was interrupted',
};

const agentName = (agent) => AGENTS.find(({ id }) => id === agent)?.label ?? agent;

/**
 * feat/agent-stand-in: the project's own agent is out of usage or credit. Another agent does its new work, or its
 * messages wait until the agent is back. `availability`: /api/state agents_availability by agent.
 */
function restingIndicator(project, availability, settings) {
  const own = ownAgent(project);
  const fact = availability?.[own];
  const out = Boolean(fact && !fact.available);
  const name = agentName(own);
  const waiting = project.queued?.find(waitsForAgent);
  if (onStandIn(project)) {
    const on = availability?.[project.agent];
    if (!on || on.available) {
      return {
        kind: 'resting',
        label: out ? `${name} ${outWords(fact.reason)}; ${agentName(project.agent)} is doing its new work`
          : `${agentName(project.agent)} is doing ${name}'s work until ${name} takes it back`,
      };
    }
    // The agent it is on cannot take work either (for example OpenAI API refused): it does nothing. A message that
    // waits says for which agent and until when; otherwise the lines below say what new messages do.
    if (waiting) return { kind: 'resting', label: waiting.held_reason };
  }
  if (waiting) return { kind: 'resting', label: out ? `${name} ${outWords(fact.reason)}; messages wait ${backWhen(fact)}` : waiting.held_reason };
  if (!out) return null;
  if (settings?.auto_stand_in === false) return { kind: 'resting', label: `${name} ${outWords(fact.reason)}; sessions cannot start ${backWhen(fact)}` };
  if (fact.takes_new_work_instead) return { kind: 'resting', label: `${name} ${outWords(fact.reason)}; ${agentName(fact.takes_new_work_instead)} takes its new work` };
  return { kind: 'resting', label: `${name} ${outWords(fact.reason)}; new messages wait ${backWhen(fact)}` };
}

/**
 * One state per project. Held messages need the owner's action before they can run. `availability` (by agent): which
 * agents are out of usage or credit (feat/agent-stand-in); that ranks above a failed last session. The order: working,
 * queued, resting, failed, unavailable, idle (feat/idle-projects: idle with work left; `now` for its time).
 */
export function projectIndicator(project, agent, settings, availability, now = Date.now()) {
  if (project.active_run_id) return { kind: 'working', label: 'Working now' };
  if (project.queued?.some((message) => !message.held_reason)) return { kind: 'queued', label: 'Messages waiting in the queue' };
  const resting = restingIndicator(project, availability, settings);
  if (resting) return resting;
  const outcome = project.last_run?.status;
  if (Object.hasOwn(failedSessions, outcome)) return { kind: 'failed', label: failedSessions[outcome] };
  if (project.agent === 'claude' && settings?.has_api_key === false) return { kind: 'unavailable', label: 'Claude API key is missing' };
  if (project.agent === 'openrouter' && settings && !settings.openrouter_key_masked) return { kind: 'unavailable', label: 'OpenRouter API key is missing' };
  if (project.agent === 'openai' && settings && !settings.openai_key_masked) return { kind: 'unavailable', label: 'OpenAI API key is missing' };
  if (agent?.installed === false) return { kind: 'unavailable', label: agent.message || 'Agent is not installed' };
  if (agent?.loggedIn === false) return { kind: 'unavailable', label: agent.message || 'Agent is not signed in' };
  return idleIndicator(project, now);
}
