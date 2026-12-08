import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { codexUsageLimit, kimiUsageLimit } from '../src/agents/usageLimit.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-accounts-'));
const data = path.join(tmp, 'data');
process.env.RUNNER_DATA_DIR = data;
process.env.RUNNER_CODEX_HOME = path.join(tmp, 'main-codex');
process.env.KIMI_CODE_HOME = path.join(tmp, 'main-kimi');
process.env.HOME = path.join(tmp, 'home');
process.env.FAKE_CODEX_STATE = tmp;
process.env.FAKE_KIMI_STATE = tmp;
process.env.RUNNER_CODEX_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))]);
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-kimi.mjs', import.meta.url))]);
process.env.RUNNER_KIMI_QUIET_MS = '50';
// feat/agent-stand-in: these tests are about account switching, so no other agent takes the work.
process.env.RUNNER_AUTO_STAND_IN = 'off';

const { accountDetails, accountsFor, addAccount, extraAccountHome, isResting, orderAccounts } = await import('../src/accounts.js');
const { db } = await import('../src/db.js');
const { bus } = await import('../src/events.js');
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, getProject } = await import('../src/projects.js');
const { activeRunId, sendMessage, stopRun } = await import('../src/runner.js');
const { getSetting, setSetting } = await import('../src/settings.js');
const { usageReport } = await import('../src/usage.js');

const app = express();
app.use(express.json());
mountMemoryMcp(app);
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
setServerPort(server.address().port);

beforeEach(() => {
  db.exec('DELETE FROM agent_accounts WHERE is_main = 0');
  db.exec('UPDATE agent_accounts SET position = 0, rest_until = NULL, reset_known = 0');
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function project(agent, name) {
  const folder = path.join(tmp, `${agent}-${name}`);
  fs.mkdirSync(folder);
  return createProject({ agent, name, folder, timezone: 'UTC', schedule: { type: 'interval', minutes: 30 } });
}

function prompts(agent) {
  const file = path.join(tmp, agent === 'codex' ? 'codex-starts.jsonl' : 'prompts.jsonl');
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      .filter((row) => agent === 'kimi' || row.command === 'exec')
    : [];
}

async function finished(p, start) {
  for (let i = 0; i < 250 && activeRunId(p.id); i++) await sleep(40);
  assert.equal(activeRunId(p.id), null, 'run did not finish in time');
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(start.runId);
}

const send = (p, message) => finished(p, sendMessage(p.id, message));
const runLogs = (run) => db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(run.id);
const homeOf = (agent, start) => agent === 'codex' ? start.codexHome : start.kimiHome;
const promptOf = (agent, start) => agent === 'codex' ? start.prompt : start.text;

test('switching defaults off, Main keeps the original environment, and native sessions still resume', async () => {
  assert.equal(getSetting('switch_accounts_on_limit'), false);
  for (const agent of ['codex', 'kimi']) {
    assert.deepEqual(accountsFor(agent).map((a) => a.label), ['Main']);
    const p = project(agent, 'original-folders');
    const first = await send(p, '[fake:answer] First question.');
    db.prepare('UPDATE projects SET session_account_id = NULL WHERE id = ?').run(p.id);
    const next = await send(p, '[fake:answer] Another question.');
    assert.equal(first.status, 'success', first.error);
    assert.equal(next.status, 'success', next.error);
    assert.equal(next.session_id, first.session_id);
    assert.equal(next.session_mode, 'resumed');
    assert.equal(next.account_label, 'Main');
    const start = prompts(agent).at(-1);
    assert.equal(homeOf(agent, start), agent === 'codex' ? process.env.RUNNER_CODEX_HOME : process.env.KIMI_CODE_HOME);
    if (agent === 'kimi') assert.deepEqual([start.home, start.noUpdate, start.noCron, start.steps], [process.env.HOME, '1', '1', '0']);
    assert.doesNotMatch(promptOf(agent, start), /Continuing with a new agent session/);
  }
});

test('Codex parses structured and display reset times, and Kimi requires explicit quota evidence', () => {
  const now = new Date(2026, 11, 1, 8).getTime();
  const at15 = new Date(2026, 11, 1, 15, 5).getTime();
  assert.deepEqual(codexUsageLimit({ error: { type: 'usage_limit_reached', resets_at: at15 / 1000 } }, now), { kind: 'usage_limit', resetAt: at15 });
  assert.equal(codexUsageLimit("You've hit your usage limit. Try again at 3:05 PM.", now).resetAt, at15);
  assert.equal(codexUsageLimit('You’ve hit your usage limit. Try again at Dec 2nd, 2026 3:05 PM.', now).resetAt, new Date(2026, 11, 2, 15, 5).getTime());
  assert.equal(codexUsageLimit('You’ve hit your usage limit. Try again later.', now).resetAt, null);
  assert.equal(kimiUsageLimit({ data: { kind: 'quota_exhausted' } }, now).resetAt, null);
  assert.equal(kimiUsageLimit("403 You've reached your weekly (7-day) usage limit.", now).kind, 'usage_limit');
  for (const text of ['429 Too many requests', '429 The engine is currently overloaded', 'Authentication required', 'request timed out']) {
    assert.equal(codexUsageLimit(text, now), null);
    assert.equal(kimiUsageLimit(text, now), null);
  }
});

for (const agent of ['codex', 'kimi']) {
  const label = agent === 'codex' ? 'ChatGPT' : 'Kimi';
  test(`${label} stops and rests Main with switching off even when another account is ready`, async () => {
    assert.equal(getSetting('switch_accounts_on_limit'), false);
    const extra = addAccount(agent, 'Work');
    assert.equal((await accountDetails(extra)).state, 'ready');
    const p = project(agent, 'limit-off');
    const count = prompts(agent).length;
    const run = await send(p, 'Finish this task. [fake:main-quota]');
    assert.equal(run.status, 'limit_reached', run.error);
    assert.match(run.error, new RegExp(`^${label} account Main reached its usage limit\\. ${agent === 'codex' ? 'It resets (at|tomorrow at|on) [^.]*?\\d\\d:\\d\\d\\.' : 'Reset time unknown\\.'}$`));
    assert.equal(run.account_label, 'Main');
    assert.equal(prompts(agent).length - count, 1);
    const [main] = accountsFor(agent);
    const stopped = await accountDetails(main);
    assert.equal(stopped.state, 'resting');
    assert.equal(Boolean(stopped.reset_at), agent === 'codex');
    assert.ok(main.rest_until > Date.now() + 59 * 60_000);
    assert.equal(isResting(main, main.rest_until), false);
    assert.equal(getProject(p.id).consecutive_failures, 0);
  });

  test(`${label} hands an interrupted turn to a fresh session in the same run and conversation`, async (t) => {
    setSetting('switch_accounts_on_limit', true);
    t.after(() => setSetting('switch_accounts_on_limit', false));
    const extra = addAccount(agent, 'Work');
    const p = project(agent, 'same-chat');
    const prior = await send(p, 'Earlier context for this work.');
    assert.equal(prior.status, 'success', prior.error);
    const count = prompts(agent).length;
    const request = 'Unanswered request from the owner. [fake:main-quota]';
    const run = await send(p, request);
    assert.equal(run.status, 'success', run.error);
    assert.equal(run.conversation_id, prior.conversation_id);
    assert.notEqual(run.session_id, prior.session_id);
    assert.equal(run.account_label, 'Main → Work');
    assert.equal(run.session_mode, 'fresh (account changed)');
    assert.equal(getProject(p.id).session_account_id, extra.id);
    const attempts = prompts(agent).slice(count);
    assert.equal(attempts.length, 2);
    assert.equal(homeOf(agent, attempts[1]), extraAccountHome(extra));
    if (agent === 'codex') {
      assert.equal(attempts[0].resume, prior.session_id);
      assert.equal(attempts[1].resume, null);
      assert.equal(fs.readFileSync(path.join(p.folder, 'partial.txt'), 'utf8'), 'Partial work kept.\n');
    }
    const handoff = promptOf(agent, attempts[1]);
    assert.equal(handoff.split(request).length - 1, 1);
    assert.match(handoff, /Memory snapshot/);
    assert.match(handoff, /Files may already be changed/);
    assert.match(handoff, /Owner: Earlier context for this work/);
    assert.equal(runLogs(run).filter((entry) => entry.content.includes('Saving a restore point')).length, 1);
    assert.equal(runLogs(run).filter((entry) => entry.type === 'user').length, 1);
    assert.ok(runLogs(run).some((entry) => entry.type === 'warning' && /Continuing with Work/.test(entry.content)));
    const report = usageReport('7days');
    assert.ok(report.by_agent.some((row) => row.agent === agent && row.account_label === 'Main → Work' && row.sessions === 1));
    assert.equal(report.latest.find((row) => row.id === run.id).account_label, 'Main → Work');
  });

  test(`${label} does not switch on a generic 429 or overload`, async (t) => {
    setSetting('switch_accounts_on_limit', true);
    t.after(() => setSetting('switch_accounts_on_limit', false));
    addAccount(agent, 'Work');
    const count = prompts(agent).length;
    for (const marker of ['generic-429', 'overload']) {
      const p = project(agent, marker);
      const run = await send(p, `Work. [fake:${marker}]`);
      assert.equal(run.status, 'failed');
      assert.match(run.error, /429/);
      assert.equal(run.account_label, 'Main');
    }
    assert.equal(prompts(agent).length - count, 2);
    assert.ok(accountsFor(agent).every((item) => !isResting(item)));
  });
}

test('the queued request in flight is handed over instead of replaying the first turn', async (t) => {
  setSetting('switch_accounts_on_limit', true);
  t.after(() => setSetting('switch_accounts_on_limit', false));
  const extra = addAccount('codex', 'Work');
  const p = project('codex', 'queued-handoff');
  const start = sendMessage(p.id, 'The question that finishes first. [fake:wait=300]');
  const queued = 'The queued request that hits the limit. [fake:main-quota]';
  assert.equal(sendMessage(p.id, queued).queued, true);
  const run = await finished(p, start);
  assert.equal(run.status, 'success', run.error);
  const last = prompts('codex').at(-1);
  assert.equal(last.codexHome, extraAccountHome(extra));
  assert.equal(last.prompt.split(queued).length - 1, 1);
  assert.match(last.prompt, /# Message from the owner\n\nThe queued request/);
  assert.match(last.prompt, /Owner: The question that finishes first/);
  assert.equal(runLogs(run).filter((entry) => entry.type === 'user').length, 2);
});

test('new runs skip signed-out accounts and follow the order after sign-in', async (t) => {
  process.env.FAKE_CODEX_EXTRA_AUTH = '0';
  t.after(() => delete process.env.FAKE_CODEX_EXTRA_AUTH);
  const extra = addAccount('codex', 'Work');
  const [main] = accountsFor('codex');
  orderAccounts('codex', [extra.id, main.id]);
  assert.equal((await accountDetails(extra)).state, 'signed_out');
  const p = project('codex', 'new-order');
  const first = await send(p, 'Remember this earlier request.');
  assert.equal(first.account_label, 'Main');
  delete process.env.FAKE_CODEX_EXTRA_AUTH;
  assert.equal((await accountDetails(extra, { refresh: true })).state, 'ready');
  const next = await send(p, 'This new request goes to Work.');
  assert.equal(next.status, 'success', next.error);
  assert.equal(next.account_label, 'Work');
  assert.equal(next.conversation_id, first.conversation_id);
  const last = prompts('codex').at(-1);
  assert.equal(last.resume, null);
  assert.match(last.prompt, /Owner: Remember this earlier request/);
});

test('a completed retry stays successful, and a run stops after trying both resting accounts', async (t) => {
  setSetting('switch_accounts_on_limit', true);
  t.after(() => setSetting('switch_accounts_on_limit', false));
  addAccount('codex', 'Work');
  const retry = await send(project('codex', 'retry'), 'Try again. [fake:recovered-quota]');
  assert.equal(retry.status, 'success', retry.error);
  assert.equal(retry.account_label, 'Main');
  const count = prompts('codex').length;
  const p = project('codex', 'both-resting');
  const run = await send(p, 'Continue this once. [fake:all-accounts-quota]');
  assert.equal(run.status, 'limit_reached');
  assert.match(run.error, /All signed-in ChatGPT accounts are resting/);
  assert.equal(run.account_label, 'Main → Work');
  assert.ok(accountsFor('codex').every((item) => isResting(item)));
  const next = await send(p, 'Try again while both rest.');
  assert.equal(next.status, 'limit_reached');
  assert.equal(next.conversation_id, run.conversation_id);
  assert.equal(next.account_label, null);
  assert.equal(next.restore_ref, null, 'waiting for a reset does not use a restore point');
  assert.equal(prompts('codex').length - count, 2);
});

test('Stop during handoff keeps the edits and prevents the second account from starting', async (t) => {
  setSetting('switch_accounts_on_limit', true);
  t.after(() => setSetting('switch_accounts_on_limit', false));
  addAccount('codex', 'Work');
  const p = project('codex', 'stop-handoff');
  const count = prompts('codex').length;
  const stop = ({ type, data: entry }) => {
    if (type === 'log' && entry.projectId === p.id && entry.content.includes('Continuing with Work.')) stopRun(p.id);
  };
  bus.on('event', stop);
  t.after(() => bus.off('event', stop));
  const run = await send(p, 'Start this task. [fake:main-quota]');
  assert.equal(run.status, 'stopped');
  assert.equal(run.account_label, 'Main');
  assert.equal(prompts('codex').length - count, 1);
  assert.ok(fs.existsSync(path.join(p.folder, 'partial.txt')));
});
