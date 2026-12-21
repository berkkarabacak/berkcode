import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { antigravityQuotaNotice, antigravityUsageLimit } from '../src/agents/usageLimit.js';
import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-antigravity-'));
const data = path.join(tmp, 'data');
const home = path.join(data, 'antigravity');
const profile = path.join(home, 'antigravity-cli');
const token = path.join(profile, 'antigravity-oauth-token');
const backup = token + '.runner-backup';
const bytes = JSON.stringify({ auth_method: 'oauth-personal', token: { fixture: 'main' } });
Object.assign(process.env, {
  RUNNER_SERVER: '1',
  RUNNER_DATA_DIR: data,
  RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  RUNNER_ANTIGRAVITY_HOME: home,
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url))]),
  FAKE_AGY_STATE: tmp,
  GEMINI_API_KEY: 'fixture-only',
  GOOGLE_APPLICATION_CREDENTIALS: 'fixture-only',
  AGY_ACP_TEST: 'fixture-only',
  DISPLAY: 'fixture-only',
  WAYLAND_DISPLAY: 'fixture-only',
  SSH_TTY: 'fixture-only',
});

fs.mkdirSync(data, { recursive: true });
const legacy = new DatabaseSync(path.join(data, 'app.db'));
legacy.exec(`
  CREATE TABLE agent_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL CHECK (agent IN ('codex', 'kimi', 'gemini')),
    label TEXT NOT NULL COLLATE NOCASE, is_main INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    rest_until INTEGER, reset_known INTEGER NOT NULL DEFAULT 0, UNIQUE (agent, label)
  );
  INSERT INTO agent_accounts VALUES (1, 'codex', 'Main', 1, 0, NULL, 0), (2, 'kimi', 'Main', 1, 0, NULL, 0),
    (3, 'gemini', 'Main', 1, 0, NULL, 0), (5, 'gemini', 'Work', 0, 1, 1900000000000, 1),
    (50, 'gemini', 'Retired', 0, 2, NULL, 0);
  DELETE FROM agent_accounts WHERE id = 50;
`);
legacy.close();

const { db } = await import('../src/db.js');
const { antigravityCommand, antigravityStatus, peekAntigravityStatus } = await import('../src/agents/antigravityInfo.js');
const { accountsFor, addAccount, accountDetails, extraAccountHome, removeAccount } = await import('../src/accounts.js');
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
  removeFolder(tmp);
});

function project(name, options = {}) {
  const folder = path.join(tmp, name);
  fs.mkdirSync(folder);
  return createProject({ name, folder, agent: 'antigravity', timezone: 'UTC', schedule: { type: 'daily', time: '09:00' }, ...options });
}

function installToken(dir = profile) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, path.basename(token)), bytes);
}

const logs = (id) => db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(id);
const events = () => fs.readFileSync(path.join(tmp, 'agy-events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(40);
  }
  assert.fail('Timed out waiting for Antigravity.');
}
async function finish(p, { runId }) {
  await until(() => !activeRunId(p.id));
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
}
const send = (p, message) => finish(p, sendMessage(p.id, message));

test('finds agy on PATH or in the home bin and ignores the Antigravity editor launcher', (t) => {
  for (const key of ['PATH', 'RUNNER_ANTIGRAVITY_COMMAND', 'HOME', 'USERPROFILE']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const bin = path.join(tmp, 'editor-bin');
  const localBin = path.join(tmp, '.local', 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(localBin, { recursive: true });
  process.env.PATH = bin;
  process.env.HOME = process.env.USERPROFILE = tmp;
  delete process.env.RUNNER_ANTIGRAVITY_COMMAND;
  const editor = process.platform === 'win32' ? 'antigravity.exe' : 'antigravity';
  fs.writeFileSync(path.join(bin, editor), '');
  fs.writeFileSync(path.join(localBin, editor), '');
  assert.equal(antigravityCommand(), null);

  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const local = path.join(localBin, name);
  fs.writeFileSync(local, '');
  assert.equal(antigravityCommand().command, local);
  const cli = path.join(bin, name);
  fs.writeFileSync(cli, '');
  assert.equal(antigravityCommand().command, cli);
});

test('preserves old Gemini rows while ignoring them and gives Antigravity its own account ID', () => {
  assert.deepEqual(accountsFor('gemini'), []);
  const rows = db.prepare("SELECT * FROM agent_accounts WHERE agent = 'gemini' ORDER BY id").all();
  assert.deepEqual(rows.map((a) => [a.id, a.label, a.position, a.rest_until, a.reset_known]), [
    [3, 'Main', 0, null, 0], [5, 'Work', 1, 1900000000000, 1],
  ]);
  assert.deepEqual(accountsFor('antigravity').map((a) => [a.id, a.label, a.is_main]), [[51, 'Main', 1]]);
});

test('checks version and discovers models and thinking levels on a private copy only', async () => {
  const unsigned = await antigravityStatus();
  assert.equal(unsigned.version, '1.5.23');
  assert.equal(unsigned.loggedIn, false);
  assert.equal(fs.existsSync(path.join(tmp, 'agy-events.jsonl')), false);
  installToken();
  fs.writeFileSync(path.join(profile, 'settings.json'), '{}');
  fs.mkdirSync(path.join(profile, 'cache'));
  fs.writeFileSync(path.join(profile, 'cache', 'antigravity-keyring-unavailable'), '');
  assert.equal((await antigravityStatus()).loggedIn, false);
  const status = await antigravityStatus({ refresh: true });
  assert.equal(status.loggedIn, true, status.message);
  assert.equal(status.preferredModel, 'fixture-neon');
  assert.equal(status.defaultEffort, 'low');
  assert.deepEqual(status.models, [{ id: 'fixture-neon', name: 'Fixture Neon' }, { id: 'fixture-flash', name: 'Fixture Flash' }]);
  assert.deepEqual(status.thinkingLevels, [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'minimal', name: 'Minimal' }]);
  const probe = events().find(({ method }) => method === 'acp');
  assert.notEqual(probe.home, home);
  assert.equal(probe.shellHome, process.env.HOME);
  assert.equal(fs.existsSync(probe.home), false);
  assert.equal(fs.existsSync(path.join(profile, 'probe-wrote-here')), false);
  assert.equal(fs.readFileSync(token, 'utf8'), bytes);
  assert.equal(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'), '{}');
  assert.equal(events().at(-1).method, 'session/close');
});

test('a slow version command still gets the running CLI version from ACP', async () => {
  installToken();
  process.env.FAKE_AGY_SLOW_VERSION = '1';
  try {
    const status = await antigravityStatus({ refresh: true });
    assert.equal(status.loggedIn, true);
    assert.equal(status.version, '1.5.23');
  } finally {
    delete process.env.FAKE_AGY_SLOW_VERSION;
  }
});

test('lets agy finish saving after stdin ends', async () => {
  const p = project('graceful-close');
  process.env.FAKE_AGY_SLOW_CLOSE = '1';
  try {
    const run = await send(p, 'Say hello.');
    assert.equal(run.status, 'success', run.error);
    assert.equal(events().at(-2).method, 'session/close');
    assert.equal(events().at(-1).method, 'closed cleanly');
    assert.equal(events().at(-1).sessionId, run.session_id);
  } finally {
    delete process.env.FAKE_AGY_SLOW_CLOSE;
  }
});

test('reports the last three startup diagnostics with credentials and the memory address removed', async () => {
  const p = project('startup-error');
  process.env.FAKE_AGY_STARTUP_ERROR = '1';
  try {
    const run = await send(p, 'Say hello.');
    assert.equal(run.status, 'failed');
    assert.match(run.error, /stopped \(exit code 1\)/);
    assert.match(run.error, /Could not open the project profile\./);
    assert.match(run.error, /Authorization code: \[redacted\]/);
    assert.match(run.error, /Project memory at \[memory address\]/);
    assert.doesNotMatch(JSON.stringify(logs(run.id)), /fake-(?:authorization|access|callback)-value|\/mcp\/|Older diagnostic line/);
  } finally {
    delete process.env.FAKE_AGY_STARTUP_ERROR;
  }
});

test('Antigravity upgrades a continuing chat and falls back for a missing selection', async () => {
  const p = project('agy-upgrade');
  const first = await send(p, 'First');
  await antigravityStatus({ refresh: true });
  process.env.FAKE_AGY_UPGRADE = '1';
  try {
    assert.equal((await send(p, 'Cached')).session_id, first.session_id);
    await antigravityStatus({ refresh: true });
    const next = await send(p, 'Next');
    assert.equal(next.model, 'gemini-4.1-hydrogen');
    assert.notEqual(next.session_id, first.session_id);
    assert.equal(next.conversation_id, first.conversation_id);
    const missing = project('agy-missing', { model: 'retired' });
    const fallback = await send(missing, 'Check');
    assert.equal(fallback.model, next.model);
    assert.equal((await send(missing, 'Again')).session_id, fallback.session_id);
  } finally {
    delete process.env.FAKE_AGY_UPGRADE;
    await antigravityStatus({ refresh: true });
  }
});

test('runs a chat with memory, takes a queued turn, resumes later and updates usage', async () => {
  const firstEvent = events().length;
  const p = project('whole-chat', { model: 'fixture-flash', effort: 'high' });
  const start = sendMessage(p.id, '[fake:wait] [fake:build] Build the project.');
  await until(() => logs(start.runId).some((row) => row.content.includes('Antigravity started a new session')));
  sendMessage(p.id, 'Tell me the result.');
  const run = await finish(p, start);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.cost_usd, null);
  assert.equal(run.model, 'fixture-flash');
  assert.equal(fs.readFileSync(path.join(p.folder, 'hello.txt'), 'utf8'), 'Hello from Antigravity.');
  assert.match(getEntry(p.id, '/memories/progress.md').content, /Fake Antigravity work/);
  const log = logs(run.id);
  assert.ok(log.some((row) => row.type === 'memory' && row.content.includes('Memory insert')));
  assert.ok(log.some((row) => row.type === 'assistant' && row.content.includes('Antigravity reply 2.')));
  const followed = await send(p, '[fake:show-grant] Follow up later.');
  assert.equal(followed.status, 'success', followed.error);
  assert.equal(followed.session_id, run.session_id);
  assert.equal(followed.session_mode, 'resumed');
  assert.equal(followed.summary, '[memory address]');
  assert.doesNotMatch(JSON.stringify(logs(followed.id)), /\/mcp\/[0-9a-f]{48}/);
  const current = events().slice(firstEvent);
  assert.ok(current.some((event) => event.method === 'session/new' && /Claude Agent Runner/.test(event.append)));
  assert.ok(current.some((event) => event.method === 'session/resume' && /Claude Agent Runner/.test(event.append)));
  assert.deepEqual(current.filter((event) => event.method === 'session/set_config_option').map(({ id, value }) => [id, value]),
    [['which-model', 'fixture-flash'], ['reasoning', 'high'], ['mode', 'auto']]);
  assert.ok(usageReport('today').by_agent.some((row) => row.agent === 'antigravity' && row.model === 'fixture-flash' && row.account_label === 'Main'));
});

test('falls back to load, ignores replay, and starts fresh with a snapshot for a missing session', async () => {
  const p = project('lost-session');
  const first = await send(p, 'First question.');
  process.env.FAKE_AGY_LOAD_ONLY = '1';
  process.env.FAKE_AGY_NO_APPEND = '1';
  try {
    const next = await send(p, 'Second question.');
    assert.equal(next.status, 'success', next.error);
    assert.equal(next.session_id, first.session_id);
    assert.doesNotMatch(JSON.stringify(logs(next.id)), /replayed history/);
    const prompt = events().filter(({ method }) => method === 'session/prompt').at(-1);
    assert.match(prompt.text, /Claude Agent Runner/);
    assert.doesNotMatch(prompt.text, /# Memory snapshot/);
    fs.unlinkSync(path.join(profile, 'conversations', first.session_id));
    const fresh = await send(p, 'Third question.');
    assert.equal(fresh.status, 'success', fresh.error);
    assert.equal(fresh.session_mode, 'fresh (resume failed)');
    assert.notEqual(fresh.session_id, first.session_id);
    assert.match(events().filter(({ method }) => method === 'session/prompt').at(-1).text, /# Memory snapshot/);
  } finally {
    delete process.env.FAKE_AGY_LOAD_ONLY;
    delete process.env.FAKE_AGY_NO_APPEND;
  }
});

test('Stop, step limit, time limit and stuck check cancel Antigravity', async () => {
  const p = project('limits');
  const start = sendMessage(p.id, '[fake:hang] Stop me.');
  await until(() => logs(start.runId).some((row) => row.content.includes('model fixture-')));
  stopRun(p.id);
  assert.equal((await finish(p, start)).status, 'stopped');

  updateProject(p.id, { turn_limit: 2 });
  const run = await send(p, '[fake:steps] Loop.');
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /Step limit reached \(2 steps\)/);
  assert.equal(run.turns, 3);

  process.env.RUNNER_STUCK_MS = '700';
  try {
    const stuck = await send(p, '[fake:hang] Wait here.');
    assert.equal(stuck.status, 'limit_reached', stuck.error);
    assert.match(stuck.error, /seemed stuck/i);
  } finally {
    delete process.env.RUNNER_STUCK_MS;
  }
  db.prepare('UPDATE projects SET max_minutes = 0.01 WHERE id = ?').run(p.id);
  const timed = await send(p, '[fake:hang] Keep waiting.');
  assert.equal(timed.status, 'limit_reached', timed.error);
  assert.match(timed.error, /Time limit reached/i);
  assert.ok(events().some(({ method }) => method === 'session/cancel'));
});

test('separates capacity from quota, honors the reset time and switches only when enabled', async () => {
  assert.ok(antigravityUsageLimit({ message: '429 Too Many Requests' }));
  assert.equal(antigravityUsageLimit({ data: { code: 429, retryDelay: '37.5s' } }, 0).resetAt, 37500);
  assert.ok(antigravityUsageLimit({ data: { status: 'RESOURCE_EXHAUSTED' } }));
  assert.equal(antigravityUsageLimit('503 No capacity available'), null);
  const p = project('vendor-errors');
  const [main] = accountsFor('antigravity');
  const extra = addAccount('antigravity', 'Work');
  installToken(path.join(extraAccountHome(extra), 'antigravity-cli'));
  try {
    const capacity = await send(p, '[fake:capacity] Try it.');
    assert.equal(capacity.status, 'failed');
    assert.match(capacity.error, /no capacity/i);
    assert.doesNotMatch(capacity.error, /Fixture capacity diagnostic/);
    assert.equal((await accountDetails(main)).state, 'ready');

    assert.equal(getSetting('switch_accounts_on_limit'), false);
    const limit = await send(p, '[fake:quota] Try it.');
    assert.equal(limit.status, 'limit_reached', limit.error);
    assert.match(limit.error, /Antigravity account Main reached its usage limit/);
    assert.ok(Math.abs(Date.parse((await accountDetails(main)).reset_at) - Date.now() - 9_000_000) < 10_000);

    db.prepare('UPDATE agent_accounts SET rest_until = NULL WHERE id = ?').run(main.id);
    setSetting('switch_accounts_on_limit', true);
    const switched = await send(p, '[fake:quota] Continue the task.');
    assert.equal(switched.status, 'success', switched.error);
    assert.equal(switched.account_label, 'Main → Work');
  } finally {
    setSetting('switch_accounts_on_limit', false);
    db.prepare('UPDATE agent_accounts SET rest_until = NULL WHERE id = ?').run(main.id);
    removeAccount(extra);
  }
});

test('a quota notice that comes as the reply counts as the usage limit, with its reset time', async () => {
  const notice = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 128h44m51s.';
  assert.equal(antigravityQuotaNotice(notice, 0).resetAt, ((128 * 60 + 44) * 60 + 51) * 1000);
  assert.ok(antigravityQuotaNotice('Daily quota reached.'));
  assert.equal(antigravityQuotaNotice('Daily quota reached.').resetAt, null);
  // The agent's own words about quotas are not the notice.
  assert.equal(antigravityQuotaNotice('I added a check: when the quota reached zero, the app waits.'), null);
  assert.equal(antigravityQuotaNotice('Antigravity reply 3.'), null);
  assert.equal(antigravityQuotaNotice(`${notice} ${'More words. '.repeat(40)}`), null);

  const p = project('quota-notice');
  const [main] = accountsFor('antigravity');
  try {
    const limit = await send(p, '[fake:quota-notice] Start the job.');
    assert.equal(limit.status, 'limit_reached', limit.error);
    assert.match(limit.error, /Antigravity account Main reached its usage limit/);
    const details = await accountDetails(main);
    assert.equal(details.state, 'resting');
    const expected = ((128 * 60 + 44) * 60 + 51) * 1000;
    assert.ok(Math.abs(Date.parse(details.reset_at) - Date.now() - expected) < 60_000, details.reset_at);
  } finally {
    db.prepare('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0, rest_minutes = NULL WHERE id = ?').run(main.id);
  }
});

test('restores broken credentials atomically and invalidates readiness on either auth error', async () => {
  assert.equal(fs.readFileSync(backup, 'utf8'), bytes);
  if (process.platform !== 'win32') assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
  fs.writeFileSync(token, '{"token":null}');
  const p = project('sign-in-guard');
  const recovered = await send(p, 'Check the sign-in.');
  assert.equal(recovered.status, 'success', recovered.error);
  assert.match(JSON.stringify(logs(recovered.id)), /Restored the saved Antigravity sign-in/);
  assert.equal(fs.readFileSync(token, 'utf8'), bytes);

  for (const browser of [false, true]) {
    assert.equal((await antigravityStatus({ refresh: true })).loggedIn, true);
    if (browser) process.env.FAKE_AGY_AUTH_BROWSER = '1';
    else {
      fs.unlinkSync(token);
      fs.unlinkSync(backup);
    }
    try {
      const bad = await send(p, 'A signed-out run.');
      assert.equal(bad.status, 'failed');
      assert.match(bad.error, /Antigravity is not signed in/);
      assert.equal(peekAntigravityStatus(), null);
    } finally {
      delete process.env.FAKE_AGY_AUTH_BROWSER;
      installToken();
    }
  }
});
