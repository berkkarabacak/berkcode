// Claude Code driving the app as its team of sub-agents (src/controlMcp.js): the real server with the stand-in for
// Kimi, spoken to with the MCP SDK's own client, the way Claude Code does it. Then the web version: an access token
// (made by a signed-in browser) opens /api/mcp and the read-only API, but no other routes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { desktopScriptAuth } from './fixtures/mcp-auth.mjs';
import { DEFAULT_TASK_LEVELS, MEANINGS } from '../public/js/taskLevels.js';
import { untilText } from '../public/js/availability.js';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'agents.example.test';
const ORIGIN = `https://${PUBLIC}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-control-mcp-'));
const children = [];

function startServer(name, extraEnv = {}) {
  const port = 41000 + Math.floor(Math.random() * 8000);
  const dir = path.join(tmp, name);
  const agyHome = path.join(dir, 'data', 'antigravity');
  fs.mkdirSync(path.join(agyHome, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
  const env = {
    ...process.env,
    RUNNER_DATA_DIR: path.join(dir, 'data'),
    RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
    RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]),
    RUNNER_KIMI_QUIET_MS: '800',
    // Kimi's home: the fake writes its record of each session there, like the real one (the app reads it).
    KIMI_CODE_HOME: path.join(dir, 'main-kimi'),
    FAKE_KIMI_STATE: dir,
    RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
    // The stand-in treats a pre-existing auth file as a paid login. Always use this test's homes.
    RUNNER_CODEX_HOME: path.join(dir, 'data', 'codex'),
    RUNNER_CODEX_API_HOME: path.join(dir, 'data', 'codex-api'),
    FAKE_CODEX_STATE: dir,
    RUNNER_ANTIGRAVITY_HOME: agyHome,
    RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs')]),
    RUNNER_PUBLIC_URL: ORIGIN,
    RUNNER_SERVER: '',
    RUNNER_LAUNCHER: '',
    // feat/agent-stand-in: no other agent takes a project's work unless a test turns it on; never a real Claude CLI.
    RUNNER_AUTO_STAND_IN: 'off',
    RUNNER_CLAUDE_CLI: path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs'),
    ...extraEnv,
  };
  const server = { port, dir, output: () => '' };
  // The port the app says it runs on: a port in use moves it to the next one, and another app already there makes it
  // stop ("already running"; the tests' random ports can meet), so it starts again on another port.
  server.ready = (async () => {
    for (let attempt = 0; ; attempt++) {
      const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${server.port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      let output = '';
      server.output = () => output;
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
      if (up) {
        server.port = up;
        return;
      }
      child.kill();
      if (attempt >= 2) return;
      server.port = 41000 + Math.floor(Math.random() * 8000);
    }
  })();
  return server;
}

function call(server, method, urlPath, { host = PUBLIC, headers = {}, body, cookie } = {}) {
  return new Promise((resolve, reject) => {
  const form = body instanceof URLSearchParams;
  const data = body === undefined ? null : Buffer.from(form ? body.toString() : JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.port,
        method,
        path: urlPath,
        headers: {
          Host: host,
          'X-Forwarded-Proto': 'https',
          ...(data ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': data.length, Origin: ORIGIN } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function waitUp(server) {
  await server.ready;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await call(server, 'GET', '/api/ping', { host: '127.0.0.1' })).status === 200) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`The server did not start:\n${server.output()}`);
}

let desktop;
let web;
let waits;
let client;
let waitsClient;
// The server for the long waits, made short: a keep-alive every 200 ms, and at most 6 seconds for a call without
// progress notifications (the real ones: 15 seconds and 280 seconds).
const KEEP_ALIVE_MS = 200;
const SILENT_MAX_WAIT = 6;

before(async () => {
  desktop = startServer('desktop');
  web = startServer('web', { RUNNER_SERVER: '1' });
  waits = startServer('waits', { RUNNER_MCP_KEEPALIVE_MS: String(KEEP_ALIVE_MS), RUNNER_MCP_SILENT_MAX_WAIT: String(SILENT_MAX_WAIT) });
  await Promise.all([waitUp(desktop), waitUp(web), waitUp(waits)]);
  client = new Client({ name: 'test-master', version: '1.0.0' });
  const desktopBase = `http://127.0.0.1:${desktop.port}`;
  desktop.mcpAuth = await desktopScriptAuth(desktopBase);
  await client.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', desktopBase), { requestInit: { headers: desktop.mcpAuth } }));
  waitsClient = new Client({ name: 'test-waits', version: '1.0.0' });
  const waitsBase = `http://127.0.0.1:${waits.port}`;
  waits.mcpAuth = await desktopScriptAuth(waitsBase);
  await waitsClient.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', waitsBase), { requestInit: { headers: waits.mcpAuth } }));
});

after(async () => {
  await client?.close().catch(() => {});
  await waitsClient?.close().catch(() => {});
  for (const child of children) {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    }
  }
  removeFolder(tmp);
});

/** Calls a tool the way Claude Code does. Returns { isError, text, data } (data: the parsed JSON answer). */
async function callTool(name, args = {}, options = {}) {
  try {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000, ...options });
    const text = r.content?.[0]?.text ?? '';
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* an error message */
    }
    return { isError: Boolean(r.isError), text, data };
  } catch (err) {
    return { isError: true, text: err.message, data: null };
  }
}

/** A tool call that must work: its JSON answer. */
async function tool(name, args) {
  const r = await callTool(name, args);
  assert.ok(!r.isError, `${name} failed: ${r.text}\n${desktop.output().slice(-2000)}`);
  return r.data;
}

let projectId;
let firstConversation;

test('Claude Code sees the tools and the instructions, and the state of the app', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'activity', 'agent_links', 'create_project', 'delete_project', 'files', 'get_conversation', 'get_project', 'list_projects', 'memory', 'publish', 'queue', 'run_now',
    'send_message', 'send_to_projects', 'set_limits', 'set_schedule', 'status', 'stop', 'undo', 'wait_for_idle', 'wait_for_reply',
  ]);
  assert.equal(tools.find((t) => t.name === 'delete_project').annotations?.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === 'activity').annotations?.readOnlyHint, true, 'activity only reads');
  assert.match(client.getInstructions() ?? '', /activity shows how the agents spent their time/);
  assert.match(client.getInstructions() ?? '', /delete_project .*ask the user first unless they asked for it/);
  assert.match(client.getInstructions() ?? '', /Their work uses the app's accounts/);
  assert.doesNotMatch(client.getInstructions() ?? '', /Gemini CLI|agent "gemini"/);
  assert.match(client.getInstructions() ?? '', /give create_project a level \(easy, medium or hard\)/);
  assert.match(client.getInstructions() ?? '', /only work on projects the user named or that you created/, 'the app is shared with family and friends');
  assert.match(client.getInstructions() ?? '', /CLAUDE_CODE\.md/, 'it points to the full guide');
  assert.match(client.getInstructions() ?? '', /Before you choose an agent, read status: each agent's credits/, 'feat/agent-credits');
  assert.match(client.getInstructions() ?? '', /Never switch a project to another agent yourself in the middle of a conversation/);
  // Claude Code keeps only the first 4096 characters of a server's instructions: every rule must fit.
  const instructions = client.getInstructions() ?? '';
  assert.ok(instructions.length <= 4096, `the instructions are ${instructions.length} characters; Claude Code cuts them at 4096`);
  for (const rule of [/"waiting_for_agent": it starts by itself, so do not send it again|"waiting_for_agent" starts by itself, so do not send it again/, /To keep agents busy/, /Keep going \(set_schedule keep_going/, /Never send a message again because a call failed/]) {
    assert.match(instructions, rule);
  }
  // feat/agent-credits: status is compact by default (no model lists), detail: true answers as before.
  const status = await tool('status');
  assert.match(status.app, /^Claude Agent Runner /);
  assert.deepEqual(status.picture_jobs, { on: false, queued_jobs: 0, running_frames: 0, frames_today: 0 });
  assert.equal(status.kimi.ready, true);
  assert.equal(status.kimi.models, undefined, 'no model lists unless asked');
  assert.ok(status.kimi.model_count > 0);
  assert.equal(status.kimi.credits.kind, 'subscription');
  assert.equal(status.claude.credits.kind, 'paid');
  assert.equal(status.idle_projects, undefined);
  assert.equal(typeof status.idle_projects_count, 'number');
  assert.equal(status.codex.ready, true);
  assert.equal(status.codex.default_model, 'gpt-5.6-sol');
  const full = await tool('status', { detail: true });
  assert.ok(full.kimi.models.includes('kimi-code/k3.1-pro'));
  assert.ok(full.codex.models.includes('gpt-5.5'));
  assert.ok((await tool('status', { models: true })).codex.models.includes('gpt-5.5'), 'models: true adds only the lists');
  assert.equal(Object.hasOwn(status, 'gemini'), false);
  for (const level of Object.keys(status.task_levels)) {
    assert.ok(Array.isArray(status.task_levels[level].suggested_order), level);
    assert.ok(status.task_levels[level].suggested_order.every((entry) => entry.agent && entry.why), level);
    delete status.task_levels[level].suggested_order;
  }
  // effective_agent: who a new project at this level gets now; backup_ready: whether its backup could take over.
  assert.deepEqual(status.task_levels, {
    hard: { agent: 'codex', model: 'gpt-5.6-sol', effort: 'high', backup: 'kimi', ready: true, effective_agent: 'codex', backup_ready: true, meaning: MEANINGS.hard },
    medium: { agent: 'codex', model: 'gpt-5.6-sol', effort: 'medium', backup: 'kimi', ready: true, effective_agent: 'codex', backup_ready: true, meaning: MEANINGS.medium },
    easy: { agent: 'kimi', model: 'kimi-code/k3.1-pro', effort: 'max', backup: 'codex', ready: true, effective_agent: 'kimi', backup_ready: true, meaning: MEANINGS.easy },
  });
  assert.equal(status.codex.available, true);
  assert.deepEqual(status.projects_on_stand_in, []);
  assert.equal(status.projects, 0);
  assert.deepEqual(await tool('list_projects'), []);
});

test('a project is made, and a message gets its reply in the same call', async () => {
  const created = await tool('create_project', { name: 'Shop', agent: 'kimi', brief: 'A small online shop for handmade candles.' });
  assert.equal(created.created, true);
  assert.ok(created.folder.startsWith(path.join(desktop.dir, 'projects')), created.folder);
  assert.match(created.schedule, /\(off\)$/, 'the agent works only when asked, unless the schedule is turned on');
  projectId = created.id;
  const twin = await tool('create_project', { name: 'Shop', agent: 'kimi', brief: 'Another shop with the same name, to check the folders.' });
  assert.notEqual(twin.folder, created.folder, 'two projects never share a folder');
  const badModel = await callTool('create_project', { name: 'X', agent: 'kimi', brief: 'Something with a model that does not exist.', model: 'gpt-9' });
  assert.ok(badModel.isError);
  assert.match(badModel.text, /There is no kimi model "gpt-9"\. Available: .*kimi-code\/k3/);

  const r = await tool('send_message', { project: projectId, message: '[fake:echo] hello there' });
  assert.equal(r.status, 'done');
  assert.match(r.reply, /^Echo \d+: hello there$/);
  assert.equal(r.earlier_messages, undefined, 'a plain answer is all reply');
  assert.equal(r.note, undefined);
  assert.equal(r.session.status, 'done', 'the session had ended, so its facts are final');
  assert.equal(r.session.files_changed, 'none');
  // feat/activity-log: how the session spent its time, and why it ended.
  assert.equal(r.session.end_reason, 'success');
  for (const part of ['setup_s', 'tool_s', 'thinking_s', 'model_s', 'test_s']) assert.equal(typeof r.session.timing?.[part], 'number', `${part}: ${JSON.stringify(r.session.timing)}`);
  assert.equal(r.session.timing.queue_wait_s, undefined, 'it did not wait in the queue');
  assert.equal(r.project_id, projectId);
  firstConversation = r.session.conversation_id;
  const listed = await tool('list_projects');
  assert.equal(listed.find((p) => p.id === projectId).last_session.status, 'done');
});

test('send_message returns a queued ticket immediately during a deploy pause', async () => {
  const db = new DatabaseSync(path.join(desktop.dir, 'data', 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000'); // The app writes to the same file.
  try {
    db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('update_pause', ?)").run(String(Date.now()));
    const r = await tool('send_message', { project: projectId, message: 'wait for the update', wait_seconds: 30 });
    assert.equal(r.status, 'queued');
    assert.match(r.ticket, /^t_/);
    assert.match(r.note, /Paused for an update/);
  } finally {
    db.prepare("DELETE FROM chat_queue WHERE project_id = ? AND text = 'wait for the update'").run(projectId);
    db.prepare("DELETE FROM settings WHERE key = 'update_pause'").run();
    db.close();
  }
});

test('messages sent while the agent works wait in its queue, and each one gets its own reply', async () => {
  const first = await tool('send_message', { project: projectId, message: '[fake:wait=3000] [fake:echo] first', wait_seconds: 0 });
  assert.equal(first.status, 'working');
  assert.match(first.ticket, /^t_[0-9a-f]+$/);
  // The same text twice: each message must still get its own reply.
  const second = await tool('send_message', { project: projectId, message: '[fake:echo] again', wait_seconds: 0 });
  const third = await tool('send_message', { project: projectId, message: '[fake:echo] again', wait_seconds: 0 });
  assert.equal(second.status, 'queued');
  assert.equal(second.position_in_queue, 1);
  assert.equal(third.position_in_queue, 2);

  const r3 = await tool('wait_for_reply', { ticket: third.ticket, wait_seconds: 60 });
  const r1 = await tool('wait_for_reply', { ticket: first.ticket, wait_seconds: 60 });
  const r2 = await tool('wait_for_reply', { ticket: second.ticket, wait_seconds: 60 });
  assert.match(r1.reply, /^Echo \d+: first$/);
  const n2 = Number(r2.reply.match(/^Echo (\d+): again$/)?.[1]);
  const n3 = Number(r3.reply.match(/^Echo (\d+): again$/)?.[1]);
  assert.ok(n3 > n2, `each message gets its own reply (${r2.reply} / ${r3.reply})`);
  assert.equal(r1.session.id, r3.session.id, 'the waiting messages were handed over in the same session');
  assert.equal(r1.session.conversation_id, firstConversation, 'after a plain answer, the next message continues the same conversation');
  for (const r of [r1, r2, r3]) assert.equal(r.status, 'done');

  const idle = await tool('wait_for_reply', { project: projectId, wait_seconds: 30 });
  assert.equal(idle.status, 'idle', 'without a ticket: waits until the agent is free');
  assert.equal(idle.last_message, '[fake:echo] again');
  assert.equal(idle.last_reply, r3.reply);
});

test('a long wait sends progress notifications to clients that ask for them', async () => {
  let progress = 0;
  const r = await callTool('send_message', { project: projectId, message: '[fake:wait=6000] [fake:echo] slow one' }, { onprogress: () => progress++ });
  assert.ok(!r.isError, r.text);
  assert.match(r.data.reply, /: slow one$/);
  assert.ok(progress >= 1, `progress notifications: ${progress}`);
});

/**
 * A tool call the way a plain program makes it (one POST, the answer read as it streams, like fetch): every piece of
 * the stream with the time it came, the SSE frames, and the JSON-RPC answer with its parsed text (`data`).
 */
function streamCall(server, name, args, meta) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }));
  const headers = { ...server.mcpAuth, 'Content-Type': 'application/json', 'Content-Length': body.length, Accept: 'application/json, text/event-stream' };
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/mcp', headers }, (res) => {
      const pieces = [];
      res.setEncoding('utf8');
      res.on('data', (text) => pieces.push({ ms: performance.now() - started, text }));
      res.on('error', reject);
      res.on('end', () => {
        const text = pieces.map((p) => p.text).join('');
        const frames = text.split('\n\n').filter((f) => f.trim());
        const messages = frames.filter((f) => !f.startsWith(':')).map((f) => JSON.parse(f.split('\n').find((l) => l.startsWith('data: ')).slice(6)));
        const answer = messages.find((m) => m.id === 1);
        let data = null;
        try {
          data = JSON.parse(answer.result.content[0].text);
        } catch {
          /* an error */
        }
        resolve({ status: res.statusCode, type: res.headers['content-type'], ms: performance.now() - started, pieces, frames, messages, answer, data });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

let waitsProject;

test('a wait without progress notifications gets keep-alive comments on its stream, and still ends with a normal answer', async () => {
  waitsProject = (await streamCall(waits, 'create_project', { name: 'Quiet waits', agent: 'kimi', brief: 'A project to check long waits without progress.' })).data.id;
  assert.ok(waitsProject, 'the project was made');
  const use = async (name, args) => {
    const result = await waitsClient.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
    assert.ok(!result.isError, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
  };
  const finalReply = async (answer) => {
    const deadline = Date.now() + 60_000;
    while (answer.status === 'working' || answer.status === 'queued') {
      assert.ok(Date.now() < deadline, `the reply did not arrive within 60 seconds: ${JSON.stringify(answer)}`);
      answer = await use('wait_for_reply', { ticket: answer.ticket, wait_seconds: 30 });
    }
    assert.equal(answer.status, 'done', JSON.stringify(answer));
    return answer;
  };
  const r = await streamCall(waits, 'send_message', { project: waitsProject, message: '[fake:wait=2000] [fake:echo] quiet', wait_seconds: 30 });
  assert.equal(r.status, 200);
  assert.match(r.type, /^text\/event-stream/);
  const comments = r.frames.filter((f) => f.startsWith(':'));
  assert.ok(comments.length >= 5, `keep-alive comments while the agent worked: ${comments.length}`);
  for (const f of comments) assert.match(f, /^: ?keepalive$/, 'a keep-alive is a comment line on its own, never inside a message');
  for (const f of r.frames.filter((x) => !x.startsWith(':'))) assert.match(f, /^event: message\ndata: \{.*\}$/, 'every message is whole');
  assert.ok(r.frames.at(-1).startsWith('event: message'), 'the answer is the last thing on the stream');
  if (r.data.status === 'done') {
    assert.match(r.data.reply, /^Echo \d+: quiet$/);
    assert.equal(r.data.wait_note, undefined, 'the reply came within the wait');
  } else if (r.data.status === 'working' || r.data.status === 'queued') {
    assert.equal(
      r.data.wait_note,
      `Waited ${SILENT_MAX_WAIT} of the 30 seconds asked for: without progress notifications a call waits at most ${SILENT_MAX_WAIT} seconds. The agent keeps working.`
    );
    const answer = await finalReply(r.data);
    assert.match(answer.reply, /^Echo \d+: quiet$/);
  } else {
    assert.fail(`unexpected reply status: ${JSON.stringify(r.answer)}`);
  }

  // The MCP SDK's own client (the one Claude Code uses) skips the comments too.
  const answer = await finalReply(await use('send_message', { project: waitsProject, message: '[fake:wait=1500] [fake:echo] heard', wait_seconds: 30 }));
  assert.match(answer.reply, /^Echo \d+: heard$/);
});

test('a wait without progress notifications that the server cuts short says so, and the ticket goes on', async () => {
  const { tools } = await waitsClient.listTools();
  const waitHelp = tools.find((t) => t.name === 'wait_for_reply').inputSchema.properties.wait_seconds.description;
  assert.match(waitHelp, new RegExp(`at most ${SILENT_MAX_WAIT} for a client that asks for no progress notifications`));
  assert.match(waitHelp, /the agent keeps working/);

  const r = await streamCall(waits, 'send_message', { project: waitsProject, message: '[fake:slow] take your time', wait_seconds: 600 });
  assert.equal(r.data.status, 'working', JSON.stringify(r.answer));
  assert.ok(r.ms >= SILENT_MAX_WAIT * 1000 - 500 && r.ms < SILENT_MAX_WAIT * 1000 + 5000, `answered after ${r.ms} ms`);
  assert.match(r.data.ticket, /^t_[0-9a-f]+$/);
  assert.match(r.data.next, /Call wait_for_reply with ticket/);
  assert.equal(
    r.data.wait_note,
    `Waited ${SILENT_MAX_WAIT} of the 600 seconds asked for: without progress notifications a call waits at most ${SILENT_MAX_WAIT} seconds. The agent keeps working.`
  );
  assert.ok(r.frames.filter((f) => f.startsWith(':')).length >= 10, 'keep-alive comments all along');
  // The six-second wait leaves room for runner delays while still catching a stream that goes quiet for half the wait.
  const maxQuietMs = 3_000;
  const quiet = Math.max(...r.pieces.map((p, i) => p.ms - (i ? r.pieces[i - 1].ms : 0)));
  assert.ok(quiet < maxQuietMs, `longest gap between stream chunks: ${Math.round(quiet)} ms (limit ${maxQuietMs} ms)`);

  // A client that asks for progress waits as long as it asked, and gets no such note.
  const followed = await streamCall(waits, 'wait_for_reply', { ticket: r.data.ticket, wait_seconds: 1 }, { progressToken: 'p1' });
  assert.equal(followed.data.status, 'working');
  assert.equal(followed.data.wait_note, undefined);
  assert.ok(followed.messages.some((m) => m.method === 'notifications/progress'), 'it got progress notifications');
  assert.equal((await streamCall(waits, 'stop', { project: waitsProject })).data.stopped, true);
  assert.equal((await streamCall(waits, 'wait_for_reply', { ticket: r.data.ticket, wait_seconds: 30 })).data.status, 'stopped');
});

test("the agent's work can be checked (files, memory, conversation) and undone", async () => {
  const build = await tool('send_message', { project: projectId, message: 'Please build the home page' });
  assert.equal(build.status, 'done');
  assert.equal(build.reply, 'Done: wrote hello.txt and recorded progress.', 'only its final message, not "Checking memory first."');
  assert.equal(build.earlier_messages, 1);
  assert.deepEqual(build.session.files_changed.added, ['hello.txt']);
  assert.ok(build.tool_calls >= 2);

  assert.ok((await tool('files', { project: projectId, action: 'list' })).files.some((f) => f.path === 'hello.txt'));
  assert.match((await tool('files', { project: projectId, action: 'read', path: 'hello.txt' })).content, /^hello from session/);
  const outside = await callTool('files', { project: projectId, action: 'read', path: '../../data/app.db' });
  assert.ok(outside.isError, 'nothing outside the project folder');
  assert.match(outside.text, /Only files inside the project folder/);

  assert.match((await tool('memory', { project: projectId, action: 'read', path: '/memories/progress.md' })).content, /Fake session work/);
  const entries = (await tool('memory', { project: projectId, action: 'read' })).entries.map((e) => e.path);
  assert.ok(entries.includes('/memories/brief.md'));
  await tool('memory', { project: projectId, action: 'write', path: '/memories/plan.md', content: '# Plan\n- [x] Home page\n- [ ] Shop page\n' });
  assert.deepEqual((await tool('get_project', { project: String(projectId) })).plan, ['[done] Home page', '[todo] Shop page']);
  const ambiguous = await callTool('get_project', { project: 'shop' });
  assert.ok(ambiguous.isError, 'two projects are called "Shop": the id is needed');
  assert.match(ambiguous.text, /Several projects match "shop": \d+ "Shop", \d+ "Shop"\. Use the id\./);

  const conversation = await tool('get_conversation', { project: projectId, last_sessions: 30 });
  const said = conversation.sessions.flatMap((s) => s.messages.filter((m) => m.from === 'user').map((m) => m.text));
  const times = conversation.sessions.flatMap((s) => s.messages.map((m) => m.at));
  assert.ok(times.length && times.every((at) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)), 'each message has its time');
  assert.ok(said.includes('Please build the home page'));
  assert.ok(said.includes('[fake:echo] hello there'));

  const unconfirmed = await callTool('undo', { project: projectId, session_id: build.session.id });
  assert.ok(unconfirmed.isError, 'undo needs confirm: true');
  const undone = await tool('undo', { project: projectId, session_id: build.session.id, confirm: true });
  assert.equal(undone.restored_to_before_session, build.session.id);
  assert.ok(!(await tool('files', { project: projectId, action: 'list' })).files.some((f) => f.path === 'hello.txt'));
});

test('stop: messages that were waiting are held, and are sent when asked', async () => {
  const slow = await tool('send_message', { project: projectId, message: '[fake:slow] take your time', wait_seconds: 0 });
  assert.equal(slow.status, 'working');
  const later = await tool('send_message', { project: projectId, message: '[fake:echo] after the stop', wait_seconds: 0 });
  assert.equal(later.status, 'queued');
  assert.equal((await tool('stop', { project: projectId })).stopped, true);

  assert.equal((await tool('wait_for_reply', { ticket: slow.ticket, wait_seconds: 30 })).status, 'stopped');
  const held = await tool('wait_for_reply', { ticket: later.ticket, wait_seconds: 30 });
  assert.equal(held.status, 'held');
  assert.match(held.reason, /Stop/);
  const queue = await tool('queue', { project: projectId, action: 'send_held' });
  assert.match(queue.note, /wait_for_reply/);
  const sent = await tool('wait_for_reply', { ticket: later.ticket, wait_seconds: 60 });
  assert.equal(sent.status, 'done', 'the same ticket follows the message after it was sent');
  assert.match(sent.reply, /^Echo \d+: after the stop$/);
  assert.equal((await tool('stop', { project: projectId })).stopped, false);
});

test('schedules can be set, and a session on the standing task started', async () => {
  const on = await tool('set_schedule', { project: projectId, on: true, schedule: { type: 'interval', minutes: 60 } });
  assert.doesNotMatch(on.schedule, /\(off\)/);
  assert.ok(on.next_scheduled_session);
  assert.match((await tool('set_schedule', { project: projectId, on: false })).schedule, /\(off\)$/);
  const badSchedule = await callTool('set_schedule', { project: projectId, schedule: { type: 'interval', minutes: 7 } });
  assert.ok(badSchedule.isError);

  const run = await tool('run_now', { project: projectId, wait_seconds: 60 });
  assert.equal(run.status, 'done');
  assert.equal(run.reply, 'Done: wrote hello.txt and recorded progress.');
  assert.equal(run.earlier_messages, 1);
  assert.equal(run.session.status, 'done');
});

// feat/idle-projects
test('set_schedule turns keep going on and off, and its note shows why it does not continue', async () => {
  // A new project still has the starter plan, so keep going has nothing to do and no session starts.
  const made = await tool('create_project', { name: 'Keeps going', agent: 'kimi', brief: 'A page that keeps going.' });
  const none = await callTool('set_schedule', { project: made.id });
  assert.equal(none.isError, true);
  assert.match(none.text, /Give "on", "schedule", "keep_going"/);
  const tools = (await client.listTools()).tools;
  const setSchedule = tools.find((t) => t.name === 'set_schedule');
  assert.ok('keep_going' in setSchedule.inputSchema.properties);
  assert.match(setSchedule.description, /Ask the user before turning the schedule or keep_going on/);
  assert.match(client.getInstructions() ?? '', /Keep going \(set_schedule keep_going, off by default\)/);
  const on = await tool('set_schedule', { project: made.id, keep_going: true });
  assert.equal(on.keep_going, true);
  // The answer already says why no session starts (before keep going's own look has written the note).
  assert.equal(on.keep_going_note, 'The plan is still the starter plan: send the first task.');
  let project;
  for (let i = 0; i < 100; i++) {
    project = await tool('get_project', { project: made.id });
    if (project.keep_going_note) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(project.keep_going, true);
  assert.equal(project.keep_going_note, 'The plan is still the starter plan: send the first task.');
  const listed = (await tool('list_projects')).find((p) => p.id === made.id);
  assert.equal(listed.keep_going, true);
  assert.equal(listed.keep_going_note, project.keep_going_note);
  assert.ok((await tool('status', { detail: true })).keep_going.some((p) => p.id === made.id && p.note === project.keep_going_note));
  const off = await tool('set_schedule', { project: made.id, keep_going: false });
  assert.equal(off.keep_going, false);
  assert.equal(off.keep_going_note, undefined, 'turning it off clears the note');
  const later = (await tool('list_projects')).find((p) => p.id === made.id);
  assert.equal(later.keep_going, undefined);
  assert.equal(later.last_session, undefined, 'no session was started');
  await tool('delete_project', { project: made.id, confirm_name: made.name, delete_files: true });
});

test('steps and minutes per session: set when a project is made, changed later; a session at its limit says how to go on', async () => {
  // Named so that it sorts after "Shop" in the list of projects that a later test expects.
  const made = await tool('create_project', { name: 'Steps and minutes', agent: 'kimi', brief: 'A project to check the limits per session.', steps: 3, minutes: 90 });
  assert.deepEqual(made.limits_per_session, { steps: 3, minutes: 90 }, 'no budget for Kimi: it is a subscription');
  const stopped = await tool('send_message', { project: made.id, message: 'Loop. [fake:loop]', wait_seconds: 60 });
  assert.equal(stopped.status, 'limit_reached', JSON.stringify(stopped));
  assert.match(stopped.session.error, /Step limit reached \(3 steps\)/);
  assert.match(stopped.session.next, /Continue where you stopped\..*set_limits/);

  const raised = await tool('set_limits', { project: made.id, steps: 200 });
  assert.deepEqual(raised.limits_per_session, { steps: 200, minutes: 90 });
  assert.equal(raised.note, undefined, 'nobody is working: the new limits apply to the next session anyway');
  assert.deepEqual((await tool('get_project', { project: made.id })).limits_per_session, { steps: 200, minutes: 90 });
  assert.deepEqual((await tool('set_limits', { project: made.id, steps: 'default', minutes: 'default' })).limits_per_session, { steps: 50, minutes: 60 }, "the app's settings");

  // 0: no limit. 100 different steps, twice the app's default, are not stopped...
  assert.deepEqual((await tool('set_limits', { project: made.id, steps: 0, minutes: 0 })).limits_per_session, { steps: 'no limit', minutes: 'no limit' });
  const long = await tool('send_message', { project: made.id, message: 'Many steps. [fake:many]', wait_seconds: 60 });
  assert.equal(long.status, 'done', JSON.stringify(long));
  assert.ok(long.session.steps >= 100, `all the steps: ${long.session.steps}`);
  // ...but an agent that does the same thing over and over is stopped as stuck, and the reply says what to do.
  const looping = await tool('send_message', { project: made.id, message: 'Loop. [fake:loop]', wait_seconds: 60 });
  assert.equal(looping.status, 'limit_reached', JSON.stringify(looping));
  assert.match(looping.session.error, /same step 25 times in a row with the same result .*seemed stuck in a loop/);
  assert.match(looping.session.next, /get_conversation .*what to do differently/);
  assert.deepEqual((await tool('status', { detail: true })).stuck_check, { minutes_without_work: 30, same_step_times_in_a_row: 25 });
  await tool('set_limits', { project: made.id, steps: 'default', minutes: 'default' });

  const slow = await tool('send_message', { project: made.id, message: '[fake:slow] take your time', wait_seconds: 0 });
  assert.equal(slow.status, 'working');
  assert.match((await tool('set_limits', { project: made.id, minutes: 30 })).note, /keeps the limits it started with/);
  await tool('stop', { project: made.id });
  assert.equal((await tool('wait_for_reply', { ticket: slow.ticket, wait_seconds: 30 })).status, 'stopped');

  for (const wrong of [{}, { steps: -1 }, { steps: 501 }, { steps: 2.5 }, { minutes: 1441 }, { budget_usd: 50 }]) {
    const r = await callTool('set_limits', { project: made.id, ...wrong });
    assert.ok(r.isError, `set_limits ${JSON.stringify(wrong)} must fail`);
  }
  assert.deepEqual((await tool('get_project', { project: made.id })).limits_per_session, { steps: 50, minutes: 30 }, 'the budget is not changed here');
});

test('ChatGPT (codex) projects: made with a model and reasoning level, and their replies come back the same way', async () => {
  // Named so that it sorts after "Shop" in the list of projects that a later test expects.
  const made = await tool('create_project', { name: 'Website by ChatGPT', agent: 'codex', brief: 'A one-page website for a bakery.', model: 'gpt-5.5', effort: 'xhigh' });
  assert.equal(made.agent, 'codex');
  assert.deepEqual(made.limits_per_session, { steps: 50, minutes: 60 }, 'no budget: ChatGPT is a subscription');
  const details = await tool('get_project', { project: made.id });
  assert.equal(details.model, 'gpt-5.5');
  assert.equal(details.effort, 'xhigh');
  const wrongModel = await callTool('create_project', { name: 'Y', agent: 'codex', brief: 'A model that ChatGPT does not offer.', model: 'kimi-code/k3' });
  assert.ok(wrongModel.isError);
  assert.match(wrongModel.text, /There is no codex model "kimi-code\/k3"\. Available: gpt-5\.6-sol, gpt-5\.5\./);
  const wrongLevel = await callTool('create_project', { name: 'Z', agent: 'kimi', brief: 'A thinking level that Kimi does not have.', effort: 'xhigh' });
  assert.ok(wrongLevel.isError);
  assert.match(wrongLevel.text, /low, high, max/);

  const hello = await tool('send_message', { project: made.id, message: '[fake:echo] hello ChatGPT' });
  assert.equal(hello.status, 'done', JSON.stringify(hello));
  assert.equal(hello.reply, 'Echo 1: hello ChatGPT');
  assert.equal(hello.session.cost_usd, undefined, 'no dollar cost: the subscription covers it');
  const built = await tool('send_message', { project: made.id, message: 'Please build the page' });
  assert.equal(built.status, 'done', JSON.stringify(built));
  assert.equal(built.reply, 'Done: wrote hello.txt and recorded progress.', 'its final message, after the to-do list and the progress note');
  assert.equal(built.earlier_messages, 1);
  assert.deepEqual(built.session.files_changed.added, ['hello.txt']);
  assert.equal(built.session.conversation_id, hello.session.conversation_id, 'the same conversation continues');
});

test("a reply is only the agent's final message, and get_conversation keeps everything it said", async () => {
  // Named so that it sorts after "Shop" in the list of projects that a later test expects. The marker in the brief
  // reaches the stand-in in every prompt, also on the standing task.
  const made = await tool('create_project', { name: 'Sum Orbit', agent: 'kimi', brief: 'A small number game on one page. [fake:chatty]' });
  const answer = '## Sum Orbit\n\nPick the moons that add up to the target.\n\n**Files made**\n- game.html';
  const built = await tool('send_message', { project: made.id, message: 'Build the game.' });
  assert.equal(built.status, 'done', JSON.stringify(built));
  assert.equal(built.reply, answer, 'not the words it said while it worked, and the progress note after the answer does not hide it');
  assert.equal(built.earlier_messages, 2);
  assert.match(built.note, /^reply is only the agent's final message\. get_conversation shows the whole turn/);
  assert.equal(built.tool_calls, 3, 'two steps and the progress note');

  const idle = await tool('wait_for_reply', { project: made.id, wait_seconds: 30 });
  assert.equal(idle.status, 'idle');
  assert.equal(idle.last_reply, answer);
  assert.equal(idle.earlier_messages, 2);
  assert.match(idle.note, /^last_reply is only the agent's final message/);

  const [session] = (await tool('get_conversation', { project: made.id })).sessions;
  assert.deepEqual(
    session.messages.filter((m) => m.from === 'agent').map((m) => m.text),
    ["I'll build a small number game, then test it.", "The game is built. I'm checking the page.", answer],
    'the whole record'
  );

  const run = await tool('run_now', { project: made.id, wait_seconds: 60 });
  assert.equal(run.status, 'done', JSON.stringify(run));
  assert.equal(run.reply, answer, 'a session on the standing task gets the same rule');
  assert.equal(run.earlier_messages, 2);
  const after = await tool('wait_for_reply', { project: made.id, wait_seconds: 30 });
  assert.equal(after.last_message, undefined, 'no message started that session');
  assert.equal(after.last_reply, answer);
});

// feat/activity-log
test('activity: how the agents spent their time, for the app, one project or one agent', async () => {
  const week = await tool('activity');
  assert.equal(week.period, '7d');
  assert.equal(week.days.length, 7);
  assert.match(week.days.at(-1).day, /^\d{4}-\d\d-\d\d$/);
  assert.ok(week.totals.sessions >= 5, JSON.stringify(week.totals));
  for (const key of ['agent_hours', 'average_session_min', 'tool_min', 'model_min', 'tool_share', 'model_share', 'steps', 'timed_sessions']) {
    assert.equal(typeof week.totals[key], 'number', key);
  }
  assert.ok(week.totals.busy_share > 0 && week.totals.busy_share <= 1, String(week.totals.busy_share));
  assert.ok(week.by_agent.some((a) => a.agent === 'kimi'));
  assert.ok(week.by_project.some((p) => p.project_id === projectId));
  assert.ok(week.end_reasons.success >= 1);
  assert.ok(week.queue_wait.count >= 2, 'the messages that waited behind the first one');
  assert.ok(Array.isArray(week.slowest_steps) && week.slowest_steps.length >= 1);
  for (const step of week.slowest_steps) {
    assert.equal(typeof step.duration_ms, 'number');
    assert.ok(step.label == null || step.label.length <= 120);
    assert.notEqual(step.status, 'interrupted');
  }
  assert.equal(typeof week.tests.count, 'number');
  assert.ok(Array.isArray(week.idle_between_sessions));
  assert.ok(week.idle_between_sessions.some((p) => p.project_id === projectId && p.gaps >= 1));
  // Integration with feat/agent-stand-in: every agent's state now, and how long it took no new work.
  assert.deepEqual(week.availability.map((a) => a.agent).sort(), ['antigravity', 'claude', 'codex', 'kimi', 'openai', 'openrouter']);
  for (const a of week.availability) {
    assert.equal(typeof a.available, 'boolean', a.agent);
    assert.equal(typeof a.out_hours, 'number', a.agent);
    assert.equal(typeof a.times_out, 'number', a.agent);
  }
  const keys = (value) => (value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => [k, ...keys(v)]) : []);
  assert.ok(keys(week).every((key) => !/token|secret|password|hash|masked|api_key/i.test(key)), 'token counts are input_tok and output_tok');

  const one = await tool('activity', { period: 'today', project: projectId });
  assert.equal(one.project_id, projectId);
  assert.deepEqual(one.by_project.map((p) => p.project_id), [projectId]);
  assert.equal(one.days.length, 1);
  const kimi = await tool('activity', { period: '90d', agent: 'kimi' });
  assert.deepEqual(kimi.by_agent.map((a) => a.agent), ['kimi']);
  assert.deepEqual(kimi.availability.map((a) => a.agent), ['kimi']);
  assert.equal(kimi.days.length, 90);
  assert.equal(kimi.totals.busy_share, undefined, 'no busy share for one agent');
  assert.ok((await callTool('activity', { period: 'week' })).isError);
});

// The app's own pages on this computer, for the REST calls of its Setup tab.
const LOCAL = { host: '127.0.0.1', headers: { Origin: 'http://127.0.0.1' } };

test('create_project uses a saved level and accepts model and effort overrides', async () => {
  const settings = { ...DEFAULT_TASK_LEVELS, hard: { agent: 'codex', model: 'gpt-5.5', effort: 'xhigh', backup: 'kimi' } };
  const save = (task_levels) => call(desktop, 'PUT', '/api/settings', { ...LOCAL, body: { task_levels } });
  assert.equal((await save({ ...settings, hard: { ...settings.hard, model: 'not-offered' } })).status, 400);
  assert.equal((await save({ ...settings, hard: { ...settings.hard, effort: 'unknown' } })).status, 400);
  assert.equal((await call(desktop, 'GET', '/api/settings', LOCAL)).json.task_levels, JSON.stringify(DEFAULT_TASK_LEVELS));
  const saved = await save(settings);
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(saved.json.task_levels), settings);

  try {
    const common = { name: 'Temporary level project', brief: 'Check the settings assigned to this new project.' };
    for (const input of [{}, { level: 'hard', agent: 'kimi' }]) {
      const error = await callTool('create_project', { ...common, ...input });
      assert.equal(error.isError, true);
      assert.match(error.text, /Give either agent or level\./);
    }
    for (const overrides of [{}, { model: 'gpt-5.6-sol', effort: 'low' }]) {
      const made = await tool('create_project', { ...common, level: 'hard', ...overrides });
      assert.equal(made.level, 'hard');
      assert.equal(made.agent, 'codex');
      assert.equal(made.model, overrides.model ?? 'gpt-5.5');
      assert.equal(made.effort, overrides.effort ?? 'xhigh');
      const project = (await call(desktop, 'GET', `/api/projects/${made.id}`, LOCAL)).json;
      assert.equal(project.model, made.model);
      assert.equal(project.effort, made.effort);
      await tool('delete_project', { project: made.id, confirm_name: made.name, delete_files: true });
    }
  } finally {
    await save(DEFAULT_TASK_LEVELS);
  }
});

test('create_project uses the ready backup and explains when neither agent is ready', async () => {
  const accounts = new DatabaseSync(path.join(desktop.dir, 'data', 'app.db'));
  const rest = accounts.prepare("UPDATE agent_accounts SET rest_until = ? WHERE agent = 'codex' AND is_main = 1");
  const save = (task_levels) => call(desktop, 'PUT', '/api/settings', { ...LOCAL, body: { task_levels } });
  rest.run(Date.now() + 60 * 60_000);
  try {
    const args = { name: 'Temporary backup project', brief: 'Check which agent is assigned to this new project.' };
    const made = await tool('create_project', { ...args, level: 'hard' });
    assert.equal(made.level, 'hard');
    assert.equal(made.agent, 'kimi');
    assert.equal(made.model, 'kimi-code/k3.1-pro');
    assert.equal(made.effort, 'max');
    assert.match(made.note, /ChatGPT has no accounts with usage left.*backup Kimi/);
    // feat/agent-stand-in: the project remembers its level (its agent and backup take its work first).
    assert.equal((await tool('get_project', { project: made.id })).task_level, 'hard');
    await tool('delete_project', { project: made.id, confirm_name: made.name, delete_files: true });

    const easy = { agent: 'claude', model: '', effort: '', backup: 'codex' };
    assert.equal((await save({ ...DEFAULT_TASK_LEVELS, easy })).status, 200);
    const error = await callTool('create_project', { ...args, level: 'easy' });
    assert.equal(error.isError, true);
    assert.match(error.text, /Easy work goes to Claude, which has no API key \(Settings → Claude\).*backup ChatGPT has no accounts with usage left \(Settings → ChatGPT\)/);
    const { task_levels, codex } = await tool('status');
    assert.equal(task_levels.easy.ready, false);
    assert.match(task_levels.easy.problem, /Claude has no API key/);
    assert.equal(task_levels.easy.effective_agent, undefined, 'no agent can take easy work now');
    assert.equal(task_levels.easy.backup_ready, false);
    assert.equal(task_levels.hard.ready, false);
    assert.equal(task_levels.hard.effective_agent, 'kimi', 'a new hard project gets the backup');
    assert.equal(task_levels.hard.backup_ready, true);
    assert.ok(Date.parse(task_levels.hard.main_available_again_at) > Date.now());
    // The agent's own status says the same: not ready while every account rests, and when it is back.
    assert.equal(codex.ready, false);
    assert.equal(codex.available, false);
    assert.equal(codex.unavailable_reason, 'out of usage');
    assert.equal(codex.available_again_at, task_levels.hard.main_available_again_at);
    assert.match(codex.problem, /^ChatGPT is out of usage/);
  } finally {
    rest.run(null);
    accounts.close();
    await save(DEFAULT_TASK_LEVELS);
  }
});

// The projects of these tests are named so that they sort after "Shop", and all of them are deleted again.
test('delete_project: only with the exact name, never while the agent works or messages wait; it deletes the folder the app made', async () => {
  const made = await tool('create_project', { name: 'Throwaway app', agent: 'kimi', brief: 'A project that is deleted again at once.' });
  const wrongName = await callTool('delete_project', { project: made.id, confirm_name: 'throwaway app', delete_files: true });
  assert.ok(wrongName.isError);
  assert.match(wrongName.text, /Nothing was deleted: project \d+ is called "Throwaway app", not "throwaway app"\. .*exact name/);
  assert.equal((await tool('get_project', { project: made.id })).name, 'Throwaway app');

  const slow = await tool('send_message', { project: made.id, message: '[fake:slow] take your time', wait_seconds: 0 });
  assert.equal(slow.status, 'working');
  const working = await tool('delete_project', { project: made.id, confirm_name: 'Throwaway app', delete_files: true });
  assert.deepEqual([working.deleted, working.reason], [false, 'Its agent is working.']);
  assert.match(working.next, /wait_for_reply .*stop/);
  assert.equal((await tool('send_message', { project: made.id, message: '[fake:echo] after the stop', wait_seconds: 0 })).status, 'queued');
  await tool('stop', { project: made.id });
  assert.equal((await tool('wait_for_reply', { ticket: slow.ticket, wait_seconds: 30 })).status, 'stopped');
  const queued = await tool('delete_project', { project: made.id, confirm_name: 'Throwaway app', delete_files: true });
  assert.deepEqual([queued.deleted, queued.reason], [false, 'Messages wait in its queue.']);
  assert.match(queued.next, /queue .*"list"/);
  const setupTab = await call(desktop, 'DELETE', `/api/projects/${made.id}`, LOCAL);
  assert.equal(setupTab.status, 409, 'the Setup tab follows the same rules');
  assert.match(setupTab.json.error, /queue/);
  await tool('queue', { project: made.id, action: 'clear' });

  // The agent's files, and a link inside the folder to a folder elsewhere: the link goes, not what it points to.
  fs.writeFileSync(path.join(made.folder, 'index.html'), '<h1>Bye</h1>');
  const elsewhere = path.join(desktop.dir, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'not part of the project');
  fs.symlinkSync(elsewhere, path.join(made.folder, 'linked'), 'junction');
  const restorePoints = path.join(desktop.dir, 'data', 'backups', `project-${made.id}`);
  assert.ok(fs.existsSync(restorePoints), 'its session made a restore point');

  const deleted = await tool('delete_project', { project: made.id, confirm_name: 'Throwaway app', delete_files: true });
  assert.deepEqual(deleted, { deleted: true, id: made.id, name: 'Throwaway app', files: 'deleted' });
  assert.ok(!fs.existsSync(made.folder));
  assert.ok(fs.existsSync(path.join(elsewhere, 'keep.txt')), 'a link is never followed');
  assert.ok(!fs.existsSync(restorePoints), 'the restore points, copies of the folder, went with it');
  assert.deepEqual(fs.readdirSync(path.join(desktop.dir, 'projects')).filter((f) => f.startsWith('.deleted-')), [], 'nothing is left behind');
  assert.equal((await tool('wait_for_reply', { ticket: slow.ticket })).status, 'gone', "a ticket of a deleted project says so");
  const lookup = await callTool('get_project', { project: made.id });
  assert.ok(lookup.isError);
  assert.match(lookup.text, /There is no project/);
  // A number is only ever an id: the number of a deleted project never leads to a project whose name holds its digits.
  const lookalike = await tool('create_project', { name: `Order ${made.id}`, agent: 'kimi', brief: 'Its name holds the number of a deleted project.' });
  for (const project of [made.id, String(made.id)]) {
    const stale = await callTool('send_message', { project, message: '[fake:echo] for the deleted project', wait_seconds: 0 });
    assert.ok(stale.isError, JSON.stringify(stale));
    assert.match(stale.text, new RegExp(`There is no project ${made.id}: it was deleted, or it got a new number`));
  }
  assert.equal((await tool('get_project', { project: `Order ${made.id}` })).id, lookalike.id, 'its name still finds it');
  assert.equal((await tool('delete_project', { project: lookalike.id, confirm_name: `Order ${made.id}`, delete_files: true })).deleted, true);
});

test('delete_project never deletes a folder that was chosen for the project, nor what a link leads to', async () => {
  // Folders given when the project was made: outside the app's projects folder (with files in it), and inside it.
  const own = path.join(desktop.dir, 'my own work', 'Site');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'index.html'), '<h1>Mine</h1>');
  const chosen = await tool('create_project', { name: 'Throwaway chosen', agent: 'kimi', brief: 'A project in a folder that was chosen for it.', folder: own });
  assert.match(chosen.note, /already held 1 item: the agent works with what is there/, 'it does not start in existing files unnoticed');
  const inside = await tool('create_project', {
    name: 'Throwaway inside', agent: 'kimi', brief: 'A chosen folder inside the projects folder.', folder: path.join(desktop.dir, 'projects', 'Chosen inside'),
  });
  assert.equal(inside.note, undefined, 'a new folder: nothing to say');
  // A folder the app made, changed afterwards in the Setup tab to another folder in the projects folder.
  const changed = await tool('create_project', { name: 'Throwaway changed', agent: 'kimi', brief: 'Its folder is changed in Setup afterwards.' });
  const changedTo = path.join(desktop.dir, 'projects', 'Changed in Setup');
  assert.equal((await call(desktop, 'PUT', `/api/projects/${changed.id}`, { ...LOCAL, body: { folder: changedTo } })).status, 200);

  for (const [p, folder] of [[chosen, own], [inside, inside.folder], [changed, changedTo]]) {
    const r = await tool('delete_project', { project: p.id, confirm_name: p.name, delete_files: true });
    assert.equal(r.deleted, true);
    assert.equal(r.files, `kept at ${folder}`);
    assert.match(r.note, /never deleted/);
    assert.ok(fs.existsSync(folder), `${folder} is still there`);
  }
  assert.ok(fs.existsSync(path.join(own, 'index.html')));

  // A folder the app chose that turns out to be a link to a folder elsewhere.
  const target = path.join(desktop.dir, 'link target');
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, path.join(desktop.dir, 'projects', 'Throwaway linked'), 'junction');
  const linked = await tool('create_project', { name: 'Throwaway linked', agent: 'kimi', brief: 'Its folder is a link to a folder elsewhere.' });
  assert.equal(linked.folder, path.join(desktop.dir, 'projects', 'Throwaway linked'));
  fs.writeFileSync(path.join(target, 'keep.txt'), 'elsewhere');
  const r = await tool('delete_project', { project: linked.id, confirm_name: 'Throwaway linked', delete_files: true });
  assert.equal(r.files, `kept at ${linked.folder}`);
  assert.match(r.note, /link to another place/);
  assert.ok(fs.existsSync(path.join(target, 'keep.txt')));
  assert.ok(!(await tool('list_projects')).some((p) => p.name.startsWith('Throwaway')));
});

test('delete_project with its files: a folder in use is left whole, and nothing is deleted', { skip: process.platform !== 'win32' && 'only Windows keeps a folder in use from being moved' }, async () => {
  const made = await tool('create_project', { name: 'Throwaway busy', agent: 'kimi', brief: 'A program has a file of its folder open.' });
  const file = path.join(made.folder, 'index.html');
  fs.writeFileSync(file, '<h1>Busy</h1>');
  // A program that keeps the file open, as most Windows programs do (without letting others delete it).
  const script = `$f = [System.IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'Read', 'Read'); Write-Output ready; Start-Sleep 60`;
  const busy = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve) => busy.stdout.once('data', resolve));
    const r = await tool('delete_project', { project: made.id, confirm_name: 'Throwaway busy', delete_files: true });
    assert.deepEqual([r.deleted, r.reason], [false, 'Its folder is in use by a window or program, so nothing was deleted.']);
    assert.match(r.next, /delete_files false/);
    assert.ok(fs.existsSync(file));
    assert.equal((await tool('get_project', { project: made.id })).name, 'Throwaway busy', 'the project is still there');
  } finally {
    const exited = new Promise((resolve) => busy.once('exit', resolve));
    busy.kill();
    await exited;
  }
  // Windows lets go of the file a moment after the program has ended.
  let again;
  for (let i = 0; i < 20 && !again?.deleted; i++) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 250));
    again = await tool('delete_project', { project: made.id, confirm_name: 'Throwaway busy', delete_files: true });
  }
  assert.equal(again.files, 'deleted', JSON.stringify(again));
  assert.ok(!fs.existsSync(made.folder));
});

test('mistakes get plain answers, and only programs on this computer reach the tools', async () => {
  const missing = await callTool('send_message', { project: 'no such project', message: 'hi' });
  assert.ok(missing.isError);
  assert.match(missing.text, /There is no project "no such project"\. Projects: \d+ "Shop"/);
  const ticket = await callTool('wait_for_reply', { ticket: 't_0000000000' });
  assert.ok(ticket.isError);
  assert.match(ticket.text, /Unknown ticket/);
  assert.ok((await callTool('wait_for_reply', {})).isError);

  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const accept = { Accept: 'application/json, text/event-stream' };
  assert.equal((await call(desktop, 'POST', '/api/mcp', { host: 'evil.example', body, headers: accept })).status, 403, 'other host names');
  assert.equal((await call(desktop, 'POST', '/api/mcp', { host: '127.0.0.1', body, headers: { ...accept, Origin: 'https://evil.example' } })).status, 403, 'websites');
  assert.equal((await call(desktop, 'GET', '/api/mcp', { host: '127.0.0.1' })).status, 401);
  assert.equal((await call(desktop, 'GET', '/api/mcp', { host: '127.0.0.1', headers: desktop.mcpAuth })).status, 405);
});

// ---------- The web version ----------

const STATUS_CALL = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'status', arguments: {} } };

/** A request to the web version's /api/mcp; `message` is the JSON-RPC answer (from the stream, or the error body). */
async function rpc(headers = {}, message = STATUS_CALL, endpoint = '/api/mcp') {
  const r = await call(web, 'POST', endpoint, { body: message, headers: { Accept: 'application/json, text/event-stream', ...headers } });
  const line = r.text.split('\n').find((l) => l.startsWith('data: '));
  return { ...r, message: line ? JSON.parse(line.slice(6)) : r.json };
}

const passwordFile = () => path.join(web.dir, 'data', 'initial-password.txt');

async function signIn(ip) {
  const password = fs.readFileSync(passwordFile(), 'utf8').trim();
  const r = await call(web, 'POST', '/api/login', { body: { password }, headers: { 'X-Forwarded-For': ip } });
  return String(r.headers['set-cookie']?.[0] ?? '').split(';')[0];
}

test('the web version: an access token opens /api/mcp but no browser API routes', async () => {
  const anonymous = await rpc();
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.message.error.message, /needs an access token\. Sign in from your client/);
  const wrong = await rpc({ Authorization: 'Bearer arc_not_a_token', 'X-Forwarded-For': '198.51.100.20' });
  assert.equal(wrong.status, 401);
  assert.match(wrong.message.error.message, /This access token is not valid/);

  const cookie = await signIn('198.51.100.21');
  const made = await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: "Berk's laptop" } });
  assert.equal(made.status, 200);
  assert.match(made.json.token, /^arc_[\w-]{40,}$/);
  const auth = { Authorization: `Bearer ${made.json.token}` };
  const ok = await rpc(auth);
  assert.equal(ok.status, 200, ok.text);
  assert.match(JSON.parse(ok.message.result.content[0].text).app, /\(web version\)$/);

  assert.equal((await call(web, 'GET', '/api/projects', { headers: auth })).status, 401, 'the token does not open browser API routes');
  assert.equal((await call(web, 'GET', '/api/access-tokens', { headers: auth })).status, 401, 'nor more tokens');
  const list = await call(web, 'GET', '/api/access-tokens', { cookie });
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].name, "Berk's laptop");
  assert.ok(list.json[0].last_used, 'when it was last used');
  assert.equal(list.json[0].sessions, 0, 'and how many agent sessions it started');
  assert.ok(!list.text.includes(made.json.token), 'the list never shows a token again');
  assert.ok(!web.output().includes(made.json.token), 'tokens never appear in the log');

  assert.equal((await call(web, 'DELETE', `/api/access-tokens/${made.json.id}`, { cookie })).status, 200);
  assert.equal((await rpc(auth)).status, 401, 'a removed token stops working');
  assert.equal((await call(web, 'GET', '/.well-known/unknown')).status, 404);
});

test('Agent links use the configured address, serve both protocols and revoke immediately', async () => {
  const cookie = await signIn('198.51.100.98');
  const address = 'https://links.example.test:8443';
  const save = web_address => call(web, 'PUT', '/api/settings/web-address', { cookie, body: { web_address } });
  const script = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: 'Link maker' } })).json;
  const auth = { Authorization: 'Bearer ' + script.token };
  const use = async (name, args, endpoint) => {
    const res = await rpc(endpoint ? {} : auth, {
      jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: args },
    }, endpoint);
    const result = res.message?.result;
    assert.ok(result && !result.isError, name);
    return JSON.parse(result.content[0].text);
  };
  const links = args => use('agent_links', args);
  assert.equal((await save(address)).status, 200);
  try {
    assert.equal((await call(web, 'GET', '/connect/' + script.token)).status, 404);
    const made = await links({ action: 'create', name: 'Yearloop' });
    const endpoint = new URL(made.link).pathname;
    const secret = endpoint.slice('/connect/'.length);
    assert.ok(made.link === address + endpoint && secret.length > 42 && !made.token);
    const guide = await call(web, 'GET', endpoint);
    assert.equal(guide.status, 200);
    assert.match(guide.headers['content-type'], /^text\/markdown; charset=utf-8/i);
    assert.equal(guide.headers['cache-control'], 'no-store');
    assert.equal(guide.headers['referrer-policy'], 'no-referrer');
    assert.equal(guide.headers['x-robots-tag'], 'noindex');
    assert.ok(guide.text.split('\n').length < 120 && guide.text.includes(made.link));
    assert.ok(guide.text.includes(address + '/api/v1') && guide.text.includes('Authorization: Bearer ' + secret));
    assert.ok(!guide.text.includes(script.token) && !guide.text.includes(ORIGIN));
    assert.equal((await call(web, 'GET', '/api/v1/status', { headers: { Authorization: 'Bearer ' + secret } })).status, 200);
    const init = await rpc({}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Link test', version: '1' },
    } }, endpoint);
    assert.ok(init.message?.result?.instructions.includes('agent_links'));
    const tools = await rpc({}, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, endpoint);
    assert.ok(tools.message.result.tools.some(t => t.name === 'send_message'));
    assert.ok((await use('status', {}, endpoint)).app);
    const project = await use('create_project', { name: 'Link attribution', agent: 'kimi', brief: 'Check the link.' }, endpoint);
    const sent = await use('send_message', { project: project.id, message: '[fake:answer] ' + made.link, wait_seconds: 30 }, endpoint);
    const chat = await use('get_conversation', { project: project.id }, endpoint);
    assert.equal(chat.sessions[0].started_by, 'Agent link · Yearloop');
    assert.ok(!JSON.stringify([sent, chat]).includes(secret));
    const list = await links({ action: 'list' });
    assert.ok(!JSON.stringify(list).includes(secret));
    const row = list.links.find(link => link.id === made.id);
    assert.equal(row.name, 'Agent link · Yearloop');
    assert.ok(row.created_at && row.last_used && row.made_by.id);
    assert.equal(row.sessions, 1);
    assert.equal((await links({ action: 'delete', id: script.id })).deleted, false);
    const tokens = await call(web, 'GET', '/api/access-tokens', { cookie });
    assert.ok(!tokens.text.includes(secret) && tokens.json.some(t => t.id === made.id));
    const db = new DatabaseSync(path.join(web.dir, 'data', 'app.db'));
    try {
      for (const table of ['access_tokens', 'runs', 'run_logs']) {
        assert.ok(!JSON.stringify(db.prepare('SELECT * FROM ' + table).all()).includes(secret), table);
      }
    } finally { db.close(); }
    const stream = await fetch('http://127.0.0.1:' + web.port + endpoint, {
      headers: { Accept: 'text/event-stream' }, signal: AbortSignal.timeout(25000),
    });
    try {
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    } finally { await stream.body.cancel(); }
    assert.equal((await call(web, 'DELETE', endpoint)).status, 200);
    assert.equal((await links({ action: 'delete', id: made.id })).deleted, true);
    for (const method of ['GET', 'POST', 'DELETE']) {
      const gone = await call(web, method, endpoint, { cookie, headers: auth });
      assert.equal(gone.status, 404);
      assert.equal(gone.text.length, 0);
    }
    assert.equal((await call(web, 'GET', '/api/v1/status', { headers: { Authorization: 'Bearer ' + secret } })).status, 401);
    assert.ok(!web.output().includes(secret));
    const browser = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { agent_link: true, name: 'Laptop' } })).json;
    assert.ok(browser.link.startsWith(address + '/connect/'));
    assert.equal((await call(web, 'DELETE', '/api/access-tokens/' + browser.id, { cookie })).status, 200);
    assert.equal((await call(web, 'GET', new URL(browser.link).pathname)).status, 404);
    const headers = { 'X-Forwarded-For': '198.51.100.99' };
    for (let n = 0; n < 30; n++) assert.equal((await call(web, 'GET', '/connect/wrong', { headers })).status, 404);
    assert.equal((await call(web, 'GET', '/connect/wrong', { headers })).status, 429);
    await use('delete_project', { project: project.id, confirm_name: project.name, delete_files: true });
  } finally {
    await save('');
    await call(web, 'DELETE', '/api/access-tokens/' + script.id, { cookie });
  }
});

test('web MCP work keeps the access token name and id, and MCP status and conversations show who started it', async () => {
  const cookie = await signIn('198.51.100.23');
  const made = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: "Ayse's workstation" } })).json;
  const auth = { Authorization: `Bearer ${made.token}` };
  const use = async (name, args) => {
    const response = await rpc(auth, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: args } });
    const result = response.message?.result;
    assert.ok(result && !result.isError, response.text);
    return JSON.parse(result.content[0].text);
  };

  const created = await use('create_project', { name: 'Token attribution', agent: 'kimi', brief: 'A project used to check named access-token attribution.' });
  const project = (await call(web, 'GET', `/api/projects/${created.id}`, { cookie })).json;
  assert.equal(project.created_by_kind, 'mcp');
  assert.equal(project.created_by, "Ayse's workstation");
  assert.equal(project.created_by_id, String(made.id));

  const started = await use('send_message', { project: created.id, message: '[fake:slow] token attribution', wait_seconds: 0 });
  assert.equal(started.status, 'working');
  const status = await use('status', {});
  const working = status.working_now.find((row) => row.id === created.id);
  assert.equal(working.started_by, "Ayse's workstation");
  assert.ok(working.started_at);
  const conversation = await use('get_conversation', { project: created.id });
  const session = conversation.sessions.find((row) => row.id === started.session.id);
  assert.equal(session.started_by, "Ayse's workstation");
  const tokens = (await call(web, 'GET', '/api/access-tokens', { cookie })).json;
  assert.equal(tokens.find((row) => row.id === made.id).sessions, 1);

  assert.equal((await use('stop', { project: created.id })).stopped, true);
  assert.equal((await use('wait_for_reply', { ticket: started.ticket, wait_seconds: 30 })).status, 'stopped');
  assert.equal((await use('delete_project', { project: created.id, confirm_name: created.name, delete_files: true })).deleted, true);
});

test('the web version: a deleted project leaves its files unless asked, and a new project of the same name gets a fresh folder', async () => {
  const cookie = await signIn('198.51.100.22');
  const token = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: 'Deleting' } })).json.token;
  const remote = new Client({ name: 'test-web', version: '1.0.0' });
  const url = new URL(`http://127.0.0.1:${web.port}/api/mcp`);
  await remote.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const use = async (name, args) => {
    const r = await remote.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name} failed: ${r.content?.[0]?.text}`);
    return JSON.parse(r.content[0].text);
  };
  const projectsDir = path.join(web.dir, 'projects');
  try {
    const first = await use('create_project', { name: 'Leftovers', agent: 'kimi', brief: 'A project whose files are kept when it is deleted.' });
    assert.equal(first.folder, path.join(projectsDir, 'Leftovers'));
    fs.writeFileSync(path.join(first.folder, 'index.html'), '<h1>Old</h1>');
    const kept = await use('delete_project', { project: 'Leftovers', confirm_name: 'Leftovers' });
    assert.deepEqual(kept, { deleted: true, id: first.id, name: 'Leftovers', files: `kept at ${first.folder}` });
    assert.ok(fs.existsSync(path.join(first.folder, 'index.html')), 'without delete_files the files stay');

    const second = await use('create_project', { name: 'Leftovers', agent: 'kimi', brief: 'A new project with the name of the deleted one.' });
    assert.equal(second.folder, path.join(projectsDir, 'Leftovers 2'), "it does not start in the deleted project's files");
    assert.deepEqual(fs.readdirSync(second.folder), []);
    assert.equal(second.note, undefined);
    fs.writeFileSync(path.join(projectsDir, 'Notes'), 'a file, not a folder');
    const notes = await use('create_project', { name: 'Notes', agent: 'kimi', brief: 'A name that a file in the projects folder already has.' });
    assert.equal(notes.folder, path.join(projectsDir, 'Notes 2'));

    fs.writeFileSync(path.join(second.folder, 'index.html'), '<h1>New</h1>');
    const gone = await use('delete_project', { project: second.id, confirm_name: 'Leftovers', delete_files: true });
    assert.equal(gone.files, 'deleted', 'in the web version the app made every folder itself');
    assert.ok(!fs.existsSync(second.folder));
    assert.ok(fs.existsSync(path.join(first.folder, 'index.html')), "the old project's files are not touched");
    assert.equal((await use('delete_project', { project: notes.id, confirm_name: 'Notes', delete_files: true })).files, 'deleted');
    assert.ok(fs.existsSync(path.join(projectsDir, 'Notes')), 'nor is the file');
    assert.deepEqual(await use('list_projects', {}), []);
  } finally {
    await remote.close().catch(() => {});
  }
});

const redirectUri = 'http://localhost:26000/callback?test=1';
const mcpResource = ORIGIN + '/api/mcp';
const apiResource = ORIGIN + '/api/v1';
const verifier = 'x'.repeat(43);
const digest = (value, encoding = 'hex') => crypto.createHash('sha256').update(value).digest(encoding);
const bearer = (tokens) => ({ Authorization: 'Bearer ' + tokens.access_token });
const receipt = (page) => page.text.match(/name="request" value="([^"]+)"/)?.[1];
const cookieOf = (response) => response.headers['set-cookie']?.[0]?.split(';')[0];
const form = (fields) => new URLSearchParams(Object.entries(fields).filter(([, value]) => value !== undefined));

const register = (overrides = {}) => call(web, 'POST', '/oauth/register', {
  body: { client_name: 'Fake <Claude>', redirect_uris: ['http://localhost:4810/callback?test=1'],
    token_endpoint_auth_method: 'none', ...overrides },
});
const authorization = (clientId, overrides = {}) => '/oauth/authorize?' + form({
  client_id: clientId, response_type: 'code', redirect_uri: redirectUri, resource: mcpResource,
  code_challenge_method: 'S256', code_challenge: digest(verifier, 'base64url'), state: 'test-state', ...overrides,
});
const consent = (cookie, request, decision = 'allow', write = false, headers) =>
  call(web, 'POST', '/oauth/consent', { cookie, headers, body: new URLSearchParams({ request, decision, ...(write && { write: 'yes' }) }) });
const exchange = (clientId, code, overrides = {}) => call(web, 'POST', '/oauth/token', { body: form({
  grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri,
  code_verifier: verifier, resource: mcpResource, ...overrides,
}) });
const refresh = (clientId, tokens, overrides = {}) => call(web, 'POST', '/oauth/token', { body: form({
  grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource: mcpResource, ...overrides,
}) });
const listApps = (cookie) => call(web, 'GET', '/api/connected-apps', { cookie });
const oauthTool = async (tokens, name, args) => (await rpc(bearer(tokens), {
  jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: args },
})).message.result;

async function authorizeCode(clientId, cookie, { write = false, ...params } = {}) {
  const page = await call(web, 'GET', authorization(clientId, params), { cookie });
  assert.equal(page.status, 200);
  const response = await consent(cookie, receipt(page), 'allow', write);
  assert.equal(response.status, 303);
  const callback = new URL(response.headers.location);
  assert.equal(callback.port, '26000');
  assert.equal(callback.searchParams.get('test'), '1');
  assert.equal(callback.searchParams.get('state'), 'test-state');
  const code = callback.searchParams.get('code');
  assert.ok(code);
  return code;
}

test('OAuth discovery, public registration, normal sign-in and browser consent', async () => {
  assert.match((await rpc()).headers['www-authenticate'], /oauth-protected-resource\/api\/mcp", scope="read write"/);
  const invalid = await rpc({ Authorization: 'Bearer aro_at_unknown' });
  assert.match(invalid.headers['www-authenticate'], /scope="read write", error="invalid_token"/);
  const v1 = await call(web, 'GET', '/api/v1/overview');
  assert.equal(v1.status, 401);
  assert.match(v1.headers['www-authenticate'], /oauth-protected-resource\/api\/v1", scope="read"/);
  for (const [metadataPath, resource] of [['', mcpResource], ['/api/mcp', mcpResource], ['/api/v1', apiResource]]) {
    const metadata = await call(web, 'GET', '/.well-known/oauth-protected-resource' + metadataPath);
    assert.equal(metadata.status, 200);
    assert.equal(metadata.json.resource, resource);
    assert.deepEqual(metadata.json.authorization_servers, [ORIGIN]);
  }
  const metadata = (await call(web, 'GET', '/.well-known/oauth-authorization-server')).json;
  assert.equal(metadata.issuer, ORIGIN);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none', 'client_secret_post']);
  assert.deepEqual(metadata.revocation_endpoint_auth_methods_supported, ['none', 'client_secret_post']);
  assert.equal(metadata.registration_endpoint, ORIGIN + '/oauth/register');
  assert.equal(metadata.revocation_endpoint, ORIGIN + '/oauth/revoke');
  for (const uri of ['http://other.example/cb', 'http://127.1/cb', 'https://other.example/cb#fragment', 'https://name@other.example/cb']) {
    assert.equal((await register({ redirect_uris: [uri] })).status, 400, uri);
  }
  assert.equal((await register({ token_endpoint_auth_method: 'client_secret_basic' })).status, 400);
  const good = await register({ redirect_uris: [redirectUri, 'http://127.0.0.1:5321/cb', 'http://[::1]:5321/cb', 'https://client.example/cb'] });
  assert.equal(good.status, 201);
  const { client_id: id } = good.json;
  assert.equal(good.json.client_secret, undefined);
  assert.equal((await call(web, 'GET', authorization(id, { redirect_uri: 'https://another.example/cb' }))).status, 400);
  const noPkce = await call(web, 'GET', authorization(id, { code_challenge_method: 'plain' }));
  assert.equal(new URL(noPkce.headers.location).searchParams.get('error'), 'invalid_request');
  const wrongResource = await call(web, 'GET', authorization(id, { resource: ORIGIN + '/api/projects' }));
  assert.equal(new URL(wrongResource.headers.location).searchParams.get('error'), 'invalid_target');

  const url = authorization(id, { scope: 'read' });
  const bounced = await call(web, 'GET', url);
  const login = new URL(bounced.headers.location, ORIGIN);
  assert.equal(login.pathname, '/login');
  assert.equal(login.searchParams.get('continue'), url);
  assert.equal((await call(web, 'GET', login.pathname + login.search)).status, 200);
  const password = fs.readFileSync(passwordFile(), 'utf8').trim();
  const forged = await call(web, 'POST', '/api/login', { body: { password, continue: '//another.example/oauth/authorize' } });
  assert.equal(forged.json.continue, undefined);
  const signedIn = await call(web, 'POST', '/api/login', { body: { password, continue: login.searchParams.get('continue') } });
  const cookie = cookieOf(signedIn);
  const page = await call(web, 'GET', signedIn.json.continue, { cookie });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.text, /width=device-width/);
  assert.match(page.text, /Fake &lt;Claude&gt; wants to use Claude Agent Runner/);
  assert.match(page.text, /localhost:26000/);
  assert.match(page.text, /checkbox" checked disabled/);
  assert.match(page.text, /checkbox" name="write" value="yes">/);

  const key = receipt(page);
  assert.equal((await consent(cookie, 'z'.repeat(43))).status, 400, 'require CSRF token');
  assert.equal((await consent(cookieOf(forged), key)).status, 400, 'bind request to the browser session');
  assert.equal((await consent(cookie, key, 'allow', false, { Origin: 'https://another.example' })).status, 403);
  assert.equal((await consent(cookie, key, 'allow', false, { Authorization: 'Bearer arc_example' })).status, 401);
  const canceled = await consent(cookie, key, 'cancel');
  assert.equal(canceled.status, 303);
  const callback = new URL(canceled.headers.location);
  assert.equal(callback.searchParams.get('error'), 'access_denied');
  assert.equal(callback.searchParams.get('state'), 'test-state');
  assert.equal(callback.searchParams.has('code'), false);
  assert.equal((await consent(cookie, key)).status, 400);
  assert.deepEqual((await listApps(cookie)).json, []);
});

test('OAuth confidential registration uses the SDK secret for exchange, refresh and revocation', async () => {
  const registered = await register({ token_endpoint_auth_method: 'client_secret_post' });
  assert.equal(registered.status, 201);
  const { client_id: id, client_secret: secret, client_secret_expires_at: expiry } = registered.json;
  assert.ok(secret?.length >= 32);
  assert.equal(expiry, 0, 'the client secret can be used as long as the refresh grant stays active');
  const db = new DatabaseSync(path.join(web.dir, 'data', 'app.db'), { readOnly: true });
  try {
    const stored = JSON.parse(db.prepare('SELECT metadata FROM oauth_clients WHERE id = ?').get(id).metadata);
    assert.ok(stored.client_secret === digest(secret), 'only the secret hash is stored');
  } finally {
    db.close();
  }
  const cookie = await signIn('198.51.100.41');
  const code = await authorizeCode(id, cookie);
  for (const client_secret of [undefined, 'wrong secret', digest(secret)]) {
    assert.equal((await exchange(id, code, { client_secret })).json.error, 'invalid_client');
  }
  const exchanged = await exchange(id, code, { client_secret: secret });
  assert.equal(exchanged.status, 200);
  assert.equal((await refresh(id, exchanged.json)).json.error, 'invalid_client');
  const renewed = await refresh(id, exchanged.json, { client_secret: secret });
  assert.equal(renewed.status, 200);
  const revoke = (client_secret) => call(web, 'POST', '/oauth/revoke', {
    body: form({ client_id: id, token: renewed.json.refresh_token, client_secret }),
  });
  assert.equal((await revoke()).json.error, 'invalid_client');
  assert.equal((await revoke('wrong secret')).json.error, 'invalid_client');
  assert.equal((await rpc(bearer(renewed.json))).status, 200);
  assert.equal((await revoke(secret)).status, 200);
  assert.equal((await rpc(bearer(renewed.json))).status, 401);
  assert.ok(!web.output().includes(secret), 'the client secret stays out of logs');
});

test('OAuth consent uses recognized scopes to suggest write access', async () => {
  const id = (await register()).json.client_id;
  const cookie = await signIn('198.51.100.42');
  for (const [scope, checked] of [[undefined, true], ['claudeai', true], ['openid profile', true], ['read profile', false], ['read write profile', true]]) {
    const page = await call(web, 'GET', authorization(id, { scope }), { cookie });
    assert.equal(page.status, 200);
    const write = page.text.match(/<input type="checkbox" name="write"[^>]*>/)?.[0];
    assert.ok(write);
    assert.equal(write.includes(' checked'), checked, scope);
    assert.equal((await consent(cookie, receipt(page), 'cancel')).status, 303);
  }
  const page = await call(web, 'GET', authorization(id, { scope: 'read write profile', resource: apiResource }), { cookie });
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /name="write"/);
  assert.match(page.text, /spend your subscription’s picture allowance/);
  assert.equal((await consent(cookie, receipt(page), 'cancel')).status, 303);
});

test('OAuth clients can omit resource and still get audience-bound tokens and replay revocation', async () => {
  const id = (await register()).json.client_id;
  const cookie = await signIn('198.51.100.43');
  const mcpCode = await authorizeCode(id, cookie, { resource: undefined, scope: 'claudeai' });
  const mcp = await exchange(id, mcpCode, { resource: undefined });
  assert.equal(mcp.status, 200);
  assert.equal(mcp.json.scope, 'read', 'unticking Make changes grants view-only access');
  assert.equal((await rpc(bearer(mcp.json))).status, 200);
  assert.equal((await call(web, 'GET', '/api/v1/overview', { headers: bearer(mcp.json) })).status, 401);

  const apiCode = await authorizeCode(id, cookie, { resource: apiResource, scope: 'write', write: true });
  const api = await exchange(id, apiCode, { resource: undefined });
  assert.equal(api.status, 200);
  assert.equal(api.json.scope, 'read', 'a submitted write selection cannot give the REST grant write access');
  assert.equal((await rpc(bearer(api.json))).status, 401);
  const renewed = await refresh(id, api.json, { resource: undefined });
  assert.equal(renewed.status, 200);
  assert.equal((await rpc(bearer(renewed.json))).status, 401);
  assert.equal((await call(web, 'GET', '/api/v1/overview', { headers: bearer(renewed.json) })).status, 200);
  assert.equal((await refresh(id, api.json, { resource: mcpResource })).json.error, 'invalid_grant');
  assert.equal((await call(web, 'GET', '/api/v1/overview', { headers: bearer(renewed.json) })).status, 200);
  assert.equal((await refresh(id, api.json, { resource: undefined })).json.error, 'invalid_grant');
  assert.equal((await call(web, 'GET', '/api/v1/overview', { headers: bearer(renewed.json) })).status, 401);
  assert.equal((await call(web, 'POST', '/oauth/revoke', {
    body: form({ client_id: id, token: mcp.json.refresh_token }),
  })).status, 200);
  assert.deepEqual((await listApps(cookie)).json, []);
});

test('OAuth tokens enforce read and write scopes, resource binding, code checks, rotation and Disconnect', async () => {
  const id = (await register()).json.client_id;
  const cookie = await signIn('198.51.100.40');
  const code = await authorizeCode(id, cookie);
  assert.equal((await exchange(id, code, { code_verifier: 'y'.repeat(43) })).json.error, 'invalid_grant');
  assert.equal((await exchange(id, code, { redirect_uri: 'http://localhost:26001/callback?test=1' })).json.error, 'invalid_grant');
  assert.equal((await exchange(id, code, { resource: apiResource })).json.error, 'invalid_target');
  const expiredCode = await authorizeCode(id, cookie);
  const db = new DatabaseSync(path.join(web.dir, 'data', 'app.db'));
  try {
    db.prepare('UPDATE oauth_codes SET expires_at = 0 WHERE code_hash = ?').run(digest(expiredCode));
  } finally {
    db.close();
  }
  assert.equal((await exchange(id, expiredCode)).json.error, 'invalid_grant');
  const result = await exchange(id, code);
  assert.equal(result.status, 200);
  assert.equal(result.headers['cache-control'], 'no-store');
  const read = result.json;
  assert.equal(read.expires_in, 3600);
  assert.equal(read.scope, 'read');
  assert.equal((await exchange(id, code)).json.error, 'invalid_grant');
  const { message } = await rpc(bearer(read), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(message.result.tools.map((tool) => tool.name).sort(),
    ['activity', 'files', 'get_conversation', 'get_project', 'list_projects', 'memory', 'status', 'wait_for_idle', 'wait_for_reply']);
  assert.equal(message.result.tools.find((tool) => tool.name === 'memory').inputSchema.properties.action.const, 'read');
  for (const [name, args] of [['agent_links', { action: 'list' }], ['create_project', {}], ['send_to_projects', {}], ['memory', { action: 'write' }]]) {
    const denied = await rpc(bearer(read), { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(denied.status, 403);
    assert.match(denied.headers['www-authenticate'], /scope="read write", error="insufficient_scope"/);
    assert.match(denied.message.error.message, /requires write access/);
  }
  assert.equal((await call(web, 'GET', '/api/v1/overview', { headers: bearer(read) })).status, 401);
  assert.equal((await call(web, 'GET', '/api/connected-apps', { headers: bearer(read) })).status, 401);

  const write = (await exchange(id, await authorizeCode(id, cookie, { write: true }))).json;
  assert.equal(write.scope, 'read write');
  const link = JSON.parse((await oauthTool(write, 'agent_links', { action: 'create', name: 'OAuth' })).content[0].text);
  assert.ok(link.link.startsWith(ORIGIN + '/connect/'));
  const listed = JSON.parse((await oauthTool(write, 'agent_links', { action: 'list' })).content[0].text);
  assert.ok(listed.links.find(entry => entry.id === link.id)?.made_by?.id);
  assert.ok(JSON.parse((await oauthTool(write, 'agent_links', { action: 'delete', id: link.id })).content[0].text).deleted);
  const created = await oauthTool(write, 'create_project', { name: 'OAuth fixture', agent: 'kimi', brief: 'A project created to test OAuth permissions.' });
  assert.ok(!created.isError);
  const project = JSON.parse(created.content[0].text).id;
  assert.ok(!(await oauthTool(read, 'files', { project, action: 'list' })).isError);
  const memory = await oauthTool(read, 'memory', { project, action: 'read', path: '/memories/brief.md' });
  assert.match(memory.content[0].text, /A project created to test OAuth permissions/);
  const sent = await oauthTool(write, 'send_to_projects', { messages: [{ project, message: '[fake:answer]' }], wait_seconds: 0 });
  const { still_waiting: tickets } = JSON.parse(sent.content[0].text);
  assert.equal(tickets.length, 1);
  const followed = await oauthTool(read, 'wait_for_reply', { tickets, wait_seconds: 30 });
  const batch = JSON.parse(followed.content[0].text);
  assert.equal(batch.results[0].status, 'done');
  assert.equal(batch.results[0].session.started_by, 'Fake <Claude>');
  assert.deepEqual(batch.still_waiting, []);
  assert.ok(!(await oauthTool(write, 'delete_project', { project, confirm_name: 'OAuth fixture', delete_files: true })).isError);

  const api = (await exchange(id, await authorizeCode(id, cookie, { resource: apiResource }), { resource: apiResource })).json;
  assert.equal(api.scope, 'read');
  assert.equal((await call(web, 'GET', '/api/v1/overview', { headers: bearer(api) })).status, 200);
  assert.equal((await rpc(bearer(api))).status, 401);
  assert.equal((await refresh(id, read, { resource: apiResource })).json.error, 'invalid_target');
  assert.equal((await refresh(id, read, { scope: 'read write' })).json.error, 'invalid_scope');
  const rotated = (await refresh(id, read)).json;
  assert.equal(rotated.scope, 'read');
  assert.notEqual(rotated.refresh_token, read.refresh_token);
  assert.notEqual(rotated.access_token, read.access_token);
  assert.equal((await rpc(bearer(rotated))).status, 200);
  const stored = new DatabaseSync(path.join(web.dir, 'data', 'app.db'), { readOnly: true });
  let grant;
  try {
    grant = stored.prepare('SELECT * FROM oauth_grants WHERE access_hash = ?').get(digest(rotated.access_token));
    assert.equal(grant.refresh_hash, digest(rotated.refresh_token));
    assert.equal(grant.refresh_expires_at - grant.access_expires_at, (30 * 24 - 1) * 3_600_000);
    assert.equal(stored.prepare('SELECT token_hash FROM oauth_spent_refresh WHERE grant_id = ?').get(grant.id).token_hash, digest(read.refresh_token));
  } finally {
    stored.close();
  }
  const apps = (await listApps(cookie)).json;
  assert.equal(apps.length, 3);
  assert.deepEqual(apps.find((app) => app.id === grant.id), {
    id: grant.id, name: 'Fake <Claude>', scope: 'read', created_at: grant.created_at, last_used: grant.last_used,
    // The owner who approved it (the main owner here, signed in with the password).
    made_by: { id: 1, name: 'Owner', role: 'owner' },
  });
  assert.equal(grant.created_by, 1);
  assert.ok(grant.last_used >= grant.created_at);
  assert.equal((await call(web, 'DELETE', '/api/connected-apps/' + grant.id, { cookie })).status, 200);
  assert.equal((await rpc(bearer(rotated))).status, 401);
  assert.equal((await refresh(id, rotated)).json.error, 'invalid_grant');
  const newWrite = (await refresh(id, write)).json;
  assert.equal(newWrite.scope, 'read write');
  assert.equal((await refresh(id, write)).json.error, 'invalid_grant', 'replay revokes the rotated grant');
  assert.equal((await rpc(bearer(newWrite))).status, 401);
  const revocation = { body: new URLSearchParams({ client_id: id, token: api.refresh_token }) };
  assert.equal((await call(web, 'POST', '/oauth/revoke', revocation)).status, 200);
  assert.equal((await call(web, 'POST', '/oauth/revoke', revocation)).status, 200);
  assert.equal((await call(web, 'GET', '/api/v1/overview', { headers: bearer(api) })).status, 401);
  assert.deepEqual((await listApps(cookie)).json, []);
});

test('the desktop app completes OAuth with the pinned SDK client and no app password', async () => {
  const base = 'http://127.0.0.1:' + desktop.port;
  const url = new URL('/api/mcp', base);
  const remote = new Client({ name: 'Desktop OAuth client', version: '1.0.0' });
  const oauth = {
    redirectUrl: 'http://[::1]:25822/callback',
    clientMetadata: { client_name: 'Desktop OAuth client', redirect_uris: ['http://[::1]:25822/callback'], token_endpoint_auth_method: 'none' },
    clientInformation: () => oauth.registration,
    saveClientInformation: (info) => { oauth.registration = info; },
    tokens: () => oauth.credentials,
    saveTokens: (tokens) => { oauth.credentials = tokens; },
    redirectToAuthorization: (url) => { oauth.authorizeUrl = url; },
    saveCodeVerifier: (verifier) => { oauth.verifier = verifier; },
    codeVerifier: () => oauth.verifier,
  };
  const transport = new StreamableHTTPClientTransport(url, { authProvider: oauth });
  try {
    await assert.rejects(remote.connect(transport), UnauthorizedError);
    assert.equal(oauth.authorizeUrl.searchParams.get('resource'), url.href);
    const consentPage = await fetch(oauth.authorizeUrl, { redirect: 'manual' });
    assert.equal(consentPage.status, 200);
    const body = await consentPage.text();
    assert.match(body, /Desktop OAuth client wants to use Claude Agent Runner/);
    const approved = await fetch(new URL('/oauth/consent', base), {
      method: 'POST', redirect: 'manual',
      headers: { Cookie: consentPage.headers.get('set-cookie').split(';')[0], Origin: base },
      body: new URLSearchParams({ request: receipt({ text: body }), decision: 'allow' }),
    });
    assert.equal(approved.status, 303);
    await transport.finishAuth(new URL(approved.headers.get('location')).searchParams.get('code'));
    await remote.connect(new StreamableHTTPClientTransport(url, { authProvider: oauth }));
    assert.ok((await remote.listTools()).tools.some((tool) => tool.name === 'status'));
    assert.ok(!(await remote.callTool({ name: 'list_projects', arguments: {} })).isError);
    const headers = bearer(oauth.credentials);
    assert.equal((await fetch(new URL('/api/projects', base), { headers })).status, 401);
    assert.equal((await fetch(new URL('/api/connected-apps', base), { headers })).status, 401);
  } finally {
    await remote.close();
  }
});

test('the web address becomes the OAuth issuer and resource while both browser origins are accepted', async () => {
  const host = 'runner.example.test:8443';
  const address = `https://${host}`;
  const foreign = 'https://foreign.example.test';
  const cookie = await signIn('198.51.100.31');
  const saveAddress = (web_address) => call(web, 'PUT', '/api/settings/web-address', { cookie, body: { web_address } });
  const metadataPath = '/.well-known/oauth-protected-resource';
  const issuerPath = '/.well-known/oauth-authorization-server';
  async function checkDiscovery(base, requestHost = PUBLIC) {
    const issuer = (await call(web, 'GET', issuerPath, { host: requestHost })).json;
    assert.equal(issuer.issuer, base);
    for (const [name, path] of [['authorization', 'authorize'], ['token', 'token'], ['registration', 'register'], ['revocation', 'revoke']]) {
      assert.equal(issuer[`${name}_endpoint`], `${base}/oauth/${path}`);
    }
    for (const [path, requestPath, scope] of [['/api/mcp', '/api/mcp', 'read write'], ['/api/v1', '/api/v1/overview', 'read']]) {
      const challenge = await call(web, 'GET', requestPath, { host: requestHost });
      assert.equal(challenge.status, 401);
      assert.equal(challenge.headers['www-authenticate'], `Bearer resource_metadata="${base}${metadataPath}${path}", scope="${scope}"`);
      const metadata = await call(web, 'GET', metadataPath + path, { host: requestHost });
      assert.equal(metadata.json.resource, base + path);
      assert.deepEqual(metadata.json.authorization_servers, [base]);
    }
  }

  await checkDiscovery(ORIGIN);
  assert.equal((await call(web, 'GET', issuerPath, { host })).status, 403);
  const id = (await register()).json.client_id;
  const oldTokens = (await exchange(id, await authorizeCode(id, cookie))).json;
  const oldCode = await authorizeCode(id, cookie);
  const script = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: 'Address test' } })).json;
  assert.equal((await saveAddress(address)).status, 200);
  try {
    await checkDiscovery(address);
    await checkDiscovery(address, host);
    for (const h of [host, PUBLIC, '127.0.0.1', 'localhost']) assert.equal((await call(web, 'GET', issuerPath, { host: h })).status, 200);
    assert.equal((await call(web, 'GET', issuerPath, { host: 'foreign.example.test' })).status, 403);
    for (const Origin of [address, ORIGIN, 'http://localhost:4280', 'http://127.0.0.1']) {
      assert.equal((await call(web, 'GET', '/api/ping', { host, headers: { Origin } })).status, 200);
    }
    for (const Origin of [foreign, `http://${host}`, `${address}0`]) {
      assert.equal((await call(web, 'GET', '/api/ping', { host, headers: { Origin } })).status, 403);
    }

    const rejected = await call(web, 'GET', authorization(id), { cookie, host });
    assert.equal(new URL(rejected.headers.location).searchParams.get('error'), 'invalid_target');
    assert.equal((await exchange(id, oldCode)).json.error, 'invalid_grant');
    assert.equal((await refresh(id, oldTokens)).json.error, 'invalid_grant');
    assert.equal((await rpc(bearer(oldTokens))).status, 401);
    assert.equal((await rpc(bearer({ access_token: script.token }))).status, 200);

    for (const [path, origin, requestHost] of [['/api/mcp', address, host], ['/api/v1', ORIGIN, PUBLIC]]) {
      const resource = address + path;
      const page = await call(web, 'GET', authorization(id, { resource }), { cookie, host: requestHost });
      assert.equal(page.status, 200);
      const request = receipt(page);
      assert.equal((await consent(cookie, request, 'allow', false, { Host: requestHost, Origin: foreign })).status, 403);
      const approved = await consent(cookie, request, 'allow', false, { Host: requestHost, Origin: origin });
      assert.equal(approved.status, 303);
      const code = new URL(approved.headers.location).searchParams.get('code');
      assert.equal((await exchange(id, code, { resource: ORIGIN + path })).json.error, 'invalid_target');
      const tokens = await exchange(id, code, { resource });
      assert.equal(tokens.status, 200, tokens.text);
      assert.equal((await refresh(id, tokens.json, { resource: ORIGIN + path })).json.error, 'invalid_target');
      assert.equal((await refresh(id, tokens.json, { resource })).status, 200);
    }
    const page = await call(web, 'GET', authorization(id, { resource: undefined }), { cookie, host });
    assert.equal((await consent(cookie, receipt(page), 'cancel', false, { Origin: 'http://localhost:4280' })).status, 303);
  } finally {
    assert.equal((await saveAddress('')).status, 200);
    await call(web, 'DELETE', `/api/access-tokens/${script.id}`, { cookie });
  }
  await checkDiscovery(ORIGIN);
  assert.equal((await call(web, 'GET', issuerPath, { host })).status, 403);
  assert.equal((await call(web, 'GET', '/api/ping', { headers: { Origin: address } })).status, 403);
  assert.equal((await refresh(id, oldTokens)).json.error, 'invalid_grant');
  assert.equal((await exchange(id, await authorizeCode(id, cookie))).status, 200);
});

test('wrong OAuth and script tokens share a limit, and changing the password revokes both', async () => {
  for (let i = 0; i < 30; i++) await rpc({ Authorization: 'Bearer ' + (i % 2 ? 'aro_at_' : 'arc_') + i, 'X-Forwarded-For': '198.51.100.30' });
  const held = await rpc({ Authorization: 'Bearer arc_one_more_guess', 'X-Forwarded-For': '198.51.100.30' });
  assert.equal(held.status, 429);
  const cookie = await signIn('198.51.100.30');
  assert.match(cookie, /^ar_session=./, 'the same address can still sign in with the password');

  const token = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: 'Desk' } })).json.token;
  assert.equal((await rpc({ Authorization: `Bearer ${token}` })).status, 200);
  const id = (await register()).json.client_id;
  const oauth = (await exchange(id, await authorizeCode(id, cookie, { write: true }))).json;
  const unusedCode = await authorizeCode(id, cookie);
  const pending = receipt(await call(web, 'GET', authorization(id), { cookie }));
  assert.equal((await rpc(bearer(oauth))).status, 200);
  const current = fs.readFileSync(passwordFile(), 'utf8').trim();
  assert.equal((await call(web, 'POST', '/api/password', { cookie, body: { current, password: 'a brand new password' } })).status, 200);
  assert.equal((await rpc({ Authorization: `Bearer ${token}` })).status, 401, 'whoever knew the old password may have made it');
  assert.deepEqual((await call(web, 'GET', '/api/access-tokens', { cookie })).json, []);
  assert.equal((await rpc(bearer(oauth))).status, 401);
  assert.equal((await refresh(id, oauth)).json.error, 'invalid_grant');
  assert.equal((await exchange(id, unusedCode)).json.error, 'invalid_grant');
  assert.equal((await consent(cookie, pending)).status, 400);
  assert.deepEqual((await listApps(cookie)).json, []);
});

test('old Gemini projects can be opened, renamed and deleted, but their agent cannot run', async () => {
  const reason = 'Gemini was removed from the app. Make a new project with Antigravity, which uses your Google AI plan.';
  const fields = { name: 'Retired project', brief: 'Keep this project available to read.' };
  assert.ok((await callTool('create_project', { ...fields, agent: 'gemini' })).isError);
  assert.equal((await call(desktop, 'POST', '/api/projects', { ...LOCAL, body: { ...fields, agent: 'gemini' } })).status, 400);

  const made = await tool('create_project', { ...fields, agent: 'kimi' });
  const base = `/api/projects/${made.id}`;
  const legacy = new DatabaseSync(path.join(desktop.dir, 'data', 'app.db'));
  try {
    legacy.prepare("UPDATE projects SET agent = 'gemini', model = 'gemini-2.5-pro', enabled = 1 WHERE id = ?").run(made.id);
    legacy.prepare("INSERT INTO agent_accounts (agent, label, position) VALUES ('gemini', 'Old Google account', 0)").run();
    legacy.prepare("INSERT INTO runs (project_id, trigger, started_at, status, agent, account_label) VALUES (?, 'manual', ?, 'success', 'gemini', 'Old Google account')")
      .run(made.id, new Date().toISOString());

    const { json: agents } = await call(desktop, 'GET', '/api/agents', LOCAL);
    assert.equal(Object.hasOwn(agents, 'gemini'), false);
    for (const suffix of ['?agent=gemini', '/gemini/accounts']) {
      assert.equal((await call(desktop, 'GET', `/api/agents${suffix}`, LOCAL)).status, 404);
    }
    const { json: projects } = await call(desktop, 'GET', '/api/projects', LOCAL);
    assert.ok(projects.some((project) => project.id === made.id && project.run_blocked_reason === reason));
    const { json: project } = await call(desktop, 'GET', base, LOCAL);
    assert.equal(project.enabled, false);
    assert.equal(project.next_run, null);
    assert.equal(project.model, 'gemini-2.5-pro');
    const details = await tool('get_project', { project: made.id });
    assert.equal(details.run_blocked_reason, reason);
    assert.match(details.schedule, /\(off\)/);

    for (const [action, body] of [['chat', { message: 'Hello' }], ['run', {}], ['enabled', { enabled: true }]]) {
      const { status, json } = await call(desktop, 'POST', `${base}/${action}`, { ...LOCAL, body });
      assert.equal(status, 400);
      assert.equal(json.error, reason);
    }
    for (const [name, params] of [['send_message', { message: 'Hello' }], ['run_now', {}], ['set_schedule', { on: true }]]) {
      const result = await callTool(name, { project: made.id, ...params });
      assert.ok(result.isError);
      assert.equal(result.text, reason);
    }
    const renamed = await call(desktop, 'PUT', base, { ...LOCAL, body: { name: 'Renamed project' } });
    assert.equal(renamed.json.name, 'Renamed project');
    assert.equal(renamed.json.next_run, null);
    assert.ok(desktop.output().includes(reason));
    assert.equal((await call(desktop, 'GET', `${base}/runs`, LOCAL)).json.length, 1);
    const usage = await call(desktop, 'GET', '/api/usage?period=today', LOCAL);
    assert.ok(usage.json.by_project.every((row) => row.project_id !== made.id));
    assert.doesNotMatch(usage.text, /Old Google account/);
    assert.equal((await call(desktop, 'DELETE', base, LOCAL)).status, 200);
    assert.equal((await call(desktop, 'GET', base, LOCAL)).status, 404);
    assert.equal(legacy.prepare("SELECT COUNT(*) AS count FROM agent_accounts WHERE agent = 'gemini'").get().count, 1);
    assert.ok(fs.existsSync(made.folder));
  } finally {
    legacy.close();
  }
});

test('Antigravity can be selected directly or through any task level and used as a backup', async () => {
  const { json: agents } = await call(desktop, 'GET', '/api/agents', LOCAL);
  assert.equal(agents.antigravity.loggedIn, true);
  assert.equal(agents.antigravity.version, '1.5.23');
  assert.match(agents.antigravity.login_command, /acp --login --gemini-dir.*--app-data-dir antigravity-cli/);
  const common = { name: 'Temporary Antigravity project', brief: 'Check the Antigravity project through MCP.' };
  const unsupported = await callTool('create_project', { ...common, agent: 'antigravity', effort: 'unoffered' });
  assert.ok(unsupported.isError);
  assert.match(unsupported.text, /does not offer that thinking level/);
  const made = await tool('create_project', { ...common, agent: 'antigravity', model: 'fixture-flash', effort: 'minimal' });
  assert.equal(made.agent, 'antigravity');
  const project = await tool('get_project', { project: made.id });
  assert.equal(project.model, 'fixture-flash');
  assert.equal(project.effort, 'minimal');
  assert.equal(project.limits_per_session.budget_usd, undefined);
  const update = (effort) => call(desktop, 'PUT', `/api/projects/${made.id}`, { ...LOCAL, body: { effort } });
  assert.equal((await update('unoffered')).status, 400);
  assert.equal((await update('high')).json.effort, 'high');
  const saved = await update('minimal');
  assert.equal(saved.status, 200);
  assert.equal(saved.json.limits.effort, 'minimal');
  const reply = await tool('send_message', { project: made.id, message: 'Say hello.' });
  assert.equal(reply.status, 'done');
  assert.match(reply.reply, /Antigravity reply 1/);
  await tool('delete_project', { project: made.id, confirm_name: made.name, delete_files: true });

  const save = (task_levels) => call(desktop, 'PUT', '/api/settings', { ...LOCAL, body: { task_levels } });
  const levels = ['hard', 'medium', 'easy'];
  const settings = (agent, backup, effort) => Object.fromEntries(levels.map((level) => [level, { agent, backup, effort }]));
  try {
    assert.equal((await save(settings('antigravity', 'claude', 'unoffered'))).status, 400);
    for (const [agent, backup] of [['antigravity', 'claude'], ['claude', 'antigravity']]) {
      const { status, json } = await save(settings(agent, backup, agent === 'antigravity' ? 'minimal' : ''));
      assert.equal(status, 200);
      assert.equal(JSON.parse(json.task_levels).hard.effort, agent === 'antigravity' ? 'minimal' : '');
      const { antigravity, task_levels: facts } = await tool('status', { models: true });
      assert.equal(antigravity.default_model, 'fixture-neon');
      assert.deepEqual(antigravity.thinking_levels, ['low', 'high', 'minimal']);
      for (const level of levels) {
        assert.equal(facts[level].backup, backup);
        const routed = await tool('create_project', { ...common, level });
        assert.equal(routed.agent, 'antigravity');
        assert.equal(routed.model, 'fixture-neon');
        assert.equal(routed.effort, agent === 'antigravity' ? 'minimal' : 'low');
        if (backup === 'antigravity') assert.match(routed.note, /backup Antigravity/);
        await tool('delete_project', { project: routed.id, confirm_name: routed.name, delete_files: true });
      }
    }
  } finally {
    await save(DEFAULT_TASK_LEVELS);
  }
});

async function batchProjects(make, label) {
  return Promise.all(['kimi', 'antigravity', 'codex'].map(async (agent) => {
    const made = await make('create_project', { name: `${label} ${agent}`, agent, brief: 'A project for testing a batch of replies.' });
    assert.ok(made?.id);
    return made.id;
  }));
}

test('a ticket list defaults to any and wakes for the fast project even when it is listed last', async () => {
  const projects = await batchProjects(tool, 'First reply');
  const sent = await tool('send_to_projects', {
    messages: [
      { project: projects[0], message: '[fake:hang]' },
      { project: projects[1], message: '[fake:hang]' },
      { project: projects[2], message: '[fake:wait=2200] [fake:answer]' },
    ],
    wait_seconds: 0,
  });
  const tickets = sent.results.map((r) => r.ticket);
  assert.deepEqual(sent.results.map((r) => r.project_id), projects);
  assert.deepEqual(sent.still_waiting, tickets);
  assert.equal(new Set(tickets).size, 3);

  try {
    const r = await streamCall(desktop, 'wait_for_reply', { tickets, wait_seconds: 20 });
    const { results, still_waiting } = r.data;
    assert.ok(r.ms < 5000, `the fast project's event woke the wait after ${r.ms} ms`);
    assert.deepEqual(results.map((entry) => entry.ticket), tickets);
    assert.deepEqual(results.map((entry) => entry.status), ['working', 'working', 'done']);
    assert.deepEqual(still_waiting, tickets.slice(0, 2));
    assert.match(results[2].reply, /the site has three pages/);
    assert.equal(results[2].session.status, 'done');
    for (const entry of results.slice(0, 2)) {
      assert.ok(Object.hasOwn(entry, 'latest_message'));
      assert.equal(typeof entry.tool_calls_so_far, 'number');
    }
  } finally {
    await Promise.all(projects.map((project) => tool('stop', { project })));
    await tool('wait_for_reply', { tickets, wait_for: 'all', wait_seconds: 30 });
  }
});

test('all returns all three full replies in input order', async () => {
  const projects = await batchProjects(tool, 'All replies');
  const sent = await tool('send_to_projects', {
    messages: [
      { project: projects[0], message: '[fake:wait=2500] [fake:echo] Kimi finished' },
      { project: projects[1], message: '[fake:answer]' },
      { project: projects[2], message: '[fake:wait=1500] [fake:echo] Codex finished' },
    ],
    wait_seconds: 0,
  });
  const tickets = sent.results.map((r) => r.ticket);
  const batch = await tool('wait_for_reply', { tickets, wait_for: 'all', wait_seconds: 30 });
  assert.deepEqual(batch.still_waiting, []);
  assert.deepEqual(batch.results.map((r) => r.ticket), tickets);
  assert.deepEqual(batch.results.map((r) => r.status), ['done', 'done', 'done']);
  assert.deepEqual(batch.results.map((r) => r.session.status), ['done', 'done', 'done']);
  assert.match(batch.results[0].reply, /^Echo 1: Kimi finished$/);
  assert.match(batch.results[1].reply, /Antigravity reply 1/);
  assert.match(batch.results[2].reply, /^Echo 1: Codex finished$/);
});

test('an unknown ticket gets its own error and does not finish an any wait', async () => {
  const unknown = 't_never_issued';
  const sent = await tool('send_message', { project: projectId, message: '[fake:wait=1500] [fake:echo] known', wait_seconds: 0 });
  const batch = await tool('wait_for_reply', { tickets: [unknown, sent.ticket], wait_for: 'any', wait_seconds: 30 });
  assert.deepEqual(batch.still_waiting, []);
  assert.equal(batch.results[0].ticket, unknown);
  assert.match(batch.results[0].error, /Unknown ticket/);
  assert.equal(batch.results[1].ticket, sent.ticket);
  assert.equal(batch.results[1].status, 'done');
  assert.match(batch.results[1].reply, /^Echo \d+: known$/);
});

test('a batch queues a second message for the same project and preserves new_chat', async () => {
  const sent = await tool('send_to_projects', {
    messages: [
      { project: projectId, message: '[fake:wait=2500] [fake:echo] first in batch' },
      { project: projectId, message: '[fake:echo] second in batch', new_chat: true },
    ],
    wait_seconds: 0,
  });
  const [first, second] = sent.results;
  assert.deepEqual([first.status, second.status], ['working', 'queued']);
  assert.deepEqual(sent.still_waiting, [first.ticket, second.ticket]);
  const snapshot = await tool('wait_for_reply', { tickets: sent.still_waiting, wait_seconds: 0 });
  assert.equal(snapshot.results[1].status, 'queued');
  assert.equal(snapshot.results[1].position_in_queue, 1);
  assert.equal(snapshot.results[1].latest_message, null);
  assert.equal(snapshot.results[1].tool_calls_so_far, 0);
  const batch = await tool('wait_for_reply', { tickets: snapshot.still_waiting, wait_for: 'all', wait_seconds: 30 });
  assert.deepEqual(batch.still_waiting, []);
  assert.match(batch.results[0].reply, /^Echo \d+: first in batch$/);
  assert.equal(batch.results[1].reply, 'Echo 1: second in batch');
  assert.notEqual(batch.results[0].session.conversation_id, batch.results[1].session.conversation_id);
});

test('send_to_projects waits for good messages while reporting items that could not be sent', async () => {
  const unready = await tool('create_project', { name: 'Claude with no key', agent: 'claude', brief: 'A project without agent credentials.' });
  const [left, , right] = await batchProjects(tool, 'Partial batch');
  const batch = await tool('send_to_projects', {
    messages: [
      { project: left, message: '[fake:wait=2000] [fake:echo] first good message' },
      { project: 'Missing batch project', message: '[fake:answer]' },
      { project: unready.id, message: '[fake:answer]' },
      { project: right, message: '[fake:answer]' },
    ],
    wait_for: 'all',
    wait_seconds: 30,
  });
  assert.deepEqual(batch.still_waiting, []);
  assert.equal(batch.results.length, 4);
  assert.deepEqual([batch.results[0].project_id, batch.results[3].project_id], [left, right]);
  assert.deepEqual([batch.results[0].status, batch.results[3].status], ['done', 'done']);
  assert.match(batch.results[0].reply, /^Echo 1: first good message$/);
  assert.match(batch.results[3].reply, /the site has three pages/);
  for (const entry of [batch.results[0], batch.results[3]]) assert.match(entry.ticket, /^t_[0-9a-f]+$/);
  assert.equal(batch.results[1].project, 'Missing batch project');
  assert.match(batch.results[1].error, /There is no project/);
  assert.equal(batch.results[2].project, unready.id);
  assert.match(batch.results[2].error, /No Claude API key is set/);
});

test('a multi-ticket wait sends combined progress every five seconds and applies the silent cap', async () => {
  const stream = (name, args, meta) => streamCall(waits, name, args, meta);
  const projects = await batchProjects(async (name, args) => (await stream(name, args)).data, 'Batch progress');
  const { data: sent } = await stream('send_to_projects', {
    messages: [
      { project: projects[0], message: '[fake:hang]' },
      { project: projects[1], message: '[fake:hang]' },
      { project: projects[2], message: '[fake:wait=1200] [fake:answer]' },
    ],
    wait_seconds: 0,
  });
  const tickets = sent.results.map((r) => r.ticket);
  try {
    const [silent, live] = await Promise.all([
      stream('wait_for_reply', { tickets, wait_for: 'all', wait_seconds: 600 }),
      stream('wait_for_reply', { tickets, wait_for: 'all', wait_seconds: SILENT_MAX_WAIT + 1 }, { progressToken: 'batch' }),
    ]);
    assert.ok(silent.ms >= SILENT_MAX_WAIT * 1000 - 500 && silent.ms < SILENT_MAX_WAIT * 1000 + 5000, `silent wait took ${silent.ms} ms`);
    assert.match(silent.data.wait_note, /Waited 6 of the 600 seconds asked for/);
    assert.ok(!silent.messages.some((m) => m.method === 'notifications/progress'));
    assert.ok(live.ms >= (SILENT_MAX_WAIT + 1) * 1000 - 500, `wait with progress took ${live.ms} ms`);
    assert.equal(live.data.wait_note, undefined);
    const notifications = live.messages.filter((m) => m.method === 'notifications/progress').map((m) => m.params);
    assert.ok(notifications.length >= 2, JSON.stringify(notifications));
    assert.deepEqual(notifications[0], { progressToken: 'batch', progress: 1, message: '0 of 3 replied; 3 working…' });
    assert.deepEqual(notifications.at(-1), { progressToken: 'batch', progress: notifications.length, message: '1 of 3 replied; 2 working…' });
    for (const r of [silent, live]) {
      assert.deepEqual(r.data.results.map((entry) => entry.status), ['working', 'working', 'done']);
      assert.deepEqual(r.data.still_waiting, tickets.slice(0, 2));
      assert.match(r.data.results[0].latest_message, /Checking memory first/);
      assert.ok(r.data.results[0].tool_calls_so_far > 0);
    }
  } finally {
    await Promise.all(projects.map((project) => stream('stop', { project })));
    await stream('wait_for_reply', { tickets, wait_for: 'all', wait_seconds: SILENT_MAX_WAIT });
  }
});

// A message handed over between turns counts as handed over only once the agent works on it. Kimi, busy with a turn of
// its own that ACP does not show (a background task finished), answers a prompt at once without doing anything; that
// message must not be marked done: it starts the next session. Seen 2026-12-08: a review message handed over as a
// session ended was never acted on.
test('a message handed over while Kimi is busy with a turn of its own: it cannot be taken back, and the same session does it', async () => {
  const made = await tool('create_project', { name: 'Zz Busy Kimi', agent: 'kimi', brief: 'A small page, checked by a background task.' });
  const first = await tool('send_message', { project: made.id, message: 'Build the page. [fake:wait=1000] [fake:own-turn=4000] [fake:echo] built', wait_seconds: 0 });
  assert.equal(first.status, 'working', JSON.stringify(first));
  const review = await tool('send_message', { project: made.id, message: 'Review the page. [fake:echo] reviewed', wait_seconds: 0 });
  assert.equal(review.status, 'queued', JSON.stringify(review));
  const [waiting] = (await tool('queue', { project: made.id, action: 'list' })).queue;
  assert.match(waiting.text, /^Review the page\./);

  const built = await tool('wait_for_reply', { ticket: first.ticket, wait_seconds: 60 });
  assert.equal(built.status, 'done', JSON.stringify(built));
  assert.match(built.reply, /^Echo \d+: built$/);
  // Handed over while Kimi works on a turn of its own (the app cannot see that work): Kimi has it, so it is no longer in
  // the queue and cannot be removed (nor edited, which removes it too).
  let queue = [waiting];
  for (let i = 0; i < 100 && queue.length; i++) {
    await new Promise((r) => setTimeout(r, 100));
    ({ queue } = await tool('queue', { project: made.id, action: 'list' }));
  }
  assert.deepEqual(queue, [], 'handed over');
  const removed = await callTool('queue', { project: made.id, action: 'remove', item_id: waiting.id });
  assert.ok(removed.isError);
  assert.match(removed.text, /no longer in the queue: the agent already has it/);
  const working = await tool('wait_for_reply', { ticket: review.ticket, wait_seconds: 0 });
  assert.equal(working.status, 'working', JSON.stringify(working));

  const reviewed = await tool('wait_for_reply', { ticket: review.ticket, wait_seconds: 60 });
  assert.equal(reviewed.status, 'done', JSON.stringify(reviewed));
  assert.match(reviewed.reply, /^Echo \d+: reviewed$/, 'the review was done, and its reply came back');
  assert.equal(reviewed.session.id, built.session.id, 'by the same session, after the turn of its own');

  const { sessions } = await tool('get_conversation', { project: made.id });
  assert.equal(sessions.length, 1, 'no second session');
  assert.deepEqual(sessions[0].messages.map((m) => `${m.from}: ${m.text}`.replace(/Echo \d+/, 'Echo')), [
    'user: Build the page. [fake:wait=1000] [fake:own-turn=4000] [fake:echo] built',
    'agent: Echo: built',
    'user: Review the page. [fake:echo] reviewed',
    'agent: Echo: reviewed',
  ]);
  const idle = await tool('wait_for_reply', { project: made.id, wait_seconds: 30 });
  assert.equal(idle.status, 'idle');
  assert.deepEqual((await tool('queue', { project: made.id, action: 'list' })).queue, [], 'nothing left in the queue');
});

// Kimi Code CLI quits by itself (a crash) while it works on a message it kept, where the app cannot see that work
// (follow-up to PR #50): Kimi had the message, so it is not sent again, but it is not done either.
test('Kimi Code CLI quits while it works on a message handed over: its ticket says failed, not done', async () => {
  const made = await tool('create_project', { name: 'Zz Kimi Quits', agent: 'kimi', brief: 'A small page and a report.' });
  const first = await tool('send_message', { project: made.id, message: 'Build the page. [fake:wait=1000] [fake:own-turn=2500] [fake:echo] built', wait_seconds: 0 });
  assert.equal(first.status, 'working', JSON.stringify(first));
  const report = await tool('send_message', { project: made.id, message: 'Write the report. [fake:kimi-exits=1500]', wait_seconds: 0 });
  assert.equal(report.status, 'queued', JSON.stringify(report));
  const built = await tool('wait_for_reply', { ticket: first.ticket, wait_seconds: 60 });
  assert.equal(built.status, 'done', JSON.stringify(built));

  const quit = await tool('wait_for_reply', { ticket: report.ticket, wait_seconds: 60 });
  assert.equal(quit.status, 'failed', JSON.stringify(quit));
  assert.equal(quit.session.id, built.session.id, 'the session that had it');
  assert.equal(quit.session.status, 'failed');
  assert.match(quit.session.error, /^Kimi Code CLI stopped while working on this message\./);
  assert.ok(quit.notes?.some((note) => /^Kimi Code CLI stopped while working on this message\./.test(note)), JSON.stringify(quit));
  const { sessions } = await tool('get_conversation', { project: made.id });
  assert.equal(sessions.length, 1, 'not sent again: Kimi had it');
  assert.deepEqual((await tool('queue', { project: made.id, action: 'list' })).queue, []);
});

// feat/agent-credits: what each agent has left, and the agents suggested for each task level.
test('ChatGPT reports what it has left, status suggests it first, and create_project can take the top suggestion', async () => {
  const made = await tool('create_project', { name: 'Zz Credits', agent: 'codex', brief: 'A project for checking what ChatGPT has left.' });
  // Weekly window 36% used (refills in 2 hours), 5-hour window 12% used: the weekly one limits the work.
  const reply = await tool('send_message', { project: made.id, message: 'Check. [fake:rate-limits=36,10080,7200;12,300,600] [fake:echo] checked', wait_seconds: 60 });
  assert.equal(reply.status, 'done', JSON.stringify(reply));
  const beforeStatus = Date.now();
  const status = await tool('status');
  const afterStatus = Date.now();
  const { credits } = status.codex;
  assert.equal(credits.kind, 'subscription');
  assert.equal(credits.confidence, 'reported');
  assert.equal(credits.left_percent, 64);
  assert.ok(Math.abs(Date.parse(credits.resets_at) - (Date.now() + 7_200_000)) < 120_000, credits.resets_at);
  assert.match(credits.source, /^Codex CLI reported \d+ min ago \(weekly 36% used, 5-hour 12% used\)\.$/);
  assert.equal(credits.windows, undefined, 'the windows only with detail: true');
  assert.equal((await tool('status', { detail: true })).codex.credits.windows.length, 2);

  const top = status.task_levels.medium.suggested_order[0];
  assert.equal(top.agent, 'codex', JSON.stringify(status.task_levels.medium));
  // The server formats the refill while the request is in flight, which can span local midnight.
  const refill = top.why.match(/^Subscription \(no per-use cost\): 64% left \(reported \d+ min ago\), refills (.+); use it before it refills\. The owner's choice for medium work\.$/)?.[1];
  const expectedRefills = [beforeStatus, afterStatus].map((now) => untilText(credits.resets_at, null, now));
  assert.ok(expectedRefills.includes(refill), top.why);
  const paid = status.task_levels.medium.suggested_order.findIndex((entry) => ['openai', 'claude', 'openrouter'].includes(entry.agent));
  const subscription = status.task_levels.medium.suggested_order.findLastIndex((entry) => ['codex', 'kimi', 'antigravity'].includes(entry.agent));
  assert.ok(paid === -1 || paid > subscription, 'subscriptions come before paid agents');

  const suggested = await tool('create_project', { name: 'Zz Suggested', agent: 'suggested', level: 'medium', brief: 'A project made from the top suggestion.' });
  assert.equal(suggested.created, true);
  assert.equal(suggested.agent, 'codex');
  assert.equal(suggested.level, 'medium');
  assert.equal(suggested.suggested.agent, 'codex');
  assert.match(suggested.suggested.why, /64% left/);
  assert.equal((await tool('get_project', { project: suggested.id })).task_level, 'medium');
  const plain = await tool('create_project', { name: 'Zz Nothing', agent: 'suggested', brief: 'No level: medium is used.' });
  assert.equal(plain.level, 'medium');
  const ids = [made.id, suggested.id, plain.id];

  // Every subscription out: "suggested" never takes a paid agent by itself; allow_paid lets it.
  const accounts = new DatabaseSync(path.join(desktop.dir, 'data', 'app.db'));
  const rest = accounts.prepare("UPDATE agent_accounts SET rest_until = ? WHERE agent IN ('codex', 'kimi', 'antigravity')");
  rest.run(Date.now() + 60 * 60_000);
  // A Claude key (the last test of this file): a paid agent with money left under its cap.
  assert.equal((await call(desktop, 'PUT', '/api/settings', { ...LOCAL, body: { api_key: 'sk-ant-test-0123456789abcdef' } })).status, 200);
  try {
    const args = { name: 'Zz Paid', agent: 'suggested', level: 'medium', brief: 'A project for when no subscription is left.' };
    const refused = await callTool('create_project', args);
    assert.ok(refused.isError, refused.text);
    const after = await tool('status');
    const paidLeft = after.task_levels.medium.suggested_order.filter((entry) => ['openai', 'claude', 'openrouter'].includes(entry.agent));
    assert.ok(!after.task_levels.medium.suggested_order.some((entry) => ['codex', 'kimi', 'antigravity'].includes(entry.agent)), 'no subscription is suggested');
    assert.ok(paidLeft.some((entry) => entry.agent === 'claude'), JSON.stringify(after.task_levels.medium));
    assert.match(refused.text, /No subscription agent qualifies for medium work now .*Paid agents that can work: .*claude \(\$\d+\.\d\d left\).*allow_paid: true/);
    assert.equal((await tool('list_projects')).filter((row) => row.name === 'Zz Paid').length, 0, 'a refusal makes nothing');
    const paidMade = await tool('create_project', { ...args, allow_paid: true });
    assert.equal(paidMade.agent, paidLeft[0].agent);
    assert.equal(paidMade.suggested.agent, paidLeft[0].agent);
    ids.push(paidMade.id);
  } finally {
    rest.run(null);
    accounts.close();
  }
  for (const id of ids) {
    const p = await tool('get_project', { project: id });
    await tool('delete_project', { project: id, confirm_name: p.name, delete_files: true });
  }
});
