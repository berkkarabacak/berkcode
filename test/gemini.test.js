import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { geminiUsageLimit } from '../src/agents/usageLimit.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-gemini-'));
const data = path.join(tmp, 'data');
const home = path.join(data, 'gemini');
const extraEnv = process.env;
extraEnv.RUNNER_DATA_DIR = data;
extraEnv.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
extraEnv.RUNNER_GEMINI_HOME = home;
extraEnv.FAKE_GEMINI_STATE = tmp;
extraEnv.RUNNER_GEMINI_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url))]);
extraEnv.GEMINI_API_KEY = 'test-key-not-for-gemini';
extraEnv.GOOGLE_CLOUD_ACCESS_TOKEN = 'test-token-not-for-gemini';

function saveLogin(dir, creds = { refresh_token: 'fixture-only' }) {
  fs.mkdirSync(path.join(dir, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gemini', 'oauth_creds.json'), JSON.stringify(creds));
}

// Boot the app on the previous schema. Retired ID 50 still has a login folder outside the database.
fs.mkdirSync(data, { recursive: true });
const legacy = new DatabaseSync(path.join(data, 'app.db'));
legacy.exec(`
  CREATE TABLE agent_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL CHECK (agent IN ('codex', 'kimi')),
    label TEXT NOT NULL COLLATE NOCASE, is_main INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    rest_until INTEGER, reset_known INTEGER NOT NULL DEFAULT 0, UNIQUE (agent, label)
  );
  INSERT INTO agent_accounts VALUES (1, 'codex', 'Main', 1, 0, NULL, 0), (2, 'kimi', 'Main', 1, 2, NULL, 0),
    (5, 'kimi', 'Work', 0, 0, 1900000000000, 1), (50, 'codex', 'Removed', 0, 1, NULL, 0);
  DELETE FROM agent_accounts WHERE id = 50;
`);
legacy.close();

const { db } = await import('../src/db.js');
const { geminiStatus, peekGeminiStatus, invalidateGeminiStatus } = await import('../src/agents/geminiInfo.js');
const { accountsFor, addAccount, extraAccountHome, accountDetails, orderAccounts, removeAccount } = await import('../src/accounts.js');
const { createProject, updateProject } = await import('../src/projects.js');
const { activeRunId, sendMessage, stopRun } = await import('../src/runner.js');
const { setSetting, getSetting } = await import('../src/settings.js');
const { getEntry } = await import('../src/memory.js');
const { usageReport } = await import('../src/usage.js');
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');

const app = express();
app.use(express.json());
mountMemoryMcp(app);
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
setServerPort(server.address().port);
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function project(name, options = {}) {
  const folder = path.join(tmp, name);
  fs.mkdirSync(folder);
  return createProject({ name, folder, agent: 'gemini', timezone: 'UTC', schedule: { type: 'interval', minutes: 30 }, ...options });
}

const logs = (id) => db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(id);
const starts = () => fs.readFileSync(path.join(tmp, 'gemini-starts.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await sleep(40);
  }
  assert.fail('Timed out waiting for Gemini.');
}
async function finish(p, { runId }) {
  await until(() => !activeRunId(p.id));
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
}
const send = (p, message) => finish(p, sendMessage(p.id, message));

test('migrates the legacy account constraint without losing rows, order, rest times or retired IDs', () => {
  assert.deepEqual(accountsFor('kimi').map((a) => [a.id, a.label, a.position, a.rest_until, a.reset_known]), [
    [5, 'Work', 0, 1900000000000, 1], [2, 'Main', 2, null, 0],
  ]);
  assert.deepEqual(accountsFor('codex').map((a) => [a.id, a.label]), [[1, 'Main']]);
  assert.deepEqual(accountsFor('gemini').map((a) => [a.id, a.label, a.is_main]), [[51, 'Main', 1]]);
  assert.throws(() => db.exec("INSERT INTO agent_accounts (agent, label, position) VALUES ('unknown', 'Bad', 0)"), /CHECK constraint/);
});

test('readiness checks the CLI and Google sign-in in each home without using API keys', async () => {
  const signedOut = await geminiStatus();
  assert.equal(signedOut.installed, true);
  assert.equal(signedOut.version, '0.71.1');
  assert.equal(signedOut.loggedIn, false);
  assert.equal(signedOut.preferredModel, 'auto');
  assert.deepEqual(signedOut.models.map((m) => m.id), ['auto', 'gemini-2.5-pro']);
  assert.equal(peekGeminiStatus(), signedOut);
  saveLogin(home);
  assert.equal((await geminiStatus()).loggedIn, false);
  assert.equal((await geminiStatus({ refresh: true })).loggedIn, true);
  extraEnv.FAKE_GEMINI_REVOKED = '1';
  assert.equal((await geminiStatus({ refresh: true })).loggedIn, false);
  delete extraEnv.FAKE_GEMINI_REVOKED;
  assert.equal((await geminiStatus({ refresh: true })).loggedIn, true);

  const extra = addAccount('gemini', 'Work');
  assert.throws(() => addAccount('gemini', 'work'), /already uses that name/);
  const different = extraAccountHome(extra);
  assert.equal(path.dirname(different), path.join(data, 'accounts', 'gemini'));
  saveLogin(different, { type: 'service_account', refresh_token: 'fixture-only' });
  const details = await accountDetails(extra);
  assert.equal(details.state, 'signed_out');
  assert.match(details.login_command, /NO_BROWSER.*true/);
  saveLogin(different);
  assert.equal((await accountDetails(extra, { refresh: true })).state, 'ready');
  orderAccounts('gemini', [extra.id, accountsFor('gemini')[0].id]);
  assert.equal(accountsFor('gemini')[0].id, extra.id);
  removeAccount(extra);
  assert.equal(peekGeminiStatus(different), null);
  assert.ok(fs.existsSync(different));
});

test('runs a whole chat with memory and files, resumes a queued and a later message, and reports usage', async () => {
  const p = project('whole-chat', { model: 'gemini-2.5-pro' });
  const first = sendMessage(p.id, '[fake:wait] Build the project.');
  await until(() => logs(first.runId).some((row) => row.content.includes('Gemini started a new session')));
  sendMessage(p.id, '[fake:answer] Tell me about the result.');
  const run = await finish(p, first);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.cost_usd, null);
  assert.equal(fs.readFileSync(path.join(p.folder, 'hello.txt'), 'utf8'), 'Hello from Gemini.');
  assert.match(getEntry(p.id, '/memories/progress.md').content, /Fake Gemini work/);
  const log = logs(run.id);
  assert.ok(log.some((row) => row.type === 'tool' && row.content === '$ echo hello'));
  assert.ok(log.some((row) => row.type === 'memory' && row.content.includes('Memory insert')));
  assert.ok(log.some((row) => row.type === 'assistant' && row.content.includes('Gemini reply 2.')));
  const followUp = await send(p, '[fake:answer] Follow up later.');
  assert.equal(followUp.status, 'success', followUp.error);
  assert.equal(followUp.session_mode, 'resumed');
  assert.equal(followUp.session_id, run.session_id);
  assert.match(followUp.summary, /Gemini reply 3/);
  const [a, b, c] = starts().slice(-3);
  assert.equal(a.cwd, fs.realpathSync(p.folder));
  assert.equal(a.home, home);
  assert.equal(a.model, 'gemini-2.5-pro');
  assert.match(a.prompt, /# Memory snapshot/);
  assert.equal(b.resume, run.session_id);
  assert.equal(c.resume, run.session_id);
  assert.doesNotMatch(c.prompt, /# Memory snapshot/);
  assert.ok(usageReport('today').by_agent.some((row) => row.agent === 'gemini' && row.model === 'gemini-2.5-pro' && row.account_label === 'Main'));
});

test('starts fresh with the full prompt if Gemini has lost the previous session', async () => {
  const p = project('lost-session');
  const first = await send(p, '[fake:answer] First question.');
  assert.equal(first.status, 'success', first.error);
  fs.rmSync(path.join(home, '.gemini', 'fake-sessions'), { recursive: true });
  const next = await send(p, '[fake:answer] Second question.');
  assert.equal(next.status, 'success', next.error);
  assert.equal(next.session_mode, 'fresh (resume failed)');
  assert.notEqual(next.session_id, first.session_id);
  assert.match(starts().at(-1).prompt, /# Memory snapshot/);
  assert.equal(starts().at(-1).model, 'auto');
});

test('simultaneous Gemini chats on one account write to their own project memories', async () => {
  const first = project('parallel-first');
  const second = project('parallel-second');
  const runs = await Promise.all([send(first, 'Build the first project.'), send(second, 'Build the second project.')]);
  for (const run of runs) assert.equal(run.status, 'success', run.error);
  const progress = (p) => getEntry(p.id, '/memories/progress.md').content;
  assert.match(progress(first), /wrote hello\.txt in parallel-first/);
  assert.doesNotMatch(progress(first), /parallel-second/);
  assert.match(progress(second), /wrote hello\.txt in parallel-second/);
  assert.doesNotMatch(progress(second), /parallel-first/);
  const settings = fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8');
  assert.match(settings, /\$RUNNER_GEMINI_MEMORY_URL/);
  assert.doesNotMatch(settings, /127\.0\.0\.1.*\/mcp\//);
});

test('Stop, the step and time limits, and the stuck check end Gemini runs', async () => {
  const p = project('limits');
  let start = sendMessage(p.id, '[fake:hang] Stop me.');
  await until(() => logs(start.runId).some((row) => row.content.includes('Gemini started a new session')));
  stopRun(p.id);
  assert.equal((await finish(p, start)).status, 'stopped');

  updateProject(p.id, { turn_limit: 3 });
  const steps = await send(p, 'Loop. [fake:loop]');
  assert.equal(steps.status, 'limit_reached', steps.error);
  assert.match(steps.error, /Step limit reached \(3 steps\)/);
  // Three allowed commands and the next one that triggers the stop; later events are ignored even on a busy machine.
  assert.equal(steps.turns, 4);
  assert.equal(logs(steps.id).filter((row) => row.type === 'tool').length, 4);

  extraEnv.RUNNER_STUCK_MS = '700';
  try {
    start = sendMessage(p.id, '[fake:hang] Wait here.');
    const stuck = await finish(p, start);
    assert.equal(stuck.status, 'limit_reached', stuck.error);
    assert.match(stuck.error, /seemed stuck/i);
  } finally {
    delete extraEnv.RUNNER_STUCK_MS;
  }

  db.prepare('UPDATE projects SET max_minutes = ? WHERE id = ?').run(0.01, p.id);
  const timed = await send(p, '[fake:hang] Keep waiting.');
  assert.equal(timed.status, 'limit_reached', timed.error);
  assert.match(timed.error, /Time limit reached/);
});

test('detects quota resets and switches only when enabled, and leaves overload alone', async () => {
  const now = Date.now();
  assert.equal(geminiUsageLimit('RESOURCE_EXHAUSTED', now).resetAt, null);
  assert.equal(geminiUsageLimit('Your quota will reset after 2h30m.', now).resetAt, now + 9_000_000);
  assert.equal(geminiUsageLimit({ error: { status: 'RESOURCE_EXHAUSTED', details: [{ retryDelay: '37.5s' }] } }, now).resetAt, now + 37_500);
  assert.equal(geminiUsageLimit({ error: { status: 'RESOURCE_EXHAUSTED', reset_at: new Date(now + 60_000).toISOString() } }, now).resetAt, now + 60_000);
  for (const problem of ['429 Too Many Requests', 'RESOURCE_EXHAUSTED: the model is overloaded', 'HTTP 503: service unavailable']) {
    assert.equal(geminiUsageLimit(problem, now), null);
  }
  const p = project('quota');
  const work = addAccount('gemini', 'Work');
  saveLogin(extraAccountHome(work));
  const [main] = accountsFor('gemini');
  assert.equal(getSetting('switch_accounts_on_limit'), false);
  const overloaded = await send(p, '[fake:overload] Try it.');
  assert.equal(overloaded.status, 'failed');
  assert.equal((await accountDetails(main)).state, 'ready');

  const before = starts().length;
  const limit = await send(p, '[fake:main-quota] Try it.');
  assert.equal(starts().length, before + 1);
  assert.equal(limit.status, 'limit_reached', limit.error);
  assert.match(limit.error, /Gemini account Main reached its usage limit/);
  const rest = await accountDetails(main);
  assert.equal(rest.state, 'resting');
  assert.ok(Math.abs(Date.parse(rest.reset_at) - Date.now() - 9_000_000) < 10_000);

  db.prepare('UPDATE agent_accounts SET rest_until = NULL WHERE id = ?').run(main.id);
  setSetting('switch_accounts_on_limit', true);
  try {
    const switched = await send(p, '[fake:main-quota] [fake:answer] Continue the task.');
    assert.equal(switched.status, 'success', switched.error);
    assert.equal(switched.account_label, 'Main → Work');
    assert.equal(starts().at(-1).home, extraAccountHome(work));
    assert.equal(starts().at(-1).resume, null);
    assert.match(starts().at(-1).prompt, /# Memory snapshot/);
    const followUp = await send(p, '[fake:answer] Another question.');
    assert.equal(followUp.session_id, switched.session_id);
    assert.equal(followUp.account_label, 'Work');
  } finally {
    setSetting('switch_accounts_on_limit', false);
    invalidateGeminiStatus();
  }
});
