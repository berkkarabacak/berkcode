import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-kimi-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.FAKE_KIMI_STATE = tmp;
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-kimi.mjs', import.meta.url))]);
process.env.RUNNER_KIMI_QUIET_MS = '1500';
// Kimi's own record of each session (src/agents/kimiRecord.js): the fake writes it here, never into a real ~/.kimi-code.
process.env.KIMI_CODE_HOME = path.join(tmp, 'kimi-home');

const express = (await import('express')).default;
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { mountMemoryMcp, setServerPort, grantMemoryAccess } = await import('../src/mcpHttp.js');
const { createProject, getProject, setProjectFields, updateProject, effectiveLimits } = await import('../src/projects.js');
const { ensureStandardEntries, getEntry } = await import('../src/memory.js');
const { startRun, stopRun, activeRunId, sessionBudget } = await import('../src/runner.js');
const { setSetting } = await import('../src/settings.js');
const { kimiStatus, peekKimiStatus, invalidateKimiStatus } = await import('../src/agents/kimiInfo.js');
const { updateKimiModels } = await import('../src/agents/kimiModels.js');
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

function newProject(name, extra = {}) {
  const folder = path.join(tmp, name);
  fs.mkdirSync(folder, { recursive: true });
  const project = createProject({ name, folder, agent: 'kimi', task_prompt: extra.task ?? 'Keep going.', schedule: { type: 'interval', minutes: 30 } });
  if (extra.turn_limit) updateProject(project.id, { turn_limit: extra.turn_limit });
  ensureStandardEntries(project.id);
  return getProject(project.id);
}

async function runAndWait(projectId, { stopAfterMs } = {}) {
  const { runId } = startRun(projectId, 'manual');
  if (stopAfterMs) setTimeout(() => stopRun(projectId), stopAfterMs);
  for (let i = 0; i < 300 && activeRunId(projectId); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(activeRunId(projectId), null, 'run did not finish in time');
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  run.logs = db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(runId);
  return run;
}

test('the memory MCP endpoint serves the same tools, only while the run is open', async () => {
  const project = newProject('mcp-endpoint');
  const written = [];
  const grant = grantMemoryAccess({ projectId: project.id, changedBy: 'test', onWrite: (p) => written.push(p) });
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url)));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['memory', 'memory_search']);
  const created = await client.callTool({ name: 'memory', arguments: { command: 'create', path: '/memories/notes/x.md', file_text: 'hello' } });
  assert.match(created.content[0].text, /File created/);
  assert.deepEqual(written, ['/memories/notes/x.md']);
  const outside = await client.callTool({ name: 'memory', arguments: { command: 'view', path: '/etc/passwd' } });
  assert.equal(outside.isError, true);
  await client.close();
  grant.revoke();
  const res = await fetch(grant.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  assert.equal(res.status, 404);
});

test('Kimi follows its CLI line across sessions and falls back when a pin disappears', async () => {
  const p = newProject('kimi-upgrade');
  const first = await runAndWait(p.id);
  assert.equal(first.model, 'kimi-code/k3.1-pro');
  await kimiStatus({ refresh: true });
  process.env.FAKE_KIMI_UPGRADE = '1';
  try {
    assert.equal((await runAndWait(p.id)).session_id, first.session_id, 'a recent status is reused');
    invalidateKimiStatus();
    const next = await runAndWait(p.id);
    assert.equal(next.model, 'kimi-code/k3.2-pro');
    assert.notEqual(next.session_id, first.session_id);
    assert.equal(next.conversation_id, first.conversation_id);
    assert.equal((await runAndWait(p.id)).session_id, next.session_id);
    updateProject(p.id, { model: 'kimi-code/gone' });
    const fallback = await runAndWait(p.id);
    assert.equal(fallback.model, 'kimi-code/k3.2-pro');
    assert.equal((await runAndWait(p.id)).session_id, fallback.session_id);
    assert.equal(getProject(p.id).model, 'kimi-code/gone');
  } finally {
    delete process.env.FAKE_KIMI_UPGRADE;
    invalidateKimiStatus();
  }
});

test('Kimi updates its saved model list by itself after a check, not at every check', async () => {
  const calls = () => (fs.existsSync(path.join(tmp, 'web.jsonl')) ? fs.readFileSync(path.join(tmp, 'web.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : []);
  const until = async (ready, what) => {
    for (let i = 0; i < 200 && !ready(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(ready(), what);
  };
  const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  process.env.FAKE_KIMI_WEB = 'new';
  process.env.RUNNER_KIMI_MODEL_UPDATES = '1';
  try {
    assert.equal((await kimiStatus({ refresh: true })).loggedIn, true);
    await until(() => calls().length === 1 && peekKimiStatus() === null, 'a changed list drops the old check');
    assert.equal(calls()[0].home, process.env.KIMI_CODE_HOME);
    await until(() => gone(calls()[0].pid), 'the server is stopped');
    await kimiStatus({ refresh: true });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(calls().length, 1);

    const command = { command: process.execPath, args: JSON.parse(process.env.RUNNER_KIMI_COMMAND).slice(1) };
    const update = (mode) => updateKimiModels(command, { cwd: path.join(tmp, 'update'), env: { ...process.env, FAKE_KIMI_WEB: mode } });
    assert.equal(await update('same'), false);
    assert.equal(await update('early'), true);
    await assert.rejects(update('failed'), /could not read its model list: offline/);
    await assert.rejects(update('silent'), /stopped \(code 1\)/);
  } finally {
    delete process.env.FAKE_KIMI_WEB;
    delete process.env.RUNNER_KIMI_MODEL_UPDATES;
    invalidateKimiStatus();
  }
});

test('a Kimi run uses the shared memory, records its work and picks K3.1 Pro with max thinking', async () => {
  const project = newProject('kimi-site');
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.agent, 'kimi');
  assert.equal(run.model, 'kimi-code/k3.1-pro');
  assert.equal(run.effort, 'max');
  assert.equal(run.cost_usd, null);
  assert.equal(run.session_mode, 'fresh');
  assert.deepEqual(JSON.parse(run.changed_files).added, ['hello.txt']);
  assert.ok(JSON.parse(run.memory_written).includes('/memories/progress.md'));
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Fake session work/);
  assert.ok(run.logs.some((l) => l.type === 'memory' && /Memory view: \/memories/.test(l.content)));
  assert.ok(run.logs.some((l) => l.type === 'assistant' && /recorded progress/.test(l.content)));
  assert.ok(run.logs.some((l) => l.type === 'prompt' && /mcp__agent_memory__memory/.test(l.content)));
  const after = getProject(project.id);
  assert.match(after.session_id, /^session_fake_/);
  assert.equal(after.runs_on_session, 1);
  const history = db.prepare("SELECT changed_by FROM memory_history WHERE project_id = ? AND path = '/memories/progress.md' ORDER BY id DESC LIMIT 1").get(project.id);
  assert.equal(history.changed_by, `run #${run.id}`);
});

test('the next Kimi run continues the same session without replaying old history into the log', async () => {
  const project = getProject(db.prepare("SELECT id FROM projects WHERE name = 'kimi-site'").get().id);
  const before = JSON.parse(fs.readFileSync(path.join(tmp, 'sessions.json'), 'utf8')).loads;
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.session_mode, 'resumed');
  assert.equal(run.session_id, project.session_id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'sessions.json'), 'utf8')).loads, before + 1);
  assert.ok(!run.logs.some((l) => /REPLAYED OLD HISTORY/.test(l.content)));
  assert.equal(getProject(project.id).runs_on_session, 2);
});

test('after the project folder moves, the next run starts a fresh session instead of continuing the old one', async () => {
  const project = newProject('kimi-moving');
  const first = await runAndWait(project.id);
  assert.equal(first.status, 'success', first.error);
  assert.equal(getProject(project.id).session_folder, project.folder);

  const moved = path.join(tmp, 'kimi-moving (new place)');
  fs.renameSync(project.folder, moved);
  updateProject(project.id, { folder: moved });
  const second = await runAndWait(project.id);
  assert.equal(second.status, 'success', second.error);
  assert.equal(second.session_mode, 'fresh');
  assert.notEqual(second.session_id, first.session_id);
  assert.ok(second.logs.some((l) => /the project folder has moved/.test(l.content)));
  assert.equal(getProject(project.id).session_folder, moved);

  const third = await runAndWait(project.id);
  assert.equal(third.session_mode, 'resumed');
  assert.equal(third.session_id, second.session_id);
});

test('a missing Kimi session falls back to a fresh session', async () => {
  const project = newProject('kimi-lost-session');
  setProjectFields(project.id, { session_id: 'session_that_does_not_exist', runs_on_session: 1 });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.session_mode, 'fresh (resume failed)');
  assert.notEqual(run.session_id, 'session_that_does_not_exist');
});

test('when Kimi forgets the progress entry, the app asks once in the same session', async () => {
  const project = newProject('kimi-forgetful', { task: 'Work on it. [fake:no-progress]' });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.ok(run.logs.some((l) => l.type === 'warning' && /Asking it to write one now/.test(l.content)));
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Progress written after reminder/);
});

test('when Kimi keeps working in a new turn by itself, the app waits for it instead of cutting it off', async () => {
  const project = newProject('kimi-continues', { task: 'Work on it. [fake:continues]' });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'success', run.error);
  assert.ok(!run.logs.some((l) => /Asking it to write one now/.test(l.content)), 'no reminder should be needed');
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Finished in a second turn/);
  assert.ok(run.logs.some((l) => l.type === 'assistant' && /second turn/.test(l.content)));
  assert.match(run.summary, /second turn/);
});

test('while a session runs, the icon next to the clock says what is being worked on', async () => {
  const { trayStatus } = await import('../src/status.js');
  const project = newProject('kimi-tray', { task: 'Take your time. [fake:slow]' });
  const done = runAndWait(project.id, { stopAfterMs: 2500 });
  await new Promise((r) => setTimeout(r, 1200));
  const busy = trayStatus({ kimi: { installed: true, loggedIn: true } });
  assert.equal(busy.state, 'working');
  assert.match(busy.tooltip, /^Claude Agent Runner\nWorking on kimi-tray$/);
  assert.match(busy.lines[0].text, /^Working on kimi-tray \(since \d\d:\d\d\)$/);
  await done;
  assert.notEqual(trayStatus({ kimi: { installed: true, loggedIn: true } }).state, 'working');
});

test('Stop ends a Kimi run cleanly', async () => {
  const project = newProject('kimi-stop', { task: 'Take your time. [fake:slow]' });
  const run = await runAndWait(project.id, { stopAfterMs: 2500 });
  assert.equal(run.status, 'stopped');
  assert.ok(run.duration_ms < 15_000, `stop took ${run.duration_ms} ms`);
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Session ended early \(run #\d+, stopped\)/);
});

test('the step limit ends a runaway Kimi run as limit reached', async () => {
  // Distinct steps keep the separate repeated-step detector out of this test
  // even when a busy process receives a whole batch of steps before cancelling.
  const project = newProject('kimi-loop', { task: 'Keep reading. [fake:many]', turn_limit: 3 });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /Step limit reached \(3 steps\)/);
  assert.ok(run.logs.some((l) => l.type === 'warning' && /The step limit \(3 steps\) was reached/.test(l.content)));
});

test('0 means no limit: a long Kimi run is not stopped, and Claude without a budget keeps the monthly cap', async () => {
  const project = newProject('kimi-no-limit', { task: 'Many steps. [fake:many]' });
  updateProject(project.id, { turn_limit: 0, max_minutes: 0 });
  const limits = effectiveLimits(getProject(project.id));
  assert.equal(limits.maxTurns, null);
  assert.equal(limits.maxMinutes, null);
  const run = await runAndWait(project.id);
  assert.notEqual(run.status, 'limit_reached', run.error);
  assert.ok(run.turns >= 100, `all the steps ran: ${run.turns}`);

  // The defaults in Settings can be "no limit" too; a project without its own limit follows them.
  const other = newProject('kimi-default-no-limit');
  setSetting('default_turn_limit', 0);
  try {
    assert.equal(effectiveLimits(getProject(other.id)).maxTurns, null);
  } finally {
    setSetting('default_turn_limit', 50);
  }
  assert.equal(effectiveLimits(getProject(other.id)).maxTurns, 50);

  const claude = createProject({ name: 'claude-budget', folder: path.join(tmp, 'claude-budget'), agent: 'claude', schedule: { type: 'daily', time: '09:00' } });
  updateProject(claude.id, { budget_usd: 0 });
  const capped = sessionBudget(getProject(claude.id));
  assert.equal(capped.fromCap, true, 'no budget per run: what is left of the monthly cap');
  assert.ok(capped.budgetUsd > 0 && capped.budgetUsd <= 100, String(capped.budgetUsd));
  updateProject(claude.id, { budget_usd: 2 });
  assert.deepEqual(sessionBudget(getProject(claude.id)), { budgetUsd: 2, fromCap: false });
  assert.deepEqual(sessionBudget(getProject(project.id)), { budgetUsd: null, fromCap: false }, 'Kimi has no dollar budget');
});

test('without limits, a Kimi run that does the same thing over and over is stopped as stuck in a loop', async () => {
  const project = newProject('kimi-same-step', { task: 'Loop. [fake:loop]' });
  updateProject(project.id, { turn_limit: 0, max_minutes: 0 });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /did the same step 25 times in a row with the same result \("Read index\.html"\), so it seemed stuck in a loop and the session was stopped/);
  // The stop is asked for right at the 25th time: the warning follows that step in the log. How many more steps the
  // stand-in reports before the cancel reaches it depends on the machine's speed, so that is not counted.
  const warningAt = run.logs.findIndex((l) => l.type === 'warning' && /It seems stuck in a loop, so the session is being stopped/.test(l.content));
  assert.ok(warningAt > 0, 'the loop is reported in the log');
  const stepsBefore = run.logs.slice(0, warningAt).filter((l) => l.type === 'tool' && /Read index\.html/.test(l.content)).length;
  assert.equal(stepsBefore, 25, `stopped right after the 25th time: ${stepsBefore} steps before the stop`);
  assert.ok(run.turns >= 25, `${run.turns} steps`);
  assert.match(getEntry(project.id, '/memories/progress.md').content, /Session ended early \(run #\d+, limit reached\)/);

  // 0 in Settings turns the check off: the same loop runs to its end.
  setSetting('loop_repeats', 0);
  try {
    const free = await runAndWait(project.id);
    assert.notEqual(free.status, 'limit_reached', free.error);
    assert.ok(free.turns >= 100, `all the steps ran: ${free.turns}`);
  } finally {
    setSetting('loop_repeats', 25);
  }
});

test('a Kimi run with no sign of work for too long is stopped as stuck, also when Kimi ignores the cancel', async () => {
  process.env.RUNNER_STUCK_MS = '2000';
  process.env.RUNNER_HARD_STOP_MS = '1000';
  try {
    // A command that never ends (like a server started in the foreground): Kimi ends the turn when it is cancelled.
    const project = newProject('kimi-hang', { task: 'Start the site. [fake:hang]' });
    const run = await runAndWait(project.id);
    assert.equal(run.status, 'limit_reached', run.error);
    assert.equal(run.error, 'The agent showed no sign of work for 2 seconds, so it seemed stuck and the session was stopped.');
    assert.ok(run.logs.some((l) => l.type === 'warning' && /No sign of work from the agent for 2 seconds\. It seems stuck/.test(l.content)));
    assert.ok(run.duration_ms < 10_000, `stopped soon: ${run.duration_ms} ms`);

    // Kimi itself hangs and ignores the cancel: its process is ended, and the session still ends the same way.
    const hard = newProject('kimi-hang-hard', { task: 'Start the site. [fake:hang-hard]' });
    const run2 = await runAndWait(hard.id);
    assert.equal(run2.status, 'limit_reached', run2.error);
    assert.match(run2.error, /no sign of work for 2 seconds, so it seemed stuck/);
    assert.ok(run2.duration_ms < 15_000, `stopped soon: ${run2.duration_ms} ms`);
  } finally {
    delete process.env.RUNNER_STUCK_MS;
    delete process.env.RUNNER_HARD_STOP_MS;
  }
});

test('a logged-out Kimi gives a clear message', async () => {
  const project = newProject('kimi-logged-out');
  process.env.FAKE_KIMI_AUTH = '1';
  try {
    const run = await runAndWait(project.id);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /not signed in.*Settings → Kimi.*Sign in/);
  } finally {
    delete process.env.FAKE_KIMI_AUTH;
  }
});

// Kimi Code CLI 2.8 ends a turn that failed as a normal end over ACP, with no word: only its own record says why.
test("a Kimi turn that failed is a failed session with Kimi's own reason, though ACP said it ended normally", async () => {
  const project = newProject('kimi-turn-fails', { task: 'Work on it. [fake:kimi-turn-fails]' });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'Kimi Code CLI reported a problem: Internal server error');
  assert.ok(!run.logs.some((l) => l.type === 'result'), 'no "Finished" line');
});

test('a Kimi session that ends at once, with no step, no word and no reason, is a failed session, not a success', async () => {
  const project = newProject('kimi-silent', { task: 'Work on it. [fake:kimi-silent]' });
  const run = await runAndWait(project.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error, "Kimi ended the session without doing any work or replying, and gave no reason. If it happens again, check Kimi's usage and sign-in under Settings → Kimi.");
  assert.equal(run.turns, 0);
  assert.ok(!run.logs.some((l) => l.type === 'result'), 'no "Finished" line');
});

test('the readiness check answers at once: an answer older than 10 minutes comes back while Kimi is asked again in the background', async (t) => {
  const first = await kimiStatus({ refresh: true });
  assert.equal(first.loggedIn, true, first.message);
  assert.equal(await kimiStatus(), first);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  process.env.FAKE_KIMI_AUTH = '1';
  try {
    t.mock.timers.tick(11 * 60_000);
    assert.equal(await kimiStatus(), first, 'the last known answer, without waiting for Kimi');
    for (let i = 0; i < 100 && peekKimiStatus() === first; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(peekKimiStatus().loggedIn, false, 'meanwhile Kimi was asked again, and its new answer is kept');
    assert.equal(await kimiStatus(), peekKimiStatus(), 'which the next page gets at once');
  } finally {
    delete process.env.FAKE_KIMI_AUTH;
    t.mock.timers.reset();
    invalidateKimiStatus();
  }
});

test('the Install / Log in windows get valid PowerShell scripts', { skip: process.platform !== 'win32' }, async () => {
  const { spawnSync } = await import('node:child_process');
  const { kimiSetupScript } = await import('../src/agents/kimiInfo.js');
  const odd = "C:\\Users\\O'Neil G\u00f6khan \u00e7\u011f\u0131\u015f\\.kimi-code\\bin\\kimi.exe";
  for (const [action, kimiPath] of [['install', null], ['login', null], ['login', odd], ['install', odd]]) {
    const script = `$Host.UI.RawUI.WindowTitle = 'Install Kimi Code CLI'\n${kimiSetupScript(action, kimiPath)}`;
    const check = `$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(script, 'utf8').toString('base64')}'))
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($s, [ref]$null, [ref]$errors)
Write-Output "errors=$($errors.Count)"`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(check, 'utf16le').toString('base64')], { encoding: 'utf8' });
    assert.match(r.stdout, /errors=0/, `${action} ${kimiPath ?? ''}: ${r.stdout}${r.stderr}`);
    if (action === 'login') assert.match(script, /& \$kimi login/);
    else assert.doesNotMatch(script, /& \$kimi login/);
    if (action === 'install') assert.match(script, /irm https:\/\/code\.kimi\.com\/kimi-code\/install\.ps1 \| iex/);
  }
});

test('the agent of a project is fixed and an interval schedule is required to be regular', async () => {
  const { scheduleToCron, describeSchedule, INTERVAL_MINUTES } = await import('../src/scheduler.js');
  assert.equal(scheduleToCron({ type: 'interval', minutes: 15 }), '*/15 * * * *');
  assert.equal(scheduleToCron({ type: 'interval', minutes: 60 }), '0 * * * *');
  assert.equal(scheduleToCron({ type: 'interval', minutes: 360 }), '0 */6 * * *');
  assert.throws(() => scheduleToCron({ type: 'interval', minutes: 45 }));
  assert.equal(describeSchedule({ type: 'interval', minutes: 30 }), 'Every 30 minutes');
  assert.equal(describeSchedule({ type: 'interval', minutes: 120 }), 'Every 2 hours');
  assert.ok(INTERVAL_MINUTES.every((m) => (m < 60 ? 60 % m === 0 : 1440 % m === 0)));
  assert.throws(() => createProject({ name: 'x', folder: tmp, agent: 'gpt' }), /Choose which agent/);
});

test("Kimi's errors: a usage limit, or a problem that is not about the model, is never taken for a model the plan cannot use", async () => {
  const { explainKimiError } = await import('../src/agents/kimi.js');
  const model = 'kimi-code/k3.1-pro';
  const notModel = [
    // The usage limit itself says "upgrade your plan".
    "You've reached your monthly usage limit for this billing cycle. Your quota will reset in the next cycle. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/settings/subscription?tab=quota",
    'Service not available right now, try again later',
    'HTTP 401: invalid token',
    'HTTP 403: request blocked',
    'Rate limited for your plan',
  ];
  for (const message of notModel) {
    const e = explainKimiError(new Error(message), model);
    assert.notEqual(e.code, 'model', message);
    assert.equal(e.fatal, false, message);
  }
  for (const message of [
    'HTTP 403: the model kimi-code/k3.1-pro is not available on your plan',
    'Model kimi-code/k3.1-pro requires a higher membership',
    'The requested model is not supported',
  ]) {
    const e = explainKimiError(new Error(message), model);
    assert.equal(e.code, 'model', message);
    assert.equal(e.fatal, true, message);
    assert.match(e.text, /could not use the model "kimi-code\/k3\.1-pro"/);
  }
  assert.equal(explainKimiError(new Error('HTTP 403: the model is not available on your plan'), null).code, 'error', 'no model chosen: not about a model');
});

// A model error marks Kimi as unable to work and holds the queue: only for a lasting one (follow-up to PR #50).
test("Kimi's errors: a model that is busy or overloaded for now is an ordinary failure, not a model the plan cannot use", async () => {
  const { explainKimiError } = await import('../src/agents/kimi.js');
  const model = 'kimi-code/k3.1-pro';
  for (const message of [
    'The model is not available right now. Please try again later.',
    'Model overloaded (503): the model is not available at the moment.',
    'HTTP 502: model kimi-code/k3.1-pro is not available',
    'The model is temporarily not available on your plan.',
    'Model busy: not available, retry in a minute.',
  ]) {
    const e = explainKimiError(new Error(message), model);
    assert.deepEqual([e.code, e.fatal], ['error', false], message);
    assert.equal(e.text, `Kimi Code CLI reported a problem: ${message}`);
  }
});

// Kimi adds "or try again later" to a plan that refuses the model too: that refusal lasts (follow-up to PR #51).
test("Kimi's errors: a 401/403 or a plan that refuses the model stays a model error, even when it says try again later", async () => {
  const { explainKimiError } = await import('../src/agents/kimi.js');
  const { kimiUsageLimit } = await import('../src/agents/usageLimit.js');
  const model = 'kimi-code/k3.1-pro';
  for (const message of [
    '403 - The model kimi-code/k3.1-pro is not available for your current plan. Please upgrade your membership or try again later.',
    'The model kimi-code/k3.1-pro is not available for your current plan. Please upgrade your membership or try again later.',
    'HTTP 401: the model kimi-code/k3.1-pro is not allowed for this account, try again later',
  ]) {
    const e = explainKimiError(new Error(message), model);
    assert.deepEqual([e.code, e.fatal], ['model', true], message);
    assert.equal(e.text, 'Your Kimi plan could not use the model "kimi-code/k3.1-pro". Choose another model in the project\'s Setup tab.');
  }
  // A usage limit with the same words stays a usage limit (never a model the plan cannot use).
  const limit = "You've reached your weekly usage limit for the model kimi-code/k3.1-pro. Upgrade your membership or try again later (403).";
  assert.ok(kimiUsageLimit(new Error(limit)));
  assert.deepEqual([explainKimiError(new Error(limit), model).code, explainKimiError(new Error(limit), model).fatal], ['error', false]);
});

// fix/test-flakes: the fake Kimi processes of one test share one state file. Two that started a session at the same
// moment both read the same count, so they got the same id and one entry was lost: one project's files and notes then
// went into the other's folder and memory. Every change of that file is now one locked step.
test('two fake Kimi processes that start sessions at the same moment get an id each, and every session is kept', async () => {
  const state = fs.mkdtempSync(path.join(tmp, 'shared-state-'));
  const fake = fileURLToPath(new URL('./fixtures/fake-kimi.mjs', import.meta.url));
  const perProcess = 25;
  const kimis = ['a', 'b'].map((name) => {
    const child = spawn(process.execPath, [fake, 'acp'], { env: { ...process.env, FAKE_KIMI_STATE: state }, stdio: ['pipe', 'pipe', 'pipe'] });
    const kimi = { child, answers: new Map(), errors: '', cwd: path.join(state, name), exited: once(child, 'exit') };
    child.stderr.on('data', (d) => { kimi.errors += d; });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id != null) kimi.answers.set(msg.id, msg);
    });
    return kimi;
  });
  const answered = async (count) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
      if (kimis.every((k) => k.answers.size >= count)) return;
    }
    assert.fail(`the fake Kimi processes did not answer\n${kimis.map((k) => k.errors).join('\n')}`);
  };
  try {
    // Both are started and waiting, then both get all their requests at the same moment.
    for (const k of kimis) k.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} })}\n`);
    await answered(1);
    const creates = (k) => Array.from({ length: perProcess }, (_, i) => `${JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'session/new', params: { cwd: k.cwd, mcpServers: [] } })}\n`).join('');
    const batches = kimis.map(creates);
    kimis.forEach((k, i) => k.child.stdin.write(batches[i]));
    await answered(perProcess + 1);
    const created = kimis.map((k) => [...k.answers.values()].filter((m) => m.id > 0).map((m) => {
      assert.equal(m.error, undefined, JSON.stringify(m.error));
      return m.result.sessionId;
    }));
    assert.equal(new Set(created.flat()).size, 2 * perProcess, 'no two sessions share an id');
    const kept = JSON.parse(fs.readFileSync(path.join(state, 'sessions.json'), 'utf8')).sessions;
    assert.equal(Object.keys(kept).length, 2 * perProcess, 'no session was written over');
    kimis.forEach((k, i) => created[i].forEach((id) => assert.equal(kept[id].cwd, k.cwd, 'each session keeps the folder it was started in')));
    assert.deepEqual(fs.readdirSync(state).filter((f) => f.endsWith('.lock')), [], 'no lock is left behind');
  } finally {
    for (const k of kimis) {
      k.child.stdin.end();
      if (!(await Promise.race([k.exited.then(() => true), new Promise((r) => setTimeout(r, 2000, false))]))) k.child.kill();
    }
  }
});
