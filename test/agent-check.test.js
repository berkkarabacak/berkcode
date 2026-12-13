import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-agent-check-'));
const command = name => JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-' + name + '.mjs', import.meta.url))]);
const agy = path.join(tmp, 'agy');
Object.assign(process.env, {
  RUNNER_DATA_DIR: tmp, RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  RUNNER_CODEX_COMMAND: command('codex'), RUNNER_KIMI_COMMAND: command('kimi'), RUNNER_ANTIGRAVITY_COMMAND: command('agy'),
  RUNNER_CODEX_HOME: path.join(tmp, 'codex'), KIMI_CODE_HOME: path.join(tmp, 'kimi'), RUNNER_ANTIGRAVITY_HOME: agy,
  RUNNER_KIMI_QUIET_MS: '100', FAKE_CODEX_STATE: tmp, FAKE_KIMI_STATE: tmp, FAKE_AGY_STATE: tmp,
});
fs.mkdirSync(path.join(agy, 'antigravity-cli'), { recursive: true });
fs.writeFileSync(path.join(agy, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
const { db } = await import('../src/db.js');
after(() => { db.close(); removeFolder(tmp); });

const file = path.join(tmp, 'agent-checked.json');
const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
function cli(args, expected, env = {}) {
  const result = spawnSync(process.execPath, ['src/cli.js', 'agent-check', ...args], {
    env: { ...process.env, ...env }, encoding: 'utf8', timeout: 25_000,
  });
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return result.stdout.trim();
}

test('first changed check uses all three real adapters without any app history, memory or projects', () => {
  const counts = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    .map(({ name }) => [name, db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n]);
  const before = counts();
  assert.equal(cli(['--changed'], 0), 'ChatGPT: OK\nKimi: OK\nAntigravity: OK');
  assert.deepEqual(counts(), before);
  assert.deepEqual(saved(), { codex: '0.172.0', kimi: '2.8.1', antigravity: '1.5.23' });
  assert.deepEqual(fs.readdirSync(process.env.RUNNER_PROJECTS_DIR), []);
  const runs = fs.readFileSync(path.join(tmp, 'codex-starts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const exec = runs.find(r => r.command === 'exec');
  assert.equal(exec.model, 'gpt-5.6-sol');
  assert.equal(exec.prompt, 'Reply with exactly: OK');
  assert.equal(fs.existsSync(exec.cwd), false);
});

test('a refused upgrade succeeds with the CLI default and subsequent checks remember it', () => {
  const starts = () => fs.readFileSync(path.join(tmp, 'codex-starts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    .filter(row => row.command === 'exec').map(row => row.model);
  const env = { FAKE_CODEX_UPGRADE: '1', FAKE_CODEX_REFUSE: 'gpt-5.7-sol' };
  const n = starts().length;
  fs.writeFileSync(file, JSON.stringify({ ...saved(), codex: 'old' }));
  assert.match(cli(['--changed', 'codex'], 0, env), /OK.*warning.*CLI default/);
  assert.equal(saved().codex, '0.172.0');
  const until = db.prepare("SELECT value FROM settings WHERE key = 'codex_refused:main:gpt-5.7-sol'").get().value;
  assert.ok(until - Date.now() > 86_000_000 && until - Date.now() <= 86_400_000);
  assert.match(cli(['codex'], 0, env), /OK.*warning.*CLI default/);
  assert.deepEqual(starts().slice(n), ['gpt-5.7-sol', null, null]);
});

test('unchanged versions skip and a failing update keeps the prior successful version', () => {
  const before = fs.readFileSync(path.join(tmp, 'codex-starts.jsonl'), 'utf8');
  assert.match(cli(['--changed'], 2), /unchanged/);
  assert.equal(fs.readFileSync(path.join(tmp, 'codex-starts.jsonl'), 'utf8'), before, 'even the login probe was skipped');
  fs.writeFileSync(file, JSON.stringify({ ...saved(), codex: 'old' }));
  assert.match(cli(['--changed', 'chatgpt'], 1, { FAKE_CHECK_ERROR: 'The model is not supported on this plan' }), /failed/);
  assert.equal(saved().codex, 'old');
  assert.match(cli(['--changed', 'codex'], 0), /OK/);
  assert.equal(saved().codex, '0.172.0');
  assert.match(cli(['codex'], 0), /OK/);
});

test('provider problems retry once, bad events and configuration fail, tolerant OK succeeds', () => {
  const count = () => fs.readFileSync(path.join(tmp, 'codex-starts.jsonl'), 'utf8').match(/"command":"exec"/g).length;
  const before = count();
  assert.match(cli(['codex'], 2, { FAKE_CHECK_ERROR: '503 overloaded' }), /temporary/);
  assert.equal(count(), before + 2);
  assert.match(cli(['codex'], 1, { FAKE_CHECK_ERROR: 'unknown config key' }), /failed/);
  assert.match(cli(['codex'], 1, { FAKE_CHECK_BAD_JSON: '1' }), /unreadable events/);
  assert.match(cli(['codex'], 0, { FAKE_CHECK_REPLY: '**ok!**' }), /OK/);
  assert.match(cli(['codex'], 2, { FAKE_CHECK_VERSION: 'unreadable' }), /warning/);
  assert.equal(count(), before + 5);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.match(cli(['codex'], 0), /warning/);
  fs.rmdirSync(file);
});

test('a refused ACP upgrade retries without a model selection and remembers it', () => {
  for (const [agent, upgrade, model] of [['kimi', 'FAKE_KIMI_UPGRADE', 'kimi-code/k3.2-pro'],
    ['antigravity', 'FAKE_AGY_UPGRADE', 'gemini-4.1-hydrogen']]) {
    assert.match(cli([agent], 0, { [upgrade]: '1', FAKE_CHECK_REFUSE: model }), /OK.*warning.*CLI default/);
    assert.match(cli([agent], 0, { [upgrade]: '1' }), /OK.*warning.*CLI default/);
  }
});

test('ACP protocol failures and plan refusals differ from temporary provider failures', () => {
  assert.match(cli(['kimi'], 1, { FAKE_CHECK_HANDSHAKE: 'Unsupported ACP version' }), /ACP handshake failed/);
  assert.match(cli(['kimi'], 2, { FAKE_CHECK_HANDSHAKE: 'network timeout' }), /temporary/);
  assert.match(cli(['kimi'], 2, { FAKE_CHECK_ERROR: 'HTTP 429' }), /temporary/);
  assert.match(cli(['kimi'], 1, { FAKE_CHECK_ERROR: 'Your plan does not support this model' }), /model refused/);
});

test('signed-out, paid and resting agents never run', () => {
  assert.match(cli(['codex', 'kimi'], 2, { FAKE_CODEX_AUTH: '0', FAKE_KIMI_AUTH: '1' }), /not signed in/);
  assert.match(cli(['codex'], 2, { FAKE_CODEX_AUTH: 'apikey' }), /not signed in/);
  assert.equal(cli(['claude', 'openai', 'openrouter'], 2), '');
  db.prepare("UPDATE agent_accounts SET rest_until = ? WHERE agent = 'codex'").run(Date.now() + 60_000);
  assert.match(cli(['codex'], 2), /out of usage/);
  db.prepare("UPDATE agent_accounts SET rest_until = ? WHERE agent = 'codex'").run(Date.now() - 10_000);
  assert.match(cli(['codex'], 2), /out of usage/);
});
