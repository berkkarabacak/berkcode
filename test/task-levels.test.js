import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-task-levels-'));
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1';
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
const { db } = await import('../src/db.js');
const { getSetting, setSetting, publicSettings } = await import('../src/settings.js');
const { getTaskLevels, validateTaskLevels, paidAgentStatus } = await import('../src/taskLevels.js');
const { createProject } = await import('../src/projects.js');
after(() => {
  db.close();
  removeFolder(tmp);
});

const defaults = {
  hard: { agent: 'codex', model: '', effort: 'high', backup: 'kimi' },
  medium: { agent: 'codex', model: '', effort: 'medium', backup: 'kimi' },
  easy: { agent: 'kimi', model: '', effort: '', backup: 'codex' },
};

test('Newest Sonnet follows release dates, then version numbers, and never another line', async () => {
  const { newestSonnet } = await import('../src/anthropicApi.js');
  const models = [
    { id: 'claude-opus-9', created_at: '2026-07-01' },
    { id: 'claude-sonnet-5-9', created_at: '2026-06-01' },
    { id: 'claude-sonnet-5-10', created_at: '2026-05-01' },
  ];
  assert.equal(newestSonnet(models), 'claude-sonnet-5-9');
  assert.equal(newestSonnet(models.map(({ id }) => ({ id }))), 'claude-sonnet-5-10');
  assert.equal(newestSonnet([models[0]]), 'claude-sonnet-5-5');
});

test('Claude migrates the former default once and keeps later explicit selections', async () => {
  const { migrateSonnetDefault, saveClaudeChoice } = await import('../src/settings.js');
  const unset = () => db.prepare("DELETE FROM settings WHERE key = 'claude_default_choice'").run();
  for (const [old, choice] of [['claude-sonnet-5-5', 'newest-sonnet'], ['claude-haiku-5-5', 'claude-haiku-5-5'], ['newest-sonnet', 'newest-sonnet']]) {
    unset();
    setSetting('default_model', old);
    migrateSonnetDefault();
    assert.equal(getSetting('claude_default_choice'), choice);
    assert.equal(getSetting('default_model'), choice === 'newest-sonnet' ? 'claude-sonnet-5-5' : choice);
  }
  saveClaudeChoice('claude-sonnet-5-5');
  migrateSonnetDefault();
  assert.equal(getSetting('claude_default_choice'), 'claude-sonnet-5-5');
  saveClaudeChoice('newest-sonnet', 'claude-sonnet-5-5');
});

test('Claude reconciles stale defaults and choices made during a rollback', async () => {
  const { migrateSonnetDefault, saveClaudeChoice } = await import('../src/settings.js');
  const expectChoice = (choice, model = choice) => {
    migrateSonnetDefault();
    assert.equal(getSetting('claude_default_choice'), choice);
    assert.equal(getSetting('default_model'), model);
    assert.equal(getSetting('claude_last_written_model'), model);
  };
  db.prepare("DELETE FROM settings WHERE key = 'claude_last_written_model'").run();
  setSetting('claude_default_choice', 'claude-haiku-5-5');
  setSetting('default_model', 'claude-sonnet-5-5');
  expectChoice('claude-haiku-5-5');
  setSetting('claude_default_choice', 'claude-opus-5-5');
  expectChoice('claude-opus-5-5');
  setSetting('default_model', 'claude-haiku-5-5');
  expectChoice('claude-haiku-5-5');
  saveClaudeChoice('newest-sonnet', 'claude-sonnet-5-6');
  expectChoice('newest-sonnet', 'claude-sonnet-5-6');
  setSetting('default_model', 'claude-sonnet-5-5');
  expectChoice('claude-sonnet-5-5');
  saveClaudeChoice('newest-sonnet', 'claude-sonnet-5-5');
});

test('the Anthropic catalog resolves the same Sonnet for task levels and sessions', async (t) => {
  const { listModels } = await import('../src/anthropicApi.js');
  const { effectiveLimits } = await import('../src/projects.js');
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: [
      { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-03-01' },
      { id: 'claude-sonnet-5-6', display_name: 'Claude Sonnet 5.6', created_at: '2026-04-01' },
      { id: 'claude-fable-8', created_at: '2026-05-01' },
    ], has_more: false,
  }));
  setSetting('api_key', 'fixture');
  try {
    assert.equal((await listModels()).source, 'api');
    assert.equal(paidAgentStatus('claude').default_model, 'claude-sonnet-5-6');
    assert.equal(effectiveLimits({ agent: 'claude' }).model, 'claude-sonnet-5-6');
    assert.equal(effectiveLimits({ agent: 'claude', model: 'claude-sonnet-5-5' }).model, 'claude-sonnet-5-5');
    assert.equal(getSetting('default_model'), 'claude-sonnet-5-6');
    assert.equal(getSetting('claude_default_choice'), 'newest-sonnet');
    assert.equal(getSetting('claude_last_written_model'), 'claude-sonnet-5-6');
    globalThis.fetch.mock.mockImplementation(async () => Response.json({}, { status: 403 }));
    const failed = await listModels({ refresh: true });
    assert.equal(failed.source, 'cache');
    assert.equal(failed.models[1].id, 'claude-sonnet-5-6');
    assert.equal(getSetting('default_model'), 'claude-sonnet-5-6');
  } finally {
    setSetting('api_key', '');
  }
  assert.equal(paidAgentStatus('claude').default_model, 'claude-sonnet-5-6');
});

test('Task levels defaults are public and a broken setting falls back to them', () => {
  assert.deepEqual(getTaskLevels(), defaults);
  assert.equal(getSetting('task_levels'), JSON.stringify(defaults));
  assert.equal(publicSettings().task_levels, JSON.stringify(defaults));
  setSetting('task_levels', '{"hard":');
  assert.deepEqual(getTaskLevels(), defaults);
});

test('Task levels repairs invalid fields and preserves valid choices from storage', () => {
  setSetting('task_levels', JSON.stringify({
    hard: { agent: 'codex', effort: 'high', backup: 'gemini' },
    medium: { agent: 'kimi', model: '  kimi-code/k3.1-pro  ', effort: 'medium', backup: 'kimi' },
    easy: { agent: 'gemini', model: 'auto', effort: '', backup: '' },
  }));
  const repaired = {
    hard: defaults.hard,
    medium: { agent: 'kimi', model: 'kimi-code/k3.1-pro', effort: '', backup: '' },
    easy: { ...defaults.easy, backup: '' },
  };
  assert.deepEqual(getTaskLevels(), repaired);
  assert.deepEqual(JSON.parse(publicSettings().task_levels), repaired);
});

test('Task levels validates agent, effort, model length and backup', async () => {
  assert.deepEqual(await validateTaskLevels(JSON.stringify(defaults)), defaults);
  for (const [changes, message] of [
    [{ agent: 'unknown' }, /Choose an agent for hard work/],
    [{ agent: 'gemini' }, /Choose an agent for hard work/],
    [{ agent: 'kimi', effort: 'medium', backup: 'codex' }, /Kimi does not offer that thinking effort/],
    [{ model: 'x'.repeat(201) }, /at most 200 characters/],
    [{ backup: 'codex' }, /Choose a different agent or None/],
    [{ backup: 'gemini' }, /Choose a different agent or None/],
  ]) {
    await assert.rejects(validateTaskLevels({ ...defaults, hard: { ...defaults.hard, ...changes } }), { status: 400, message });
  }
});

test('Task levels sees Claude spending at the cap as soon as the cap is lowered', () => {
  const project = createProject({ agent: 'claude', name: 'Paid project', folder: tmp, task_prompt: 'Build it.' });
  db.prepare("INSERT INTO runs (project_id, trigger, started_at, status, agent, cost_usd) VALUES (?, 'manual', ?, 'success', 'claude', 10)")
    .run(project.id, new Date().toISOString());
  assert.equal(paidAgentStatus('claude').paused_by_cap, false);
  setSetting('monthly_cap_usd', 10);
  assert.equal(getSetting('budget_paused_month'), '');
  assert.equal(paidAgentStatus('claude').paused_by_cap, true);
});
