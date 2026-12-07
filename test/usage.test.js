// Usage attribution and aggregation, both directly and through the real HTTP server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-usage-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.RUNNER_SERVER = '';

const { db } = await import('../src/db.js');
const { createProject } = await import('../src/projects.js');
const { updateConversation } = await import('../src/conversations.js');
const { usageReport, usageRange } = await import('../src/usage.js');
const { browserLabel, attributionText } = await import('../src/attribution.js');
const { listAccessTokens, revokeAccessToken } = await import('../src/auth.js');

function make(name, agent, model) {
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ name, agent, model, folder });
}

const alpha = make('Alpha', 'claude', 'claude-current');
const beta = make('Beta', 'kimi', 'kimi-current');
const extra = make('Extra', 'codex', 'gpt-current');
const AT = new Date();
const today = new Date(AT);
today.setHours(0, 0, 0, 0);
const earlier = (days, hours = 1) => new Date(today.getTime() - days * 86_400_000 - hours * 3_600_000).toISOString();

function addRun(project, startedAt, options = {}) {
  const status = options.status ?? 'success';
  const duration = options.duration ?? 60_000;
  const res = db.prepare(`
    INSERT INTO runs(project_id, trigger, started_at, ended_at, status, agent, model, cost_usd, duration_ms, conversation_id, user_message,
                     started_by_kind, started_by, started_by_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
  `).run(
    project.id, options.trigger ?? 'chat', startedAt, status === 'running' ? null : startedAt, status,
    options.agent ?? project.agent, options.model ?? project.model, options.cost ?? null,
    status === 'running' || status === 'skipped' ? null : duration, options.message ?? null,
    options.kind ?? null, options.name ?? null, options.id ?? null
  );
  const id = Number(res.lastInsertRowid);
  db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(options.conversation ?? id, id);
  if (options.title) updateConversation(project.id, options.conversation ?? id, { title: options.title });
  return id;
}

const oldToken = addRun(alpha, new Date(AT.getTime() - 5000).toISOString(), {
  duration: 60_000, cost: 1.25, model: 'claude-a', kind: 'mcp', name: "Berk's laptop", id: '7', message: 'First question', title: 'Alpha planning',
});
const newToken = addRun(alpha, new Date(AT.getTime() - 4000).toISOString(), {
  duration: 120_000, cost: 2.75, model: 'claude-a', kind: 'mcp', name: "Berk's renamed laptop", id: '7', conversation: oldToken,
});
const computer = addRun(alpha, new Date(AT.getTime() - 3000).toISOString(), {
  duration: 60_000, cost: 0.25, model: 'claude-b', kind: 'computer', name: 'This computer', message: 'A computer session',
});
addRun(beta, earlier(0), {
  duration: 180_000, model: 'kimi-k2', kind: 'web', name: 'Web page · Chrome on Windows', id: 'abc123ff', message: 'Beta chat',
});
addRun(alpha, earlier(10), {
  trigger: 'schedule', duration: 240_000, cost: 4, model: 'claude-old', kind: 'schedule', name: 'Schedule',
});
const legacy = addRun(beta, earlier(0, 2), { duration: 300_000, model: 'kimi-k2', message: 'Old chat' });
addRun(alpha, new Date(AT.getTime() - 1000).toISOString(), {
  status: 'skipped', model: 'claude-a', kind: 'mcp', name: "Berk's renamed laptop", id: '7',
});

db.prepare("INSERT INTO access_tokens(id, name, token_hash, created_at, last_used) VALUES (7, 'Berk renamed again', 'test-only-hash', ?, ?)").run(AT.toISOString(), AT.toISOString());

let child = null;
let port = null;

async function startServer() {
  for (let attempt = 0; ; attempt++) {
    const candidate = 42000 + Math.floor(Math.random() * 7000);
    child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${candidate}`], {
      env: { ...process.env, RUNNER_SERVER: '', RUNNER_LAUNCHER: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const up = await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        output += d;
        const match = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) resolve(Number(match[1]));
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

function call(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers: { Host: '127.0.0.1' } }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null }));
    });
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  port = await startServer();
});

after(() => {
  child?.kill();
  db.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* ignore */
  }
});

const person = (report, id) => report.by_person.find((row) => row.started_by_id === id);
const project = (report, id) => report.by_project.find((row) => row.project_id === id);

test('Today groups by stable sender id, and agent/model and project sums include only real sessions', () => {
  const report = usageReport('today', AT);
  const token = person(report, '7');
  assert.equal(token.sessions, 2, 'the skipped attempt is not a session');
  assert.equal(token.total_ms, 180_000);
  assert.equal(token.cost_usd, 4);
  assert.equal(token.started_by, "Berk's renamed laptop", 'a renamed token still forms one group, with the newest saved name');
  assert.equal(report.by_person.some((row) => row.started_by_kind === 'web'), false, 'the web row belongs to yesterday');
  assert.equal(report.by_person.some((row) => row.started_by_kind === 'schedule'), false);

  const agentA = report.by_agent.find((row) => row.agent === 'claude' && row.model === 'claude-a');
  assert.deepEqual([agentA.sessions, agentA.total_ms, agentA.cost_usd], [2, 180_000, 4]);
  const agentB = report.by_agent.find((row) => row.model === 'claude-b');
  assert.deepEqual([agentB.sessions, agentB.total_ms, agentB.cost_usd], [1, 60_000, 0.25]);
  assert.equal(report.by_agent.some((row) => row.agent === 'kimi'), false);

  assert.deepEqual([project(report, alpha.id).sessions, project(report, alpha.id).total_ms, project(report, alpha.id).cost_usd], [3, 240_000, 4.25]);
  assert.equal(project(report, alpha.id).last_used, new Date(AT.getTime() - 3000).toISOString());
  assert.equal(project(report, beta.id), undefined);
});

test('7 days and 30 days use the right start, sum null costs as unknown, and show old senders as Not recorded', () => {
  const week = usageReport('7days', AT);
  const weekStart = new Date(today);
  weekStart.setDate(weekStart.getDate() - 6);
  assert.equal(new Date(usageRange('7days', AT).start).toDateString(), weekStart.toDateString());
  assert.equal(person(week, '7').sessions, 2);
  assert.equal(person(week, 'abc123ff').total_ms, 180_000);
  assert.equal(person(week, 'abc123ff').started_by_label, 'Web page · Chrome on Windows · #abc123ff');
  const old = week.by_person.find((row) => row.started_by_kind === null);
  assert.deepEqual([old.sessions, old.total_ms, old.cost_usd, old.started_by_label], [1, 300_000, null, 'Not recorded']);
  assert.deepEqual([project(week, beta.id).sessions, project(week, beta.id).total_ms, project(week, beta.id).cost_usd], [2, 480_000, null]);
  assert.equal(week.latest.find((row) => row.id === legacy).started_by_label, 'Not recorded');
  assert.equal(week.latest.some((row) => row.status === 'skipped'), false);
  assert.equal(week.latest.find((row) => row.id === newToken).chat, 'Alpha planning');

  const month = usageReport('30days', AT);
  assert.equal(month.by_person.find((row) => row.started_by_kind === 'schedule').total_ms, 240_000);
  assert.deepEqual([project(month, alpha.id).sessions, project(month, alpha.id).total_ms, project(month, alpha.id).cost_usd], [4, 480_000, 8.25]);
  assert.equal(usageReport('today', AT).latest.length, 3);
  assert.throws(() => usageReport('week', AT), (err) => err.status === 400);
  // feat/activity-log: 90 days, for the activity report.
  const quarterStart = new Date(today);
  quarterStart.setDate(quarterStart.getDate() - 89);
  assert.equal(new Date(usageRange('90days', AT).start).toDateString(), quarterStart.toDateString());
  assert.equal(new Date(usageRange('90days', AT).start).getHours(), 0);
});

test('the Usage route returns the same grouped data for every period', async () => {
  for (const period of ['today', '7days', '30days']) {
    const response = await call(`/api/usage?period=${period}`);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.deepEqual(response.json, usageReport(period, new Date()));
  }
  assert.equal((await call('/api/usage?period=week')).status, 400);
});

test('access tokens show real session counts, and deleting one does not split its history', () => {
  const token = listAccessTokens().find((row) => row.id === 7);
  assert.equal(token.sessions, 2);
  assert.ok(token.last_used);
  assert.equal(revokeAccessToken(7), true);
  assert.equal(person(usageReport('today', AT), '7').sessions, 2);
});

test('Working now includes active and queued-only projects with their sender, model and since time', () => {
  const runningAt = new Date(Date.now() - 300_000).toISOString();
  const running = addRun(alpha, runningAt, {
    status: 'running', model: 'claude-live', kind: 'web', name: 'Web page · Safari on iOS', id: 'deadbeef', message: 'Live question',
  });
  const queuedAt = new Date(Date.now() - 120_000).toISOString();
  db.prepare(`INSERT INTO chat_queue(project_id, text, created_at, started_by_kind, started_by, started_by_id)
    VALUES (?, 'Waiting here', ?, 'mcp', 'Deniz tablet', '99')`).run(beta.id, queuedAt);
  const working = usageReport('today').working_now;
  assert.equal(working.length, 2);
  assert.deepEqual([working[0].run_id, working[0].project_id, working[0].model, working[0].started_by_label, working[0].since],
    [running, alpha.id, 'claude-live', 'Web page · Safari on iOS · #deadbeef', runningAt]);
  assert.deepEqual([working[1].run_id, working[1].project_id, working[1].status, working[1].queued, working[1].started_by_label, working[1].since],
    [null, beta.id, 'queued', 1, 'Deniz tablet', queuedAt]);

  const defaults = make('Queued with default model', 'claude', null);
  db.prepare("INSERT INTO chat_queue(project_id, text, created_at, started_by_kind, started_by) VALUES (?, 'Default model', ?, 'computer', 'This computer')")
    .run(defaults.id, new Date().toISOString());
  assert.equal(usageReport('today').working_now.find((row) => row.project_id === defaults.id).model, 'claude-sonnet-5-5');
});

test('Latest sessions is capped at the newest 50', () => {
  const at = new Date().toISOString();
  let newest = null;
  for (let i = 0; i < 55; i++) newest = addRun(extra, at, { kind: 'computer', name: 'This computer', duration: 1000, message: `Extra ${i}` });
  const latest = usageReport('today').latest;
  assert.equal(latest.length, 50);
  assert.equal(latest[0].id, newest);
  assert.equal(latest.some((row) => row.id === oldToken), false, 'older rows fall outside the newest 50');
});

test('Usage durations use plain hours, minutes and seconds', async () => {
  const previousWindow = globalThis.window;
  globalThis.window = {};
  try {
    const { usageDuration } = await import('../public/js/usage.js');
    assert.equal(usageDuration(80 * 60_000), '1 h 20 min');
    assert.equal(usageDuration(60 * 60_000), '1 h 0 min');
    assert.equal(usageDuration(5 * 60_000), '5 min');
    assert.equal(usageDuration(30_000), '30 s');
    assert.equal(usageDuration(null), '—');
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('browser labels stay short and legacy or web attribution has a useful display label', () => {
  assert.equal(browserLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'), 'Chrome on Windows');
  assert.equal(browserLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'), 'Safari on iOS');
  assert.equal(browserLabel('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox on Linux');
  assert.equal(attributionText({}), 'Not recorded');
  assert.equal(attributionText({ started_by_kind: 'web', started_by: 'Web page · Chrome on Windows', started_by_id: '1234abcd' }), 'Web page · Chrome on Windows · #1234abcd');
});
