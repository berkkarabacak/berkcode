import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectIndicator, projectLists } from '../public/js/sidebar.js';

test('projects follow folder order, with unfiled and orphaned projects sorted by activity in Recents', () => {
  const folders = [{ id: 2 }, { id: 1 }, { id: 3 }];
  const projects = [
    { id: 11, sidebar_folder_id: 1 },
    { id: 12, sidebar_folder_id: 2 },
    { id: 13, sidebar_folder_id: 1 },
    { id: 21, created_at: '2026-03-01' },
    { id: 22, sidebar_folder_id: 9, created_at: '2026-02-01', last_run: { started_at: '2026-03-02' } },
    { id: 23, last_run: { started_at: '2026-02-03', ended_at: '2026-03-03' } },
  ];
  const groupedIds = (options) => [...projectLists(projects, folders, options)].map(([id, list]) => [id, list.map((p) => p.id)]);
  assert.deepEqual(groupedIds(), [[2, [12]], [1, [11, 13]], [3, []], [0, [23, 22, 21]]]);
  assert.deepEqual(groupedIds({ sortRecents: false }).at(-1), [0, [21, 22, 23]]);
});

test('project indicators prioritize work, waiting messages, failed outcomes, and agent readiness', () => {
  const project = { agent: 'codex', active_run_id: 4, queued: [{}], last_run: { status: 'failed' } };
  const signedOut = { installed: true, loggedIn: false };
  assert.equal(projectIndicator(project, signedOut).kind, 'working');
  project.active_run_id = null;
  assert.equal(projectIndicator(project, signedOut).kind, 'queued');
  project.queued = [{ held_reason: 'Stopped' }];
  for (const status of ['failed', 'stopped', 'limit_reached', 'interrupted']) {
    project.last_run = { status };
    assert.equal(projectIndicator(project, signedOut).kind, 'failed');
  }
  project.last_run = { status: 'success' };
  assert.deepEqual(projectIndicator(project, signedOut), { kind: 'unavailable', label: 'Agent is not signed in' });
  assert.deepEqual(projectIndicator(project, { installed: false, message: 'Codex CLI is missing' }),
    { kind: 'unavailable', label: 'Codex CLI is missing' });
  assert.equal(projectIndicator(project), null);
  assert.equal(projectIndicator({ agent: 'claude' }, null, { has_api_key: false }).kind, 'unavailable');
  assert.equal(projectIndicator({ agent: 'openrouter' }, null, {}).kind, 'unavailable');
  assert.equal(projectIndicator({ agent: 'claude' }, null, { has_api_key: true }), null);
});

// feat/agent-stand-in: a hollow amber ring while the project's own agent is out of usage or credit.
test('a project whose agent is out shows the resting ring above a failed session', () => {
  const until = Date.now() + 3 * 3_600_000;
  const out = { codex: { agent: 'codex', available: false, reason: 'usage', until: new Date(until).toISOString(), until_known: true, takes_new_work_instead: 'kimi' } };
  const project = { agent: 'codex', last_run: { status: 'failed' } };
  const resting = projectIndicator(project, null, {}, out);
  assert.equal(resting.kind, 'resting');
  assert.equal(resting.label, 'ChatGPT is out of usage; Kimi takes its new work');
  // Work in progress and messages ready to go still come first; without availability nothing changes.
  assert.equal(projectIndicator({ ...project, active_run_id: 3 }, null, {}, out).kind, 'working');
  assert.equal(projectIndicator({ ...project, queued: [{}] }, null, {}, out).kind, 'queued');
  assert.equal(projectIndicator(project, null, {}).kind, 'failed');
  assert.equal(projectIndicator(project, null, {}, { codex: { agent: 'codex', available: true } }).kind, 'failed');

  // Another agent does the project's work for now.
  const away = { agent: 'kimi', home_agent: 'codex' };
  assert.deepEqual(projectIndicator(away, null, {}, out), { kind: 'resting', label: 'ChatGPT is out of usage; Kimi is doing its new work' });
  assert.equal(projectIndicator(away, null, {}, {}).label, "Kimi is doing ChatGPT's work until ChatGPT takes it back");

  // Messages that wait for the agent to be back (they start by themselves) do not count as ready to go.
  const waiting = { agent: 'codex', queued: [{ held_reason: 'Waiting for ChatGPT: out of usage until today 21:00.' }] };
  const noOne = { codex: { ...out.codex, takes_new_work_instead: null } };
  assert.match(projectIndicator(waiting, null, {}, noOne).label, /^ChatGPT is out of usage; messages wait until /);
  assert.equal(projectIndicator(waiting, null, {}, {}).label, 'Waiting for ChatGPT: out of usage until today 21:00.');
  // A message the owner stopped is not one of them.
  assert.equal(projectIndicator({ agent: 'codex', queued: [{ held_reason: 'Stopped' }] }, null, {}, {}), null);

  assert.match(projectIndicator(project, null, {}, noOne).label, /^ChatGPT is out of usage; new messages wait until /);
  assert.match(projectIndicator(project, null, { auto_stand_in: false }, out).label, /^ChatGPT is out of usage; sessions cannot start until /);
  const credit = { openrouter: { agent: 'openrouter', available: false, reason: 'credit', until: new Date(until).toISOString() } };
  assert.equal(projectIndicator({ agent: 'openrouter' }, null, { openrouter_key_masked: 'sk-…' }, credit).label,
    'OpenRouter is out of credit; new messages wait until it is back');
});

// Follow-up to PR #51: a Kimi project moved to OpenAI API, OpenAI refused coding agents, and its message now waits.
test('a project whose stand-in cannot take work either shows what its message waits for, never that it does the work', () => {
  const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const availability = {
    kimi: { agent: 'kimi', available: false, reason: 'usage', until, until_known: true, takes_new_work_instead: null },
    openai: { agent: 'openai', available: false, reason: 'refused', until, until_known: false, takes_new_work_instead: null },
  };
  const waits = 'Waiting for Kimi: out of usage until today 21:00.';
  const project = { agent: 'openai', home_agent: 'kimi', queued: [{ held_reason: waits }] };
  assert.deepEqual(projectIndicator(project, null, {}, availability), { kind: 'resting', label: waits });
  // Nothing waits: what happens to new messages, as for a project on its own agent.
  assert.match(projectIndicator({ ...project, queued: [] }, null, {}, availability).label, /^Kimi is out of usage; new messages wait until /);
  // While the agent it is on takes work, as before.
  assert.equal(projectIndicator({ agent: 'openai', home_agent: 'kimi' }, null, {}, { ...availability, openai: { agent: 'openai', available: true } }).label,
    'Kimi is out of usage; OpenAI API is doing its new work');
});

// feat/idle-projects: the grey ring of a project that has nothing to do while work is left.
test('an idle project with work left shows the idle ring, below every other state', async () => {
  const { idleDuration } = await import('../public/js/idle.js');
  const now = Date.parse('2026-12-07T12:00:00Z');
  const idle = { agent: 'kimi', idle: true, idle_since: '2026-12-07T10:00:00Z', open_plan_steps: 3, held_messages: 0, waiting_messages: 0 };
  assert.deepEqual(projectIndicator(idle, null, {}, {}, now), { kind: 'idle', label: 'Idle for 2 h; plan has 3 steps left' });
  // Held messages and messages that wait for the agent are work left too.
  assert.equal(projectIndicator({ ...idle, open_plan_steps: 0, held_messages: 1 }, null, {}, {}, now).label, 'Idle for 2 h; 1 message is held');
  assert.equal(projectIndicator({ ...idle, open_plan_steps: 1, held_messages: 2 }, null, {}, {}, now).label,
    'Idle for 2 h; plan has 1 step left; 2 messages are held');
  // Nothing left to do, or not idle: no ring.
  assert.equal(projectIndicator({ ...idle, open_plan_steps: 0 }, null, {}, {}, now), null);
  assert.equal(projectIndicator({ ...idle, idle: false }, null, {}, {}, now), null);
  // Every other state comes first.
  assert.equal(projectIndicator({ ...idle, active_run_id: 7 }, null, {}, {}, now).kind, 'working');
  assert.equal(projectIndicator({ ...idle, last_run: { status: 'failed' } }, null, {}, {}, now).kind, 'failed');
  assert.equal(projectIndicator(idle, { installed: true, loggedIn: false }, {}, {}, now).kind, 'unavailable');
  // Without a time it just says idle; the durations.
  assert.equal(projectIndicator({ ...idle, idle_since: null }, null, {}, {}, now).label, 'Idle; plan has 3 steps left');
  assert.deepEqual([5 * 60_000, 2 * 3_600_000, 3 * 86_400_000].map(idleDuration), ['5 min', '2 h', '3 days']);
});
