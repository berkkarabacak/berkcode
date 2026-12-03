import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'agents.example.test';
const ORIGIN = `https://${PUBLIC}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-public-api-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.RUNNER_SERVER = '1';
process.env.RUNNER_PUBLIC_URL = ORIGIN;

const { db } = await import('../src/db.js');
const { createProject } = await import('../src/projects.js');
const { updateConversation } = await import('../src/conversations.js');

const folder = path.join(tmp, 'projects', 'API project');
fs.mkdirSync(folder, { recursive: true });
const project = createProject({ name: 'API project', agent: 'claude', folder });
const conversationId = 77;
const started = new Date(Date.now() - 120_000);
const addRun = db.prepare(`
  INSERT INTO runs(project_id, trigger, started_at, ended_at, status, agent, model, cost_usd, duration_ms, turns,
                   conversation_id, user_message, started_by_kind, started_by, started_by_id, changed_files, github, session_id, summary)
  VALUES (?, 'chat', ?, ?, 'success', 'claude', 'claude-test', ?, 1000, ?, ?, ?, 'mcp', 'API test token', '1', ?, ?, ?, ?)
`);
let latestRunId;
for (let i = 0; i < 105; i++) {
  const at = new Date(started.getTime() + i * 1000).toISOString();
  const latest = i === 104;
  const res = addRun.run(
    project.id, at, at, 0.1, i % 8, conversationId, `Private message ${i}`,
    latest ? JSON.stringify({ added: ['new.txt'], changed: ['existing.txt'], removed: [] }) : null,
    latest ? JSON.stringify({ pr: 12, url: 'https://github.com/example/repo/pull/12' }) : null,
    `private-model-session-${i}`, `Private summary ${i}`
  );
  latestRunId = Number(res.lastInsertRowid);
}
updateConversation(project.id, conversationId, { title: 'API history' });
db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, 1, ?, ?, ?)')
  .run(latestRunId, new Date().toISOString(), 'assistant', 'Private log text');

let server;
let child;
let cookie;
let accessToken;
const responses = [];

function launch(port) {
  const geminiHome = path.join(tmp, 'data', 'gemini');
  fs.mkdirSync(path.join(geminiHome, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(geminiHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ refresh_token: 'fixture-only' }));
  child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], {
    env: {
      ...process.env,
      RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]),
      FAKE_KIMI_STATE: tmp,
      RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
      FAKE_CODEX_STATE: tmp,
      RUNNER_GEMINI_HOME: geminiHome,
      RUNNER_GEMINI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-gemini.mjs')]),
      FAKE_GEMINI_STATE: tmp,
      RUNNER_HOST: '127.0.0.1',
      RUNNER_LAUNCHER: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 30_000);
    timer.unref();
    child.stdout.on('data', (data) => {
      output += data;
      const match = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ port: Number(match[1]), output: () => output });
      }
    });
    child.stderr.on('data', (data) => (output += data));
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function startServer() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = 43000 + Math.floor(Math.random() * 6000);
    const running = await launch(candidate);
    if (running) return { ...running, child, dir: tmp };
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
  }
  throw new Error('The public API test server did not start');
}

function call(method, urlPath, { headers = {}, body, cookie: session, ip } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port: server.port, method, path: urlPath,
      headers: {
        Host: PUBLIC,
        'X-Forwarded-Proto': 'https',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length, Origin: ORIGIN } : {}),
        ...(session ? { Cookie: session } : {}),
        ...(ip ? { 'X-Forwarded-For': ip } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* HEAD and non-JSON responses */ }
        const result = { status: res.statusCode, headers: res.headers, text, json };
        if (urlPath.startsWith('/api/v1')) responses.push(result);
        resolve(result);
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const auth = () => ({ Authorization: `Bearer ${accessToken}` });
const v1 = (urlPath, options = {}) => call('GET', urlPath, { ...options, headers: { ...auth(), ...options.headers } });
const passwordFile = () => path.join(tmp, 'data', 'initial-password.txt');

before(async () => {
  server = await startServer();
});

after(async () => {
  const process = server?.child;
  if (process?.exitCode === null && process?.signalCode === null) {
    const exited = new Promise((resolve) => process.once('exit', resolve));
    process.kill();
    await exited;
  }
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const routePaths = () => [
  '/api/v1/overview',
  '/api/v1/projects',
  `/api/v1/projects/${project.id}`,
  `/api/v1/projects/${project.id}/runs?limit=20`,
  `/api/v1/runs/${latestRunId}`,
  '/api/v1/usage?period=today',
];

test('every v1 route without a token or browser session says how to make one', async () => {
  for (const urlPath of routePaths()) {
    const r = await call('GET', urlPath);
    assert.equal(r.status, 401, urlPath);
    assert.deepEqual(Object.keys(r.json), ['error']);
    assert.match(r.json.error, /Settings → Claude Code/);
    assert.match(r.json.error, /Authorization: Bearer <token>/);
  }
});

test('a signed-in browser works, and its access token opens every v1 route', async () => {
  const password = fs.readFileSync(passwordFile(), 'utf8').trim();
  const login = await call('POST', '/api/login', { body: { password } });
  assert.equal(login.status, 200);
  cookie = String(login.headers['set-cookie'][0]).split(';')[0];
  assert.equal((await call('GET', '/api/v1/overview', { cookie })).status, 200);

  const made = await call('POST', '/api/access-tokens', { cookie, body: { name: 'REST scripts' } });
  assert.equal(made.status, 200);
  accessToken = made.json.token;
  assert.match(accessToken, /^arc_/);
  for (const urlPath of [...routePaths(), '/api/v1/usage?period=7d', '/api/v1/usage?period=30d']) {
    const r = await v1(urlPath);
    assert.equal(r.status, 200, `${urlPath}: ${r.text}`);
    assert.match(r.headers['content-type'], /^application\/json/);
  }
});

test('projects, sessions, limits and Usage match their existing read models', async () => {
  const projects = (await v1('/api/v1/projects')).json;
  const listed = projects.find((row) => row.id === project.id);
  assert.equal(listed.name, project.name);
  assert.equal(listed.agent, 'claude');
  assert.equal(listed.last_session.status, 'done');

  const details = (await v1(`/api/v1/projects/${project.id}`)).json;
  assert.equal(details.id, project.id);
  assert.ok(details.limits_per_session);
  assert.ok(Array.isArray(details.conversations));

  const defaultRuns = (await v1(`/api/v1/projects/${project.id}/runs`)).json;
  assert.equal(defaultRuns.length, 20);
  assert.equal(defaultRuns[0].id, latestRunId);
  const one = (await v1(`/api/v1/projects/${project.id}/runs?limit=1`)).json;
  assert.equal(one.length, 1);
  const capped = (await v1(`/api/v1/projects/${project.id}/runs?limit=1000`)).json;
  assert.equal(capped.length, 100);
  assert.ok(capped.every((row, index) => index === 0 || capped[index - 1].id > row.id));

  const run = (await v1(`/api/v1/runs/${latestRunId}`)).json;
  assert.deepEqual(Object.keys(run).sort(), [
    'conversation_id', 'cost_usd', 'ended_at', 'files_changed', 'github', 'id', 'project_id', 'started_at', 'status', 'steps',
  ].sort());
  assert.equal(run.status, 'success');
  assert.equal(run.cost_usd, 0.1);
  assert.equal(run.steps, 0);
  assert.deepEqual(run.files_changed, { added: ['new.txt'], changed: ['existing.txt'] });
  assert.deepEqual(run.github, { pr: 12, url: 'https://github.com/example/repo/pull/12' });

  for (const period of ['today', '7d', '30d']) {
    const usage = (await v1(`/api/v1/usage?period=${period}`)).json;
    assert.equal(usage.period, period);
    for (const key of ['period_start', 'working_now', 'by_person', 'by_agent', 'by_project', 'latest']) assert.ok(key in usage);
  }
});

test('bad parameters and missing records return JSON 400 or 404 errors', async () => {
  for (const limit of ['0', '-1', 'abc', '1.5']) {
    const r = await v1(`/api/v1/projects/${project.id}/runs?limit=${limit}`);
    assert.equal(r.status, 400, limit);
    assert.deepEqual(Object.keys(r.json), ['error']);
  }
  assert.equal((await v1('/api/v1/usage?period=week')).status, 400);
  assert.equal((await v1('/api/v1/projects/999999')).status, 404);
  assert.equal((await v1('/api/v1/projects/999999/runs')).status, 404);
  assert.equal((await v1('/api/v1/runs/999999')).status, 404);
  assert.equal((await v1('/api/v1/not-a-route')).status, 404);
});

test('overview shows a working project, its starter and queue count without queue text', async () => {
  const runningAt = new Date().toISOString();
  const running = db.prepare(`
    INSERT INTO runs(project_id, trigger, started_at, status, agent, model, conversation_id, started_by_kind, started_by, started_by_id)
    VALUES (?, 'chat', ?, 'running', 'claude', 'claude-live', ?, 'mcp', 'REST scripts', '1')
  `).run(project.id, runningAt, conversationId);
  const runId = Number(running.lastInsertRowid);
  db.prepare(`INSERT INTO chat_queue(project_id, text, created_at, started_by_kind, started_by, started_by_id)
    VALUES (?, 'Private queued message', ?, 'mcp', 'REST scripts', '1')`).run(project.id, runningAt);

  const overview = (await v1('/api/v1/overview')).json;
  assert.equal(overview.mode, 'web');
  assert.ok(overview.version);
  assert.deepEqual(Object.keys(overview.agents).sort(), ['antigravity', 'claude', 'codex', 'gemini', 'kimi', 'openrouter']);
  assert.equal(overview.agents.kimi.ready, true);
  assert.ok(overview.agents.claude.spent_this_month_usd > 0);
  assert.equal(overview.agents.claude.monthly_cap_usd, 100);
  assert.equal(overview.agents.openrouter.monthly_cap_usd, 20);
  const working = overview.working_now.find((row) => row.id === project.id);
  assert.equal(working.name, project.name);
  assert.equal(working.agent, 'claude');
  assert.equal(working.started_at, runningAt);
  assert.match(working.started_by, /REST scripts/);
  assert.equal(working.queued_messages, 1);
  assert.equal(overview.queued_messages[project.id], 1);

  const details = (await v1(`/api/v1/projects/${project.id}`)).json;
  assert.equal(details.queue.length, 1);
  assert.ok(!('text' in details.queue[0]));
  assert.ok(!JSON.stringify(details).includes('Private queued message'));
  db.prepare("UPDATE runs SET status = 'stopped', ended_at = ? WHERE id = ?").run(new Date().toISOString(), runId);
});

test('only GET is allowed on v1, including HEAD and writes', async () => {
  const anonymous = await call('POST', '/api/v1/projects', { body: {} });
  assert.equal(anonymous.status, 405, 'the method rule also applies before authentication');
  assert.deepEqual(Object.keys(anonymous.json), ['error']);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
    const r = await call(method, '/api/v1/projects', { headers: auth(), body: method === 'POST' ? {} : undefined });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.allow, 'GET');
    if (method !== 'HEAD') assert.deepEqual(Object.keys(r.json), ['error']);
  }
});

test('the token still cannot open browser settings, projects or token management', async () => {
  for (const urlPath of ['/api/settings', '/api/projects', '/api/access-tokens']) {
    const r = await call('GET', urlPath, { headers: auth() });
    assert.equal(r.status, 401, urlPath);
  }
});

test('wrong v1 tokens share the MCP failure counter and produce 429', async () => {
  const ip = '198.51.100.70';
  for (let i = 0; i < 30; i++) {
    const r = await call('GET', '/api/v1/overview', { headers: { Authorization: `Bearer arc_wrong_${i}` }, ip });
    assert.equal(r.status, 401, `attempt ${i + 1}`);
  }
  const held = await call('GET', '/api/v1/overview', { headers: { Authorization: 'Bearer arc_one_more' }, ip });
  assert.equal(held.status, 429);
  assert.ok(Number(held.headers['retry-after']) > 0);
  assert.deepEqual(Object.keys(held.json), ['error']);
  assert.match(held.json.error, /Too many wrong access tokens/);

  const mcp = await call('POST', '/api/mcp', {
    headers: { Authorization: 'Bearer arc_one_more', Accept: 'application/json, text/event-stream' }, ip,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: {} } },
  });
  assert.equal(mcp.status, 429, 'the same failures also hold back MCP');
  assert.equal((await v1('/api/v1/projects')).status, 200, 'another address can still use its valid token');
});

test('no v1 response contains credentials, masked fields, model session ids or conversation content', async () => {
  const forbiddenKey = /api_key|token|password|secret|masked|hash/i;
  const forbiddenContentKey = new Set(['logs', 'summary', 'user_message', 'session_id', 'restore_ref', 'memory_written']);
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      assert.doesNotMatch(key, forbiddenKey, `unsafe field ${key}`);
      assert.equal(forbiddenContentKey.has(key), false, `conversation or private run field ${key}`);
      visit(child);
    }
  };
  for (const response of responses) {
    visit(response.json);
    assert.equal(response.text.includes(accessToken), false, 'the access token is never reflected');
  }
});
