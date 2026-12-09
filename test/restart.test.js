// Real server restarts with the agents' stand-in CLI processes and Claude Code's MCP client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { desktopScriptAuth } from './fixtures/mcp-auth.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = (agent) => path.join(root, 'test', 'fixtures', `fake-${agent}.mjs`);
const continuation = 'The app restarted while you were working. Continue the task from where you stopped; check the files first.';
const chatNote = 'The app restarted during this run and continued automatically.';

async function until(check, description) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(50);
  }
  assert.fail(description);
}

async function request(base, route, body) {
  const response = await fetch(new URL(route, base), body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok(response.ok, JSON.stringify(json));
  return json;
}

function harness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-restart-'));
  const data = path.join(dir, 'data');
  const agyHome = path.join(data, 'antigravity');
  fs.mkdirSync(path.join(agyHome, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
  const children = [];
  const clients = [];
  let port = 27000 + Math.floor(Math.random() * 4000);
  let auth;
  let output = '';

  t.after(async () => {
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
    for (const { child, exited } of children) {
      child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const query = (sql, ...args) => {
    const db = new DatabaseSync(path.join(data, 'app.db'));
    try {
      return db.prepare(sql).all(...args);
    } finally {
      db.close();
    }
  };
  const runs = (id) => query('SELECT * FROM runs WHERE project_id = ? ORDER BY id', id);
  const logs = (id) => query('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq', id);

  async function start(extraEnv = {}) {
    const env = {
      ...process.env,
      RUNNER_DATA_DIR: data,
      RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
      RUNNER_SERVER: '',
      RUNNER_LAUNCHER: '1',
      RUNNER_NO_TRAY: '1',
      RUNNER_SHUTDOWN_GRACE_MS: '2000',
      RUNNER_KIMI_QUIET_MS: '800',
      RUNNER_ANTIGRAVITY_HOME: agyHome,
      RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, cli('agy')]),
      RUNNER_CLAUDE_CLI: cli('claude'),
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      ...extraEnv,
    };
    for (const agent of ['kimi', 'codex']) {
      env[`RUNNER_${agent.toUpperCase()}_COMMAND`] = JSON.stringify([process.execPath, cli(agent)]);
      env[`FAKE_${agent.toUpperCase()}_STATE`] = dir;
    }
    let child;
    let exited;
    let info;
    // Another test file's app can already run on the port: this app then says so and stops ("already running"), and it
    // starts again on another port.
    for (let attempt = 0; !info; attempt++) {
      output = '';
      child = spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      exited = new Promise((resolve) => child.once('exit', resolve));
      children.push({ child, exited });
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      const running = await until(() => {
        if (child.exitCode !== null) return 'stopped';
        try {
          const info = JSON.parse(fs.readFileSync(path.join(data, 'runtime.json'), 'utf8'));
          if (info.pid === child.pid) return info;
        } catch {
          /* server is starting */
        }
      }, 'The server did not start');
      if (running !== 'stopped') info = running;
      else {
        assert.ok(attempt < 2 && output.includes('already running'), output);
        port = 27000 + Math.floor(Math.random() * 4000);
      }
    }
    port = info.port;
    const base = `http://127.0.0.1:${port}`;
    auth ??= await desktopScriptAuth(base);
    const client = new Client({ name: 'restart-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', base), { requestInit: { headers: auth } }));
    return {
      request: (route, body) => request(base, route, body),
      async tool(name, args) {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 35_000 });
        const content = result.content[0].text;
        assert.ok(!result.isError, `${name}: ${content}\n${output}`);
        return JSON.parse(content);
      },
      async waitStream(ticket) {
        const response = await fetch(new URL('/api/mcp', base), {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'wait_for_reply', arguments: { ticket, wait_seconds: 30 }, _meta: { progressToken: 'restart-test' } },
          }),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /text\/event-stream/);
        return response.body.getReader();
      },
      async stop(signal) {
        if (signal && process.platform !== 'win32') {
          child.kill(signal);
          assert.equal(await exited, 0, output);
        } else {
          // Windows' child.kill terminates the process. The restart endpoint calls the same graceful shutdown.
          await request(base, '/api/restart', {});
          assert.equal(await exited, 75, output);
        }
      },
      async crash() {
        child.kill('SIGKILL');
        await exited;
      },
    };
  }

  return { start, query, runs, logs, data, folder: (agent) => path.join(dir, agent), output: () => output };
}

async function project(server, app, agent) {
  return (await server.request('/api/projects', { name: agent, agent, folder: app.folder(agent) })).id;
}

test('startup leaves an old Gemini schedule off and does not resume its interrupted run', async (t) => {
  const reason = 'Gemini was removed from the app. Make a new project with Antigravity, which uses your Google AI plan.';
  const app = harness(t);
  const before = await app.start();
  const id = await project(before, app, 'kimi');
  await before.stop();
  app.query("UPDATE projects SET agent = 'gemini', enabled = 1, schedule = ? WHERE id = ?", JSON.stringify({ type: 'cron', expr: '* * * * *' }), id);
  app.query("UPDATE settings SET value = ? WHERE key = 'heartbeat'", new Date(Date.now() - 10 * 60_000).toISOString());
  app.query("INSERT INTO runs (project_id, trigger, started_at, status, agent) VALUES (?, 'schedule', ?, 'interrupted', 'gemini')", id, new Date().toISOString());

  const after = await app.start();
  const saved = await after.request(`/api/projects/${id}`);
  assert.equal(saved.enabled, false);
  assert.equal(saved.next_run, null);
  assert.equal(saved.run_blocked_reason, reason);
  assert.ok(app.output().includes(reason));
  assert.deepEqual(app.runs(id).map((run) => [run.status, run.error]), [['failed', reason]]);
});

test('shutdown records interrupted CLI sessions, then restores the same chats, queued turns and MCP tickets', { timeout: 85_000 }, async (t) => {
  const app = harness(t);
  const before = await app.start();
  app.query("INSERT INTO settings (key, value) VALUES ('api_key', 'fixture-only') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const agents = ['kimi', 'codex', 'claude', 'antigravity'];
  const ids = await Promise.all(agents.map((agent) => project(before, app, agent)));
  const [kimi, codex] = ids;
  const send = (id, message) => before.tool('send_message', { project: id, message, wait_seconds: 0 });
  const first = await send(kimi, '[fake:wait=2000] [fake:echo] first');
  const delivered = await send(kimi, '[fake:hang] second');
  const waiting = [await send(kimi, '[fake:echo] third'), await send(kimi, '[fake:echo] fourth')];
  const others = await Promise.all(ids.slice(1).map((id) => send(id, '[fake:hang] work in progress')));
  assert.equal(delivered.status, 'queued');
  assert.deepEqual(waiting.map((ticket) => ticket.status), ['queued', 'queued']);

  await until(() => ids.every((id) => app.runs(id)[0]?.session_id), `Agent sessions did not start\n${app.output()}`);
  const original = ids.map((id) => app.runs(id)[0]);
  // The second Kimi message has left the queue and is already working when we cut the connection.
  await until(() => app.logs(original[0].id).some((log) => log.type === 'user' && log.content === '[fake:hang] second'), 'Queued message was not delivered');
  const reader = await before.waitStream(others[0].ticket);
  const frame = await reader.read();
  assert.match(Buffer.from(frame.value).toString(), /notifications\/progress/);
  const cut = assert.rejects(async () => {
    while (!(await reader.read()).done) { /* read until the connection is cut */ }
  });
  await Promise.all([before.stop('SIGTERM'), cut]);

  for (const id of ids) {
    const [run] = app.runs(id);
    assert.equal(run.status, 'interrupted');
    assert.equal(run.error, 'Interrupted by restart.');
    assert.ok(run.session_id);
  }
  const queued = app.query('SELECT text, held_reason FROM chat_queue WHERE project_id = ? ORDER BY id', kimi);
  assert.deepEqual(queued.map((row) => [row.text, row.held_reason]), [['[fake:echo] third', null], ['[fake:echo] fourth', null]]);

  const after = await app.start();
  const wait = (ticket) => after.tool('wait_for_reply', { ticket, wait_seconds: 25 });
  const results = await Promise.all([first, delivered, ...waiting, ...others].map(({ ticket }) => wait(ticket)));
  assert.deepEqual(results.map((result) => result.status), Array(results.length).fill('done'));
  assert.match(results[0].reply, /first$/);
  assert.match(results[1].reply, /Continued after restart\.$/);
  assert.match(results[2].reply, /third$/);
  assert.match(results[3].reply, /fourth$/);
  for (const result of results.slice(4)) assert.equal(result.reply, 'Continued after restart.');
  assert.equal(results[4].session.id, app.runs(codex)[1].id);
  await until(() => ids.every((id) => app.runs(id)[1]?.status === 'success'), 'Resumed runs did not settle');
  for (const [index, id] of ids.entries()) {
    const [cutRun, resumed] = app.runs(id);
    assert.equal(cutRun.id, original[index].id);
    assert.equal(resumed.restart_from, cutRun.id);
    assert.equal(resumed.conversation_id, cutRun.conversation_id);
    assert.equal(resumed.session_id, original[index].session_id, `${agents[index]} should reuse its CLI session`);
    assert.equal(resumed.session_mode, 'resumed');
    const logs = app.logs(resumed.id);
    assert.ok(logs.some((log) => log.type === 'system' && log.content === chatNote));
    const prompt = logs.find((log) => log.type === 'prompt').content;
    assert.ok(prompt.startsWith(continuation));
    if (agents[index] === 'claude') assert.match(prompt, /Original request:\n\[fake:hang\] work in progress/);
  }
  const resumedKimiLogs = app.logs(app.runs(kimi)[1].id);
  assert.deepEqual(resumedKimiLogs.filter((log) => log.type === 'user').map((log) => log.content), ['[fake:echo] third', '[fake:echo] fourth']);
  assert.equal(app.query('SELECT id FROM chat_queue WHERE project_id = ?', kimi).length, 0);
  await after.stop();
});

test('a ticket reports failure after two automatic resumes, even when the shutdown grace period expires', { timeout: 60_000 }, async (t) => {
  const app = harness(t);
  const env = { FAKE_RESTART_WAIT: '1', RUNNER_SHUTDOWN_GRACE_MS: '300' };
  let server = await app.start(env);
  const id = await project(server, app, 'kimi');
  const { ticket } = await server.tool('send_message', { project: id, message: '[fake:hang-hard] never complete', wait_seconds: 0 });
  for (let attempt = 0; attempt < 3; attempt++) {
    await until(() => {
      const run = app.runs(id).at(-1);
      return run?.restart_count === attempt && app.logs(run.id).some((log) => log.type === 'tool');
    }, `Attempt ${attempt} did not start\n${app.output()}`);
    await server.stop('SIGINT');
    assert.equal(app.runs(id).at(-1).status, 'interrupted');
    server = await app.start(env);
  }
  const result = await server.tool('wait_for_reply', { ticket, wait_seconds: 0 });
  assert.equal(result.status, 'failed');
  assert.match(result.session.error, /two automatic resumes/);
  const runs = app.runs(id);
  assert.deepEqual(runs.map((run) => run.status), ['interrupted', 'interrupted', 'failed']);
  assert.equal(new Set(runs.map((run) => run.session_id)).size, 1);
  await server.stop();
});

test('after a forced exit, OpenRouter resumes with its saved history and the same ticket', { timeout: 60_000 }, async (t) => {
  const app = harness(t);
  fs.writeFileSync(path.join(app.data, 'openrouter.key'), 'fixture-only');
  const received = [];
  const fake = http.createServer(async (req, res) => {
    if (req.url.startsWith('/models?')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'fixture/restart', supported_parameters: ['tools'] }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    received.push(messages);
    const latest = messages.at(-1).content;
    res.setHeader('content-type', 'text/event-stream');
    res.write(': keep-alive\n\n');
    const restarting = latest.startsWith(continuation);
    if (!restarting && latest.includes('Hold this reply')) return;
    const content = restarting ? 'OpenRouter continued.' : 'OpenRouter remembered.';
    const event = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }], usage: { cost: 0 } };
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
  });
  t.after(() => {
    fake.close();
    fake.closeAllConnections();
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const env = { RUNNER_OPENROUTER_BASE_URL: `http://127.0.0.1:${fake.address().port}` };
  const before = await app.start(env);
  const id = await project(before, app, 'openrouter');
  const initial = await before.tool('send_message', { project: id, message: 'Remember this context', wait_seconds: 10 });
  assert.equal(initial.reply, 'OpenRouter remembered.');
  const { ticket } = await before.tool('send_message', { project: id, message: 'Hold this reply', wait_seconds: 0 });
  await until(() => received.length === 2, 'The in-flight OpenRouter request was not received');
  const cut = app.runs(id).at(-1);
  await before.crash();
  assert.equal(app.runs(id).at(-1).status, 'running');

  const after = await app.start(env);
  const result = await after.tool('wait_for_reply', { ticket, wait_seconds: 15 });
  assert.equal(result.reply, 'OpenRouter continued.');
  assert.ok(received[2].at(-1).content.startsWith(continuation));
  assert.ok(received[2].some((item) => item.content === 'OpenRouter remembered.'));
  assert.ok(received[2].slice(0, -1).some((item) => item.role === 'user' && item.content.includes('Hold this reply')));
  const [interrupted, resumed] = app.runs(id).slice(1);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(resumed.session_id, cut.session_id);
  assert.equal(resumed.conversation_id, cut.conversation_id);
  await after.stop();
});
