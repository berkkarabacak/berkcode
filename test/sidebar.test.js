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
