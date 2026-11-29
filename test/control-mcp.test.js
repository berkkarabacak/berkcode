// Claude Code driving the app as its team of sub-agents (src/controlMcp.js): the real server with the stand-in for
// Kimi, spoken to with the MCP SDK's own client, the way Claude Code does it. Then the web version: only an access
// token (made by a signed-in browser) opens /api/mcp, and it opens nothing else.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'agents.example.test';
const ORIGIN = `https://${PUBLIC}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-control-mcp-'));
const children = [];

function startServer(name, extraEnv = {}) {
  const port = 41000 + Math.floor(Math.random() * 8000);
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    RUNNER_DATA_DIR: path.join(dir, 'data'),
    RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
    RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]),
    RUNNER_KIMI_QUIET_MS: '800',
    FAKE_KIMI_STATE: dir,
    RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
    FAKE_CODEX_STATE: dir,
    RUNNER_PUBLIC_URL: ORIGIN,
    RUNNER_SERVER: '',
    RUNNER_LAUNCHER: '',
    ...extraEnv,
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  children.push(child);
  return { port, dir, output: () => output };
}

function call(server, method, urlPath, { host = PUBLIC, headers = {}, body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.port,
        method,
        path: urlPath,
        headers: {
          Host: host,
          'X-Forwarded-Proto': 'https',
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length, Origin: ORIGIN } : {}),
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
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${desktop.port}/api/mcp`)));
  waitsClient = new Client({ name: 'test-waits', version: '1.0.0' });
  await waitsClient.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${waits.port}/api/mcp`)));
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
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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
    'create_project', 'files', 'get_conversation', 'get_project', 'list_projects', 'memory', 'queue', 'run_now', 'send_message',
    'set_limits', 'set_schedule', 'status', 'stop', 'undo', 'wait_for_reply',
  ]);
  assert.match(client.getInstructions() ?? '', /paid by the app, not by your tokens/);
  assert.match(client.getInstructions() ?? '', /only work on projects the user named or that you created/, 'the app is shared with family and friends');
  assert.match(client.getInstructions() ?? '', /CLAUDE_CODE\.md/, 'it points to the full guide');
  const status = await tool('status');
  assert.match(status.app, /^Claude Agent Runner /);
  assert.equal(status.kimi.ready, true);
  assert.ok(status.kimi.models.includes('kimi-code/k3.1-pro'));
  assert.equal(status.codex.ready, true);
  assert.equal(status.codex.default_model, 'gpt-5.6-sol');
  assert.ok(status.codex.models.includes('gpt-5.5'));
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
  assert.equal(r.session.status, 'done', 'the session had ended, so its facts are final');
  assert.equal(r.session.files_changed, 'none');
  assert.equal(r.project_id, projectId);
  firstConversation = r.session.conversation_id;
  const listed = await tool('list_projects');
  assert.equal(listed.find((p) => p.id === projectId).last_session.status, 'done');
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
  const headers = { 'Content-Type': 'application/json', 'Content-Length': body.length, Accept: 'application/json, text/event-stream' };
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/mcp', headers }, (res) => {
      const pieces = [];
      res.setEncoding('utf8');
      res.on('data', (text) => pieces.push({ ms: Date.now() - started, text }));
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
        resolve({ status: res.statusCode, type: res.headers['content-type'], ms: Date.now() - started, pieces, frames, messages, answer, data });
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
  const r = await streamCall(waits, 'send_message', { project: waitsProject, message: '[fake:wait=2000] [fake:echo] quiet', wait_seconds: 30 });
  assert.equal(r.status, 200);
  assert.match(r.type, /^text\/event-stream/);
  const comments = r.frames.filter((f) => f.startsWith(':'));
  assert.ok(comments.length >= 5, `keep-alive comments while the agent worked: ${comments.length}`);
  for (const f of comments) assert.match(f, /^: ?keepalive$/, 'a keep-alive is a comment line on its own, never inside a message');
  for (const f of r.frames.filter((x) => !x.startsWith(':'))) assert.match(f, /^event: message\ndata: \{.*\}$/, 'every message is whole');
  const quiet = Math.max(...r.pieces.map((p, i) => p.ms - (i ? r.pieces[i - 1].ms : 0)));
  assert.ok(quiet < KEEP_ALIVE_MS * 10, `the stream was never quiet for long: at most ${quiet} ms`);
  assert.ok(r.frames.at(-1).startsWith('event: message'), 'the answer is the last thing on the stream');
  assert.equal(r.data.status, 'done', JSON.stringify(r.answer));
  assert.match(r.data.reply, /^Echo \d+: quiet$/);
  assert.equal(r.data.wait_note, undefined, 'the reply came within the wait');

  // The MCP SDK's own client (the one Claude Code uses) skips the comments too.
  const sdk = await waitsClient.callTool({ name: 'send_message', arguments: { project: waitsProject, message: '[fake:wait=1500] [fake:echo] heard', wait_seconds: 30 } }, undefined, { timeout: 60_000 });
  assert.match(JSON.parse(sdk.content[0].text).reply, /^Echo \d+: heard$/);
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
  assert.match(build.reply, /wrote hello\.txt/);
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
  assert.match(run.reply, /wrote hello\.txt/);
  assert.equal(run.session.status, 'done');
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
  assert.deepEqual((await tool('status', {})).stuck_check, { minutes_without_work: 30, same_step_times_in_a_row: 25 });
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
  assert.match(built.reply, /wrote hello\.txt/);
  assert.deepEqual(built.session.files_changed.added, ['hello.txt']);
  assert.equal(built.session.conversation_id, hello.session.conversation_id, 'the same conversation continues');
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
  assert.equal((await call(desktop, 'GET', '/api/mcp', { host: '127.0.0.1' })).status, 405);
});

// ---------- The web version ----------

const STATUS_CALL = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'status', arguments: {} } };

/** A request to the web version's /api/mcp; `message` is the JSON-RPC answer (from the stream, or the error body). */
async function rpc(headers = {}, message = STATUS_CALL) {
  const r = await call(web, 'POST', '/api/mcp', { body: message, headers: { Accept: 'application/json, text/event-stream', ...headers } });
  const line = r.text.split('\n').find((l) => l.startsWith('data: '));
  return { ...r, message: line ? JSON.parse(line.slice(6)) : r.json };
}

const passwordFile = () => path.join(web.dir, 'data', 'initial-password.txt');

async function signIn(ip) {
  const password = fs.readFileSync(passwordFile(), 'utf8').trim();
  const r = await call(web, 'POST', '/api/login', { body: { password }, headers: { 'X-Forwarded-For': ip } });
  return String(r.headers['set-cookie']?.[0] ?? '').split(';')[0];
}

test('the web version: only an access token opens /api/mcp, and it opens nothing else', async () => {
  const anonymous = await rpc();
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.message.error.message, /needs an access token\. Make one in the app under Settings → Use from Claude Code/);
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

  assert.equal((await call(web, 'GET', '/api/projects', { headers: auth })).status, 401, 'the token opens nothing but /api/mcp');
  assert.equal((await call(web, 'GET', '/api/access-tokens', { headers: auth })).status, 401, 'nor more tokens');
  const list = await call(web, 'GET', '/api/access-tokens', { cookie });
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].name, "Berk's laptop");
  assert.ok(list.json[0].last_used, 'when it was last used');
  assert.ok(!list.text.includes(made.json.token), 'the list never shows a token again');
  assert.ok(!web.output().includes(made.json.token), 'tokens never appear in the log');

  assert.equal((await call(web, 'DELETE', `/api/access-tokens/${made.json.id}`, { cookie })).status, 200);
  assert.equal((await rpc(auth)).status, 401, 'a removed token stops working');
  assert.equal((await call(web, 'GET', '/.well-known/oauth-protected-resource')).status, 404, 'no OAuth here: a plain "not found"');
});

test('the web version: wrong tokens are held back without locking out the password; a new password removes all tokens', async () => {
  for (let i = 0; i < 30; i++) await rpc({ Authorization: `Bearer arc_guess_${i}`, 'X-Forwarded-For': '198.51.100.30' });
  const held = await rpc({ Authorization: 'Bearer arc_one_more_guess', 'X-Forwarded-For': '198.51.100.30' });
  assert.equal(held.status, 429);
  const cookie = await signIn('198.51.100.30');
  assert.match(cookie, /^ar_session=./, 'the same address can still sign in with the password');

  const token = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: 'Desk' } })).json.token;
  assert.equal((await rpc({ Authorization: `Bearer ${token}` })).status, 200);
  const current = fs.readFileSync(passwordFile(), 'utf8').trim();
  assert.equal((await call(web, 'POST', '/api/password', { cookie, body: { current, password: 'a brand new password' } })).status, 200);
  assert.equal((await rpc({ Authorization: `Bearer ${token}` })).status, 401, 'whoever knew the old password may have made it');
  assert.deepEqual((await call(web, 'GET', '/api/access-tokens', { cookie })).json, []);
});
