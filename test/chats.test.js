// Chat titles, pins and soft deletion: metadata, ordering, fresh sessions and the HTTP routes used by the sidebar.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-chats-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.FAKE_KIMI_STATE = tmp;
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-kimi.mjs', import.meta.url))]);
process.env.RUNNER_KIMI_QUIET_MS = '800';

const { db, now } = await import('../src/db.js');
const { createProject, getProject, setProjectFields } = await import('../src/projects.js');
const { ensureStandardEntries } = await import('../src/memory.js');
const {
  conversationTitle, cleanConversationTitle, getConversation, updateConversation, setConversationDeleted,
  listConversations, recentConversations, setConversationOrder, MAX_CONVERSATION_TITLE,
} = await import('../src/conversations.js');
const { startRun, stopAllRuns, activeRunId, queueMessage, clearQueue } = await import('../src/runner.js');

const express = (await import('express')).default;
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const memoryApp = express();
memoryApp.use(express.json({ limit: '5mb' }));
mountMemoryMcp(memoryApp);
const memoryServer = await new Promise((resolve) => {
  const s = memoryApp.listen(0, '127.0.0.1', () => resolve(s));
});
setServerPort(memoryServer.address().port);

let child = null;
after(async () => {
  child?.kill();
  await stopAllRuns(2000);
  memoryServer.close();
  db.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* ignore */
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const make = (name) => {
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ name, agent: 'kimi', folder });
};
function conversation(projectId, message = null) {
  const res = db
    .prepare("INSERT INTO runs (project_id, trigger, started_at, status, conversation_id, user_message) VALUES (?, 'chat', ?, 'success', NULL, ?)")
    .run(projectId, now(), message);
  const id = Number(res.lastInsertRowid);
  db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(id, id);
  return id;
}
const chatIds = (projectId) => listConversations(projectId).map((c) => c.id);
const meta = (id) => db.prepare('SELECT * FROM conversation_meta WHERE conversation_id = ?').get(id);

async function waitIdle(projectId) {
  for (let i = 0; i < 200 && activeRunId(projectId); i++) await sleep(100);
  assert.equal(activeRunId(projectId), null, 'the run did not finish in time');
}

test('a custom title is cleaned and used everywhere; empty or null restores the automatic title', () => {
  const p = make('Titles');
  const id = conversation(p.id, '  First **question**\nand another line');
  assert.equal(conversationTitle(id), 'First question');

  let changed = updateConversation(p.id, id, { title: '  My\n   own\t chat  ' });
  assert.equal(changed.title, 'My own chat', 'trimmed and on one line');
  assert.equal(conversationTitle(id), 'My own chat');
  assert.equal(listConversations(p.id)[0].title, 'My own chat');
  assert.equal(recentConversations(p.id, 1)[0].title, 'My own chat');
  assert.equal(getConversation(p.id, id).title, 'My own chat');

  for (const title of ['', '  \n ', null]) {
    changed = updateConversation(p.id, id, { title });
    assert.equal(changed.title, 'First question');
    assert.equal(meta(id).title, null);
  }
  const exact = `${'a'.repeat(MAX_CONVERSATION_TITLE - 2)}😀`;
  assert.equal(cleanConversationTitle(exact), exact, 'a whole surrogate pair at the limit stays');
  const cut = cleanConversationTitle(`${'a'.repeat(MAX_CONVERSATION_TITLE - 1)}😀`);
  assert.equal(cut, 'a'.repeat(MAX_CONVERSATION_TITLE - 1), 'a pair is never cut in half');
  assert.ok(cut.length <= MAX_CONVERSATION_TITLE);

  for (const title of [42, false, {}, []]) {
    assert.throws(() => updateConversation(p.id, id, { title }), (err) => err.status === 400);
  }
  for (const pinned of ['yes', 1, null, {}]) {
    assert.throws(() => updateConversation(p.id, id, { pinned }), (err) => err.status === 400);
  }
  assert.equal(getConversation(p.id, 999999), null);
  assert.throws(() => updateConversation(p.id, 999999, { title: 'No' }), (err) => err.status === 404);
});

test('pinned chats come first, each group keeps its dragged order, and ordering preserves all metadata', () => {
  const p = make('Pinned order');
  const [one, two, three] = [conversation(p.id, 'One'), conversation(p.id, 'Two'), conversation(p.id, 'Three')];
  setConversationOrder(p.id, [one, two, three]);
  updateConversation(p.id, one, { pinned: true });
  updateConversation(p.id, three, { title: 'Third chat', pinned: true });
  assert.deepEqual(chatIds(p.id), [one, three, two]);

  const four = conversation(p.id, 'Four');
  assert.deepEqual(chatIds(p.id), [one, three, four, two], 'a new unpinned chat leads only its own group');
  const five = conversation(p.id, 'Five');
  updateConversation(p.id, five, { pinned: true });
  assert.deepEqual(chatIds(p.id), [five, one, three, four, two], 'a newly pinned, never placed chat leads the pinned group');

  updateConversation(p.id, two, { title: 'Keep this', pinned: true });
  setConversationDeleted(p.id, two, true);
  setConversationOrder(p.id, [two, five, three, one, four]);
  assert.deepEqual(chatIds(p.id), [five, three, one, four], 'deleted chats are hidden');
  assert.ok(!recentConversations(p.id, 20).some((c) => c.id === two), 'recent chats hide it too');
  assert.equal(meta(two).title, 'Keep this');
  assert.ok(meta(two).pinned_at);
  assert.ok(meta(two).deleted_at);
  assert.equal(meta(two).position, 0, 'setting a position kept the other columns');
  assert.equal(meta(three).title, 'Third chat');

  const restored = setConversationDeleted(p.id, two, false);
  assert.equal(restored.deleted, false);
  assert.equal(restored.title, 'Keep this');
  assert.equal(restored.pinned, true);
  assert.deepEqual(chatIds(p.id), [two, five, three, one, four]);
  assert.deepEqual(recentConversations(p.id, 2).map((c) => c.id), [five, four], 'recent chats still use recency, not pin order');
});

test('a deleted current chat is never continued by the next message or scheduled run', async () => {
  const p = make('Fresh after deletion');
  ensureStandardEntries(p.id);
  const first = startRun(p.id, 'chat', { message: 'First chat' });
  await waitIdle(p.id);
  let row = db.prepare('SELECT * FROM runs WHERE id = ?').get(first.runId);
  assert.equal(row.status, 'success', row.error);
  const oldSession = row.session_id;
  assert.ok(oldSession);

  setConversationDeleted(p.id, first.conversationId, true);
  const second = startRun(p.id, 'chat', { message: 'A new chat after deletion' });
  assert.notEqual(second.conversationId, first.conversationId);
  await waitIdle(p.id);
  row = db.prepare('SELECT * FROM runs WHERE id = ?').get(second.runId);
  assert.equal(row.status, 'success', row.error);
  assert.equal(row.conversation_id, second.runId);
  assert.equal(row.session_mode, 'fresh');
  assert.notEqual(row.session_id, oldSession);

  setConversationDeleted(p.id, second.conversationId, true);
  const scheduled = startRun(p.id, 'schedule');
  assert.notEqual(scheduled.conversationId, second.conversationId);
  await waitIdle(p.id);
  row = db.prepare('SELECT * FROM runs WHERE id = ?').get(scheduled.runId);
  assert.equal(row.status, 'success', row.error);
  assert.equal(row.conversation_id, scheduled.runId);
  assert.equal(row.session_mode, 'fresh');
  assert.notEqual(row.session_id, second.conversationId);
});

async function startServer() {
  for (let attempt = 0; ; attempt++) {
    const port = 42000 + Math.floor(Math.random() * 7000);
    const env = { ...process.env, RUNNER_SERVER: '', RUNNER_LAUNCHER: '' };
    child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    if (up) return up;
    child.kill();
    if (attempt >= 2) throw new Error(`The server did not start:\n${output}`);
  }
}

function call(port, method, urlPath, json) {
  const data = json === undefined ? null : Buffer.from(JSON.stringify(json));
  const headers = { Host: '127.0.0.1', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function listenForEvents(port) {
  const events = [];
  let req;
  await new Promise((resolve, reject) => {
    req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: '127.0.0.1' } }, (res) => {
      let rest = '';
      res.on('data', (chunk) => {
        rest += chunk;
        let end;
        while ((end = rest.indexOf('\n\n')) >= 0) {
          const block = rest.slice(0, end);
          rest = rest.slice(end + 2);
          const data = block.split('\n').find((line) => line.startsWith('data: '));
          if (data) events.push(JSON.parse(data.slice(6)));
        }
      });
      resolve();
    });
    req.on('error', reject);
  });
  return {
    events,
    close: () => req.destroy(),
    waitFor: async (type, by) => {
      for (let i = 0; i < 100; i++) {
        if (events.some((ev) => ev.type === type && ev.data?.by === by)) return;
        await sleep(20);
      }
      assert.fail(`event ${type} by ${by} did not arrive`);
    },
  };
}

async function waitForHttpRun(port, runId) {
  for (let i = 0; i < 200; i++) {
    const r = await call(port, 'GET', `/api/runs/${runId}`);
    if (r.json?.status !== 'running') return r.json;
    await sleep(100);
  }
  return assert.fail('the HTTP run did not finish in time');
}

test('the real server renames, pins, soft-deletes and restores chats and refuses unsafe requests', async () => {
  const p = make('Web chats');
  const other = make('Another web project');
  const first = conversation(p.id, 'Original question');
  const second = conversation(p.id, 'Second question');
  const foreign = conversation(other.id, 'Other chat');
  ensureStandardEntries(p.id);
  ensureStandardEntries(other.id);
  const keepFile = path.join(p.folder, 'keep.txt');
  fs.writeFileSync(keepFile, 'keep me');
  db.prepare('INSERT INTO run_logs (run_id, seq, ts, type, content) VALUES (?, 1, ?, ?, ?)').run(second, now(), 'assistant', 'Kept log');
  db.prepare('UPDATE runs SET cost_usd = 1.25, restore_ref = ? WHERE id = ?').run(JSON.stringify({ type: 'zip', files: 0 }), second);
  const memoryCount = db.prepare('SELECT COUNT(*) AS n FROM memory_entries WHERE project_id = ?').get(p.id).n;

  const port = await startServer();
  const stream = await listenForEvents(port);
  const ok = async (method, url, json) => {
    const r = await call(port, method, url, json);
    assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  try {
    let changed = await ok('PUT', `/api/projects/${p.id}/conversations/${first}`, { title: '  A name\nof mine  ', pinned: true, page: 'rename-pin' });
    assert.equal(changed.title, 'A name of mine');
    assert.equal(changed.pinned, true);
    await stream.waitFor('sidebar-changed', 'rename-pin');
    await ok('PUT', `/api/order/projects/${p.id}/conversations`, { ids: [second, first], page: 'order-page' });
    await stream.waitFor('sidebar-changed', 'order-page');
    assert.equal(meta(first).title, 'A name of mine');
    assert.ok(meta(first).pinned_at, 'the order route kept the pin');

    const beforeRefused = stream.events.length;
    for (const body of [{ title: 42 }, { title: false }, { title: {} }, { pinned: 'yes' }, { pinned: 1 }, { pinned: null }]) {
      const r = await call(port, 'PUT', `/api/projects/${p.id}/conversations/${first}`, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    for (const [method, url, body] of [
      ['PUT', `/api/projects/999999/conversations/${first}`, { title: 'No' }],
      ['PUT', `/api/projects/${p.id}/conversations/999999`, { pinned: true }],
      ['PUT', `/api/projects/${other.id}/conversations/${first}`, { title: 'No' }],
      ['DELETE', `/api/projects/${p.id}/conversations/999999`, undefined],
      ['DELETE', `/api/projects/${other.id}/conversations/${first}`, undefined],
      ['POST', `/api/projects/${p.id}/conversations/999999/restore`, {}],
      ['POST', `/api/projects/${other.id}/conversations/${first}/restore`, {}],
      ['GET', `/api/projects/${other.id}/conversations/${first}`, undefined],
    ]) {
      const r = await call(port, method, url, body);
      assert.equal(r.status, 404, `${method} ${url}`);
    }
    await sleep(50);
    assert.equal(stream.events.length, beforeRefused, 'refused requests did not announce a change');

    changed = await ok('PUT', `/api/projects/${p.id}/conversations/${first}`, { title: null, page: 'reset-title' });
    assert.equal(changed.title, 'Original question');
    await stream.waitFor('sidebar-changed', 'reset-title');
    changed = await ok('PUT', `/api/projects/${p.id}/conversations/${second}`, { title: `${'x'.repeat(79)}😀`, page: 'long-title' });
    assert.equal(changed.title, 'x'.repeat(79), 'HTTP never stores half an emoji');

    setProjectFields(p.id, { conversation_id: first });
    queueMessage(p.id, 'Waiting for the current chat');
    changed = await ok('DELETE', `/api/projects/${p.id}/conversations/${second}`, { page: 'delete-noncurrent' });
    assert.equal(changed.deleted, true, 'a queue for another chat does not block deletion');
    let detail = await ok('GET', `/api/projects/${p.id}/conversations/${second}`);
    assert.equal(detail.deleted, true);
    assert.equal(detail.runs.length, 1);
    assert.equal(detail.runs[0].logs.length, 1);
    assert.equal(detail.runs[0].cost_usd, 1.25);
    assert.ok(fs.existsSync(keepFile));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE conversation_id = ?').get(second).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM run_logs WHERE run_id = ?').get(second).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_entries WHERE project_id = ?').get(p.id).n, memoryCount);
    assert.deepEqual((await ok('GET', `/api/projects/${p.id}/conversations`)).map((c) => c.id), [first]);
    assert.deepEqual(recentConversations(p.id, 10).map((c) => c.id), [first]);

    const queued = await call(port, 'DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'refused-queue' });
    assert.equal(queued.status, 409);
    assert.match(queued.json.error, /current chat.*queue/);
    assert.equal(getConversation(p.id, first).deleted, false);
    await ok('POST', `/api/projects/${p.id}/conversations/${second}/restore`, { page: 'restore-page' });
    await stream.waitFor('sidebar-changed', 'restore-page');
    assert.equal(getConversation(p.id, second).deleted, false);
    assert.deepEqual((await ok('GET', `/api/projects/${p.id}/conversations`)).map((c) => c.id), [first, second]);
    clearQueue(p.id);

    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-current' });
    await stream.waitFor('sidebar-changed', 'delete-current');
    const project = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(project.conversation_id, null);
    assert.equal(project.fresh_pending, true);
    detail = await ok('GET', `/api/projects/${p.id}/conversations/${first}`);
    assert.equal(detail.deleted, true);
    assert.equal(detail.current, false);
    await ok('POST', `/api/projects/${p.id}/conversations/${first}/restore`, { page: 'restore-current' });
    let currentProject = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(currentProject.conversation_id, first, 'an untouched deleted current chat becomes current again');
    assert.equal(currentProject.fresh_pending, false, 'its previous fresh-session setting comes back too');

    setProjectFields(p.id, { fresh_pending: 1 });
    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-current-fresh' });
    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-again' }); // asked twice: no harm
    await ok('POST', `/api/projects/${p.id}/conversations/${first}/restore`, { page: 'restore-current-fresh' });
    currentProject = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(currentProject.conversation_id, first);
    assert.equal(currentProject.fresh_pending, true, 'a previously requested fresh session stays requested');

    await ok('DELETE', `/api/projects/${p.id}/conversations/${first}`, { page: 'delete-before-new-run' });
    const newer = await call(port, 'POST', `/api/projects/${p.id}/chat`, { message: 'A newer chat' });
    assert.equal(newer.status, 200, JSON.stringify(newer.json));
    assert.notEqual(newer.json.conversationId, first);
    await waitForHttpRun(port, newer.json.runId);
    await ok('POST', `/api/projects/${p.id}/conversations/${first}/restore`, { page: 'restore-after-new-run' });
    currentProject = await ok('GET', `/api/projects/${p.id}`);
    assert.equal(currentProject.conversation_id, newer.json.conversationId, 'restoring an older chat never displaces a newer run');
    assert.equal(getConversation(p.id, first).deleted, false, 'the older chat itself still comes back');

    setProjectFields(other.id, { conversation_id: foreign });
    const running = await call(port, 'POST', `/api/projects/${other.id}/chat`, { message: '[fake:slow] Keep this chat running' });
    assert.equal(running.status, 200, JSON.stringify(running.json));
    assert.equal(running.json.conversationId, foreign);
    const refused = await call(port, 'DELETE', `/api/projects/${other.id}/conversations/${foreign}`, { page: 'refused-running' });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /running now/);
    await ok('POST', `/api/projects/${other.id}/stop`);
    const stopped = await waitForHttpRun(port, running.json.runId);
    assert.equal(stopped.status, 'stopped');

    for (const by of ['delete-noncurrent', 'restore-page', 'delete-current', 'restore-current', 'long-title']) {
      await stream.waitFor('sidebar-changed', by);
    }
  } finally {
    stream.close();
  }
});
