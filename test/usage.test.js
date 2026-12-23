// Usage attribution and aggregation, both directly and through the real HTTP server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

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
// feat/activity-log: the activity report and the web app's activity sections.
const { activityReport, dayKey } = await import('../src/dailyStats.js');
const {
  usageTime, workHtml, daysHtml, slowestHtml, dayLabel, failuresText, historyDaysFor, activityProblemHtml,
  runTimingHtml, runLogLineHtml, runWaited, runTools, stepTimesOf, clockTime,
} = await import('../public/js/activity.js');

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
  removeFolder(tmp);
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

test('the start page and the sidebar each need one request', async () => {
  const get = async (url) => (await call(url)).json;
  const start = await get('/api/overview');
  assert.equal(start.days.length, 30);
  assert.ok(start.totals.sessions > 0);
  const projects = await get('/api/projects');
  const ids = projects.slice(0, 2).map((p) => p.id);
  const chats = await get(`/api/sidebar-conversations?projects=${ids.join(',')},999999,nonsense`);
  assert.deepEqual(Object.keys(chats).map(Number).sort((x, y) => x - y), [...ids].sort((x, y) => x - y));
  for (const id of ids) assert.deepEqual(chats[id], await get(`/api/projects/${id}/conversations`));
  assert.deepEqual(await get('/api/sidebar-conversations'), {});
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

// ---------- feat/activity-log: the Usage page's activity sections and a session page's timing ----------

const addLog = db.prepare('INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)');
const addStep = db.prepare(`INSERT INTO run_steps(run_id, project_id, kind, label, is_test, log_seq, started_at, ended_at, duration_ms, status)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

/** Gamma: one timed session (4 min of tools with a 1 min test, 3 min of model time with 1 min thinking) and one failed. */
function seedGamma() {
  const gamma = make('Gamma', 'kimi', 'kimi-current');
  const start = Date.now() - 600_000;
  const at = (offset) => new Date(start + offset).toISOString();
  const timed = addRun(gamma, at(0), { duration: 420_000, kind: 'computer', name: 'This computer', message: 'Build it' });
  db.prepare(`UPDATE runs SET agent_started_at = ?, agent_ended_at = ?, setup_ms = 2000, tool_ms = 240000, test_ms = 60000,
    thinking_ms = 60000, model_ms = 180000, queue_wait_ms = 4000, end_reason = 'success' WHERE id = ?`).run(at(2000), at(420_000), timed);
  const failed = addRun(gamma, at(1000), { status: 'failed', duration: 30_000, kind: 'computer', name: 'This computer' });
  db.prepare("UPDATE runs SET end_reason = 'error' WHERE id = ?").run(failed);
  addLog.run(timed, 1, at(2000), 'text', 'Starting <now>');
  addLog.run(timed, 2, at(10_000), 'tool', '$ npm test');
  addLog.run(timed, 3, at(80_000), 'tool', 'Edit src/app.js');
  addLog.run(timed, 4, at(90_000), 'tool', '$ npm run build');
  addLog.run(timed, 5, at(220_000), 'tool', 'Read README.md');
  addStep.run(timed, gamma.id, 'command', 'npm test', 1, 2, at(10_000), at(70_000), 60_000, 'ok');
  addStep.run(timed, gamma.id, 'edit', 'Edit src/app.js', 0, 3, at(80_000), at(81_500), 1500, 'ok');
  addStep.run(timed, gamma.id, 'command', 'npm run build', 0, 4, at(90_000), at(210_000), 120_000, 'failed');
  addStep.run(timed, gamma.id, 'read', 'Read README.md', 0, 5, at(220_000), at(400_000), 180_000, 'interrupted');
  return { gamma, timed, failed, start };
}

test('the Usage page shows how the work went, day by day and the slowest steps', () => {
  const { gamma, start } = seedGamma();
  const report = activityReport({ period: '7d', projectId: gamma.id, labels: 'owner', historyDays: 14 });
  assert.deepEqual([report.totals.sessions, report.totals.timed_sessions, report.days.length], [2, 1, 14]);

  const work = workHtml(report);
  assert.match(work, /<h2>How the work went<\/h2>/);
  assert.match(work, /<b>2<\/b><span>Sessions<\/span>/);
  assert.match(work, /<b>4 min<\/b><span>Average session<\/span>/);
  assert.ok(work.includes(`<b>${usageTime(report.totals.agent_hours * 3_600_000)}</b><span>Agents worked</span>`));
  assert.match(work, /Busy while the app was on/);
  // The bar: tools without tests 3 min, tests 1 min, thinking 1 min, other model time 2 min (7 min in all).
  for (const part of ['Tools <b>3 min</b> <span class="muted">43%', 'Tests <b>1 min</b> <span class="muted">14%',
    'Thinking <b>1 min</b> <span class="muted">14%', 'Other model time <b>2 min</b> <span class="muted">29%']) {
    assert.ok(work.includes(part), part);
  }
  assert.match(work, /aria-label="Where the agents&#39; time went: Tools 43%, Tests 14%, Thinking 14%, Other model time 29%"/);
  assert.match(work, /<p class="activity-failures">Did not finish: Error 1<\/p>/);
  assert.match(work, /Step times cover 1 of 2 sessions; older sessions have none\./);
  assert.match(work, /Tests ran 1 time: 1 min in all, 1 min each on average\./);

  const days = daysHtml(report);
  assert.match(days, /<h2>Day by day · the last 14 days<\/h2>/);
  const rows = days.match(/<tbody>[\s\S]*<\/tbody>/)[0];
  assert.equal(rows.match(/<tr/g).length, 14, 'every day has a row');
  assert.equal(rows.match(/<tr class="muted">/g).length, 13, 'days without sessions are greyed');
  assert.equal(days.match(/class="run-card"/g).length, 1, 'narrow screens show only the days with sessions');
  const runDay = dayLabel(dayKey(start), report.days.at(-1).day);
  assert.match(rows, new RegExp(`<tr><td>${runDay}</td><td>2</td>[\\s\\S]*?<td>1</td></tr>`), 'the failed session is a problem');
  assert.equal(dayLabel(report.days.at(-1).day, report.days.at(-1).day), 'Today');
  assert.ok(rows.indexOf('Today') < rows.indexOf(dayLabel(report.days[0].day)), 'newest first');

  const slowest = slowestHtml(report);
  assert.match(slowest, /<h2>Slowest steps<\/h2>/);
  const build = slowest.indexOf('npm run build');
  const npmTest = slowest.indexOf('npm test');
  assert.ok(build > 0 && build < npmTest && npmTest < slowest.indexOf('Edit src/app.js'), 'longest first');
  assert.doesNotMatch(slowest, /README/, 'a step a restart cut off is left out');
  assert.match(slowest, /Command · failed<\/div><\/td><td>Gamma<\/td><td>2m 0s<\/td>/);
  assert.match(slowest, /Command · test<\/div><\/td><td>Gamma<\/td><td>1m 0s<\/td>/);
});

test('the activity sections say so when there is nothing, and name queue waits and failures plainly', () => {
  assert.match(workHtml({ totals: { sessions: 0 } }), /No sessions in this period\./);
  assert.match(daysHtml({ days: [{ day: '2026-12-06', sessions: 0 }, { day: '2026-12-07', sessions: 0 }] }), /No sessions on these days\./);
  assert.match(slowestHtml({ slowest_steps: [] }), /No steps were timed in this period\./);
  assert.match(activityProblemHtml('<offline>'), /Step times could not be loaded: &lt;offline&gt;/);

  const work = workHtml({
    totals: { sessions: 3, timed_sessions: 0, agent_hours: 1.5, average_session_min: 30, busy_share: 0.25 },
    uptime_known_since: 'not recorded yet',
    queue_wait: { count: 2, average_s: 30, max_s: 120 },
    end_reasons: { success: 1, usage_limit: 2, stuck: 1, skipped: 4 },
  });
  assert.match(work, /<b>1 h 30 min<\/b><span>Agents worked<\/span>/);
  assert.match(work, /<b>25%<\/b><span>Busy while the app was on<\/span>/);
  assert.match(work, /<b>30 min<\/b><span>Average session<\/span>/);
  assert.match(work, /These sessions have no step times yet\./);
  assert.match(work, /2 messages waited in the queue: 30 s on average, 2 min at most\./);
  assert.match(work, /No step times were recorded in this period\./);
  assert.doesNotMatch(work, /known since/);
  assert.equal(failuresText({ success: 1, usage_limit: 2, stuck: 1, skipped: 4 }), 'Did not finish: Usage limit 2 · Seemed stuck 1');
  assert.equal(failuresText({ success: 3 }), 'No failures.');
  assert.equal(failuresText({ new_reason: 1 }), 'Did not finish: New reason 1');
  assert.match(workHtml({ totals: { sessions: 1, busy_share: null }, uptime_known_since: 'not recorded yet' }), /title="Not recorded yet"><b>—<\/b>/);
  assert.deepEqual([historyDaysFor('today'), historyDaysFor('7days'), historyDaysFor('30days')], [14, 14, 30]);
});

test('a session page has a timing header, clock times and step durations; the Runs tab has Waited and Tools', async () => {
  const gamma = db.prepare("SELECT id FROM projects WHERE name = 'Gamma'").get();
  const timed = db.prepare("SELECT id FROM runs WHERE project_id = ? AND user_message = 'Build it'").get(gamma.id).id;
  const response = await call(`/api/runs/${timed}`);
  assert.equal(response.status, 200);
  const run = response.json;
  assert.deepEqual(run.steps.map((s) => [s.log_seq, s.kind, s.is_test, s.duration_ms, s.status]), [
    [2, 'command', true, 60_000, 'ok'], [3, 'edit', false, 1500, 'ok'], [4, 'command', false, 120_000, 'failed'], [5, 'read', false, 180_000, 'interrupted'],
  ]);
  assert.equal(run.steps[0].label, 'npm test');

  const header = runTimingHtml(run);
  for (const fact of ['<dt>Total</dt><dd>7m 0s</dd>', '<dt>Waited in the queue</dt><dd>4s</dd>', '<dt>Setup</dt><dd>2s</dd>',
    '<dt>Tools</dt><dd>4m 0s</dd>', '<dt>Tests</dt><dd>1m 0s</dd>', '<dt>Thinking</dt><dd>1m 0s</dd>']) {
    assert.ok(header.includes(fact), fact);
  }
  const longest = header.match(/<ol>([\s\S]*)<\/ol>/)[1];
  assert.equal(longest.match(/<li>/g).length, 3);
  assert.ok(longest.indexOf('npm run build') < longest.indexOf('npm test') && longest.indexOf('npm test') < longest.indexOf('Edit src/app.js'));
  assert.doesNotMatch(longest, /README/, 'a step a restart cut off is not a longest step');
  assert.match(runTimingHtml({ status: 'running', steps: [] }), /<dt>Total<\/dt><dd>Still working<\/dd>/);
  assert.equal(runTimingHtml({ status: 'success', duration_ms: null, steps: [] }), '');

  const steps = stepTimesOf(run);
  const line = runLogLineHtml(run.logs[1], steps.get(2));
  assert.ok(line.includes(`<time datetime="${run.logs[1].ts}"`));
  assert.ok(line.includes(`>${clockTime(run.logs[1].ts)}</time> · tool · 1m 0s</div><pre>$ npm test</pre>`), line);
  assert.match(clockTime(run.logs[1].ts), /\d{1,2}.\d{2}.\d{2}/, 'clock times have seconds');
  assert.match(runLogLineHtml(run.logs[0], steps.get(1)), /· text<\/div><pre>Starting &lt;now&gt;<\/pre>/, 'a line without a step has no duration');

  assert.deepEqual([runWaited(run), runTools(run), runWaited({}), runTools(null)], ['4s', '4m 0s', '—', '—']);

  const chat = await call(`/api/projects/${gamma.id}/conversations/${timed}`);
  assert.equal(chat.status, 200, JSON.stringify(chat.json));
  const chatSteps = chat.json.runs.find((r) => r.id === timed).steps;
  assert.deepEqual(chatSteps.map((s) => s.log_seq), [2, 3, 4, 5]);
  assert.ok(chatSteps.every((s) => !Object.hasOwn(s, 'label') && s.duration_ms != null), 'the chat gets the times, not the labels');
});

test('the activity route gives the owner a day-by-day history and owner labels, and checks the days', async () => {
  const today = await call('/api/activity?period=today&days=14');
  assert.equal(today.status, 200, JSON.stringify(today.json));
  assert.equal(today.json.days.length, 14);
  assert.equal(today.json.days.at(-1).day, dayKey());
  assert.equal(today.json.totals.sessions, today.json.days.at(-1).sessions, 'the totals stay the period’s');
  assert.ok(today.json.days.find((d) => d.day === dayKey(Date.parse(earlier(10)))).sessions >= 1, 'older days come with the history');
  assert.equal((await call('/api/activity?period=30days&days=30')).json.days.length, 30);
  assert.equal((await call('/api/activity?period=7days')).json.days.length, 7, 'without days: the period’s days');
  const week = (await call('/api/activity?period=7d')).json;
  assert.ok(week.slowest_steps.some((s) => s.label === 'npm run build' && s.project === 'Gamma'), 'the owner sees step labels');
  for (const days of ['0', '91', '2.5', 'abc']) {
    const bad = await call(`/api/activity?period=today&days=${days}`);
    assert.equal(bad.status, 400, days);
  }
});
