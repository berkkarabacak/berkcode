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

/** One state per project. Held messages need the owner's action before they can run. */
export function projectIndicator(project, agent, settings) {
  if (project.active_run_id) return { kind: 'working', label: 'Working now' };
  if (project.queued?.some((message) => !message.held_reason)) return { kind: 'queued', label: 'Messages waiting in the queue' };
  const outcome = project.last_run?.status;
  if (Object.hasOwn(failedSessions, outcome)) return { kind: 'failed', label: failedSessions[outcome] };
  if (project.agent === 'claude' && settings?.has_api_key === false) return { kind: 'unavailable', label: 'Claude API key is missing' };
  if (project.agent === 'openrouter' && settings && !settings.openrouter_key_masked) return { kind: 'unavailable', label: 'OpenRouter API key is missing' };
  if (agent?.installed === false) return { kind: 'unavailable', label: agent.message || 'Agent is not installed' };
  if (agent?.loggedIn === false) return { kind: 'unavailable', label: agent.message || 'Agent is not signed in' };
  return null;
}
