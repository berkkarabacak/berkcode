// A repository renamed on GitHub: its old name answers with a redirect, which the app follows once for the new name.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-github-rename-'));
const remotes = path.join(tmp, 'remotes');
const bare = path.join(remotes, 'owner', 'new-name.git');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const prs = [];
let movedTo = 'owner/new-name';
let host;
let server;
let origin;
let db;
let github;
let createProject;
let getProject;

async function gitHTTP(req, res, url) {
  const backend = spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: remotes,
      GIT_HTTP_EXPORT_ALL: '1',
      REMOTE_USER: 'test-user',
      PATH_INFO: url.pathname.slice('/git'.length),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      CONTENT_LENGTH: req.headers['content-length'] ?? '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  backend.stdin.on('error', () => {});
  req.pipe(backend.stdin);
  const chunks = [];
  for await (const chunk of backend.stdout) chunks.push(chunk);
  const all = Buffer.concat(chunks);
  const end = all.indexOf('\r\n\r\n');
  let status = 200;
  for (const header of all.subarray(0, end).toString().split('\r\n')) {
    const sep = header.indexOf(':');
    const value = header.slice(sep + 1).trim();
    if (header.slice(0, sep) === 'Status') status = Number(value.split(' ')[0]);
    else res.setHeader(header.slice(0, sep), value);
  }
  res.writeHead(status).end(all.subarray(end + 4));
}

function answer(req, res) {
  const url = new URL(req.url, origin);
  const json = (status, data, headers = {}) =>
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(data));
  if (url.pathname.startsWith('/git/')) {
    if (!url.pathname.includes('/old-name.git')) return gitHTTP(req, res, url);
    return res.writeHead(301, { Location: origin + req.url.replace('old-name', 'new-name') }).end();
  }
  if (url.pathname === '/user') return json(200, { id: 123, login: 'test-user', name: 'Test User' });
  if (url.pathname.startsWith('/repos/owner/old-name')) {
    return json(301, { message: 'Moved Permanently' }, { Location: host + url.pathname.replace('/repos/owner/old-name', '/repositories/7') });
  }
  if (url.pathname === '/repositories/7') return json(200, { full_name: movedTo });
  if (url.pathname === '/repos/owner/new-name') return json(200, { full_name: 'owner/new-name' });
  if (url.pathname === '/repos/owner/new-name/pulls') {
    if (req.method === 'GET') return json(200, prs);
    prs.push({ number: 1, state: 'open' });
    return json(201, prs[0]);
  }
  return json(404, { message: 'Not found' });
}

before(async () => {
  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '--quiet', '--bare');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const seed = path.join(tmp, 'seed');
  git(tmp, 'clone', '--quiet', bare, seed);
  git(seed, 'switch', '--quiet', '-c', 'main');
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=Tester', '-c', 'user.email=test@example.test', 'commit', '--quiet', '-m', 'First');
  git(seed, 'push', '--quiet', 'origin', 'main');
  server = http.createServer(answer).listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  host = origin;
  process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
  process.env.RUNNER_GITHUB_API = origin;
  process.env.RUNNER_GITHUB_GIT = `${origin}/git`;
  ({ db } = await import('../src/db.js'));
  ({ createProject, getProject } = await import('../src/projects.js'));
  github = await import('../src/github.js');
  (await import('../src/settings.js')).setSetting('github_token', 'github_pat_test');
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  db?.close();
  removeFolder(tmp);
});

let chats = 0;
async function work() {
  const chat = ++chats;
  const folder = path.join(tmp, `work-${chat}`);
  // The app's own git ignores the computer's settings, so the clone must not take Windows line endings from them.
  git(tmp, 'clone', '--quiet', '--config', 'core.autocrlf=false', bare, folder);
  const project = createProject({ name: `Project ${chat}`, folder, agent: 'kimi', github_repo: 'owner/old-name', github_base: 'main' });
  const { branch, warning } = await github.prepareGitHubRun(project, chat, chat, () => {});
  fs.writeFileSync(path.join(folder, 'b.txt'), 'two\n');
  const saved = await github.saveToGitHub(project, chat, branch, { id: chat, user_message: 'Work' });
  return { id: project.id, warning, saved, branch };
}

test('a renamed repository keeps its project working, under the new name', async () => {
  const sibling = createProject({ name: 'Same repository', folder: path.join(tmp, 'sibling'), agent: 'kimi', github_repo: 'owner/old-name', github_base: 'main' });
  const { id, warning, saved, branch } = await work();
  assert.equal(warning, undefined);
  assert.equal(saved.error, undefined);
  assert.equal(saved.pushed, true);
  assert.equal(saved.pull_request.url, 'https://github.com/owner/new-name/pull/1');
  assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`), saved.commit);
  assert.equal(getProject(id).github_repo, 'owner/new-name');
  assert.equal(getProject(sibling.id).github_repo, 'owner/new-name');
});

test('a redirect to another server or another owner is not followed', async (t) => {
  t.after(() => { host = origin; movedTo = 'owner/new-name'; });
  host = 'http://localhost:1';
  const elsewhere = await work();
  assert.equal(elsewhere.saved.pushed, false);
  assert.equal(getProject(elsewhere.id).github_repo, 'owner/old-name');
  host = origin;
  movedTo = 'someone-else/new-name';
  const transferred = await work();
  assert.equal(transferred.saved.pushed, false);
  assert.equal(getProject(transferred.id).github_repo, 'owner/old-name');
});
