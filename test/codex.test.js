// The ChatGPT agent (OpenAI's Codex CLI on the owner's ChatGPT subscription), with a stand-in for Codex
// (test/fixtures/fake-codex.mjs) that records how it was started.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-codex-'));
process.env.RUNNER_SERVER = '';
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.FAKE_CODEX_STATE = tmp;
process.env.RUNNER_CODEX_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))]);
delete process.env.RUNNER_CODEX_HOME;
// feat/agent-stand-in: these tests are about ChatGPT alone, so no other agent takes the work.
process.env.RUNNER_AUTO_STAND_IN = 'off';
// Must never reach Codex: signed in with an API key, it would bill per use instead of using the ChatGPT subscription.
process.env.OPENAI_API_KEY = 'sk-test-not-for-codex';

const express = (await import('express')).default;
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, getProject, setProjectFields, updateProject } = await import('../src/projects.js');
const { ensureStandardEntries, getEntry } = await import('../src/memory.js');
const { startRun, stopRun, activeRunId, sendMessage, freshSessionReason } = await import('../src/runner.js');
const { codexStatus, peekCodexStatus, invalidateCodexStatus, codexHome, codexSetupScript } = await import('../src/agents/codexInfo.js');
const { CODEX_RULES } = await import('../src/agents/codex.js');
const { db } = await import('../src/db.js');

const app = express();
app.use(express.json({ limit: '5mb' }));
mountMemoryMcp(app);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
setServerPort(server.address().port);

after(() => {
  server.close();
  db.close();
  removeFolder(tmp);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startsFile = path.join(tmp, 'codex-starts.jsonl');
const starts = () => (fs.existsSync(startsFile) ? fs.readFileSync(startsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const execStarts = () => starts().filter((s) => s.command === 'exec');
const byName = (name) => getProject(db.prepare('SELECT id FROM projects WHERE name = ?').get(name).id);

function newProject(name, extra = {}) {
  const folder = path.join(tmp, name);
  fs.mkdirSync(folder, { recursive: true });
  const project = createProject({
    name, folder, agent: 'codex', task_prompt: extra.task ?? 'Keep going.', schedule: { type: 'interval', minutes: 30 }, model: extra.model, effort: extra.effort,
  });
  if (extra.turn_limit) updateProject(project.id, { turn_limit: extra.turn_limit });
  ensureStandardEntries(project.id);
  return getProject(project.id);
}

function runRow(runId) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  run.logs = db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(runId);
  return run;
}

async function waitIdle(projectId) {
  for (let i = 0; i < 400 && activeRunId(projectId); i++) await sleep(100);
  assert.equal(activeRunId(projectId), null, 'run did not finish in time');
}

async function runAndWait(projectId, { stopAfterMs } = {}) {
  const { runId } = startRun(projectId, 'manual');
  if (stopAfterMs) setTimeout(() => stopRun(projectId), stopAfterMs);
  await waitIdle(projectId);
  return runRow(runId);
}

test('the readiness check asks Codex in the app’s own Codex home, without an API key and without the ChatGPT apps', async () => {
  const s = await codexStatus({ refresh: true });
  assert.equal(s.installed, true);
  assert.equal(s.loggedIn, true, s.message);
  assert.equal(s.plan, 'plus');
  assert.equal(s.version, '0.172.0');
  assert.deepEqual(s.models.map((m) => m.id), ['gpt-5.6-sol', 'gpt-5.5'], 'hidden models are left out');
  assert.equal(s.preferredModel, 'gpt-5.6-sol');
  assert.deepEqual(s.models[1].efforts, ['low', 'medium', 'high', 'xhigh']);

  const probe = starts().filter((x) => x.command === 'app-server').at(-1);
  assert.equal(codexHome(), path.join(tmp, 'data', 'codex'));
  assert.equal(probe.codexHome, codexHome());
  assert.ok(fs.existsSync(codexHome()));
  assert.equal(probe.apiKeyInEnv, false);
  assert.equal(probe.config.cli_auth_credentials_store, 'file');
  for (const feature of ['apps', 'plugins', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser']) {
    assert.equal(probe.config[`features.${feature}`], false, feature);
  }
  assert.equal(probe.config['apps._default.enabled'], false);
});

test('not signed in, or signed in with an API key: a plain message, and Codex is not started for the run', async () => {
  const project = newProject('codex-logged-out');
  process.env.FAKE_CODEX_AUTH = '0';
  try {
    const s = await codexStatus({ refresh: true });
    assert.equal(s.loggedIn, false);
    assert.match(s.message, /not signed in with ChatGPT\. Under Settings → ChatGPT, press "Sign in"/);
    const before = execStarts().length;
    const run = await runAndWait(project.id);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /not signed in with ChatGPT/);
    assert.equal(execStarts().length, before, 'no Codex run was started');

    process.env.FAKE_CODEX_AUTH = 'apikey';
    const k = await codexStatus({ refresh: true });
    assert.equal(k.loggedIn, false, 'an API key is billed per use, so it does not count');
    assert.match(k.message, /OpenAI API key, which is billed per use/);

    // Codex without the app server: "codex login status" answers instead.
    delete process.env.FAKE_CODEX_AUTH;
    process.env.FAKE_CODEX_APPSERVER = 'broken';
    const f = await codexStatus({ refresh: true });
    assert.equal(f.loggedIn, true);
    assert.deepEqual(f.models, []);
    assert.equal(starts().at(-1).config['features.apps'], false);
  } finally {
    delete process.env.FAKE_CODEX_AUTH;
    delete process.env.FAKE_CODEX_APPSERVER;
    invalidateCodexStatus();
  }
});

test('the readiness check answers at once: an answer older than 10 minutes comes back while Codex is asked again in the background', async (t) => {
  const first = await codexStatus({ refresh: true });
  assert.equal(first.loggedIn, true, first.message);
  const probes = () => starts().filter((x) => x.command === 'app-server').length;
  const before = probes();
  assert.equal(await codexStatus(), first);
  assert.equal(probes(), before, 'within 10 minutes Codex is not asked again');

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  process.env.FAKE_CODEX_AUTH = '0';
  try {
    t.mock.timers.tick(11 * 60_000);
    assert.equal(await codexStatus(), first, 'the last known answer, without waiting for Codex');
    for (let i = 0; i < 100 && peekCodexStatus() === first; i++) await sleep(100);
    assert.equal(peekCodexStatus().loggedIn, false, 'meanwhile Codex was asked again, and its new answer is kept');
    assert.equal(probes(), before + 1);
    assert.equal(await codexStatus(), peekCodexStatus(), 'which the next page gets at once');
  } finally {
    delete process.env.FAKE_CODEX_AUTH;
    t.mock.timers.reset();
    invalidateCodexStatus();
  }
});

test('a ChatGPT run uses the shared memory, records its work and starts Codex as intended', async () => {
  const project = newProject('codex-site');
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.agent, 'codex');
  assert.equal(run.model, 'gpt-5.6-sol', "Codex's default model");
  assert.equal(run.effort, 'high');
  assert.equal(run.cost_usd, null);
  assert.equal(run.session_mode, 'fresh');
  assert.equal(run.turns, 5, 'memory view, two commands, the file change and the progress entry');
  assert.deepEqual(JSON.parse(run.changed_files).added, ['hello.txt']);
  assert.ok(JSON.parse(run.memory_written).includes('/memories/progress.md'));
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Fake session work/);

  const logs = run.logs;
  const has = (type, re) => logs.some((l) => l.type === type && re.test(l.content));
  assert.ok(has('system', /^ChatGPT started a new session · model GPT-5\.6-Sol · reasoning high · session [0-9a-f-]{36}$/));
  assert.ok(has('memory', /Memory view: \/memories/));
  assert.ok(has('tool', /^\$ echo hi$/));
  assert.ok(has('tool_result', /^hi$/));
  assert.ok(has('tool_error', /no test specified\n\(exit code 1\)$/));
  assert.ok(has('tool', /^Changed hello\.txt \(new\)$/));
  assert.ok(has('tool', /^To-do list:\n\[x\] Write hello\.txt\n\[ \] Record progress$/));
  assert.ok(has('assistant', /^Checking memory first\.$/));
  assert.ok(has('assistant', /recorded progress/));
  assert.ok(has('result', /^Finished · 5 steps · included in your ChatGPT subscription$/));
  assert.ok(!logs.some((l) => /Reconnecting|Falling back from WebSockets|Thinking about the plan/.test(l.content)), 'Codex’s own notices stay out');
  assert.match(run.summary, /recorded progress/);

  const start = execStarts().at(-1);
  assert.equal(start.resume, null);
  assert.equal(start.json, true);
  assert.equal(start.sandbox, 'danger-full-access');
  assert.equal(start.cwd, project.folder);
  assert.equal(start.model, 'gpt-5.6-sol', 'the preferred model is passed to exec');
  assert.equal(start.codexHome, codexHome());
  assert.equal(start.apiKeyInEnv, false);
  const c = start.config;
  assert.equal(c.approval_policy, 'never');
  assert.equal(c.model_reasoning_effort, 'high');
  assert.match(c['mcp_servers.agent_memory.url'], /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(c['mcp_servers.agent_memory.default_tools_approval_mode'], 'approve');
  assert.equal(c['features.tool_search_always_defer_mcp_tools'], undefined);
  assert.equal(c['memories.generate_memories'], false);
  assert.equal(c['memories.use_memories'], false);
  assert.equal(c['history.persistence'], 'none');
  assert.equal(c['features.apps'], false);
  assert.equal(c.cli_auth_credentials_store, 'file');
  // The standing rules go in as developer instructions, so they are not repeated in the prompt.
  assert.match(c.developer_instructions, /Never push to a git remote/);
  assert.ok(c.developer_instructions.endsWith(CODEX_RULES));
  assert.equal(logs.find((l) => l.type === 'prompt').content, start.prompt);
  assert.doesNotMatch(start.prompt, /Never push to a git remote/);

  const saved = getProject(project.id);
  assert.equal(saved.session_id, run.session_id);
  assert.match(saved.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(saved.runs_on_session, 1);
});

test('the next ChatGPT run continues the same Codex thread', async () => {
  const project = byName('codex-site');
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.session_mode, 'resumed');
  assert.equal(run.session_id, project.session_id);
  assert.equal(execStarts().at(-1).resume, project.session_id);
  assert.ok(run.logs.some((l) => l.type === 'system' && /^ChatGPT continues its previous session/.test(l.content)));
  assert.equal(getProject(project.id).runs_on_session, 2);
});

test('Codex runs a newer variant, retries a plan refusal once, and remembers it for a day', async () => {
  process.env.FAKE_CODEX_UPGRADE = '1';
  try {
    assert.equal((await codexStatus({ refresh: true })).preferredModel, 'gpt-5.7-sol');
    const upgraded = await runAndWait(newProject('newest-sol').id);
    assert.equal(upgraded.model, 'gpt-5.7-sol');
    assert.equal(execStarts().at(-1).model, upgraded.model);
    assert.equal((await runAndWait(newProject('unlisted-sol', { model: 'removed' }).id)).model, upgraded.model);
    process.env.FAKE_CODEX_REFUSE = 'gpt-5.7-sol';
    const before = execStarts().length;
    const fallback = await runAndWait(newProject('fallback-sol').id);
    assert.equal(fallback.status, 'success', fallback.error);
    assert.equal(fallback.model, 'gpt-5.6-sol');
    assert.deepEqual(execStarts().slice(before).map(s => s.model), ['gpt-5.7-sol', null]);
    assert.ok(fallback.logs.some(l => /refused.*24 hours/.test(l.content)));
    const key = 'codex_refused:main:gpt-5.7-sol';
    const remaining = Number(db.prepare('SELECT value FROM settings WHERE key = ?').get(key).value) - Date.now();
    assert.ok(remaining > 86_000_000 && remaining <= 86_400_000);
    delete process.env.FAKE_CODEX_REFUSE;
    await runAndWait(newProject('remembered-sol').id);
    assert.equal(execStarts().at(-1).model, null);
    db.prepare("UPDATE settings SET value = '0' WHERE key = ?").run(key);
    await runAndWait(newProject('retry-sol').id);
    assert.equal(execStarts().at(-1).model, 'gpt-5.7-sol');
  } finally {
    delete process.env.FAKE_CODEX_REFUSE;
    delete process.env.FAKE_CODEX_UPGRADE;
    invalidateCodexStatus();
  }
});

test('the chosen model and reasoning level are used when the ChatGPT plan offers them, else Codex’s defaults', async () => {
  const project = newProject('codex-model', { model: 'gpt-5.5', effort: 'xhigh' });
  const first = await runAndWait(project.id);
  assert.equal(first.status, 'success', first.error);
  let start = execStarts().at(-1);
  assert.equal(start.model, 'gpt-5.5');
  assert.equal(start.config.model_reasoning_effort, 'xhigh');
  assert.equal(first.model, 'gpt-5.5');
  assert.equal(first.effort, 'xhigh');

  // GPT-5.5 has no "ultra": a new level starts a fresh session, and Codex uses the model's own default level.
  updateProject(project.id, { effort: 'ultra' });
  assert.equal(freshSessionReason(getProject(project.id)), 'the thinking effort was changed');
  const second = await runAndWait(project.id);
  assert.equal(second.status, 'success', second.error);
  assert.equal(second.session_mode, 'fresh');
  start = execStarts().at(-1);
  assert.equal(start.model, 'gpt-5.5');
  assert.equal(start.config.model_reasoning_effort, undefined);
  assert.ok(second.logs.some((l) => l.type === 'warning' && /GPT-5\.5 has no "ultra" reasoning level, so its default \(medium\) is used/.test(l.content)));

  // A model the plan does not offer (any more): Codex's default model.
  updateProject(project.id, { model: 'gpt-imaginary' });
  const third = await runAndWait(project.id);
  assert.equal(third.status, 'success', third.error);
  start = execStarts().at(-1);
  assert.equal(start.model, 'gpt-5.6-sol');
  assert.equal(start.config.model_reasoning_effort, 'ultra', 'the default model has "ultra"');
  assert.equal(third.model, 'gpt-5.6-sol');
  assert.equal((await runAndWait(project.id)).session_id, third.session_id);
  assert.ok(third.logs.some((l) => l.type === 'warning' && /does not offer the model "gpt-imaginary"/.test(l.content)));
});

test('a ChatGPT thread that cannot be continued gives way to a fresh session with the full prompt', async () => {
  const lost = newProject('codex-lost');
  const gone = '0f0f0f0f-1111-4222-8333-444444444444';
  setProjectFields(lost.id, { session_id: gone, runs_on_session: 1 });
  const run = await runAndWait(lost.id);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.session_mode, 'fresh (resume failed)');
  assert.notEqual(run.session_id, gone);
  assert.ok(run.logs.some((l) => l.type === 'warning' && /could not be continued \(thread\/resume: .*no rollout found for thread id/.test(l.content)));
  let [a, b] = execStarts().slice(-2);
  assert.equal(a.resume, gone);
  assert.equal(b.resume, null);

  // Should Codex ever open a new thread instead of the one asked for, it is stopped before it works without the
  // project's memory, and a proper fresh session starts.
  const project = newProject('codex-switch');
  const first = await runAndWait(project.id);
  assert.equal(first.status, 'success', first.error);
  process.env.FAKE_CODEX_SWITCH = '1';
  try {
    const run2 = await runAndWait(project.id);
    assert.equal(run2.status, 'success', run2.error);
    assert.equal(run2.session_mode, 'fresh (resume failed)');
    assert.ok(run2.logs.some((l) => l.type === 'warning' && /Codex opened a new session instead of/.test(l.content)));
    assert.ok(run2.duration_ms < 20_000, `took ${run2.duration_ms} ms`);
    [a, b] = execStarts().slice(-2);
    assert.equal(a.resume, first.session_id);
    assert.equal(b.resume, null);
    assert.equal(getProject(project.id).session_id, run2.session_id);
  } finally {
    delete process.env.FAKE_CODEX_SWITCH;
  }
});

test('when ChatGPT forgets the progress entry, the app asks once in the same thread', async () => {
  const project = newProject('codex-forgetful', { task: 'Work on it. [fake:no-progress]' });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.ok(run.logs.some((l) => l.type === 'warning' && /Asking it to write one now/.test(l.content)));
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Progress written after reminder/);
  const [a, b] = execStarts().slice(-2);
  assert.equal(a.resume, null);
  assert.equal(b.resume, run.session_id);
  assert.match(b.prompt, /without appending a new entry/);
});

test('a message typed while ChatGPT works is handed over in the same thread', async () => {
  const project = newProject('codex-chat');
  const started = sendMessage(project.id, '[fake:wait=1500] [fake:echo] first');
  await sleep(300);
  assert.equal(sendMessage(project.id, '[fake:echo] second').queued, true);
  await waitIdle(project.id);
  const run = runRow(started.runId);
  assert.equal(run.status, 'success', run.error);
  assert.deepEqual(run.logs.filter((l) => l.type === 'assistant').map((l) => l.content), ['Echo 1: first', 'Echo 2: second']);
  assert.ok(run.logs.some((l) => l.type === 'user' && l.content === '[fake:echo] second'));
  assert.equal(run.logs.filter((l) => l.type === 'result' && l.content.startsWith('Finished')).length, 2);
  const [a, b] = execStarts().slice(-2);
  assert.equal(a.resume, null);
  assert.equal(b.resume, run.session_id);
  assert.match(b.prompt, /\[fake:echo\] second/);
});

test('Stop ends a ChatGPT run cleanly', async () => {
  const project = newProject('codex-stop', { task: 'Take your time. [fake:slow]' });
  const run = await runAndWait(project.id, { stopAfterMs: 2500 });
  assert.equal(run.status, 'stopped');
  assert.ok(run.duration_ms < 15_000, `stop took ${run.duration_ms} ms`);
  assert.ok(!run.logs.some((l) => /Slow work done/.test(l.content)));
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Session ended early \(run #\d+, stopped\)/);
});

test('the step limit ends a runaway ChatGPT run as limit reached', async () => {
  const project = newProject('codex-loop', { task: 'Loop. [fake:loop]', turn_limit: 3 });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /Step limit reached \(3 steps\)/);
  // The memory view and three commands; what Codex still reports while it is being stopped is not counted.
  assert.equal(run.turns, 4);
  assert.equal(run.logs.filter((l) => l.type === 'tool').length, 3);
});

test('a ChatGPT session that hangs or loops stops by itself, also without limits', async () => {
  const hanging = newProject('codex-hang', { task: 'Work. [fake:hang]' });
  updateProject(hanging.id, { turn_limit: 0, max_minutes: 0 });
  process.env.RUNNER_STUCK_MS = '1500';
  try {
    const run = await runAndWait(hanging.id);
    assert.equal(run.status, 'limit_reached', run.error);
    assert.match(run.error, /showed no sign of work for 2 seconds/);
    assert.ok(run.duration_ms < 20_000, `took ${run.duration_ms} ms`);
  } finally {
    delete process.env.RUNNER_STUCK_MS;
  }

  const looping = newProject('codex-loop-forever', { task: 'Loop. [fake:loop]' });
  updateProject(looping.id, { turn_limit: 0, max_minutes: 0 });
  const run = await runAndWait(looping.id);
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /did the same step 25 times in a row with the same result \("\$ cat index\.html"\)/);
});

test('a lost sign-in, the usage limit and other Codex problems are explained plainly', async () => {
  await codexStatus({ refresh: true });
  process.env.FAKE_CODEX_EXEC_AUTH = '0';
  try {
    const project = newProject('codex-401');
    const run = await runAndWait(project.id);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /not signed in with ChatGPT\. Under Settings → ChatGPT, press "Sign in"\. Then start the run again\./);
    assert.ok(!run.logs.some((l) => /Reconnecting/.test(l.content)));
  } finally {
    delete process.env.FAKE_CODEX_EXEC_AUTH;
  }

  const broken = newProject('codex-broken', { task: 'Work. [fake:fail]' });
  const run3 = await runAndWait(broken.id);
  assert.equal(run3.status, 'failed');
  assert.match(run3.error, /^Codex CLI reported a problem: The conversation is too long for the model\.$/);

  const limited = newProject('codex-usage', { task: 'Work. [fake:usage-limit]' });
  const run2 = await runAndWait(limited.id);
  assert.equal(run2.status, 'limit_reached');
  assert.match(run2.error, /ChatGPT account Main reached its usage limit\. (?:It resets (at|tomorrow at|on) [^.]*?\d\d:\d\d\.|Reset time unknown\.)/);
});

test('the icon next to the clock says when ChatGPT needs the owner', async () => {
  const { trayStatus } = await import('../src/status.js');
  const ready = { installed: true, loggedIn: true };
  const missing = trayStatus({ kimi: ready, codex: { installed: false, loggedIn: false } });
  assert.equal(missing.state, 'attention');
  assert.ok(missing.lines.some((l) => l.text === 'Codex CLI (ChatGPT) is not installed'));
  assert.ok(trayStatus({ kimi: ready, codex: { installed: true, loggedIn: false, message: 'x' } }).lines.some((l) => l.text === 'ChatGPT is not signed in'));
  assert.ok(!trayStatus({ kimi: ready, codex: ready }).lines.some((l) => /ChatGPT|Codex/.test(l.text)));
  assert.ok(!trayStatus({ kimi: ready, codex: null }).lines.some((l) => /ChatGPT|Codex/.test(l.text)), 'unknown is not reported as a problem');
});

test('the Install / Log in windows get valid PowerShell scripts that sign in with the app’s settings', { skip: process.platform !== 'win32' }, async () => {
  const parse = (script) => {
    const check = `$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(script, 'utf8').toString('base64')}'))
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($s, [ref]$null, [ref]$errors)
Write-Output "errors=$($errors.Count)"`;
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(check, 'utf16le').toString('base64')], { encoding: 'utf8' });
  };
  const odd = "C:\\Users\\O'Neil G\u00f6khan \u00e7\u011f\u0131\u015f\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
  for (const [action, cmd] of [['install', null], ['login', null], ['login', { command: 'C:\\Tools\\codex.exe', args: [] }], ['login', { command: process.execPath, args: [odd] }]]) {
    const script = `$Host.UI.RawUI.WindowTitle = 'Log in with ChatGPT'\n${codexSetupScript(action, cmd)}`;
    const r = parse(script);
    assert.match(r.stdout, /errors=0/, `${action} ${cmd?.args?.[0] ?? cmd?.command ?? ''}: ${r.stdout}${r.stderr}`);
    if (action === 'login') assert.match(script, /& \$exe @rest @base login/);
    else assert.doesNotMatch(script, /& \$exe @rest @base login/);
    if (action === 'install' || !cmd) assert.match(script, /install -g @openai\/codex@latest/);
  }

  // The window really passes the app's settings to "codex login", in the app's Codex home.
  const printer = path.join(tmp, 'print-args.mjs');
  fs.writeFileSync(printer, "console.log(JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME, key: process.env.OPENAI_API_KEY ?? null }));\n");
  const script = codexSetupScript('login', { command: process.execPath, args: [printer] });
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', env: { ...process.env, OPENAI_API_KEY: 'sk-test' } });
  const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
  assert.ok(line, r.stdout + r.stderr);
  const seen = JSON.parse(line);
  assert.equal(seen.home, codexHome());
  assert.equal(seen.key, null, 'no API key reaches the login');
  assert.equal(seen.args.at(-1), 'login');
  const settings = seen.args.filter((_, i) => seen.args[i - 1] === '-c');
  assert.ok(settings.some((s) => /^cli_auth_credentials_store="?file"?$/.test(s)), settings.join(' '));
  assert.ok(settings.includes('features.apps=false'));
});
