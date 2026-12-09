// feat/activity-log: the daily history (src/dailyStats.js) and the activity report built on it. Days are local dates in
// the app's time zone, so this file runs in Istanbul time (UTC+3, no summer time), like the web version's server.
process.env.TZ = 'Europe/Istanbul';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-daily-stats-'));
Object.assign(process.env, { RUNNER_SERVER: '', RUNNER_DATA_DIR: path.join(tmp, 'data'), RUNNER_PROJECTS_DIR: path.join(tmp, 'projects') });

const { db } = await import('../src/db.js');
const { createProject, deleteProject } = await import('../src/projects.js');
const ds = await import('../src/dailyStats.js');

after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Istanbul wall-clock times: '12-04 09:00' is 4 December 2026, 09:00 in Istanbul (06:00 UTC).
const t = (text) => Date.parse(`2026-${text.replace(' ', 'T')}:00+03:00`);
const iso = (text) => new Date(t(text)).toISOString();
const MIN = 60_000;
const NOW = t('12-05 12:00');
// On 4 December the app was up 24 hours minus 95 minutes (see the history below).
const UP_4_DEC = 24 * 60 * MIN - 95 * MIN;

function project(name, agent) {
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  const p = createProject({ name, folder, agent });
  db.prepare('UPDATE projects SET created_at = ? WHERE id = ?').run(iso('11-20 08:00'), p.id);
  return p.id;
}

const insertRun = db.prepare(`INSERT INTO runs (project_id, trigger, started_at, ended_at, status, agent, account_label, duration_ms,
  agent_started_at, agent_ended_at, setup_ms, tool_ms, test_ms, thinking_ms, model_ms, tool_calls, tool_errors,
  input_tokens, output_tokens, reasoning_tokens, cost_usd, changed_files, end_reason, error, restart_from, turns)
  VALUES (@project, 'chat', @started_at, @ended_at, @status, @agent, @account, @duration_ms, @agent_started_at, @agent_ended_at,
  @setup_ms, @tool_ms, @test_ms, @thinking_ms, @model_ms, @tool_calls, @tool_errors, @input_tokens, @output_tokens,
  @reasoning_tokens, @cost_usd, @changed_files, @end_reason, @error, @restart_from, @turns)`);
function addRun(projectId, agent, from, minutes, fields = {}) {
  const row = {
    project: projectId, agent, started_at: iso(from), status: 'success', account: null,
    ended_at: minutes == null ? null : new Date(t(from) + minutes * MIN).toISOString(), duration_ms: minutes == null ? null : minutes * MIN,
    agent_started_at: null, agent_ended_at: null, setup_ms: null, tool_ms: null, test_ms: null, thinking_ms: null, model_ms: null,
    tool_calls: null, tool_errors: null, input_tokens: null, output_tokens: null, reasoning_tokens: null, cost_usd: null,
    changed_files: null, end_reason: null, error: null, restart_from: null, turns: null, ...fields,
  };
  return Number(insertRun.run(row).lastInsertRowid);
}
const insertStep = db.prepare(`INSERT INTO run_steps (run_id, project_id, kind, label, is_test, started_at, ended_at, duration_ms, status)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const addStep = (runId, projectId, { kind = 'command', label, isTest = 0, from, ms, status = 'ok' }) =>
  insertStep.run(runId, projectId, kind, label, isTest, iso(from), new Date(t(from) + ms).toISOString(), ms, status);
const event = (kind, at, detail = null) =>
  db.prepare('INSERT INTO app_events (at, kind, detail) VALUES (?, ?, ?)').run(iso(at), kind, detail && JSON.stringify(detail));
const rowsOf = (day) => db.prepare('SELECT * FROM daily_stats WHERE day = ? ORDER BY project_id, agent, account_label').all(day);
const find = (rows, projectId, agent = '', account = '') => rows.find((r) => r.project_id === projectId && r.agent === agent && r.account_label === account);

// ---------- The history to work from ----------

// The app records its up and down times from 1 December. On 4 December it stopped 13:00-14:00 (its last beat was
// 12:55, so a gap is recorded too: counted once, 12:55-14:00) and the computer slept 20:00-20:30.
event('app_start', '12-01 08:00');
event('app_stop', '12-04 13:00');
event('app_gap', '12-04 14:00', { from: iso('12-04 12:55') });
event('app_start', '12-04 14:00', { last_beat: iso('12-04 12:55') });
event('app_gap', '12-04 20:30', { from: iso('12-04 20:00') });

const alpha = project('Alpha', 'kimi');
const beta = project('Beta', 'codex');
const gamma = project('Gamma', 'claude');
const delta = project('Delta', 'kimi');
const echo = project('Echo', 'codex');

// Alpha (Kimi) on 4 December: a timed session with steps and a queue wait, a failed one on its second account, and
// one from 23:30 that runs past midnight.
const r1 = addRun(alpha, 'kimi', '12-04 09:00', 30, {
  account: 'Main', agent_started_at: iso('12-04 09:00'), agent_ended_at: iso('12-04 09:30'), setup_ms: 10_000, tool_ms: 10 * MIN,
  test_ms: 5 * MIN, thinking_ms: 2 * MIN, model_ms: 19 * MIN, tool_calls: 12, turns: 12, tool_errors: 1, input_tokens: 1000, output_tokens: 200,
  reasoning_tokens: 50, changed_files: JSON.stringify({ added: ['a.js'], changed: ['b.js', 'c.js'], removed: [] }), end_reason: 'success',
});
addStep(r1, alpha, { label: '$ npm test', isTest: 1, from: '12-04 09:02', ms: 5 * MIN });
addStep(r1, alpha, { label: '$ curl -H "Authorization: Bearer abc123def456ghi789" "https://api.example.com/v1/items?key=hunter2"', from: '12-04 09:08', ms: 6 * MIN + 40_000 });
addStep(r1, alpha, { label: '$ npm test -- --watch', isTest: 1, from: '12-04 09:20', ms: 40 * MIN, status: 'interrupted' });
addStep(r1, alpha, { kind: 'read', label: 'Reading src/a.js', from: '12-04 09:01', ms: 1500 });
db.prepare("INSERT INTO chat_queue_deliveries (queue_id, run_id, seq) VALUES (9001, ?, 1)").run(r1);
// The trigger stamps a delivery from its queue row; this one is written by hand: queued 08:50, held 5 minutes, delivered 09:00.
db.prepare('UPDATE chat_queue_deliveries SET queued_at = ?, delivered_at = ?, held_ms = ? WHERE queue_id = 9001')
  .run(iso('12-04 08:50'), iso('12-04 09:00'), 5 * MIN);
addRun(alpha, 'kimi', '12-04 15:00', 10, { account: 'Second', status: 'failed', end_reason: 'error', error: 'The agent stopped unexpectedly.' });
addRun(alpha, 'kimi', '12-04 23:30', 60, { account: 'Main', end_reason: 'success' });

// Beta (ChatGPT): a step limit at 09:15 (it overlaps Alpha's first session), then a session cut off by a crash at
// 16:20 (the app restarted at 18:00) and resumed by its restart.
addRun(beta, 'codex', '12-04 09:15', 60, { status: 'limit_reached', end_reason: 'step_limit', error: 'Step limit reached (50 steps).' });
const cut = addRun(beta, 'codex', '12-04 16:00', null, {
  status: 'interrupted', ended_at: iso('12-04 18:00'), agent_started_at: iso('12-04 16:00'), agent_ended_at: iso('12-04 16:20'), end_reason: 'interrupted',
});
addRun(beta, 'codex', '12-04 18:00', 10, { restart_from: cut, end_reason: 'success' });

// Gamma (Claude) worked on 2 December and is working now; Delta last worked on 25 November (not active on 4 December).
addRun(gamma, 'claude', '12-02 10:00', 5, { cost_usd: 0.25, end_reason: 'success' });
addRun(gamma, 'claude', '12-05 11:00', null, { status: 'running' });
addRun(delta, 'kimi', '11-25 10:00', 5);
// Echo (ChatGPT) is deleted later.
addRun(echo, 'codex', '12-04 11:00', 20, { cost_usd: 0.5, end_reason: 'success' });

// Older sessions from before the activity log: no timing, no end_reason.
addRun(alpha, 'kimi', '11-28 10:00', 10, { turns: 4 });
addRun(alpha, 'kimi', '11-28 12:00', 30, { status: 'limit_reached', error: 'Time limit reached (30 minutes).', turns: 9 });

// ---------- Days ----------

test('days are local dates in the app\'s time zone, from midnight to the next midnight', () => {
  assert.equal(ds.dayKey(Date.parse('2026-12-04T21:30:00Z')), '2026-12-05', '00:30 in Istanbul is already the next day');
  assert.equal(ds.dayKey(Date.parse('2026-12-04T20:59:59Z')), '2026-12-04');
  const { start, end } = ds.dayBounds('2026-12-04');
  assert.equal(new Date(start).toISOString(), '2026-12-03T21:00:00.000Z');
  assert.equal(end - start, 24 * 3_600_000);
  assert.throws(() => ds.dayBounds('2026-12-4'), /Not a day/);
  // Summer time: a day can be 23 or 25 hours long.
  process.env.TZ = 'Europe/Amsterdam';
  try {
    const spring = ds.dayBounds('2026-03-29');
    const autumn = ds.dayBounds('2026-10-25');
    assert.equal((spring.end - spring.start) / 3_600_000, 23);
    assert.equal((autumn.end - autumn.start) / 3_600_000, 25);
    assert.equal(ds.dayKey(Date.parse('2026-03-29T22:30:00Z')), '2026-03-30');
  } finally {
    process.env.TZ = 'Europe/Istanbul';
  }
  assert.equal(ds.dayKey(Date.parse('2026-12-04T21:30:00Z')), '2026-12-05');
});

test('end reasons of older sessions come from their status and error', () => {
  const cases = [
    [{ status: 'success' }, 'success'],
    [{ status: 'failed', error: 'No Kimi account is signed in. Open Settings.' }, 'auth'],
    [{ status: 'failed', error: 'Unexpected error: boom' }, 'error'],
    [{ status: 'limit_reached', error: 'Step limit reached (50 steps).' }, 'step_limit'],
    [{ status: 'limit_reached', error: 'Time limit reached (30 minutes).' }, 'time_limit'],
    [{ status: 'limit_reached', error: 'It ran the same command 5 times, so it seemed stuck in a loop and the session was stopped.' }, 'loop'],
    [{ status: 'limit_reached', error: 'The agent showed no sign of work for 10 minutes, so it seemed stuck and the session was stopped.' }, 'stuck'],
    [{ status: 'limit_reached', error: 'ChatGPT account Main reached its usage limit. It resets at 15:05.' }, 'usage_limit'],
    [{ status: 'limit_reached', error: 'Budget limit for one run reached ($2).' }, 'budget'],
    [{ status: 'limit_reached', error: 'Your credit balance is too low. Claude takes no new work until today 17:30, or until you add credit and turn it back on.' }, 'credit'],
    [{ status: 'limit_reached', error: 'The agent was stopping when the app restarted.' }, 'interrupted'],
    // Integration: ended by a restart while the agent was out (stand-ins), or a keep going session the restart ended.
    [{ status: 'limit_reached', error: 'Waiting for Claude: monthly cap reached until 1 Jan, 00:00.' }, 'interrupted'],
    [{ status: 'limit_reached', error: 'The app restarted during this automatic session, so it was not resumed. Keep going starts a fresh session when it may.' }, 'interrupted'],
    [{ status: 'running' }, null],
    [{ status: 'failed', end_reason: 'usage_limit' }, 'usage_limit'],
  ];
  for (const [run, reason] of cases) assert.equal(ds.endReasonOf(run), reason, JSON.stringify(run));
  // Such a session is busy until its last sign of life, not until the restart that ended it.
  const cut = { status: 'limit_reached', error: 'Waiting for ChatGPT: out of usage until tomorrow 09:00.', started_at: '2026-12-07T10:00:00.000Z',
    agent_ended_at: '2026-12-07T10:20:00.000Z', ended_at: '2026-12-07T13:00:00.000Z', duration_ms: null };
  assert.deepEqual(ds.runSpan(cut, Date.parse('2026-12-07T14:00:00Z')), [Date.parse(cut.started_at), Date.parse(cut.agent_ended_at)]);
});

test('step labels that leave the app lose credentials, secrets and long opaque strings', () => {
  const label = ds.scrubLabel('$ curl -u x:y -H "Authorization: Bearer abc.def" "https://user:pw@api.example.com/v1/items?key=hunter2" --password=swordfish');
  assert.doesNotMatch(label, /abc\.def|hunter2|swordfish|user:pw|v1\/items/);
  assert.match(label, /^\$ curl /);
  assert.match(label, /https:\/\/api\.example\.com\/…/);
  assert.equal(ds.scrubLabel('$ export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789'), '$ export GITHUB_TOKEN=[redacted]');
  assert.equal(ds.scrubLabel('$ echo QWxhZGRpbjpvcGVuIHNlc2FtZQ9876543210abcdefXYZ'), '$ echo [redacted]');
  assert.equal(ds.scrubLabel('$ node --test test/daily-stats.test.js'), '$ node --test test/daily-stats.test.js', 'ordinary commands stay');
  assert.equal(ds.scrubLabel('Reading web/tests/browser-laptop-shop.cjs'), 'Reading web/tests/browser-laptop-shop.cjs');
  const long = ds.scrubLabel(`$ echo ${'word '.repeat(40)}`);
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('…'));
  assert.equal(ds.scrubLabel(null), null);
});

test('step labels lose the passwords of any address and of password options, whatever the command', () => {
  const cases = [
    // Addresses of every kind: the user name and password go, the rest stays.
    ['$ psql postgres://admin:hunter2@db.example.com:5432/app -c "select 1"', '$ psql postgres://db.example.com:5432/app -c "select 1"'],
    ['$ mongosh "mongodb+srv://bob:S3cr3tPass@cluster0.example.net/test"', '$ mongosh "mongodb+srv://cluster0.example.net/test"'],
    ['$ redis-cli -u redis://:mypassword123@localhost:6379', '$ redis-cli -u redis://localhost:6379'],
    ['$ heroku config:set DATABASE_URL=postgres://u:p4ss@h/db', '$ heroku config:set DATABASE_URL=postgres://h/db'],
    ['$ psql "postgresql://admin:p@ss@db/app"', '$ psql "postgresql://db/app"'],
    // Password options.
    ['$ mysql -u root --password hunter2 -e "show tables"', '$ mysql -u root --password [redacted] -e "show tables"'],
    ['$ mysql -u root -phunter2', '$ mysql -u root -p[redacted]'],
    ["$ mysqldump -uroot -p'my pw' db > x.sql; mysql -p mydb", '$ mysqldump -uroot -p[redacted] db > x.sql; mysql -p mydb'],
    ['$ sshpass -p hunter2 ssh deploy@host', '$ sshpass -p [redacted] ssh deploy@host'],
    ['$ docker login -u me -p dckr_pat_abcdef ghcr.io', '$ docker login -u me -p [redacted] ghcr.io'],
    ['$ curl -u admin:hunter2 https://api.example.com/x', '$ curl -u admin:[redacted] https://api.example.com/…'],
    ['$ curl --user="admin:s3cret" https://x.test', '$ curl --user="admin:[redacted]" https://x.test'],
    ['$ keytool -storepass changeit123 -keypass other456', '$ keytool -storepass [redacted] -keypass [redacted]'],
    ['$ tool --client-secret abc --api-key=xyz', '$ tool --client-secret [redacted] --api-key=[redacted]'],
    ['$ aws configure set aws_secret_access_key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', '$ aws configure set aws_secret_access_key [redacted]'],
    // -p is a password in those commands only.
    ['$ mkdir -p src/components/booking && ssh -p 2222 deploy@host', '$ mkdir -p src/components/booking && ssh -p 2222 deploy@host'],
    ['$ psql -h db -p 5432 -U admin app', '$ psql -h db -p 5432 -U admin app'],
    ['$ gh auth login --with-token < token.txt', '$ gh auth login --with-token < token.txt'],
  ];
  for (const [label, scrubbed] of cases) assert.equal(ds.scrubLabel(label), scrubbed, label);
});

test('step labels keep file paths, commit ids and names made of words, even long ones with digits', () => {
  for (const label of [
    'Read /opt/agent-runner/projects/Buyra2/src/components/HeaderV5.tsx',
    'Edit /srv/data/projects/BuyraWeb2/public/js/shopPage.js',
    'Read C:/Users/OdinLocal/Desktop/BerkCode-wt-activity/src/dailyStats.js',
    'Read src/components/booking/BookingFlowStep2Component/index.tsx',
    '$ ls /home/user/projects/Buyra2/node_modules/.cache/abcdEFGH1234ijklMNOP5678qrst',
    '$ git checkout 5bce57a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7',
    '$ git log 5bce57a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7..HEAD',
    '$ node --test test/test_user_registration_flow_step2.test.js',
    '$ npm run test:browser-laptop-shop-booking-flow-v2',
  ]) assert.equal(ds.scrubLabel(label), label);
  // Keys and tokens still go, with or without a /.
  assert.equal(ds.scrubLabel('$ echo wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'), '$ echo [redacted]');
  assert.equal(ds.scrubLabel('$ echo 123e4567-e89b-12d3-a456-426614174000'), '$ echo [redacted]');
  assert.equal(ds.scrubLabel('$ deploy --key 3f9a1c7e5b2d4f6a8c0e1b3d5f7a9c2e4b6d8f0a1c3e'), '$ deploy --key [redacted]');
  assert.equal(ds.scrubLabel('$ STRIPE=sk_' + 'live_51Habcdefghijklmnopqrstu node pay.js'), '$ [redacted] node pay.js');
});

// ---------- The rows of a day ----------

test('a day has detail rows, project rows and the app row, with up, down and idle time', () => {
  assert.equal(ds.snapshotDay('2026-12-04', NOW) > 0, true);
  const rows = rowsOf('2026-12-04');

  const main = find(rows, alpha, 'kimi', 'Main');
  assert.equal(main.project_name, 'Alpha');
  assert.equal(main.sessions, 2, 'the session from 23:30 counts on the day it started');
  assert.equal(main.success, 2);
  assert.equal(main.busy_ms, 60 * MIN, '30 minutes, plus 30 minutes before midnight');
  assert.deepEqual([main.setup_ms, main.tool_ms, main.test_ms, main.thinking_ms, main.model_ms], [10_000, 10 * MIN, 5 * MIN, 2 * MIN, 19 * MIN]);
  assert.deepEqual([main.steps, main.tool_errors, main.input_tokens, main.output_tokens, main.reasoning_tokens], [12, 1, 1000, 200, 50]);
  assert.equal(main.test_runs, 1, 'an interrupted test run is not counted');
  assert.equal(main.timed_sessions, 1);
  assert.deepEqual([main.queue_waits, main.queue_wait_ms, main.queue_wait_max_ms], [1, 5 * MIN, 5 * MIN], 'the 5 minutes it was held do not count');
  assert.equal(main.files_changed, 3);
  assert.deepEqual(JSON.parse(main.end_reasons), { success: 2 });
  assert.equal(main.idle_ms, null);

  const second = find(rows, alpha, 'kimi', 'Second');
  assert.deepEqual([second.sessions, second.failed, second.busy_ms], [1, 1, 10 * MIN]);
  assert.equal(second.tool_ms, null, 'no timing for a session without it');
  assert.deepEqual(JSON.parse(second.end_reasons), { error: 1 });

  const codex = find(rows, beta, 'codex');
  assert.equal(codex.sessions, 2, 'a session resumed after a restart counts once');
  assert.deepEqual([codex.limit_reached, codex.success, codex.interrupted], [1, 1, 0]);
  assert.equal(codex.busy_ms, (60 + 20 + 10) * MIN, 'the cut-off session ends at its last sign of life (16:20), not at the restart (18:00)');
  assert.deepEqual(JSON.parse(codex.end_reasons), { step_limit: 1, success: 1 });

  // Up 24 h minus 95 minutes down (12:55-14:00 once, 20:00-20:30).
  const up = 24 * 60 * MIN - 95 * MIN;
  const projectRow = (id) => find(rows, id);
  assert.deepEqual([projectRow(alpha).busy_ms, projectRow(alpha).idle_ms, projectRow(alpha).app_up_ms], [70 * MIN, up - 70 * MIN, up]);
  assert.deepEqual([projectRow(beta).busy_ms, projectRow(beta).idle_ms], [90 * MIN, up - 90 * MIN]);
  assert.deepEqual([projectRow(gamma).busy_ms, projectRow(gamma).idle_ms, projectRow(gamma).sessions], [0, up, 0], 'Gamma worked 2 days before: idle all day');
  assert.equal(projectRow(delta), undefined, 'Delta last worked more than 7 days before');
  assert.equal(rows.filter((r) => r.project_id === gamma).length, 1, 'no detail row without a session');

  const app = find(rows, 0);
  assert.equal(app.app_up_ms, up);
  assert.equal(app.app_down_ms, 95 * MIN, 'a stop and a gap that overlap count once');
  assert.equal(app.busy_ms, 165 * MIN, 'parallel sessions count once (09:00-10:15)');
  assert.equal(app.idle_ms, up - 165 * MIN);
  assert.deepEqual([app.sessions, app.success, app.failed, app.limit_reached], [6, 4, 1, 1]);
  assert.equal(app.cost_usd, 0.5);
  assert.deepEqual(JSON.parse(app.end_reasons), { success: 4, error: 1, step_limit: 1 });
  assert.equal(app.queue_wait_max_ms, 5 * MIN);
});

test('snapshotDay is idempotent', () => {
  const strip = (rows) => rows.map(({ computed_at, ...row }) => row);
  const first = strip(rowsOf('2026-12-04'));
  ds.snapshotDay('2026-12-04', NOW + 1000);
  ds.snapshotDay('2026-12-04', NOW + 2000);
  assert.deepEqual(strip(rowsOf('2026-12-04')), first);
});

test('a session that runs past midnight is split between the two days; a running one counts up to now', () => {
  ds.snapshotDay('2026-12-05', NOW);
  const rows = rowsOf('2026-12-05');
  const main = find(rows, alpha, 'kimi', 'Main');
  assert.deepEqual([main.sessions, main.busy_ms], [0, 30 * MIN], '00:00-00:30, counted as a session the day before');
  const claude = find(rows, gamma, 'claude');
  assert.deepEqual([claude.sessions, claude.busy_ms, claude.success], [1, 60 * MIN, 0]);
  const app = find(rows, 0);
  assert.equal(app.app_up_ms, 12 * 60 * MIN, 'today ends now');
  assert.equal(app.busy_ms, 90 * MIN);
  assert.equal(app.idle_ms, (12 * 60 - 90) * MIN);
  assert.equal(app.sessions, 1);
});

test('older days get what the sessions give (steps too); step fields stay empty, and uptime before the first start is unknown', () => {
  ds.snapshotDay('2026-11-28', NOW);
  const rows = rowsOf('2026-11-28');
  const detail = find(rows, alpha, 'kimi');
  assert.deepEqual([detail.sessions, detail.success, detail.limit_reached, detail.busy_ms, detail.steps], [2, 1, 1, 40 * MIN, 13]);
  for (const field of ['setup_ms', 'tool_ms', 'model_ms', 'thinking_ms', 'test_ms', 'test_runs', 'tool_errors', 'input_tokens', 'timed_sessions', 'queue_waits']) {
    assert.equal(detail[field], null, field);
  }
  assert.deepEqual(JSON.parse(detail.end_reasons), { success: 1, time_limit: 1 });
  const app = find(rows, 0);
  assert.deepEqual([app.app_up_ms, app.app_down_ms, app.idle_ms], [null, null, null]);
  assert.equal(find(rows, alpha).idle_ms, null);
  assert.equal(app.busy_ms, 40 * MIN);
});

test('the start-up catch-up fills in missing days and days computed before they ended, one day at a time', async () => {
  const due = ds.daysDue(NOW);
  assert.equal(due.length, 9, 'from the first session (25 November) to today, without the two days that are complete');
  assert.equal(due[0], '2026-11-25', 'days before the first session, app event or stored day have nothing to compute');
  assert.equal(due.at(-1), '2026-12-05', 'today is never complete');
  assert.ok(!due.includes('2026-12-04') && !due.includes('2026-11-28'));
  // A day computed before it ended is computed again.
  db.prepare("UPDATE daily_stats SET computed_at = ? WHERE day = '2026-11-28'").run(iso('11-28 18:00'));
  assert.ok(ds.daysDue(NOW).includes('2026-11-28'));
  assert.equal(await ds.catchUpDays({ nowMs: NOW }), 10);
  assert.deepEqual(ds.daysDue(NOW), ['2026-12-05']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily_stats WHERE project_id = 0 AND agent = ''").get().n, 11);
  // Only the last `days` days are looked at.
  assert.deepEqual(ds.daysDue(t('12-20 12:00'), 3), ['2026-12-18', '2026-12-19', '2026-12-20']);
  // The hourly update: yesterday and today.
  db.prepare("DELETE FROM daily_stats WHERE day IN ('2026-12-04', '2026-12-05')").run();
  ds.snapshotRecentDays(NOW);
  assert.ok(find(rowsOf('2026-12-04'), 0) && find(rowsOf('2026-12-05'), 0));
});

// ---------- The report ----------

test('the activity report: totals, by agent and project, days, slowest steps, tests, queue waits and idle gaps', () => {
  const report = ds.activityReport({ period: '7d', labels: 'mcp', nowMs: NOW });
  assert.equal(report.period, '7d');
  assert.equal(report.period_start, iso('11-29 00:00'));
  assert.equal(report.uptime_known_since, iso('12-01 08:00'));
  const { totals } = report;
  assert.equal(totals.sessions, 8, '6 on 4 December, 1 on 2 December, 1 today');
  assert.equal(totals.agent_hours, Math.round(((180 + 5 + 90) / 60) * 100) / 100);
  assert.deepEqual([totals.tool_min, totals.test_min, totals.thinking_min, totals.model_min], [10, 5, 2, 19]);
  assert.deepEqual([totals.tool_share, totals.test_share, totals.thinking_share, totals.model_share], [0.345, 0.172, 0.069, 0.655]);
  assert.deepEqual([totals.input_tok, totals.output_tok, totals.reasoning_tok, totals.steps, totals.tool_errors], [1000, 200, 50, 12, 1]);
  assert.equal(totals.cost_usd, 0.75);
  assert.ok(totals.busy_share > 0 && totals.busy_share < 1, String(totals.busy_share));
  assert.ok(totals.app_up_hours > 0 && totals.app_down_hours > 1.5);
  assert.deepEqual(report.end_reasons, { success: 5, error: 1, step_limit: 1 });

  assert.deepEqual(report.by_agent.map((a) => a.agent).sort(), ['claude', 'codex', 'kimi']);
  const kimi = report.by_agent.find((a) => a.agent === 'kimi');
  assert.deepEqual(kimi.accounts, ['Main', 'Second']);
  assert.equal(kimi.sessions, 3);
  assert.equal(report.by_project.find((p) => p.project === 'Echo').deleted, undefined);
  assert.ok(report.by_project.find((p) => p.project_id === alpha).idle_hours > 20);

  assert.deepEqual(report.days.map((d) => d.day), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
  const day = report.days.find((d) => d.day === '2026-12-04');
  assert.deepEqual([day.sessions, day.app_up_hours, day.app_down_hours, day.idle_hours], [6, 22.42, 1.58, 19.67]);
  const today = report.days.at(-1);
  assert.equal(today.sessions, 1, 'today is worked out live');
  assert.equal(report.days[0].app_up_hours, undefined, 'unknown before the app recorded its first start');

  const [slowest] = report.slowest_steps;
  assert.equal(slowest.duration_ms, 6 * MIN + 40_000, 'an interrupted step is left out');
  assert.equal(slowest.project, 'Alpha');
  assert.equal(slowest.kind, 'command');
  assert.equal(slowest.is_test, false);
  assert.doesNotMatch(slowest.label, /abc123|hunter2/);
  assert.match(slowest.label, /^\$ curl /);
  assert.ok(report.slowest_steps.every((s) => s.label.length <= 120 && s.status !== 'interrupted'));
  assert.deepEqual(report.tests, { count: 1, total_min: 5, average_s: 300, slowest: { project: 'Alpha', kind: 'command', label: '$ npm test', duration_ms: 5 * MIN, is_test: true, status: 'ok' } });
  assert.deepEqual(report.queue_wait, { count: 1, average_s: 300, max_s: 300 });

  // Gaps without the time the app was down: Alpha 09:30-15:00 minus 65 minutes, 15:10-23:30 minus 30 minutes.
  const idle = Object.fromEntries(report.idle_between_sessions.map((p) => [p.project, p]));
  assert.deepEqual(idle.Alpha, { project_id: alpha, project: 'Alpha', gaps: 2, median_min: 367.5, max_min: 470 });
  assert.deepEqual(idle.Beta, { project_id: beta, project: 'Beta', gaps: 2, median_min: 190, max_min: 280 });
  assert.equal(idle.Gamma.max_min, 3 * 24 * 60 + 55 - 95);
});

test('the report can be narrowed to a project or an agent, and covers 90 days', () => {
  const one = ds.activityReport({ period: '30d', projectId: alpha, labels: 'owner', nowMs: NOW });
  assert.equal(one.project_id, alpha);
  assert.equal(one.totals.sessions, 5, 'two on 28 November, three on 4 December');
  assert.ok(one.totals.busy_share > 0 && one.totals.busy_share < 0.1);
  assert.deepEqual(one.by_project.map((p) => p.project_id), [alpha]);
  assert.ok(one.slowest_steps[0].label.includes('Authorization'), 'the owner sees the stored label');
  assert.deepEqual(one.idle_between_sessions.map((p) => p.project), ['Alpha']);

  const codex = ds.activityReport({ period: 'today', agent: 'codex', nowMs: NOW });
  assert.equal(codex.totals.sessions, 0);
  assert.equal(codex.totals.busy_share, undefined, 'no busy share for one agent');
  const week = ds.activityReport({ period: '7d', agent: 'codex', nowMs: NOW });
  assert.deepEqual(week.by_agent.map((a) => a.agent), ['codex']);
  assert.equal(week.totals.sessions, 3);

  const quarter = ds.activityReport({ period: '90d', nowMs: NOW });
  assert.equal(quarter.days.length, 90);
  assert.equal(quarter.totals.sessions, 11, 'Delta\'s session of 25 November and the older ones count too');
  // v1: steps without labels or projects.
  for (const step of [...quarter.slowest_steps, quarter.tests.slowest]) assert.deepEqual(Object.keys(step).sort(), ['duration_ms', 'kind']);
  assert.throws(() => ds.activityReport({ period: 'week' }), /today, 7d, 30d or 90d/);
});

test('the report\'s query: period names, a project id and an agent', () => {
  assert.deepEqual(ds.activityQuery({}), { period: '7d', projectId: null, agent: null });
  assert.deepEqual(ds.activityQuery({ period: '90days', project: '3', agent: 'kimi' }), { period: '90d', projectId: 3, agent: 'kimi' });
  for (const query of [{ period: 'week' }, { project: 'Alpha' }, { agent: 'gemini' }]) {
    assert.throws(() => ds.activityQuery(query), (err) => err.status === 400, JSON.stringify(query));
  }
});

test('a deleted project stays in the history and in the day\'s totals', () => {
  db.prepare("DELETE FROM daily_stats WHERE day = '2026-12-04'").run();
  // Deleting it writes its days first: its runs go with it.
  deleteProject(echo);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?').get(echo).n, 0);
  let rows = rowsOf('2026-12-04');
  // The day was not in the history: only the project's own rows were written, marked and under the negative of its id.
  assert.equal(find(rows, 0), undefined);
  assert.equal(rows.some((r) => r.project_id === echo), false);
  const kept = find(rows, -echo, 'codex');
  assert.deepEqual([kept.project_name, kept.sessions, kept.busy_ms, kept.cost_usd, kept.deleted], ['Echo', 1, 20 * MIN, 0.5, 1]);
  assert.deepEqual(JSON.parse(find(rows, -echo).busy_spans), [[t('12-04 11:00'), t('12-04 11:20')]]);
  // Later snapshots of that day keep its rows and still count them, its busy time (11:00-11:20) too.
  ds.snapshotDay('2026-12-04', NOW + 5000);
  rows = rowsOf('2026-12-04');
  assert.ok(find(rows, -echo, 'codex'));
  assert.ok(find(rows, -echo), 'its project row stays too');
  const app = find(rows, 0);
  assert.equal(app.sessions, 6);
  assert.equal(app.cost_usd, 0.5);
  assert.equal(app.busy_ms, 165 * MIN, 'as busy as before the project was deleted');
  assert.equal(app.idle_ms, UP_4_DEC - 165 * MIN);
  assert.equal(app.computed_at, new Date(NOW + 5000).toISOString());
  const report = ds.activityReport({ period: '7d', nowMs: NOW + 5000 });
  const gone = report.by_project.find((p) => p.project_id === echo);
  assert.deepEqual([gone.project, gone.deleted, gone.sessions, gone.cost_usd], ['Echo', true, 1, 0.5]);
  assert.ok(gone.idle_hours > 20, 'its project row gives its idle time');
  assert.equal(report.totals.sessions, 8);
  const day = report.days.find((d) => d.day === '2026-12-04');
  assert.equal(day.idle_hours, Math.round((UP_4_DEC - 165 * MIN) / 36_000) / 100);
  assert.equal(ds.activityReport({ period: '7d', projectId: echo, nowMs: NOW + 5000 }).totals.sessions, 1, 'its id still finds it');
});

test('a project that gets a deleted project\'s id again (from a backup) leaves the deleted one\'s rows alone', () => {
  // A restore keeps a backup's project id when no project here ever had it. Echo had the highest id; with the id
  // counter lost, that id is free again.
  db.prepare("DELETE FROM sqlite_sequence WHERE name = 'projects'").run();
  const folder = path.join(tmp, 'projects', 'Echo again');
  fs.mkdirSync(folder, { recursive: true });
  const again = createProject({ name: 'Echo again', folder, agent: 'codex' }, { id: echo, restoring: true }).id;
  assert.equal(again, echo);
  db.prepare('UPDATE projects SET created_at = ? WHERE id = ?').run(iso('11-20 08:00'), again);
  addRun(again, 'codex', '12-04 21:00', 30, { cost_usd: 0.25, end_reason: 'success' });

  ds.snapshotDay('2026-12-04', NOW + 6000);
  let rows = rowsOf('2026-12-04');
  const old = find(rows, -echo, 'codex');
  const fresh = find(rows, echo, 'codex');
  assert.deepEqual([old.project_name, old.sessions, old.cost_usd, old.deleted], ['Echo', 1, 0.5, 1]);
  assert.deepEqual([fresh.project_name, fresh.sessions, fresh.cost_usd, fresh.deleted], ['Echo again', 1, 0.25, 0]);
  let app = find(rows, 0);
  assert.deepEqual([app.sessions, app.cost_usd, app.busy_ms], [7, 0.75, 195 * MIN]);
  const report = ds.activityReport({ period: '7d', nowMs: NOW + 6000 });
  const both = report.by_project.filter((p) => p.project_id === echo).map((p) => [p.project, p.deleted ?? false, p.sessions]);
  assert.deepEqual(both.sort((a, b) => a[0].localeCompare(b[0])), [['Echo', true, 1], ['Echo again', false, 1]]);

  // Deleted again: the day is complete and was computed after its session ended, so it is not computed again; its
  // rows join the first Echo's under the same mark.
  deleteProject(again);
  rows = rowsOf('2026-12-04');
  assert.equal(find(rows, 0).computed_at, new Date(NOW + 6000).toISOString(), 'a complete day is not computed again');
  assert.equal(rows.some((r) => r.project_id === echo), false);
  const merged = find(rows, -echo, 'codex');
  assert.deepEqual([merged.project_name, merged.sessions, merged.success, merged.cost_usd, merged.busy_ms], ['Echo again', 2, 2, 0.75, 50 * MIN]);
  assert.deepEqual(JSON.parse(merged.end_reasons), { success: 2 });
  const project = find(rows, -echo);
  assert.equal(project.busy_ms, 50 * MIN);
  assert.equal(JSON.parse(project.busy_spans).length, 2);
  ds.snapshotDay('2026-12-04', NOW + 7000);
  app = find(rowsOf('2026-12-04'), 0);
  assert.deepEqual([app.sessions, app.cost_usd, app.busy_ms], [7, 0.75, 195 * MIN]);
});

test('a kept project row without busy times adds its busy time, at most up to the time that is left', () => {
  db.prepare("UPDATE daily_stats SET busy_spans = NULL WHERE day = '2026-12-04' AND project_id = ?").run(-echo);
  ds.snapshotDay('2026-12-04', NOW + 8000);
  let app = find(rowsOf('2026-12-04'), 0);
  assert.equal(app.busy_ms, 195 * MIN, 'no overlap with the others: the same as with its busy times');
  db.prepare("UPDATE daily_stats SET busy_ms = ? WHERE day = '2026-12-04' AND project_id = ? AND agent = ''").run(30 * 60 * MIN, -echo);
  ds.snapshotDay('2026-12-04', NOW + 9000);
  app = find(rowsOf('2026-12-04'), 0);
  assert.deepEqual([app.busy_ms, app.idle_ms], [UP_4_DEC, 0], 'never busier than the app was up');
});

test('deleting a project computes again only the days that need it, and leaves its other days alone', () => {
  const golf = project('Golf', 'kimi');
  addRun(golf, 'kimi', '12-02 09:00', 10, { end_reason: 'success' });
  addRun(golf, 'kimi', '12-03 10:00', 30, { end_reason: 'success' });
  ds.snapshotDay('2026-12-02', NOW);
  // 3 December was computed while Golf's session was still running.
  ds.snapshotDay('2026-12-03', t('12-03 10:15'));
  const before = Date.now();
  deleteProject(golf);
  const at = (day) => Date.parse(find(rowsOf(day), 0).computed_at);
  assert.equal(at('2026-12-02'), NOW, 'complete, and computed after Golf\'s session ended');
  assert.ok(at('2026-12-03') >= before, 'computed while its session ran: computed again');
  assert.deepEqual([find(rowsOf('2026-12-03'), -golf, 'kimi').busy_ms, find(rowsOf('2026-12-02'), -golf, 'kimi').busy_ms], [30 * MIN, 10 * MIN]);
});

test('a day computed while one of its sessions was still running is computed again once it ends', async () => {
  const late = addRun(alpha, 'kimi', '11-30 23:00', null, { status: 'running' });
  ds.snapshotDay('2026-11-30', t('12-01 00:30'));
  assert.ok(ds.daysDue(t('12-01 00:30')).includes('2026-11-30'), 'a session of that day still runs');
  assert.equal(find(rowsOf('2026-11-30'), alpha, 'kimi').success, 0);
  db.prepare("UPDATE runs SET status = 'success', ended_at = ?, duration_ms = ?, end_reason = 'success' WHERE id = ?").run(iso('12-01 01:00'), 120 * MIN, late);
  assert.deepEqual(ds.daysDue(NOW), ['2026-11-30', '2026-12-05'], 'it ended after the day was computed (the app may have been off since)');
  assert.equal(await ds.catchUpDays({ nowMs: NOW }), 2);
  const detail = find(rowsOf('2026-11-30'), alpha, 'kimi');
  assert.deepEqual([detail.sessions, detail.success, detail.busy_ms], [1, 1, 60 * MIN]);
  assert.deepEqual(ds.daysDue(NOW), ['2026-12-05']);
  // The hourly update looks at the last week too.
  db.prepare("UPDATE daily_stats SET computed_at = ? WHERE day = '2026-11-30'").run(iso('12-01 00:30'));
  ds.snapshotRecentDays(NOW);
  assert.equal(find(rowsOf('2026-11-30'), 0).computed_at, iso('12-05 12:00'));
});

// ---------- Integration with feat/idle-projects ----------

test('a project with keep going on counts its idle time from when keep going was turned on, even with no recent session', () => {
  const hotel = project('Hotel', 'kimi');
  const india = project('India', 'codex');
  db.prepare('UPDATE projects SET keep_going = 1, keep_going_since = ? WHERE id = ?').run(iso('12-04 18:00'), hotel);
  try {
    // 4 December: on from 18:00 to midnight, minus the 30 minutes the computer slept (20:00-20:30).
    const rows = ds.computeDay('2026-12-04', NOW).rows;
    const row = find(rows, hotel);
    assert.ok(row, 'keep going makes the project count, without any session');
    assert.deepEqual([row.busy_ms, row.idle_ms, row.app_up_ms, row.app_down_ms], [0, 330 * MIN, 330 * MIN, 30 * MIN]);
    assert.equal(find(rows, india), undefined, 'a project without sessions and without keep going does not count');
    assert.equal(rows.some((r) => r.project_id === hotel && r.agent !== ''), false, 'no detail rows: it had no sessions');
    // The day before keep going was turned on, it does not count; with keep going off, neither.
    assert.equal(find(ds.computeDay('2026-12-03', NOW).rows, hotel), undefined);
    db.prepare('UPDATE projects SET keep_going = 0 WHERE id = ?').run(hotel);
    assert.equal(find(ds.computeDay('2026-12-04', NOW).rows, hotel), undefined);
    // The report for that project shows its idle time today (worked out live): all 12 hours so far.
    db.prepare('UPDATE projects SET keep_going = 1 WHERE id = ?').run(hotel);
    const report = ds.activityReport({ period: 'today', projectId: hotel, nowMs: NOW });
    assert.deepEqual([report.totals.sessions, report.totals.idle_hours, report.totals.busy_share], [0, 12, 0]);
  } finally {
    db.prepare('UPDATE projects SET keep_going = 0 WHERE id IN (?, ?)').run(hotel, india);
  }
});

// ---------- Integration with feat/agent-stand-in ----------

test('the availability block: each agent now, and how long it took no new work in the period', () => {
  const account = db.prepare('INSERT OR IGNORE INTO agent_accounts (agent, label, is_main, position) VALUES (?, ?, ?, ?)');
  account.run('codex', 'Main', 1, 0);
  account.run('codex', 'Second', 0, 1);
  account.run('kimi', 'Main', 1, 0);
  const addEvent = db.prepare('INSERT INTO agent_events (at, agent, account_label, kind, until) VALUES (?, ?, ?, ?, ?)');
  const ev = (at, agent, kind, { label = null, until = null } = {}) => addEvent.run(iso(at), agent, label, kind, until && iso(until));
  // ChatGPT: only out while both its accounts rest (10:00-11:00).
  ev('12-04 09:00', 'codex', 'usage_limit', { label: 'Main', until: '12-04 12:00' });
  ev('12-04 10:00', 'codex', 'usage_limit', { label: 'Second', until: '12-04 11:00' });
  ev('12-04 11:00', 'codex', 'available_again');
  // Kimi: resting 13:00-17:00, but the owner turned it back on at 15:00; it took over a project meanwhile.
  ev('12-04 13:00', 'kimi', 'usage_limit', { label: 'Main', until: '12-04 17:00' });
  ev('12-04 13:05', 'kimi', 'stand_in');
  ev('12-04 15:00', 'kimi', 'turned_on');
  // Claude: out of credit 08:00 (hold until 14:00) until a session proved it back at 12:00; monthly cap since 10:00 today.
  ev('12-04 08:00', 'claude', 'credit_out', { until: '12-04 14:00' });
  ev('12-04 12:00', 'claude', 'available_again');
  ev('12-05 10:00', 'claude', 'cap_reached', { until: '12-31 23:59' });
  // An outage from before the period that ended before it does not count.
  ev('11-20 10:00', 'openrouter', 'credit_out', { until: '11-20 16:00' });

  const outages = ds.agentOutages(t('11-29 00:00'), NOW);
  assert.deepEqual(outages.get('codex').usage, [[t('12-04 10:00'), t('12-04 11:00')]]);
  assert.deepEqual(outages.get('kimi').usage, [[t('12-04 13:00'), t('12-04 15:00')]]);
  assert.deepEqual(outages.get('claude').credit, [[t('12-04 08:00'), t('12-04 12:00')]]);
  assert.deepEqual(outages.get('claude').cap, [[t('12-05 10:00'), NOW]], 'still out now: up to now');
  assert.deepEqual(outages.get('openrouter').credit, []);

  const now = [
    { agent: 'codex', available: true, reason: null, until: null, until_known: false, takes_new_work_instead: null },
    { agent: 'kimi', available: true, reason: null, until: null, until_known: false, takes_new_work_instead: null },
    { agent: 'claude', available: false, reason: 'cap', until: '2026-12-31T21:00:00.000Z', until_known: true, takes_new_work_instead: 'kimi' },
  ];
  const report = ds.activityReport({ period: '7d', nowMs: NOW, availabilityNow: now });
  const by = new Map(report.availability.map((a) => [a.agent, a]));
  assert.deepEqual(by.get('codex'), { agent: 'codex', available: true, out_hours: 1, times_out: 1, out_hours_by_reason: { usage: 1 } });
  assert.deepEqual(by.get('kimi'), { agent: 'kimi', available: true, out_hours: 2, times_out: 1, out_hours_by_reason: { usage: 2 }, stood_in: 1 });
  assert.deepEqual(by.get('claude'), {
    agent: 'claude', available: false, unavailable_reason: 'monthly cap reached', available_again_at: '2026-12-31T21:00:00.000Z',
    takes_new_work_instead: 'kimi', out_hours: 6, times_out: 2, out_hours_by_reason: { credit: 4, cap: 2 },
  });
  assert.deepEqual(by.get('openrouter'), { agent: 'openrouter', out_hours: 0, times_out: 0 }, 'events only: no state now without the facts');
  // One agent, and a shorter period.
  assert.deepEqual(ds.activityReport({ period: '7d', agent: 'claude', nowMs: NOW, availabilityNow: now }).availability.map((a) => a.agent), ['claude']);
  assert.deepEqual(ds.activityReport({ period: 'today', nowMs: NOW }).availability.find((a) => a.agent === 'claude').out_hours_by_reason, { cap: 2 });
  const keys = JSON.stringify(report.availability).match(/"[a-z_]+":/g);
  assert.ok(keys.every((key) => !/token|secret|password|hash|masked|api_key/i.test(key)));
});

// OpenAI refusing coding agents to the API key holds OpenAI API as a lack of credit does, but it is not out of credit.
test('the availability block counts OpenAI refusing coding agents as its own reason, not as credit', () => {
  const addEvent = db.prepare('INSERT INTO agent_events (at, agent, account_label, kind, until) VALUES (?, ?, ?, ?, ?)');
  const ev = (at, kind, { until = null } = {}) => addEvent.run(iso(at), 'openai', null, kind, until && iso(until));
  // Out of credit 06:00 until a session proved it back at 08:00; refused at 16:00 (hold until 22:00) until the owner
  // turned it back on at 19:00.
  ev('12-03 06:00', 'credit_out', { until: '12-03 12:00' });
  ev('12-03 08:00', 'available_again');
  ev('12-03 16:00', 'refused_out', { until: '12-03 22:00' });
  ev('12-03 19:00', 'turned_on');
  const outages = ds.agentOutages(t('11-29 00:00'), NOW).get('openai');
  assert.deepEqual(outages.credit, [[t('12-03 06:00'), t('12-03 08:00')]]);
  assert.deepEqual(outages.refused, [[t('12-03 16:00'), t('12-03 19:00')]]);
  assert.deepEqual(ds.activityReport({ period: '7d', agent: 'openai', nowMs: NOW }).availability,
    [{ agent: 'openai', out_hours: 5, times_out: 2, out_hours_by_reason: { credit: 2, refused: 3 } }]);
});

test("usage outages come from the watcher's agent-level events: accounts added or removed later change nothing", () => {
  const account = db.prepare('INSERT OR IGNORE INTO agent_accounts (agent, label, is_main, position) VALUES (?, ?, ?, ?)');
  account.run('antigravity', 'Main', 1, 0);
  const addEvent = db.prepare('INSERT INTO agent_events (at, agent, account_label, kind, until) VALUES (?, ?, ?, ?, ?)');
  const ev = (at, kind, { label = null, until = null } = {}) => addEvent.run(iso(at), 'antigravity', label, kind, until && iso(until));
  // Before the watcher wrote agent-level events: only the per-account rests (the fallback).
  ev('11-30 10:00', 'usage_limit', { label: 'Main', until: '11-30 12:00' });
  ev('11-30 12:00', 'available_again');
  ev('12-01 00:00', 'watch_start');
  // Main rested while another account (removed since) still took work: the watcher wrote no usage_out.
  ev('12-02 09:00', 'usage_limit', { label: 'Main', until: '12-02 11:00' });
  // Out 09:00 until 18:00 (reset time guessed); at 10:00 the known reset (15:00) came; seen back at 15:01.
  ev('12-03 09:00', 'usage_limit', { label: 'Main', until: '12-03 18:00' });
  ev('12-03 09:00', 'usage_out', { until: '12-03 18:00' });
  ev('12-03 10:00', 'usage_out', { until: '12-03 15:00' });
  ev('12-03 15:01', 'available_again');
  // Out 20:00-22:00 while the app stopped; the first look after its start (next morning) saw it back.
  ev('12-04 20:00', 'usage_out', { until: '12-04 22:00' });
  ev('12-05 08:00', 'available_again');
  // Out since 10:00, until 18:00: still out now.
  ev('12-05 10:00', 'usage_out', { until: '12-05 18:00' });

  const period = () => ds.agentOutages(t('11-29 00:00'), NOW).get('antigravity').usage;
  const newEvents = [[t('12-03 09:00'), t('12-03 15:00')], [t('12-04 20:00'), t('12-04 22:00')], [t('12-05 10:00'), NOW]];
  assert.deepEqual(period(), [[t('11-30 10:00'), t('11-30 12:00')], ...newEvents]);
  const report = () => ds.activityReport({ period: '7d', agent: 'antigravity', nowMs: NOW }).availability;
  assert.deepEqual(report(), [{ agent: 'antigravity', out_hours: 12, times_out: 4, out_hours_by_reason: { usage: 12 } }]);

  // A second account added later (or one signed out) does not undo what the watcher wrote; only the time before its
  // events is worked out from the accounts the agent has now.
  account.run('antigravity', 'Second', 0, 1);
  assert.deepEqual(period(), newEvents);
  assert.deepEqual(report(), [{ agent: 'antigravity', out_hours: 10, times_out: 3, out_hours_by_reason: { usage: 10 } }]);
  db.prepare("DELETE FROM agent_accounts WHERE agent = 'antigravity' AND label = 'Second'").run();
  assert.deepEqual(period(), [[t('11-30 10:00'), t('11-30 12:00')], ...newEvents], 'the 2 December rest stays no outage');
});
