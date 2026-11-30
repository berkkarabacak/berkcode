// Folders in the sidebar (src/sidebarFolders.js): made, renamed, ordered and deleted, and projects put in them and
// taken out, in the app and over HTTP as the page does it, with the real server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-folders-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');

const { db } = await import('../src/db.js');
const { createProject, getProject, listProjects, setProjectOrder, deleteProject } = await import('../src/projects.js');
const { listFolders, createFolder, renameFolder, deleteFolder, setFolderOrder, cleanFolderName, folderNamed, MAX_FOLDER_NAME } = await import('../src/sidebarFolders.js');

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
const folderNames = () => listFolders().map((f) => f.name);
const folderOf = (p) => getProject(p.id).sidebar_folder_id;

test('folders are made with a name of their own, renamed, and listed by name until the owner drags them', () => {
  const work = createFolder('  Work   stuff ');
  assert.equal(work.name, 'Work stuff', 'on one line, without spaces around it');
  const home = createFolder('home');
  assert.deepEqual(folderNames(), ['home', 'Work stuff']);
  assert.throws(() => createFolder('   '), /Give the folder a name/);
  assert.throws(() => createFolder(42), /Give the folder a name/);
  assert.throws(() => createFolder('x'.repeat(MAX_FOLDER_NAME + 1)), /at most 80 letters/);
  assert.throws(() => createFolder('WORK STUFF'), (err) => err.status === 409 && /already a folder called "Work stuff"/.test(err.message));
  assert.equal(renameFolder(work.id, 'Work').name, 'Work');
  assert.equal(renameFolder(work.id, 'work').name, 'work', 'its own name in another case is no clash');
  assert.throws(() => renameFolder(work.id, 'Home'), /already a folder called "home"/);
  assert.throws(() => renameFolder(9999, 'Nope'), (err) => err.status === 404);

  setFolderOrder([work.id, home.id]);
  assert.deepEqual(folderNames(), ['work', 'home']);
  const later = createFolder('Later');
  assert.deepEqual(folderNames(), ['Later', 'work', 'home'], 'a new folder comes first until it is placed');
  setFolderOrder([home.id, 9999, home.id, later.id]);
  assert.deepEqual(folderNames(), ['work', 'home', 'Later'], 'one missing from the order counts as new; unknown and repeated numbers are left out');
  // A restore finds a folder by its name in any case, or makes it (and says so).
  assert.deepEqual([folderNamed('  LATER ').id, folderNamed('later').created], [later.id, false]);
  const made = folderNamed('From a backup');
  assert.equal(made.created, true);
  assert.equal(folderNamed('   '), null);
  for (const f of [work, home, later, made]) deleteFolder(f.id);
  assert.deepEqual(folderNames(), []);
  assert.equal(cleanFolderName(`${'a'.repeat(MAX_FOLDER_NAME - 1)}😀`).length, MAX_FOLDER_NAME - 1, 'never cut in the middle of a letter');
});

test('projects are put in a folder together with their new order; deleting the folder keeps its projects', () => {
  const [a, b, c] = ['A', 'B', 'C'].map(make);
  const box = createFolder('Box');
  setProjectOrder([c.id, a.id, b.id], { project: a.id, folder: box.id });
  assert.equal(folderOf(a), box.id);
  assert.equal(folderOf(b), null);
  assert.deepEqual(listProjects().map((p) => p.name), ['C', 'A', 'B'], 'the order is one for all projects, in folders or not');
  assert.equal(listFolders().find((f) => f.id === box.id).projects, 1);
  setProjectOrder([c.id, a.id, b.id], { project: a.id, folder: null });
  assert.equal(folderOf(a), null, 'taken out again');
  setProjectOrder([a.id, b.id, c.id], { project: b.id, folder: box.id });
  setProjectOrder([a.id, b.id, c.id], { project: c.id, folder: box.id });
  assert.equal(deleteFolder(box.id), 2, 'it held two projects');
  assert.deepEqual([a, b, c].map(folderOf), [null, null, null]);
  assert.deepEqual(listProjects().map((p) => p.name), ['A', 'B', 'C'], 'the projects themselves are all still there');
  for (const p of [a, b, c]) deleteProject(p.id);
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

test('the page makes, renames, orders and deletes folders and moves projects over HTTP; wrong requests are refused', async () => {
  const [one, two, three] = ['Web one', 'Web two', 'Web three'].map(make);
  const port = await startServer();
  const ok = async (method, url, json) => {
    const r = await call(port, method, url, json);
    assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.json)}`);
    return r.json;
  };

  const work = await ok('POST', '/api/sidebar-folders', { name: 'Work', page: 'p1' });
  const play = await ok('POST', '/api/sidebar-folders', { name: 'Play' });
  assert.equal((await call(port, 'POST', '/api/sidebar-folders', { name: 'work' })).status, 409);
  assert.equal((await call(port, 'POST', '/api/sidebar-folders', {})).status, 400);
  assert.equal((await ok('PUT', `/api/sidebar-folders/${play.id}`, { name: 'Fun' })).name, 'Fun');
  assert.equal((await call(port, 'PUT', '/api/sidebar-folders/9999', { name: 'X' })).status, 404);
  await ok('PUT', '/api/order/sidebar-folders', { ids: [work.id, play.id] });
  assert.deepEqual((await ok('GET', '/api/sidebar-folders')).map((f) => f.name), ['Work', 'Fun']);

  await ok('PUT', '/api/order/projects', { ids: [two.id, one.id, three.id], move: { project: one.id, folder: work.id } });
  const projects = await ok('GET', '/api/projects');
  assert.deepEqual(projects.map((p) => [p.name, p.sidebar_folder_id]), [['Web two', null], ['Web one', work.id], ['Web three', null]]);
  assert.equal((await ok('GET', '/api/sidebar-folders')).find((f) => f.id === work.id).projects, 1);

  for (const move of [5, { project: one.id }, { project: 'one', folder: null }, { project: one.id, folder: -1 }, { project: one.id, folder: '2' }]) {
    const r = await call(port, 'PUT', '/api/order/projects', { ids: [one.id, two.id, three.id], move });
    assert.equal(r.status, 400, JSON.stringify(move));
    assert.match(r.json.error, /which project goes into which folder/);
  }
  assert.equal((await call(port, 'PUT', '/api/order/projects', { ids: [one.id], move: { project: 9999, folder: null } })).status, 404);
  assert.equal((await call(port, 'PUT', '/api/order/projects', { ids: [one.id], move: { project: one.id, folder: 9999 } })).status, 404);
  assert.deepEqual((await ok('GET', '/api/projects')).map((p) => p.name), ['Web two', 'Web one', 'Web three'], 'nothing changed by the refused ones');

  await ok('PUT', '/api/order/projects', {
    ids: [three.id, one.id, two.id],
    moves: [{ project: three.id, folder: work.id }, { project: one.id, folder: work.id }],
  });
  const moved = (await ok('GET', '/api/projects')).map((p) => [p.name, p.sidebar_folder_id]);
  assert.deepEqual(moved, [['Web three', work.id], ['Web one', work.id], ['Web two', null]], 'several move together, in their relative order');

  const refused = await call(port, 'PUT', '/api/order/projects', {
    ids: [two.id, one.id, three.id],
    moves: [{ project: two.id, folder: play.id }, { project: one.id, folder: 9999 }],
  });
  assert.equal(refused.status, 404);
  assert.deepEqual((await ok('GET', '/api/projects')).map((p) => [p.name, p.sidebar_folder_id]), moved, 'a missing folder leaves every folder and position unchanged');
  for (const moves of [null, {}, [null], [{ project: one.id, folder: '2' }]]) {
    const r = await call(port, 'PUT', '/api/order/projects', { ids: [one.id, two.id, three.id], moves });
    assert.equal(r.status, 400, JSON.stringify(moves));
  }
  assert.equal((await call(port, 'PUT', '/api/order/projects', {
    ids: [one.id, two.id], move: { project: one.id, folder: null }, moves: [],
  })).status, 400);
  assert.deepEqual((await ok('GET', '/api/projects')).map((p) => [p.name, p.sidebar_folder_id]), moved, 'invalid lists change nothing either');

  assert.deepEqual(await ok('DELETE', `/api/sidebar-folders/${work.id}`), { ok: true, projects: 2 });
  assert.equal((await call(port, 'DELETE', `/api/sidebar-folders/${work.id}`)).status, 404);
  assert.deepEqual((await ok('GET', '/api/projects')).map((p) => p.sidebar_folder_id), [null, null, null], 'its projects stay, in no folder');
  assert.deepEqual((await ok('GET', '/api/sidebar-folders')).map((f) => f.name), ['Fun']);
});
