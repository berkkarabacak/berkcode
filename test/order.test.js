// The order of the projects and the chats in the sidebar: as the owner dragged them, new ones first. Kept by the
// app (src/projects.js, src/conversations.js) and changed over HTTP as the page does it, with the real server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-order-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');

const { db, now } = await import('../src/db.js');
const { createProject, listProjects, setProjectOrder, deleteProject } = await import('../src/projects.js');
const { listConversations, recentConversations, setConversationOrder } = await import('../src/conversations.js');

let child = null;
after(() => {
  child?.kill();
  db.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* ignore */
  }
});

const make = (name) => {
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ name, agent: 'kimi', folder });
};
/** A conversation of the project: a run that starts it (its id is the conversation's), and `more` runs in it. */
function conversation(projectId, more = 0) {
  const add = db.prepare("INSERT INTO runs (project_id, trigger, started_at, status, conversation_id) VALUES (?, 'chat', ?, 'success', ?)");
  const id = Number(add.run(projectId, now(), null).lastInsertRowid);
  db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(id, id);
  for (let i = 0; i < more; i++) add.run(projectId, now(), id);
  return id;
}
const names = () => listProjects().map((p) => p.name);
const chats = (projectId) => listConversations(projectId).map((c) => c.id);

test('projects are listed by name until the owner drags them; then in that order, new ones first', () => {
  const [banana, apple, cherry] = ['Banana', 'apple', 'Cherry'].map(make);
  assert.deepEqual(names(), ['apple', 'Banana', 'Cherry']);
  setProjectOrder([cherry.id, banana.id, apple.id]);
  assert.deepEqual(names(), ['Cherry', 'Banana', 'apple']);
  // Made later: first, until it is placed too.
  const date = make('Date');
  assert.deepEqual(names(), ['Date', 'Cherry', 'Banana', 'apple']);
  // A number of a project that is gone, a repeated one: left out. One missing from the order (made meanwhile): first.
  setProjectOrder([banana.id, 9999, banana.id, apple.id, cherry.id]);
  assert.deepEqual(names(), ['Date', 'Banana', 'apple', 'Cherry']);
  for (const p of [banana, apple, cherry, date]) deleteProject(p.id);
});

test("a project's chats are newest first until the owner drags them; then in that order, new ones first", () => {
  const p = make('Chats');
  const other = make('Other chats');
  const [one, two, three] = [conversation(p.id, 2), conversation(p.id), conversation(p.id, 1)];
  const elsewhere = conversation(other.id);
  assert.deepEqual(chats(p.id), [three, two, one]);
  setConversationOrder(p.id, [one, three, two]);
  assert.deepEqual(chats(p.id), [one, three, two]);
  // More work in a chat does not move it.
  db.prepare("INSERT INTO runs (project_id, trigger, started_at, status, conversation_id) VALUES (?, 'chat', ?, 'success', ?)").run(p.id, now(), two);
  assert.deepEqual(chats(p.id), [one, three, two]);
  // A new chat comes first.
  const four = conversation(p.id);
  assert.deepEqual(chats(p.id), [four, one, three, two]);
  // Another project's chat and numbers that are no chat are left out; the other project's order is not touched.
  setConversationOrder(p.id, [two, elsewhere, 123456, four, one, three]);
  assert.deepEqual(chats(p.id), [two, four, one, three]);
  assert.deepEqual(chats(other.id), [elsewhere]);
  assert.equal(listConversations(p.id).find((c) => c.id === two).runs, 2, 'the chats themselves are unchanged');
  // Claude Code's get_project still lists the chats worked in last, whatever the sidebar's order.
  assert.deepEqual(recentConversations(p.id, 3).map((c) => c.id), [four, two, three]);
  // Deleting the project deletes its order too.
  deleteProject(p.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_meta WHERE project_id = ?').get(p.id).n, 0);
  deleteProject(other.id);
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

test('the page saves a new order over HTTP; an order that is not a list of numbers is refused', async () => {
  const [a, b, c] = ['Web A', 'Web B', 'Web C'].map(make);
  const [first, second] = [conversation(b.id), conversation(b.id)];
  const port = await startServer();

  assert.equal((await call(port, 'PUT', '/api/order/projects', { ids: [c.id, a.id, b.id] })).status, 200);
  assert.deepEqual((await call(port, 'GET', '/api/projects')).json.map((p) => p.name), ['Web C', 'Web A', 'Web B']);
  assert.equal((await call(port, 'PUT', `/api/order/projects/${b.id}/conversations`, { ids: [first, second] })).status, 200);
  assert.deepEqual((await call(port, 'GET', `/api/projects/${b.id}/conversations`)).json.map((x) => x.id), [first, second]);

  for (const body of [undefined, {}, { ids: 'all' }, { ids: [1.5] }, { ids: [-1] }, { ids: ['3'] }]) {
    const r = await call(port, 'PUT', '/api/order/projects', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, /list of numbers/);
  }
  assert.equal((await call(port, 'PUT', '/api/order/projects/99999/conversations', { ids: [] })).status, 404);
  // Nothing changed by the refused ones.
  assert.deepEqual((await call(port, 'GET', '/api/projects')).json.map((p) => p.name), ['Web C', 'Web A', 'Web B']);
});
