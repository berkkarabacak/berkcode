import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { desktopScriptAuth } from './fixtures/mcp-auth.mjs';
import yauzl from 'yauzl';

import { removeFolder } from './fixtures/remove-folder.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-github-'));
const data = path.join(tmp, 'data');
const projects = path.join(tmp, 'projects');
const remotes = path.join(tmp, 'remotes');
const bare = path.join(remotes, 'owner', 'repo.git');
const other = path.join(tmp, 'other');
const token = 'github_pat_' + randomBytes(22).toString('hex');
const prs = [];
let permissions = true;
let drafts = true;
let allowPR = true;
let acceptToken = true;
let apiRequests = [];
let gitRequests = 0;
let apiServer;
let runner;
let client;
let origin;
let output = '';
let project;
let first;
let followUp;
let current;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (folder, subject) => git(folder, '-c', 'user.name=Tester', '-c', 'user.email=test@example.test', 'commit', '-m', subject);
const remoteHead = (branch) => git(bare, 'rev-parse', 'refs/heads/' + branch);
const remoteCount = () => git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/agent/').split('\n').filter(Boolean).length;

async function githubAPI(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/git/')) return gitHTTP(req, res, url);
  const respond = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  apiRequests.push([req.method, url.pathname]);
  if (!acceptToken || req.headers.authorization !== 'Bearer ' + token) return respond(401, { message: 'Bad credentials' });
  if (url.pathname === '/user') return respond(200, { id: 123, login: 'test-user', name: 'Test User' });
  if (url.pathname === '/repos/owner/repo') return respond(200, { default_branch: 'main', permissions: { push: permissions } });
  if (url.pathname === '/repos/owner/repo/pulls') {
    if (req.method === 'GET') {
      return respond(200, prs.filter((pr) => pr.state === 'open' && 'owner:' + pr.head === url.searchParams.get('head')));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!allowPR) return respond(403, { message: 'Resource not accessible' });
    if (!drafts && body.draft) return respond(422, { message: 'Draft pull requests are not supported in this repository.' });
    const pr = { ...body, number: prs.length + 1, state: 'open' };
    prs.push(pr);
    return respond(201, pr);
  }
  const id = Number(url.pathname.split('/').at(-1));
  if (url.pathname.startsWith('/repos/owner/repo/pulls/') && prs[id - 1]) return respond(200, prs[id - 1]);
  return respond(404, { message: 'Not found' });
}

// Serve the bare repository with Git's own smart HTTP backend.
async function gitHTTP(req, res, url) {
  const expected = 'Basic ' + Buffer.from('x-access-token:' + token).toString('base64');
  if (req.headers.authorization !== expected) return res.writeHead(401).end();
  gitRequests++;
  const backend = spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: remotes,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname.slice('/git'.length),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      CONTENT_LENGTH: req.headers['content-length'] ?? '',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  backend.stdin.on('error', () => {});
  req.pipe(backend.stdin);
  let headers = Buffer.alloc(0);
  for await (const chunk of backend.stdout) {
    if (res.headersSent) {
      res.write(chunk);
      continue;
    }
    headers = Buffer.concat([headers, chunk]);
    const end = headers.indexOf('\r\n\r\n');
    if (end < 0) continue;
    let status = 200;
    for (const header of headers.subarray(0, end).toString().split('\r\n')) {
      const sep = header.indexOf(':');
      const name = header.slice(0, sep);
      const value = header.slice(sep + 1).trim();
      if (name === 'Status') status = Number(value.split(' ')[0]);
      else res.setHeader(name, value);
    }
    res.writeHead(status);
    res.write(headers.subarray(end + 4));
  }
  if (!res.headersSent) res.writeHead(502);
  res.end();
}

// Git can block this process past the server's idle timeout. A pooled socket
// may still look open locally when the server has already closed it.
async function request(method, url, body) {
  return fetch(origin + url, {
    method,
    headers: { Connection: 'close', ...(body == null ? {} : { 'Content-Type': 'application/json' }) },
    body: body == null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  });
}

async function api(method, url, body, status = 200) {
  const response = await request(method, url, body);
  const json = await response.json();
  assert.equal(response.status, status, json.error);
  return json;
}

async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
  assert.equal(Boolean(result.isError), false, result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}

const send = (message, options = {}) => tool('send_message', { project: project.id, message, wait_seconds: 60, ...options });
const publish = (conversation_id) => tool('publish', { project: project.id, conversation_id });
const create = (folder, extra = {}) => ({ agent: 'kimi', name: 'GitHub work', repo: 'owner/repo', folder, ...extra });
const logs = (id) => api('GET', '/api/runs/' + id);

async function waitFor(check) {
  for (let i = 0; i < 600; i++) {
    const found = await check();
    if (found) return found;
    await pause(50);
  }
  throw new Error('Timed out waiting for the test runner.');
}

before(async () => {
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(tmp, 'init', '--bare', '--initial-branch=main', bare);
  git(bare, 'config', 'http.receivepack', 'true');
  git(tmp, 'clone', bare, other);
  fs.writeFileSync(path.join(other, 'README.md'), 'Starting GitHub content\n');
  fs.mkdirSync(path.join(other, 'node_modules'));
  fs.writeFileSync(path.join(other, 'node_modules', 'tracked.txt'), 'tracked even in an excluded folder');
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(other, 'script.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync('README.md', path.join(other, 'readme-link'));
  }
  git(other, 'add', '-A');
  commit(other, 'Initial files');
  git(other, 'push', 'origin', 'main');
  git(other, 'branch', 'other-base');
  git(other, 'push', 'origin', 'other-base');

  apiServer = http.createServer((req, res) => githubAPI(req, res).catch(() => res.writeHead(500).end()));
  apiServer.listen(0, '127.0.0.1');
  await once(apiServer, 'listening');
  const freePort = async () => {
    const portServer = http.createServer();
    portServer.listen(0, '127.0.0.1');
    await once(portServer, 'listening');
    const { port } = portServer.address();
    await new Promise((resolve) => portServer.close(resolve));
    return port;
  };
  const start = (runnerPort) => spawn(process.execPath, [path.join(root, 'src', 'server.js'), '--port=' + runnerPort], {
    env: {
      ...process.env,
      RUNNER_SERVER: '',
      RUNNER_DATA_DIR: data,
      RUNNER_PROJECTS_DIR: projects,
      RUNNER_GITHUB_API: 'http://127.0.0.1:' + apiServer.address().port,
      RUNNER_GITHUB_GIT: 'http://127.0.0.1:' + apiServer.address().port + '/git',
      RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(root, 'test', 'fixtures', 'fake-kimi.mjs')]),
      RUNNER_KIMI_QUIET_MS: '100',
      FAKE_KIMI_STATE: tmp,
      // Every agent is a test stand-in, also ChatGPT, which takes Kimi's work in the last test.
      RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(root, 'test', 'fixtures', 'fake-codex.mjs')]),
      FAKE_CODEX_STATE: tmp,
      RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, path.join(root, 'test', 'fixtures', 'fake-agy.mjs')]),
      FAKE_AGY_STATE: tmp,
      RUNNER_CLAUDE_CLI: path.join(root, 'test', 'fixtures', 'fake-claude.mjs'),
      RUNNER_OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Another test file's app can take the free port first: this app then says so and stops ("already running"), and it
  // starts again on another port. Only its own words count: a ping there could be answered by the other app.
  for (let attempt = 0; !origin; attempt++) {
    runner = start(await freePort());
    output = '';
    runner.stdout.on('data', (b) => { output += b; });
    runner.stderr.on('data', (b) => { output += b; });
    const running = await waitFor(() => output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? (runner.exitCode !== null));
    if (running !== true) origin = running;
    else if (attempt === 2 || !output.includes('already running')) throw new Error(`The app did not start:\n${output}`);
  }
  client = new Client({ name: 'GitHub tests', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/api/mcp'), {
    requestInit: { headers: { ...await desktopScriptAuth(origin), Connection: 'close' } },
  }));
});

after(async () => {
  await client?.close();
  if (runner && runner.exitCode === null && !runner.signalCode) {
    const exited = once(runner, 'exit');
    runner.kill();
    await exited;
  }
  if (apiServer?.listening) await new Promise((resolve) => apiServer.close(resolve));
  removeFolder(tmp);
});

test('GitHub token is checked, masked, and removable', async () => {
  assert.deepEqual(await api('GET', '/api/settings/github'), { masked: '' });
  const result = await api('PUT', '/api/settings/github', { token });
  assert.equal(result.login, 'test-user');
  assert.match(result.masked, /^•+$/);
  for (const endpoint of ['/api/settings', '/api/settings/github', '/api/state']) {
    assert.equal(JSON.stringify(await api('GET', endpoint)).includes(token), false);
  }
  acceptToken = false;
  assert.match((await api('GET', '/api/settings/github')).error, /rejected the token/);
  acceptToken = true;
  await api('DELETE', '/api/settings/github');
  assert.equal(fs.existsSync(path.join(data, 'github-token.key')), false);
  assert.deepEqual(await api('GET', '/api/settings/github'), { masked: '' });
});

test('cloning requires a token, push access, a valid branch, and an empty folder', async () => {
  const folder = path.join(projects, 'Rejected');
  assert.match((await api('POST', '/api/projects', create(folder), 400)).error, /Add a GitHub token/);
  await api('PUT', '/api/settings/github', { token });
  assert.match((await api('POST', '/api/projects', create(folder, { repo: 'owner/unseen' }), 400)).error, /cannot see/);
  permissions = false;
  assert.match((await api('POST', '/api/projects', create(folder), 400)).error, /cannot push/);
  permissions = true;
  assert.match((await api('POST', '/api/projects', create(folder, { base: 'missing' }), 400)).error, /does not exist/);
  assert.equal(fs.existsSync(folder), false);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'existing.txt'), 'Keep me');
  assert.match((await api('POST', '/api/projects', create(folder), 400)).error, /new or empty folder/);
  assert.equal(fs.readFileSync(path.join(folder, 'existing.txt'), 'utf8'), 'Keep me');
  const fromWeb = await api('POST', '/api/projects', create(path.join(projects, 'Web form'), {
    name: 'Web form', repo: 'https://github.com/owner/repo.git', base: 'other-base', restore_mode: 'git',
  }));
  assert.equal(fromWeb.github_base, 'other-base');
  assert.equal(fromWeb.restore_mode, 'zip');
  assert.equal((await api('PUT', '/api/projects/' + fromWeb.id, { restore_mode: 'git' })).restore_mode, 'zip');
});

test('MCP clones the full repository and exposes its base and publish tool', async () => {
  project = await tool('create_project', {
    name: 'GitHub work', agent: 'kimi', brief: 'Write and test the project files.', repo: 'owner/repo',
  });
  assert.equal(project.github_repo, 'owner/repo');
  assert.equal(project.github_base, 'main');
  assert.equal(git(project.folder, 'rev-parse', '--is-shallow-repository'), 'false');
  assert.match(git(project.folder, 'branch', '-r'), /origin\/other-base/);
  assert.equal(fs.readFileSync(path.join(project.folder, 'README.md'), 'utf8'), 'Starting GitHub content\n');
  const excludes = fs.readFileSync(path.join(project.folder, '.git', 'info', 'exclude'), 'utf8').split('\n');
  for (const item of ['node_modules/', '.env', '.env.*', '*.log', '.DS_Store', '.venv/', '__pycache__/']) assert.ok(excludes.includes(item));
  assert.equal((await tool('get_project', { project: project.id })).github_repo, 'owner/repo');
  assert.equal((await tool('list_projects', {})).find((p) => p.id === project.id).github_base, 'main');
  assert.ok((await client.listTools()).tools.some((t) => t.name === 'publish'));
});

test('an edited session pushes one commit and opens a draft pull request', async () => {
  first = await send('Write the first file.\nMore detail.');
  assert.equal(first.status, 'done');
  const { github } = first.session;
  assert.equal(github.error, undefined);
  assert.equal(github.pushed, true);
  assert.equal(github.pull_request.number, 1);
  assert.equal(github.pull_request.state, 'open');
  assert.equal(prs[0].draft, true);
  assert.match(prs[0].body, /Made by Kimi \(.+\) in Agent Runner project GitHub work/);
  assert.ok(prs[0].body.includes(first.reply));
  assert.equal(prs[0].base, 'main');
  assert.equal(github.commit, remoteHead(github.branch));
  assert.equal(git(bare, 'log', '-1', '--format=%an <%ae>', github.commit), 'Test User <123+test-user@users.noreply.github.com>');
  assert.equal(git(bare, 'log', '-1', '--format=%s', github.commit), 'Write the first file.');
  assert.match(git(bare, 'log', '-1', '--format=%b', github.commit), /Agent Runner: GitHub work, run #\d+, Kimi /);
  assert.equal(remoteCount(), 1);
  const run = await logs(first.session.id);
  assert.equal(run.restore_ref.type, 'zip');
  assert.match(run.logs.find((l) => l.type === 'prompt').content, /Git clone of owner\/repo, on branch agent\/.* with base main/);
  const waited = await tool('wait_for_reply', { project: project.id, wait_seconds: 1 });
  assert.deepEqual(waited.session.github, github);
  const conversation = await tool('get_conversation', { project: project.id });
  assert.deepEqual(conversation.sessions[0].github, github);
  const sidebar = await api('GET', '/api/projects');
  assert.deepEqual(sidebar.find((p) => p.id === project.id).pull_request,
    { number: github.pull_request.number, url: github.pull_request.url });
});

test('nothing changes for a question, and a follow-up adds a commit to the same pull request', async () => {
  const old = first.session.github;
  apiRequests = [];
  const answer = await send('[fake:answer]');
  assert.equal(answer.session.github.pushed, false);
  assert.equal(answer.session.github.commit, undefined);
  assert.equal(apiRequests.some(([method]) => method === 'POST'), false);
  assert.equal(remoteHead(old.branch), old.commit);
  current = await send('[fake:chatty] Build the game');
  followUp = current;
  assert.equal(current.session.github.error, undefined);
  assert.equal(current.session.github.branch, old.branch);
  assert.equal(current.session.github.pull_request.number, old.pull_request.number);
  assert.notEqual(current.session.github.commit, old.commit);
  assert.equal(prs.length, 1);
});

test('a new chat branches from the latest base and can fall back to a normal pull request', async () => {
  git(other, 'switch', 'main');
  fs.writeFileSync(path.join(other, 'base.txt'), 'base updated');
  git(other, 'add', '-A');
  commit(other, 'Update base');
  git(other, 'push', 'origin', 'main');
  drafts = false;
  try {
    current = await send('Write on a new branch.', { new_chat: true });
  } finally {
    drafts = true;
  }
  assert.equal(current.session.github.error, undefined);
  assert.notEqual(current.session.github.branch, first.session.github.branch);
  assert.equal(current.session.github.pull_request.number, 2);
  const summary = await api('GET', `/api/projects/${project.id}`);
  assert.equal(summary.pull_request.number, 2, 'the project badge follows its current chat');
  assert.equal(prs[1].draft, undefined);
  assert.equal(git(bare, 'rev-parse', current.session.github.commit + '^'), remoteHead('main'));
  assert.equal(fs.existsSync(path.join(project.folder, 'game.html')), false);
});

test('a merged pull request starts a new branch for the next message in the same chat', async () => {
  prs[1].state = 'closed';
  prs[1].merged_at = '2026-01-01T01:00:00Z';
  const previous = current.session;
  current = await send('[fake:chatty] Pick up after the merge.');
  assert.equal(current.session.github.error, undefined);
  assert.equal(current.session.conversation_id, previous.conversation_id);
  assert.notEqual(current.session.github.branch, previous.github.branch);
  assert.equal(current.session.github.pull_request.number, 3);
  assert.equal(git(bare, 'rev-parse', current.session.github.commit + '^'), remoteHead('main'));
});

test('external commits fast-forward, while divergence warns and keeps rejected commits locally', async () => {
  const branch = current.session.github.branch;
  git(other, 'fetch', 'origin', branch);
  git(other, 'switch', '-c', 'external', 'FETCH_HEAD');
  fs.writeFileSync(path.join(other, 'upstream.txt'), 'from another clone');
  git(other, 'add', '-A');
  commit(other, 'Outside fix');
  git(other, 'push', 'origin', 'HEAD:refs/heads/' + branch);
  const answer = await send('[fake:answer]');
  assert.equal(answer.session.github.pushed, false);
  assert.equal(git(project.folder, 'rev-parse', 'HEAD'), remoteHead(branch));
  assert.equal(fs.readFileSync(path.join(project.folder, 'upstream.txt'), 'utf8'), 'from another clone');

  fs.writeFileSync(path.join(other, 'outside.txt'), 'new remote commit');
  git(other, 'add', '-A');
  commit(other, 'Outside again');
  git(other, 'push', 'origin', 'HEAD:refs/heads/' + branch);
  fs.writeFileSync(path.join(project.folder, 'local.txt'), 'my local commit');
  git(project.folder, 'add', '-A');
  commit(project.folder, 'Local only');
  const local = git(project.folder, 'rev-parse', 'HEAD');
  const rejected = await send('[fake:answer]');
  assert.equal(rejected.session.status, 'done');
  assert.match(rejected.session.github.error, /rejected|non-fast-forward/);
  assert.equal(rejected.session.github.commit, local);
  assert.equal(rejected.session.github.pushed, false);
  assert.equal(git(project.folder, 'rev-parse', 'HEAD'), local);
  const run = await logs(rejected.session.id);
  assert.ok(run.logs.some((l) => l.type === 'warning' && l.content.includes('both have new commits')));
  assert.ok(run.logs.some((l) => l.type === 'prompt' && l.content.includes('Run git merge origin/' + branch)));
  git(project.folder, '-c', 'user.name=Tester', '-c', 'user.email=test@example.test', 'merge', '--no-edit', 'origin/' + branch);
  assert.equal((await publish()).pushed, true);
});

test('both size limits keep local files and prevent the app from committing', async () => {
  const folder = project.folder;
  const before = git(folder, 'rev-parse', 'HEAD');
  const big = path.join(folder, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(10 * 1024 * 1024 + 1));
  assert.match((await publish()).error, /larger than 10 MB/);
  assert.equal(git(folder, 'rev-parse', 'HEAD'), before);
  fs.rmSync(big);
  const many = path.join(folder, 'many');
  fs.mkdirSync(many);
  for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(many, String(i)), '');
  assert.match((await publish()).error, /More than 1,000 files/);
  assert.equal(git(folder, 'rev-parse', 'HEAD'), before);
  fs.rmSync(many, { recursive: true });
});

test('undo adds a commit to the original branch, and publish saves manual edits', async () => {
  const { id, conversation_id, github } = followUp.session;
  git(project.folder, 'switch', github.branch);
  fs.rmSync(path.join(project.folder, 'node_modules', 'tracked.txt'));
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(project.folder, 'script.sh'), 0o644);
    fs.rmSync(path.join(project.folder, 'readme-link'));
  }
  const undo = await tool('undo', { project: project.id, session_id: id, confirm: true });
  assert.equal(undo.github.error, undefined);
  assert.equal(undo.github.branch, github.branch);
  assert.equal(undo.github.pushed, true);
  assert.equal(git(bare, 'log', '-1', '--format=%s', remoteHead(github.branch)), 'Undo run #' + id);
  assert.equal(fs.existsSync(path.join(project.folder, 'game.html')), false);
  assert.equal(fs.existsSync(path.join(project.folder, 'hello.txt')), true);
  assert.equal(fs.readFileSync(path.join(project.folder, 'node_modules', 'tracked.txt'), 'utf8'), 'tracked even in an excluded folder');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(project.folder, 'script.sh')).mode & 0o111, 0o111);
    assert.equal(fs.readlinkSync(path.join(project.folder, 'readme-link')), 'README.md');
  }
  fs.writeFileSync(path.join(project.folder, 'handmade.txt'), 'Manual edit');
  const saved = await publish(conversation_id);
  assert.equal(saved.pushed, true);
  assert.equal(saved.pull_request.number, github.pull_request.number);
  assert.equal(git(bare, 'show', saved.commit + ':handmade.txt'), 'Manual edit');
});

test('a PR API failure keeps the pushed commit and publish retries without a second commit', async () => {
  allowPR = false;
  let run;
  try {
    run = await send('[fake:chatty] Try a new PR.', { new_chat: true });
  } finally {
    allowPR = true;
  }
  assert.equal(run.session.status, 'done');
  assert.equal(run.session.github.pushed, true);
  assert.match(run.session.github.error, /Opening the pull request failed/);
  const retried = await publish();
  assert.equal(retried.pushed, false);
  assert.equal(retried.commit, run.session.github.commit);
  assert.equal(retried.pull_request.state, 'open');
});

test('failed and stopped sessions still publish changes while keeping their own outcomes', async () => {
  const endpoint = '/api/projects/' + project.id;
  const terminal = async (id) => waitFor(async () => {
    const row = await logs(id);
    return row.status === 'running' ? null : row;
  });
  const start = async (mode, file) => {
    const { runId } = await api('POST', endpoint + '/chat', { message: '[fake:wait=900] ' + mode });
    await waitFor(async () => (await logs(runId)).logs.some((line) => line.type === 'prompt'));
    fs.writeFileSync(path.join(project.folder, file), 'Partial work');
    return runId;
  };
  const failed = await terminal(await start('[fake:fail]', 'failed.txt'));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.github.pushed, true);
  assert.equal(git(bare, 'show', failed.github.commit + ':failed.txt'), 'Partial work');

  const id = await start('[fake:slow]', 'stopped.txt');
  await api('POST', endpoint + '/stop');
  const stopped = await terminal(id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.github.pushed, true);
  assert.equal(stopped.github.branch, failed.github.branch);
  assert.equal(git(bare, 'show', stopped.github.commit + ':stopped.txt'), 'Partial work');
});

test('settings, Git config, run logs, and backup contents never reveal the token', async () => {
  const config = fs.readFileSync(path.join(project.folder, '.git', 'config'), 'utf8');
  assert.doesNotMatch(config, /extraHeader|Authorization|x-access-token/i);
  assert.equal(config.includes(token), false);
  assert.ok(gitRequests > 5);
  assert.equal(output.includes(token), false);
  const replies = await api('GET', '/api/projects/' + project.id + '/conversations/' + first.session.conversation_id);
  assert.equal(JSON.stringify(replies).includes(token), false);
  const result = await request('GET', '/api/backup?files=1');
  assert.equal(result.status, 200);
  const zip = await yauzl.fromBufferPromise(Buffer.from(await result.arrayBuffer()));
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith('/')) continue;
      const stream = await zip.openReadStreamPromise(entry);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      assert.equal(Buffer.concat(chunks).includes(token), false, entry.fileName);
    }
  } finally {
    zip.close();
  }
  for (const file of fs.readdirSync(path.join(data, 'db-backups'))) {
    assert.equal(fs.readFileSync(path.join(data, 'db-backups', file)).includes(token), false);
  }
});

// feat/agent-stand-in: while Kimi is out of usage, ChatGPT continues the chat on its branch and pull request.
test('another agent continues a GitHub chat on the same branch and pull request, and Kimi takes it back', async () => {
  const own = await send('[fake:chatty] Start the work before the switch.', { new_chat: true });
  assert.equal(own.status, 'done');
  const before = own.session.github;
  assert.equal(before.error, undefined);
  assert.equal(before.pushed, true);
  assert.ok(before.pull_request?.number);
  const pullRequests = prs.length;
  await api('PUT', '/api/settings', { stand_in_order: ['codex'] });
  await api('GET', '/api/agents?agent=codex');
  const database = new DatabaseSync(path.join(data, 'app.db'));
  database.exec('PRAGMA busy_timeout = 5000');
  try {
    database.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'kimi'").run(Date.now() + 2 * 86_400_000);
  } finally {
    database.close();
  }
  let stand;
  try {
    stand = await send('Carry on with the same work.');
  } finally {
    await api('POST', '/api/agents/kimi/turn-on');
    await api('PUT', '/api/settings', { stand_in_order: ['codex', 'antigravity', 'kimi'] });
  }
  assert.equal(stand.status, 'done', JSON.stringify(stand));
  assert.equal(stand.agent, 'codex');
  assert.match(stand.note, /ChatGPT answered because Kimi, the project's own agent, is out of usage\. Kimi takes the work back by itself\.$/);
  assert.equal(stand.session.conversation_id, own.session.conversation_id, 'the same chat');
  const after = stand.session.github;
  assert.equal(after.error, undefined);
  assert.equal(after.branch, before.branch, 'the same branch');
  assert.equal(after.pull_request.number, before.pull_request.number, 'the same pull request');
  assert.equal(after.pushed, true);
  assert.equal(git(bare, 'rev-parse', after.commit + '^'), before.commit, "ChatGPT's commit follows Kimi's");
  assert.equal(prs.length, pullRequests, 'no second pull request');
  const run = await logs(stand.session.id);
  assert.equal(run.agent, 'codex');
  assert.equal(run.session_mode, 'fresh (agent changed)');
  assert.ok(run.logs.some((l) => l.type === 'prompt' && l.content.includes('Start the work before the switch.')), 'the hand-over names the earlier request');

  const back = await send('[fake:chatty] Kimi again.');
  assert.equal(back.status, 'done', JSON.stringify(back));
  assert.equal(back.agent, undefined, "Kimi, the project's own agent, answered");
  assert.equal(back.session.conversation_id, own.session.conversation_id);
  assert.equal(back.session.github.branch, before.branch);
  assert.equal(back.session.github.pull_request.number, before.pull_request.number);
  // Kimi starts a fresh session with the hand-over (whether the watcher or this session gave the work back to it).
  assert.equal((await logs(back.session.id)).session_mode, 'fresh (agent changed)');
  const summary = await api('GET', '/api/projects/' + project.id);
  assert.deepEqual([summary.agent, summary.home_agent], ['kimi', null]);
});
