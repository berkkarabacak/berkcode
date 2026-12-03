import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-task-levels-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
const { db } = await import('../src/db.js');
const { getSetting, setSetting, publicSettings } = await import('../src/settings.js');
const { getTaskLevels, validateTaskLevels, paidAgentStatus } = await import('../src/taskLevels.js');
const { createProject } = await import('../src/projects.js');
after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const defaults = {
  hard: { agent: 'codex', model: '', effort: 'high', backup: 'kimi' },
  medium: { agent: 'codex', model: '', effort: 'medium', backup: 'kimi' },
  easy: { agent: 'kimi', model: '', effort: '', backup: 'codex' },
};

test('Task levels defaults are public and a broken setting falls back to them', () => {
  assert.deepEqual(getTaskLevels(), defaults);
  assert.equal(getSetting('task_levels'), JSON.stringify(defaults));
  assert.equal(publicSettings().task_levels, JSON.stringify(defaults));
  setSetting('task_levels', '{"hard":');
  assert.deepEqual(getTaskLevels(), defaults);
});

test('Task levels repairs invalid fields and preserves valid choices from storage', () => {
  setSetting('task_levels', JSON.stringify({
    hard: { agent: 'unknown', model: 'some-model', effort: 'max', backup: 'unknown' },
    medium: { agent: 'kimi', model: '  kimi-code/k3.1-pro  ', effort: 'medium', backup: 'kimi' },
    easy: { agent: 'gemini', effort: '', backup: '' },
  }));
  assert.deepEqual(getTaskLevels(), {
    hard: defaults.hard,
    medium: { agent: 'kimi', model: 'kimi-code/k3.1-pro', effort: '', backup: '' },
    easy: { agent: 'gemini', model: '', effort: '', backup: '' },
  });
});

test('Task levels validates agent, effort, model length and backup', async () => {
  assert.deepEqual(await validateTaskLevels(JSON.stringify(defaults)), defaults);
  for (const [changes, message] of [
    [{ agent: 'unknown' }, /Choose an agent for hard work/],
    [{ agent: 'gemini', effort: 'high' }, /Gemini does not offer that thinking effort/],
    [{ agent: 'kimi', effort: 'medium', backup: 'codex' }, /Kimi does not offer that thinking effort/],
    [{ model: 'x'.repeat(201) }, /at most 200 characters/],
    [{ backup: 'codex' }, /Choose a different agent or None/],
    [{ backup: 'unknown' }, /Choose a different agent or None/],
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
