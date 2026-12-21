// feat/idle-projects: whether a project has nothing to do, since when and why (src/idle.js), the "project-idle" event,
// and Claude Code's wait_for_idle. Fake agents only (test/fixtures): no real CLI and no real OpenRouter.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { desktopScriptAuth } from './fixtures/mcp-auth.mjs';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-idle-'));
const baseEnv = { ...process.env };
const fakeAgents = {
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, fixture('fake-agy.mjs')]),
  RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
  // Nothing listens there: OpenRouter is never reached for real.
  RUNNER_OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1',
};

/** The fake agents' homes and state for one app (this process, or a server it starts). */
function agentHomes(dir) {
  const agyHome = path.join(dir, 'agy');
  fs.mkdirSync(path.join(agyHome, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
  return {
    RUNNER_DATA_DIR: path.join(dir, 'data'),
    RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
    RUNNER_SERVER: '',
    RUNNER_LAUNCHER: '',
    RUNNER_CODEX_HOME: path.join(dir, 'main-codex'),
    KIMI_CODE_HOME: path.join(dir, 'main-kimi'),
    RUNNER_ANTIGRAVITY_HOME: agyHome,
    HOME: path.join(dir, 'home'),
    FAKE_CODEX_STATE: dir,
    FAKE_KIMI_STATE: dir,
    FAKE_AGY_STATE: dir,
    RUNNER_KIMI_QUIET_MS: '100',
    // No other agent takes a project's work unless a test turns it on.
    RUNNER_AUTO_STAND_IN: 'off',
  };
}

const local = path.join(tmp, 'local');
Object.assign(process.env, fakeAgents, agentHomes(local));

const { db, now: dbNow } = await import('../src/db.js');
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, getProject } = await import('../src/projects.js');
const runner = await import('../src/runner.js');
const { activeRunId, clearQueue, noteIfIdle, queueMessage, removeQueued, sendMessage, sendNextQueued } = runner;
const { setSetting } = await import('../src/settings.js');
const { memoryStore } = await import('../src/memory.js');
const { PLAN_TEMPLATE } = await import('../src/templates.js');
const { HELD_WAITING_PREFIX } = await import('../src/availability.js');
const { idleFacts, idleProjects, planCounts } = await import('../src/idle.js');
const { bus } = await import('../src/events.js');

const app = express();
app.use(express.json());
mountMemoryMcp(app);
const memoryServer = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
setServerPort(memoryServer.address().port);

const HOUR = 3_600_000;
const MINUTE = 60_000;
let projectCount = 0;
const children = [];
let server, base, client;

after(async () => {
  // Close the MCP stream while its server can still answer. Killing the server
  // first can leave the client's reconnect timer running during teardown.
  await client?.close();
  for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM runs WHERE status = 'running'").get(); i++) await sleep(50);
  await new Promise((resolve) => memoryServer.close(resolve));
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await exited;
    }
  }
  db.close();
  removeFolder(tmp);
});

function project(agent = 'kimi', data = {}) {
  const name = `idle-${agent}-${++projectCount}`;
  const folder = path.join(local, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ agent, name, folder, timezone: 'UTC', schedule: { type: 'interval', minutes: 30 }, ...data });
}

const plan = (p, text) => memoryStore(p.id, { changedBy: 'test' }).save('/memories/plan.md', text);
const iso = (ms) => new Date(ms).toISOString();

/** A finished session of the project, as the runner leaves it. */
function addRun(p, { status = 'success', startedAt, endedAt, trigger = 'chat', by = {} }) {
  const res = db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, agent, started_by_kind, started_by, started_by_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.id, trigger, startedAt, endedAt, status, p.agent, by.kind ?? null, by.name ?? null, by.id ?? null);
  return Number(res.lastInsertRowid);
}

function addQueued(p, text, heldReason = null) {
  const res = db.prepare('INSERT INTO chat_queue(project_id, text, created_at, held_reason) VALUES (?, ?, ?, ?)').run(p.id, text, dbNow(), heldReason);
  return Number(res.lastInsertRowid);
}

/** The 'project-idle' events for `projectId` while `fn` runs (and `ms` after it). */
async function idleEvents(projectId, fn, ms = 0) {
  const seen = [];
  const listener = (ev) => {
    if (ev.type === 'project-idle' && ev.data?.projectId === projectId) seen.push(ev.data);
  };
  bus.on('event', listener);
  try {
    await fn();
    if (ms) await sleep(ms);
  } finally {
    bus.off('event', listener);
  }
  return seen;
}

async function until(check, what, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// ---------- Idle facts ----------

test('idle facts: since when, the plan counts, and each reason in order', () => {
  const now = Date.now();
  const p = project();
  let facts = idleFacts(getProject(p.id), { now });
  assert.deepEqual(Object.keys(facts), [
    'working', 'idle', 'idle_since', 'idle_minutes', 'idle_reason', 'open_plan_steps', 'blocked_plan_steps', 'held_messages', 'waiting_messages',
  ]);
  assert.equal(facts.working, false);
  assert.equal(facts.idle, true);
  assert.equal(facts.idle_since, getProject(p.id).created_at, 'never worked: idle since it was made');
  assert.equal(facts.idle_reason, 'waiting for a task');

  // The untouched starter plan counts as no plan.
  plan(p, PLAN_TEMPLATE);
  assert.deepEqual(planCounts(p.id), { open: 0, blocked: 0, done: 0, total: 0, starter: true });
  assert.equal(idleFacts(getProject(p.id), { now }).open_plan_steps, 0);
  assert.equal(idleFacts(getProject(p.id), { now }).idle_reason, 'waiting for a task');

  // A plan with open steps, a finished session: since its end (a later skipped one does not count).
  plan(p, '# Plan\n\n- [x] One\n- [~] Two\n- [ ] Three\n- [!] Four\n');
  addRun(p, { startedAt: iso(now - 3 * HOUR), endedAt: iso(now - 2 * HOUR) });
  addRun(p, { status: 'skipped', startedAt: iso(now - HOUR), endedAt: iso(now - HOUR) });
  facts = idleFacts(getProject(p.id), { now });
  assert.equal(facts.idle_since, iso(now - 2 * HOUR));
  assert.equal(facts.idle_minutes, 120);
  assert.equal(facts.open_plan_steps, 2);
  assert.equal(facts.blocked_plan_steps, 1);
  assert.equal(facts.idle_reason, 'waiting for a task');

  // The last session's outcome (the plan still has open steps).
  for (const [status, reason] of [['failed', 'last session failed'], ['stopped', 'last session was stopped'], ['limit_reached', 'last session hit a limit']]) {
    addRun(p, { status, startedAt: iso(now - 50 * MINUTE), endedAt: iso(now - 40 * MINUTE) });
    assert.equal(idleFacts(getProject(p.id), { now }).idle_reason, reason);
  }
  assert.equal(idleFacts(getProject(p.id), { now }).idle_since, iso(now - 40 * MINUTE));

  // The plan comes before the last session.
  plan(p, '# Plan\n\n- [x] One\n- [!] Two\n');
  assert.equal(idleFacts(getProject(p.id), { now }).idle_reason, 'only blocked plan steps');
  plan(p, '# Plan\n\n- [x] One\n- [x] Two\n');
  assert.equal(idleFacts(getProject(p.id), { now }).idle_reason, 'plan is done');

  // A message that waits for an agent comes before the plan, and a held message before that.
  addQueued(p, 'Later', `${HELD_WAITING_PREFIX}Kimi: out of usage until Wed 10 Dec, 09:00.`);
  facts = idleFacts(getProject(p.id), { now });
  assert.equal(facts.idle, true, 'messages that wait for an agent do not keep a project busy');
  assert.equal(facts.waiting_messages, 1);
  assert.equal(facts.held_messages, 0);
  assert.equal(facts.idle_reason, 'waiting for Kimi to be back');
  addQueued(p, 'Held', 'Not sent, because you pressed Stop.');
  facts = idleFacts(getProject(p.id), { now });
  assert.equal(facts.held_messages, 1);
  assert.equal(facts.idle_reason, 'messages are held: Not sent, because you pressed Stop.');

  // A message for its turn: not idle any more.
  addQueued(p, 'Next');
  facts = idleFacts(getProject(p.id), { now });
  assert.equal(facts.idle, false);
  assert.equal(facts.working, false);
  assert.equal(facts.idle_since, null);
  assert.equal(facts.idle_minutes, null);
  assert.equal(facts.idle_reason, null);
  assert.equal(facts.open_plan_steps, 0);
  db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(p.id);
});

test('idle facts: waiting for the project\'s agent to be back, with the time', () => {
  const now = Date.now();
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', []);
  try {
    const p = project('codex');
    db.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'codex'").run(now + 3 * HOUR);
    assert.match(idleFacts(getProject(p.id), { now }).idle_reason, /^waiting for ChatGPT to be back \(until (today|tomorrow) \d\d:\d\d\)$/);
    db.prepare("UPDATE agent_accounts SET reset_known = 0 WHERE agent = 'codex'").run();
    assert.match(idleFacts(getProject(p.id), { now }).idle_reason, /^waiting for ChatGPT to be back \(the app tries again /);
  } finally {
    db.prepare("UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE agent = 'codex'").run();
    setSetting('auto_stand_in', false);
    setSetting('stand_in_order', ['codex', 'antigravity', 'kimi']);
  }
});

test('idle projects: worked in the last 14 days, not busy, longest idle first, at most 20', () => {
  const now = Date.now();
  const old = project();
  addRun(old, { startedAt: iso(now - 20 * 24 * HOUR), endedAt: iso(now - 20 * 24 * HOUR + MINUTE) });
  const early = project();
  addRun(early, { startedAt: iso(now - 5 * HOUR), endedAt: iso(now - 4 * HOUR) });
  const late = project();
  addRun(late, { startedAt: iso(now - 2 * HOUR), endedAt: iso(now - HOUR) });
  const busy = project();
  addRun(busy, { startedAt: iso(now - 9 * HOUR), endedAt: iso(now - 8 * HOUR) });
  addQueued(busy, 'Waits for its turn');
  const ids = idleProjects([old, early, late, busy].map((p) => getProject(p.id)), { now }).map((p) => p.id);
  assert.deepEqual(ids, [early.id, late.id]);
  const many = Array.from({ length: 22 }, () => project());
  many.forEach((p, i) => addRun(p, { startedAt: iso(now - HOUR), endedAt: iso(now - HOUR + i * 1000) }));
  const listed = idleProjects(many.map((p) => getProject(p.id)), { now });
  assert.equal(listed.length, 20);
  assert.equal(listed[0].id, many[0].id);
  assert.equal(listed[0].keep_going, false);
  db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(busy.id);
});

// ---------- The "project-idle" event ----------

test('project-idle: when the last message for its turn is taken out, and not for a held one or a busy project', async () => {
  const p = project();
  const held = addQueued(p, 'Held', 'Not sent, because you pressed Stop.');
  assert.deepEqual(await idleEvents(p.id, () => removeQueued(p.id, held)), [], 'a held message left it idle already');
  const one = addQueued(p, 'One');
  addQueued(p, 'Two');
  assert.deepEqual(await idleEvents(p.id, () => removeQueued(p.id, one)), [], 'another message still waits for its turn');
  assert.deepEqual(await idleEvents(p.id, () => clearQueue(p.id)), [{ projectId: p.id }]);
  assert.equal(noteIfIdle(p.id), true);
  addQueued(p, 'Three');
  assert.equal(noteIfIdle(p.id), false, 'not while a message waits for its turn');
  clearQueue(p.id);
});

test('project-idle: when the next queued message cannot be sent', async () => {
  const p = project();
  // A retired agent cannot start: the message is held and the project is idle.
  db.prepare("UPDATE projects SET agent = 'gemini' WHERE id = ?").run(p.id);
  queueMessage(p.id, 'Hello');
  const seen = await idleEvents(p.id, () => assert.equal(sendNextQueued(p.id), null));
  assert.deepEqual(seen, [{ projectId: p.id }]);
  assert.match(idleFacts(getProject(p.id)).idle_reason, /^messages are held: Not sent: Gemini was removed/);
});

test('project-idle: when interrupted work cannot go on after a restart', async () => {
  const p = project();
  db.prepare("UPDATE projects SET agent = 'gemini' WHERE id = ?").run(p.id);
  db.prepare(`INSERT INTO runs(project_id, trigger, started_at, status, agent, user_message) VALUES (?, 'chat', ?, 'running', 'gemini', 'Hi')`)
    .run(p.id, dbNow());
  addQueued(p, 'After it');
  const seen = await idleEvents(p.id, () => runner.recoverInterruptedRuns());
  assert.deepEqual(seen, [{ projectId: p.id }]);
  const facts = idleFacts(getProject(p.id));
  assert.equal(facts.idle, true);
  assert.equal(facts.idle_reason, `messages are held: ${runner.HELD_FAILED}`);
});

test('project-idle: once a session ends with nothing left to do, not while messages still wait', async () => {
  const p = project('kimi');
  plan(p, '# Plan\n\n- [ ] Build it\n');
  const order = [];
  const listener = (ev) => {
    if (ev.data?.projectId !== p.id) return;
    if (ev.type === 'project-idle') order.push(['idle', activeRunId(p.id), db.prepare('SELECT COUNT(*) AS n FROM chat_queue WHERE project_id = ?').get(p.id).n]);
    if (ev.type === 'run-updated' && ev.data.status !== 'running') order.push(['ended', ev.data.status]);
  };
  bus.on('event', listener);
  try {
    const started = sendMessage(p.id, '[fake:wait=600] [fake:echo] one', {});
    assert.equal(started.status, 'running');
    sendMessage(p.id, '[fake:echo] two', { newConversation: true });
    await until(() => order.some(([kind]) => kind === 'idle'), 'the project to become idle');
    await sleep(500);
  } finally {
    bus.off('event', listener);
  }
  const runs = db.prepare("SELECT status FROM runs WHERE project_id = ? AND status != 'skipped' ORDER BY id").all(p.id);
  assert.deepEqual(runs.map((r) => r.status), ['success', 'success'], 'the second message started its own session');
  assert.deepEqual(order, [['ended', 'success'], ['ended', 'success'], ['idle', null, 0]], 'idle only after the last session');
  const facts = idleFacts(getProject(p.id));
  assert.equal(facts.idle, true);
  assert.ok(Date.parse(facts.idle_since) > Date.now() - 30_000);
  assert.equal(facts.open_plan_steps, 1);
});

// ---------- wait_for_idle (the real server, spoken to like Claude Code does) ----------

/**
 * Starts the app and answers the port it says it runs on: a port in use moves it to the next one, and another app
 * already there makes it stop ("already running"; the tests' random ports can meet), so it starts again elsewhere.
 */
async function startServer(name) {
  const dir = path.join(tmp, name);
  const env = { ...baseEnv, ...fakeAgents, ...agentHomes(dir), RUNNER_KIMI_QUIET_MS: '800', RUNNER_PUBLIC_URL: '' };
  for (let attempt = 0; ; attempt++) {
    const port = 41000 + Math.floor(Math.random() * 8000);
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    const up = await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        output += d;
        const m = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) resolve(Number(m[1]));
      });
      child.stderr.on('data', (d) => (output += d));
      child.once('exit', () => resolve(null));
      setTimeout(() => resolve(null), 30_000).unref();
    });
    if (up) return { port: up, dir, output: () => output };
    child.kill();
    if (attempt >= 2) throw new Error(`The server did not start:\n${output}`);
  }
}

function ping(server) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: server.port, path: '/api/ping' }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
  });
}

before(async () => {
  server = await startServer('server');
  await until(() => ping(server), 'the server to answer /api/ping', 22_500);
  base = `http://127.0.0.1:${server.port}`;
  client = await connect('test-idle');
});

async function connect(name) {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', base), { requestInit: { headers: { ...await desktopScriptAuth(base), Connection: 'close' } } }));
  return client;
}

async function callTool(name, args = {}, c = client) {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* an error text */
  }
  return { isError: Boolean(r.isError), text, data };
}

async function tool(name, args, c) {
  const r = await callTool(name, args, c);
  assert.ok(!r.isError, `${name} failed: ${r.text}\n${server.output().slice(-2000)}`);
  return r.data;
}

const made = [];
async function serverProject() {
  const p = await tool('create_project', {
    name: `Idle ${made.length + 1}`, agent: 'kimi', brief: 'A small test project for idle checks.', steps: 20,
  });
  made.push(p);
  return p;
}
const names = (list) => list.map((p) => p.name).sort();

test('wait_for_idle: in the tool list, read-only', async () => {
  const { tools } = await client.listTools();
  const waitTool = tools.find((t) => t.name === 'wait_for_idle');
  assert.ok(waitTool, 'wait_for_idle is offered');
  assert.equal(waitTool.annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(waitTool.inputSchema.properties).sort(), ['include_already_idle', 'projects', 'since', 'wait_seconds']);
  assert.match(client.getInstructions() ?? '', /send_to_projects with wait_seconds 0, then wait_for_idle/);
  assert.match(client.getInstructions() ?? '', /Pass the previous reply's checked_at as since/);
});

test('wait_for_idle: returns at once when none is working; returns on the first to finish; checked_at round trip', async () => {
  const [a, b] = [await serverProject(), await serverProject()];
  let started = Date.now();
  const first = await tool('wait_for_idle', { projects: [a.id, b.id], wait_seconds: 30 });
  assert.ok(Date.now() - started < 5000, 'nothing works: at once');
  assert.deepEqual(first.became_idle, []);
  assert.deepEqual(first.still_working, []);
  assert.deepEqual(names(first.already_idle), [a.name, b.name]);
  assert.equal(first.already_idle[0].idle_reason, 'waiting for a task');
  assert.ok(Date.parse(first.checked_at) <= Date.now());

  await tool('send_to_projects', {
    messages: [{ project: a.id, message: '[fake:wait=15000] [fake:echo] slow' }, { project: b.id, message: '[fake:wait=1200] [fake:echo] quick' }],
    wait_seconds: 0,
  });
  started = Date.now();
  const second = await tool('wait_for_idle', { projects: [a.id, b.id], since: first.checked_at, wait_seconds: 60 });
  const why = () => `${JSON.stringify(second)}\n${server.output().slice(-3000)}`;
  assert.deepEqual(names(second.became_idle), [b.name], `the first project to finish: ${why()}`);
  assert.deepEqual(names(second.still_working), [a.name]);
  assert.deepEqual(second.already_idle, []);
  const quick = second.became_idle[0];
  assert.match(quick.last_reply ?? '', /Echo \d+: quick/, why());
  assert.equal(quick.last_session.status, 'done');
  assert.equal(quick.idle, true);
  assert.ok(Date.parse(quick.idle_since) > Date.parse(first.checked_at));
  assert.ok(Date.parse(second.checked_at) >= Date.parse(quick.idle_since));
  assert.equal(second.still_working[0].working, true);

  // The previous answer's checked_at: the quick one is not new any more; the call waits for the slow one.
  const third = await tool('wait_for_idle', { projects: [a.id, b.id], since: second.checked_at, wait_seconds: 60 });
  assert.deepEqual(names(third.became_idle), [a.name]);
  assert.match(third.became_idle[0].last_reply, /Echo \d+: slow/);
  assert.deepEqual(names(third.already_idle), [b.name]);
  assert.equal(third.already_idle[0].last_reply, undefined, 'already idle ones come without their reply');
  assert.ok(Date.now() - started >= 3000, 'it waited for the slow one');

  // The other views show the same.
  const listed = (await tool('list_projects')).find((p) => p.id === a.id);
  assert.equal(listed.idle_since, third.became_idle[0].idle_since);
  assert.equal(listed.idle_reason, 'waiting for a task');
  assert.equal(listed.open_plan_steps, 0, 'the starter plan is no plan');
  assert.equal(listed.last_session.ended_at, listed.idle_since);
  const one = await tool('get_project', { project: a.id });
  assert.equal(one.idle_since, listed.idle_since);
  assert.equal(one.idle_reason, 'waiting for a task');
  const status = await tool('status', { detail: true });
  assert.ok((await tool('status')).idle_projects_count >= 2, 'the compact status counts them');
  const idle = status.idle_projects.map((p) => p.id);
  assert.ok(idle.includes(a.id) && idle.includes(b.id), 'they worked lately and have nothing to do');
  assert.ok(status.idle_projects.every((p) => p.idle_since && p.idle_reason));
});

test('wait_for_idle: an idle project does not end the wait unless include_already_idle', async () => {
  const [busy, idle] = [await serverProject(), await serverProject()];
  await tool('send_message', { project: idle.id, message: '[fake:echo] earlier', wait_seconds: 30 });
  await tool('send_message', { project: busy.id, message: '[fake:wait=4000] [fake:echo] busy', wait_seconds: 0 });
  let started = Date.now();
  const any = await tool('wait_for_idle', { projects: [idle.id, busy.id], wait_seconds: 60 });
  assert.ok(Date.now() - started >= 1500, 'it waited for the busy one');
  assert.deepEqual(names(any.became_idle), [busy.name]);
  assert.deepEqual(names(any.already_idle), [idle.name]);
  assert.deepEqual(any.still_working, []);

  await tool('send_message', { project: busy.id, message: '[fake:wait=5000] [fake:echo] again', wait_seconds: 0 });
  started = Date.now();
  const at = await tool('wait_for_idle', { projects: [busy.id, idle.id], include_already_idle: true, wait_seconds: 60 });
  assert.ok(Date.now() - started < 4000, 'an idle project ends the wait at once');
  assert.deepEqual(at.became_idle, []);
  assert.deepEqual(names(at.already_idle), [idle.name]);
  assert.match(at.already_idle[0].last_reply, /Echo \d+: earlier/);
  assert.deepEqual(names(at.still_working), [busy.name]);
  await tool('wait_for_reply', { project: busy.id, wait_seconds: 60 });
});

test('wait_for_idle: the default projects are the caller\'s own; a caller without any gets a plain error', async () => {
  const answer = await tool('wait_for_idle', { wait_seconds: 5 });
  const ids = [...answer.became_idle, ...answer.still_working, ...answer.already_idle].map((p) => p.id).sort((x, y) => x - y);
  assert.deepEqual(ids, made.map((p) => p.id).sort((x, y) => x - y), 'the projects this caller made and worked with');
  const stranger = await connect('test-stranger');
  try {
    const r = await callTool('wait_for_idle', {}, stranger);
    assert.equal(r.isError, true);
    assert.match(r.text, /Give projects: you have not started a session in the last 7 days\./);
  } finally {
    await stranger.close().catch(() => {});
  }
  const bad = await callTool('wait_for_idle', { projects: [made[0].id], since: 'yesterday-ish' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /is not a time/);
});

// ---------- Keep going on the real server (feat/idle-projects, src/keepGoing.js) ----------
// Last in this file: the project it makes would otherwise join the caller's own projects above.

test('keep going on the real server: turned on, it starts at once; Stop turns it off with the note; the Usage page lists it', async () => {
  const p = await tool('create_project', { name: 'Keeps going on', agent: 'kimi', brief: 'A slow page that keeps going. [fake:slow]', steps: 20 });
  await tool('memory', { project: p.id, action: 'write', path: '/memories/plan.md', content: '# Plan\n- [ ] Home page\n- [ ] Shop page\n' });
  const on = await tool('set_schedule', { project: p.id, keep_going: true });
  assert.equal(on.keep_going, true);
  assert.equal(on.keep_going_note, undefined, 'nothing holds it back: a session starts at once');
  // Turned on, keep going looks at once (not a minute later).
  await until(async () => (await tool('get_project', { project: p.id })).working, 'keep going to start a session', 15_000);
  const working = await tool('get_project', { project: p.id });
  assert.equal(working.keep_going, true);
  assert.equal(working.open_plan_steps, 2);
  const stopped = await tool('stop', { project: p.id });
  assert.equal(stopped.stopped, true);
  const off = await tool('get_project', { project: p.id });
  assert.equal(off.keep_going, undefined, 'Stop turned keep going off');
  assert.equal(off.keep_going_note, 'Turned off because you pressed Stop.');
  await until(async () => !(await tool('get_project', { project: p.id })).working, 'the session to stop');
  const session = (await tool('list_projects')).find((x) => x.id === p.id).last_session;
  assert.equal(session.status, 'stopped');

  // The Usage page's "Idle projects" (it worked in the last 14 days and has nothing to do now).
  const page = await fetch(new URL('/', base), { headers: { Connection: 'close' } });
  const cookie = page.headers.get('set-cookie').split(';')[0];
  await page.arrayBuffer();
  const res = await fetch(new URL('/api/idle-projects', base), { headers: { Connection: 'close', Cookie: cookie } });
  assert.equal(res.status, 200);
  const row = (await res.json()).find((x) => x.id === p.id);
  assert.ok(row, 'the project is listed');
  assert.equal(row.agent, 'kimi');
  assert.equal(row.keep_going, false);
  assert.equal(row.keep_going_note, 'Turned off because you pressed Stop.');
  assert.equal(row.open_plan_steps, 2);
  assert.equal(row.idle_reason, 'last session was stopped');

  // On again: the minutes between sessions hold it back for now. An undo turns it off (it would redo the session).
  const again = await tool('set_schedule', { project: p.id, keep_going: true });
  assert.equal(again.keep_going, true);
  assert.equal(again.keep_going_note, 'It waits a moment after the last session.', 'the answer says why no session starts now');
  await sleep(300);
  assert.equal((await tool('list_projects')).find((x) => x.id === p.id).last_session.id, session.id, 'no session within the gap');
  const undone = await tool('undo', { project: p.id, session_id: session.id, confirm: true });
  assert.equal(undone.restored_to_before_session, session.id);
  const afterUndo = await tool('get_project', { project: p.id });
  assert.equal(afterUndo.keep_going, undefined);
  assert.equal(afterUndo.keep_going_note, 'Turned off because you undid a session.');
});
