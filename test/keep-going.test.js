// feat/idle-projects: "keep going" (src/keepGoing.js). A project that has it on continues its plan by itself when
// nothing waits, within the owner's limits, and turns it off after Stop, failures, a stuck session, a budget or
// sessions that change nothing. Fake agents only (test/fixtures): no real CLI and no real OpenRouter.
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import express from 'express';

import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-keep-going-'));
const agyHome = path.join(tmp, 'agy');
fs.mkdirSync(path.join(agyHome, 'antigravity-cli'), { recursive: true });
fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
Object.assign(process.env, {
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, fixture('fake-agy.mjs')]),
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
  // Nothing listens there: OpenRouter is never reached for real.
  RUNNER_OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1',
  RUNNER_DATA_DIR: path.join(tmp, 'data'),
  RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  RUNNER_SERVER: '',
  RUNNER_LAUNCHER: '',
  RUNNER_CODEX_HOME: path.join(tmp, 'main-codex'),
  KIMI_CODE_HOME: path.join(tmp, 'main-kimi'),
  RUNNER_ANTIGRAVITY_HOME: agyHome,
  HOME: path.join(tmp, 'home'),
  FAKE_CODEX_STATE: tmp,
  FAKE_KIMI_STATE: tmp,
  FAKE_AGY_STATE: tmp,
  RUNNER_KIMI_QUIET_MS: '100',
  // No other agent takes a project's work unless a test turns it on.
  RUNNER_AUTO_STAND_IN: 'off',
});

const { db, now: dbNow } = await import('../src/db.js');
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, currentMonthKey, getProject, setProjectFields, updateProject } = await import('../src/projects.js');
const { activeRunId, stopRun, sendMessage, withIdleProject, recoverInterruptedRuns, startRun, KEEP_GOING_RESTARTED } = await import('../src/runner.js');
const { getSetting, setSetting } = await import('../src/settings.js');
const { memoryStore } = await import('../src/memory.js');
const { PLAN_TEMPLATE } = await import('../src/templates.js');
const { subscriptionStatus } = await import('../src/accounts.js');
const { KEEP_GOING_LINE } = await import('../src/prompt.js');
const { bus } = await import('../src/events.js');
const { idleProjects } = await import('../src/idle.js');
const { quietError, loopError } = await import('../src/stuck.js');
const keepGoing = await import('../src/keepGoing.js');
const { KEEP_GOING_ATTRIBUTION, KEEP_GOING_NOTES, dayStart, keepGoingBlock, keepGoingOff, keepGoingSweep, startKeepGoing, stopKeepGoing } = keepGoing;

const app = express();
app.use(express.json());
mountMemoryMcp(app);
const memoryServer = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
setServerPort(memoryServer.address().port);

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DEFAULTS = {
  keep_going_sessions_per_day: 8, keep_going_gap_minutes: 2, keep_going_max_failures: 2, keep_going_max_parallel: 3, keep_going_paid: false,
  auto_stand_in: false, stand_in_order: ['codex', 'antigravity', 'kimi'], budget_paused_month: '', api_key: '',
};
let projectCount = 0;

after(async () => {
  stopKeepGoing();
  for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM runs WHERE status = 'running'").get(); i++) await sleep(50);
  await new Promise((resolve) => memoryServer.close(resolve));
  db.close();
  removeFolder(tmp);
});

// Every test starts with keep going off everywhere and the default settings: a sweep looks at every project.
afterEach(async () => {
  stopKeepGoing();
  db.exec('UPDATE projects SET keep_going = 0');
  for (const id of db.prepare("SELECT DISTINCT project_id AS id FROM runs WHERE status = 'running'").all().map((r) => r.id)) {
    if (activeRunId(id)) stopRun(id);
  }
  for (let i = 0; i < 300 && db.prepare("SELECT 1 FROM runs WHERE status = 'running'").get(); i++) await sleep(50);
  db.exec('DELETE FROM chat_queue');
  db.exec('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0, rest_minutes = NULL');
  db.exec('DELETE FROM agent_holds');
  for (const [key, value] of Object.entries(DEFAULTS)) setSetting(key, value);
});

function project(agent = 'kimi', data = {}) {
  const name = `keep-${agent}-${++projectCount}`;
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ agent, name, folder, timezone: 'UTC', schedule: { type: 'interval', minutes: 30 }, ...data });
}

const save = (p, file, text) => memoryStore(p.id, { changedBy: 'test' }).save(file, text);
const plan = (p, text) => save(p, '/memories/plan.md', text);
const brief = (p, text) => save(p, '/memories/brief.md', text);
const OPEN_PLAN = '# Plan\n\n- [x] Home page\n- [ ] Shop page\n- [ ] Contact page\n';
const iso = (ms) => new Date(ms).toISOString();

/** A project with an open plan and keep going on since `sinceMs` (as if the owner had turned it on then). */
function keeping(agent = 'kimi', { sinceMs = Date.now() - 10 * HOUR, data = {}, planText = OPEN_PLAN } = {}) {
  const p = project(agent, data);
  if (planText != null) plan(p, planText);
  setProjectFields(p.id, { keep_going: 1, keep_going_since: iso(sinceMs), keep_going_note: null });
  return getProject(p.id);
}

/** A finished session of the project, as the runner leaves it. */
function addRun(p, { status = 'success', startedAt, endedAt = startedAt, trigger = 'chat', error = null, changed, memory, restartFrom = null }) {
  const files = changed === undefined ? null : JSON.stringify({ added: changed, changed: [], removed: [] });
  const res = db.prepare(`INSERT INTO runs(project_id, trigger, started_at, ended_at, status, agent, error, changed_files, memory_written, restart_from)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.id, trigger, startedAt, endedAt, status, p.agent, error, files, memory === undefined ? null : JSON.stringify(memory), restartFrom);
  return Number(res.lastInsertRowid);
}

/** An automatic session that changed no file and wrote only its progress note. */
const nothing = (p, startedMs, extra = {}) => addRun(p, {
  trigger: 'continue', startedAt: iso(startedMs), endedAt: iso(startedMs + MINUTE), changed: [], memory: ['/memories/progress.md'], ...extra,
});

const runsOf = (p) => db.prepare("SELECT * FROM runs WHERE project_id = ? AND status != 'skipped' ORDER BY id").all(p.id);
const kimiPrompts = () => {
  const file = path.join(tmp, 'prompts.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

async function until(check, what, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Waits until the project's session has ended. */
const settle = (p) => until(() => !activeRunId(p.id) && !db.prepare("SELECT 1 FROM runs WHERE project_id = ? AND status = 'running'").get(p.id), `${p.name} to finish`);

/** The block of `p` now, without the fields that only matter to the sweep. */
const why = (p, now = Date.now()) => {
  const b = keepGoingBlock(getProject(p.id), now);
  return b && { check: b.check, text: b.text, off: b.off, lasting: b.lasting };
};

// ---------- Turning it on and off ----------

test('turning keep going on starts its checks afresh and clears the note; turning it off clears the note', () => {
  const p = project();
  setProjectFields(p.id, { keep_going_note: 'An old note.' });
  const before = Date.now();
  let q = updateProject(p.id, { keep_going: true });
  assert.equal(q.keep_going, true);
  assert.equal(q.keep_going_note, null);
  assert.ok(Date.parse(q.keep_going_since) >= before - 1000);
  assert.equal(db.prepare('SELECT keep_going FROM projects WHERE id = ?').get(p.id).keep_going, 1, 'stored as 1, not as text');
  const since = q.keep_going_since;
  setProjectFields(p.id, { keep_going_note: 'Plan is done.' });
  q = updateProject(p.id, { keep_going: true, name: q.name });
  assert.equal(q.keep_going_since, since, 'saving it unchanged changes nothing');
  assert.equal(q.keep_going_note, 'Plan is done.');
  assert.equal(keepGoingOff(p.id, KEEP_GOING_NOTES.stopped), true);
  q = getProject(p.id);
  assert.equal(q.keep_going, false);
  assert.equal(q.keep_going_note, 'Turned off because you pressed Stop.');
  assert.equal(keepGoingOff(p.id, 'again'), false, 'already off');
  q = updateProject(p.id, { keep_going: true });
  assert.equal(q.keep_going_note, null);
  assert.ok(q.keep_going_since >= since);
  q = updateProject(p.id, { keep_going: false });
  assert.equal(q.keep_going, false);
  assert.equal(q.keep_going_note, null);
});

// ---------- keepGoingBlock: every check ----------

test('the plan: open steps continue; done, only blocked, the starter plan or no plan wait (keep going stays on)', () => {
  const p = keeping();
  assert.equal(why(p), null, 'open plan steps: it may continue');
  plan(p, '# Plan\n\n- [x] Home page\n- [~] Shop page\n');
  assert.equal(why(p), null, 'a step in progress is open too');
  plan(p, '# Plan\n\n- [x] Home page\n- [x] Shop page\n');
  assert.deepEqual(why(p), { check: 'plan', text: 'Plan is done; it continues when new steps are added.', off: false, lasting: true });
  plan(p, '# Plan\n\n- [x] Home page\n- [!] Shop page\n');
  assert.equal(why(p).text, 'Only blocked plan steps are left; it continues when new steps are added.');
  plan(p, PLAN_TEMPLATE);
  assert.equal(why(p).text, 'The plan is still the starter plan: send the first task.');
  const empty = keeping('kimi', { planText: null });
  assert.equal(why(empty).text, 'The plan has no steps yet: send the first task.');
});

test('busy: a session or a folder operation, or anything in the queue (held too), waits without a note', async () => {
  const p = keeping();
  db.prepare('INSERT INTO chat_queue(project_id, text, created_at, held_reason) VALUES (?, ?, ?, ?)').run(p.id, 'Held', dbNow(), 'Not sent, because you pressed Stop.');
  assert.deepEqual(why(p), { check: 'queued', text: 'Messages are in the queue.', off: false, lasting: false });
  db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(p.id);
  await withIdleProject(p.id, async () => {
    assert.deepEqual(why(p), { check: 'busy', text: 'A session is working.', off: false, lasting: false });
  });
  assert.equal(why(p), null);
});

test('Stop, failures in a row, a stuck session and a budget turn it off, counting only sessions since it was turned on', () => {
  const now = Date.now();
  const since = now - 5 * HOUR;
  const run = (p, status, error = null, at = now - 2 * HOUR) => addRun(p, { status, error, startedAt: iso(at), endedAt: iso(at + MINUTE) });

  // Stop, before and after keep going was turned on.
  let p = keeping('kimi', { sinceMs: since });
  run(p, 'stopped', null, now - 6 * HOUR);
  assert.equal(why(p), null, 'a Stop before keep going was turned on does not count');
  run(p, 'stopped');
  assert.deepEqual(why(p), { check: 'stopped', text: 'Turned off because you pressed Stop.', off: true, lasting: true });

  // Failed sessions in a row (an interrupted one neither counts nor breaks the row).
  p = keeping('kimi', { sinceMs: since });
  run(p, 'failed', 'An old problem', now - 7 * HOUR);
  run(p, 'failed', 'First problem', now - 4 * HOUR);
  assert.equal(why(p), null, 'one failure since it was turned on (the older one does not count)');
  run(p, 'interrupted', 'Interrupted by restart.', now - 3 * HOUR);
  run(p, 'failed', 'Internal error: the conversation is too long for the model\nmore lines');
  const failures = why(p);
  assert.equal(failures.check, 'failures');
  assert.equal(failures.off, true);
  assert.equal(failures.text, 'Turned off after 2 failed sessions in a row. Last problem: Internal error: the conversation is too long for the model');
  setSetting('keep_going_max_failures', 3);
  assert.equal(why(p), null, 'the owner allows 3');
  setSetting('keep_going_max_failures', 2);
  run(p, 'success', null, now - HOUR);
  assert.equal(why(p), null, 'a good session ends the row');

  // limit_reached: stuck, a loop and the budgets turn it off; step and time limits and usage limits do not.
  const limits = [
    [quietError(10 * MINUTE), 'stuck'],
    [loopError({ last: 'Read index.html' }, 5), 'stuck'],
    ['Budget limit for one run reached ($5).', 'budget'],
    ["This month's cap for Claude ($100) was reached during the run.", 'budget'],
    ['OpenRouter reached its monthly budget cap. Raise it under Settings → OpenRouter or wait until next month.', 'budget'],
    ['Step limit reached (20 steps).', null],
    ['Time limit reached (30 minutes).', null],
    ['The agent stopped at its own step limit.', null],
    ['The agent was stopping when the app restarted.', null],
    ['ChatGPT account Main reached its usage limit. It resets tomorrow at 09:00.', null],
  ];
  for (const [error, check] of limits) {
    p = keeping('kimi', { sinceMs: since });
    run(p, 'limit_reached', error);
    const b = why(p);
    assert.equal(b?.check ?? null, check, error);
    if (check) assert.equal(b.off, true, error);
  }
  assert.equal(why(p, now) ?? null, null);
  p = keeping('kimi', { sinceMs: since });
  run(p, 'limit_reached', quietError(10 * MINUTE));
  assert.equal(why(p).text, 'Turned off because the last session seemed stuck.');
  p = keeping('kimi', { sinceMs: since });
  run(p, 'limit_reached', 'Budget limit for one run reached ($5).');
  assert.equal(why(p).text, 'Turned off because the last session reached its budget.');
});

test('no progress: 3 automatic sessions in a row that changed nothing turn it off', () => {
  const now = Date.now();
  let p = keeping();
  nothing(p, now - 4 * HOUR);
  nothing(p, now - 3 * HOUR);
  assert.equal(why(p), null, 'only 2');
  const chat = addRun(p, { trigger: 'chat', startedAt: iso(now - 150 * MINUTE), endedAt: iso(now - 140 * MINUTE), changed: ['page.html'], memory: [] });
  nothing(p, now - 2 * HOUR, { restartFrom: chat });
  assert.equal(why(p), null, 'a chat session and a restart are not automatic sessions');
  nothing(p, now - HOUR);
  assert.deepEqual(why(p), { check: 'no_progress', text: 'Stopped: the last 3 automatic sessions changed nothing.', off: true, lasting: true });

  // A changed file, or a memory entry other than the progress notes, is progress.
  p = keeping();
  nothing(p, now - 3 * HOUR);
  nothing(p, now - 2 * HOUR, { memory: ['/memories/plan.md', '/memories/progress.md'] });
  nothing(p, now - HOUR);
  assert.equal(why(p), null);
  p = keeping();
  nothing(p, now - 3 * HOUR);
  nothing(p, now - 2 * HOUR, { changed: ['index.html'] });
  nothing(p, now - HOUR);
  assert.equal(why(p), null);
  // A session whose files were not recorded is not known to have changed nothing.
  p = keeping();
  nothing(p, now - 3 * HOUR);
  addRun(p, { trigger: 'continue', status: 'failed', startedAt: iso(now - 2 * HOUR), endedAt: iso(now - 2 * HOUR), memory: [] });
  nothing(p, now - HOUR);
  assert.equal(why(p), null);
  // Sessions before keep going was turned on do not count.
  p = keeping('kimi', { sinceMs: now - 150 * MINUTE });
  nothing(p, now - 3 * HOUR);
  nothing(p, now - 2 * HOUR);
  nothing(p, now - HOUR);
  assert.equal(why(p), null);
});

test('no progress: sessions cut short by a usage limit, a credit outage or a restart do not count', () => {
  const now = Date.now();
  // Three automatic sessions that ran into the agent's usage limit (or credit) at once: the agent never worked.
  let p = keeping();
  nothing(p, now - 4 * HOUR, { status: 'limit_reached', error: 'Kimi account Main reached its usage limit. It resets in about 5 hours.' });
  nothing(p, now - 3 * HOUR, { status: 'limit_reached', error: 'OpenRouter is out of credit. OpenRouter takes no new work until today 23:00.' });
  nothing(p, now - 2 * HOUR, { status: 'limit_reached', error: 'Kimi account Main reached its usage limit. It resets in about 3 hours.' });
  assert.equal(why(p), null, 'usage and credit limits wait for the agent, they are no sign of "no progress"');
  // They do not break a row either: with 3 that changed nothing around them, it stops.
  nothing(p, now - 90 * MINUTE);
  nothing(p, now - 80 * MINUTE);
  assert.equal(why(p), null, 'only 2 that count');
  nothing(p, now - 70 * MINUTE, { status: 'limit_reached', error: 'Step limit reached (20 steps).' });
  assert.equal(why(p).check, 'no_progress', 'a step limit counts: the agent worked until it');

  // Interrupted by the app's restart (an old one, resumed by the restart; or one keep going did not resume).
  p = keeping();
  for (let i = 0; i < 3; i++) {
    const at = now - (6 - i) * HOUR;
    const interrupted = nothing(p, at, { status: 'interrupted', error: 'Interrupted by restart.' });
    addRun(p, { trigger: 'continue', startedAt: iso(at + 2 * MINUTE), endedAt: iso(at + 3 * MINUTE), changed: ['src/a.js'], memory: ['/memories/progress.md'], restartFrom: interrupted });
  }
  nothing(p, now - 2 * HOUR, { status: 'limit_reached', error: KEEP_GOING_RESTARTED });
  assert.equal(why(p), null, 'interrupted sessions are no sign of "no progress"');
});

test('the agent is out: it waits for the agent and says until when (keep going stays on)', () => {
  const now = Date.now();
  const p = keeping('codex');
  db.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'codex'").run(now + 3 * HOUR);
  // Without stand-ins the project's own agent is planned, but it is out.
  let b = why(p, now);
  assert.equal(b.check, 'waiting');
  assert.equal(b.off, false);
  assert.equal(b.lasting, true);
  assert.match(b.text, /^Waiting for ChatGPT to be back \(until (today|tomorrow) \d\d:\d\d\)\.$/);
  // With stand-ins on but no other agent to take it.
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', []);
  b = why(p, now);
  assert.equal(b.check, 'waiting');
  assert.match(b.text, /^Waiting for ChatGPT to be back \(until /);
  db.prepare("UPDATE agent_accounts SET reset_known = 0 WHERE agent = 'codex'").run();
  assert.match(why(p, now).text, /^Waiting for ChatGPT to be back \(the app tries again /);
});

test('paid agents: only when the owner allows it, only the project\'s own agent, and only with a budget per session', async () => {
  const claude = keeping('claude');
  assert.deepEqual(why(claude), {
    check: 'paid', text: 'Keep going does not use paid agents. Turn it on under Settings → Runs and limits.', off: false, lasting: true,
  });
  const openrouter = keeping('openrouter', { data: { model: 'openai/gpt-test' } });
  assert.equal(why(openrouter).text, KEEP_GOING_NOTES.paid);
  setSetting('keep_going_paid', true);
  assert.equal(why(claude), null, 'allowed, its own agent, the default budget of $5 per session');
  setProjectFields(claude.id, { budget_usd: 0 });
  assert.equal(getSetting('default_budget_usd'), 5);
  assert.match(why(claude).text, /^Keep going needs a budget per session for Claude/);
  setProjectFields(claude.id, { budget_usd: 2 });
  assert.equal(why(claude), null);

  // The monthly cap: Claude waits until next month.
  setSetting('budget_paused_month', currentMonthKey());
  const capped = why(claude);
  assert.equal(capped.check, 'waiting');
  assert.match(capped.text, /^Waiting for Claude to be back \(until /);
  setSetting('budget_paused_month', '');

  // A paid agent that would take a subscription project's work: never.
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', ['claude']);
  setSetting('api_key', 'sk-ant-test-keep-going');
  const kimi = keeping('kimi');
  db.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'kimi'").run(Date.now() + 5 * HOUR);
  assert.equal(why(kimi).text, 'Keep going does not use Claude while it takes over for Kimi; it continues when Kimi is back.');
  setSetting('keep_going_paid', false);
  assert.equal(why(kimi).text, KEEP_GOING_NOTES.paid);
});

test('sessions per day, the minutes between sessions and sessions at the same time', () => {
  // Noon of today in the project's time zone (UTC).
  const today0 = new Date();
  const now = Date.UTC(today0.getUTCFullYear(), today0.getUTCMonth(), today0.getUTCDate(), 12);
  const p = keeping('kimi', { sinceMs: now - 30 * HOUR });
  setSetting('keep_going_sessions_per_day', 2);
  // Yesterday's, a restart and a skipped one do not count; neither do sessions the owner started.
  addRun(p, { trigger: 'continue', startedAt: iso(now - 24 * HOUR), endedAt: iso(now - 24 * HOUR + MINUTE), changed: ['a'] });
  const today = addRun(p, { trigger: 'continue', startedAt: iso(now - 3 * HOUR), endedAt: iso(now - 3 * HOUR + MINUTE), changed: ['b'] });
  addRun(p, { trigger: 'continue', startedAt: iso(now - 2 * HOUR), endedAt: iso(now - 2 * HOUR + MINUTE), restartFrom: today, changed: ['c'] });
  addRun(p, { trigger: 'continue', status: 'skipped', startedAt: iso(now - 2 * HOUR) });
  addRun(p, { trigger: 'chat', startedAt: iso(now - 90 * MINUTE), endedAt: iso(now - 80 * MINUTE) });
  assert.equal(why(p, now), null, 'one automatic session today');
  addRun(p, { trigger: 'continue', startedAt: iso(now - HOUR), endedAt: iso(now - HOUR + MINUTE), changed: ['d'] });
  assert.deepEqual(why(p, now), {
    check: 'per_day', text: 'It did 2 automatic sessions today, the most for one day; it continues tomorrow.', off: false, lasting: true,
  });
  // Switching keep going off and on again does not start a new day.
  updateProject(p.id, { keep_going: false });
  updateProject(p.id, { keep_going: true });
  setProjectFields(p.id, { keep_going_since: iso(now - MINUTE) });
  assert.equal(why(p, now)?.check, 'per_day', 'the day counts from midnight, not from when keep going was turned on');
  assert.equal(why(p, now + 12 * HOUR + MINUTE), null, 'the next day');
  setSetting('keep_going_sessions_per_day', 8);

  // The gap after the last session (any session), a short wait without a note.
  addRun(p, { trigger: 'chat', startedAt: iso(now - 5 * MINUTE), endedAt: iso(now - MINUTE) });
  const gap = keepGoingBlock(getProject(p.id), now);
  assert.equal(gap.check, 'gap');
  assert.equal(gap.lasting, false);
  assert.equal(gap.retryAt, now + MINUTE, 'the sweep looks again when the gap ends');
  assert.equal(why(p, now + MINUTE), null);
  setSetting('keep_going_gap_minutes', 0);
  assert.equal(why(p, now), null);

  // Automatic sessions working in the whole app.
  const other = project();
  const running = db.prepare("INSERT INTO runs(project_id, trigger, started_at, status, agent) VALUES (?, 'continue', ?, 'running', 'kimi')").run(other.id, dbNow()).lastInsertRowid;
  try {
    setSetting('keep_going_max_parallel', 1);
    assert.deepEqual(why(p, now), { check: 'parallel', text: 'Other projects keep going now (at most 1 at once).', off: false, lasting: false });
    setSetting('keep_going_max_parallel', 2);
    assert.equal(why(p, now), null);
  } finally {
    db.prepare("UPDATE runs SET status = 'success', ended_at = ? WHERE id = ?").run(dbNow(), running);
  }
});

test('the day starts at midnight in the project\'s time zone', () => {
  assert.equal(dayStart(Date.parse('2026-12-08T10:00:00Z'), 'UTC'), '2026-12-08T00:00:00.000Z');
  assert.equal(dayStart(Date.parse('2026-12-08T10:00:00Z'), 'Europe/Istanbul'), '2026-12-07T21:00:00.000Z');
  assert.equal(dayStart(Date.parse('2026-12-07T22:30:00Z'), 'Europe/Istanbul'), '2026-12-07T21:00:00.000Z', 'already the next day in Istanbul');
  assert.equal(dayStart(Date.parse('2026-12-08T03:00:00Z'), 'America/New_York'), '2026-12-07T05:00:00.000Z', 'still the day before in New York');
  // The day summer time starts: midnight was still winter time.
  assert.equal(dayStart(Date.parse('2026-03-29T12:00:00Z'), 'Europe/Amsterdam'), '2026-03-28T23:00:00.000Z');
  const server = new Date(Date.parse('2026-12-08T10:00:00Z'));
  server.setHours(0, 0, 0, 0);
  assert.equal(dayStart(Date.parse('2026-12-08T10:00:00Z'), 'Not/AZone'), server.toISOString(), 'an unknown time zone: the server\'s day');

  // A session at 22:30 UTC is today's for a project in Istanbul, yesterday's for one in UTC.
  setSetting('keep_going_sessions_per_day', 1);
  setSetting('keep_going_gap_minutes', 0);
  const now = Date.parse('2026-12-08T06:00:00Z');
  const istanbul = keeping('kimi', { sinceMs: now - 30 * HOUR, data: { timezone: 'Europe/Istanbul' } });
  const utc = keeping('kimi', { sinceMs: now - 30 * HOUR });
  for (const p of [istanbul, utc]) addRun(p, { trigger: 'continue', startedAt: '2026-12-07T22:30:00.000Z', endedAt: '2026-12-07T22:40:00.000Z', changed: ['a'] });
  assert.equal(why(istanbul, now)?.check, 'per_day');
  assert.equal(why(utc, now), null);
});

test('deploy pause drains running sessions and holds messages, schedules and keep going until resume or restart', async () => {
  const { pausedSince, pauseNewWork, resumeNewWork } = await import('../src/settings.js');
  const { queuedMessages, drainQueues } = await import('../src/runner.js');
  const cli = command => execFileSync(process.execPath, [path.join(ROOT, 'src/cli.js'), command], { encoding: 'utf8' }).trim();
  const p = keeping();
  const chat = project();
  const runtime = path.join(process.env.RUNNER_DATA_DIR, 'runtime.json');
  fs.writeFileSync(runtime, JSON.stringify({ pid: process.pid, startedAt: dbNow() }));
  const first = sendMessage(chat.id, 'finish this');
  try {
    cli('pause-new-work');
    const since = pausedSince();
    assert.ok(since);
    assert.equal(pausedSince(since - MINUTE), since - MINUTE);
    assert.equal(pausedSince(since - MINUTE - 1), null);
    assert.equal(pausedSince(since + 90 * MINUTE - 1), since);
    assert.equal(pausedSince(since + 90 * MINUTE), null);
    assert.equal(cli('busy'), '1');
    fs.unlinkSync(runtime);
    assert.equal(cli('busy'), '0', 'a dead app leaves stale running rows');
    assert.equal(startRun(p.id, 'schedule').reason, 'update');
    assert.deepEqual(keepGoingSweep().started, []);
    assert.equal(sendMessage(chat.id, 'later').queued, true);
    await until(() => !activeRunId(chat.id), 'first session finishes');
    assert.equal(db.prepare('SELECT status FROM runs WHERE id = ?').get(first.runId).status, 'success');
    assert.equal(sendMessage(chat.id, 'also later').queued, true);
    drainQueues();
    assert.equal(queuedMessages(chat.id).length, 2);
    assert.equal(cli('busy'), '0');
    cli('resume-new-work');
    assert.equal(pausedSince(), null);
    pauseNewWork(Date.now() + 2 * MINUTE);
    assert.equal(pausedSince(), null);
    pauseNewWork(Date.now() + MINUTE, 120);
    const start = pausedSince();
    assert.ok(start <= Date.now());
    assert.equal(pausedSince(start + 134 * MINUTE), start);
    assert.equal(pausedSince(start + 135 * MINUTE), null);
    db.prepare("UPDATE chat_queue SET held_reason = 'Paused for an update.' WHERE project_id = ?").run(chat.id);
    pauseNewWork(Date.now() - 90 * MINUTE);
    drainQueues();
    assert.ok(activeRunId(chat.id));
    await until(() => !activeRunId(chat.id) && !queuedMessages(chat.id).length, 'waiting messages finish');
    pauseNewWork();
    recoverInterruptedRuns();
    assert.equal(pausedSince(), null);
  } finally {
    resumeNewWork();
  }
});

test('schedules due during a pause run once that day, even across a restart', async () => {
  const { fire, runPostponed } = await import('../src/scheduler.js');
  const { pauseNewWork, resumeNewWork } = await import('../src/settings.js');
  const p = project();
  setProjectFields(p.id, { enabled: 1 });
  pauseNewWork();
  fire(p.id);
  fire(p.id);
  runPostponed();
  assert.equal(activeRunId(p.id), null);
  recoverInterruptedRuns();
  runPostponed();
  assert.ok(activeRunId(p.id));
  await until(() => !activeRunId(p.id), 'postponed session ends');
  runPostponed();
  assert.equal(activeRunId(p.id), null);
  pauseNewWork();
  fire(p.id, new Date(Date.now() - 24 * HOUR));
  resumeNewWork();
  runPostponed();
  assert.equal(activeRunId(p.id), null);
});

test('the sweep writes the note only when it changes, never for a short wait, and switches it off when it must', () => {
  const p = keeping('kimi', { planText: '# Plan\n\n- [x] Done\n' });
  const changes = [];
  const listener = (ev) => {
    if (ev.type === 'projects-changed') changes.push(ev);
  };
  bus.on('event', listener);
  try {
    let result = keepGoingSweep();
    assert.deepEqual(result.started, []);
    assert.deepEqual(result.blocked.find((b) => b.id === p.id), { id: p.id, check: 'plan', text: 'Plan is done; it continues when new steps are added.' });
    assert.equal(getProject(p.id).keep_going_note, 'Plan is done; it continues when new steps are added.');
    assert.equal(changes.length, 1);
    keepGoingSweep();
    assert.equal(changes.length, 1, 'the same note: no change');
    // A short wait leaves the note as it is.
    db.prepare('INSERT INTO chat_queue(project_id, text, created_at) VALUES (?, ?, ?)').run(p.id, 'Next', dbNow());
    result = keepGoingSweep();
    assert.equal(result.blocked.find((b) => b.id === p.id).check, 'queued');
    assert.equal(getProject(p.id).keep_going_note, 'Plan is done; it continues when new steps are added.');
    assert.equal(changes.length, 1);
    db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(p.id);
    // A reason to stop switches it off, with the reason as its note.
    addRun(p, { status: 'stopped', startedAt: iso(Date.now() - HOUR), endedAt: iso(Date.now() - HOUR) });
    keepGoingSweep();
    const q = getProject(p.id);
    assert.equal(q.keep_going, false);
    assert.equal(q.keep_going_note, KEEP_GOING_NOTES.stopped);
    assert.equal(changes.length, 2);
    assert.deepEqual(keepGoingSweep().blocked.filter((b) => b.id === p.id), [], 'off: no longer looked at');
  } finally {
    bus.off('event', listener);
  }
  // Status and the Usage page see projects that keep going, with the note.
  const listed = idleProjects([getProject(p.id)]);
  assert.equal(listed[0].keep_going, false);
  assert.equal(listed[0].keep_going_note, KEEP_GOING_NOTES.stopped);
});

// ---------- Real sessions (the fake agents) ----------

test('keep going starts the next plan step: a "continue" session started by Keep going, with its prompt line', async () => {
  const p = keeping();
  brief(p, 'A small shop website.');
  const result = keepGoingSweep();
  assert.deepEqual(result.started, [p.id]);
  assert.ok(activeRunId(p.id), 'a session works');
  // While it works, the next look starts nothing.
  assert.deepEqual(keepGoingSweep().started, []);
  await settle(p);
  const runs = runsOf(p);
  assert.equal(runs.length, 1, `one session: ${JSON.stringify(runs.map((r) => [r.status, r.error]))}`);
  assert.equal(runs[0].trigger, 'continue');
  assert.equal(runs[0].status, 'success');
  assert.equal(runs[0].user_message, null, 'a session without a message: the plan procedure');
  assert.deepEqual([runs[0].started_by_kind, runs[0].started_by, runs[0].started_by_id], [KEEP_GOING_ATTRIBUTION.kind, 'Keep going', 'keep-going']);
  const prompt = kimiPrompts().at(-1).text;
  assert.ok(prompt.includes(KEEP_GOING_LINE), 'the prompt says why it started');
  assert.match(KEEP_GOING_LINE, /^Started automatically because nothing was waiting\. Do the next open plan step\.$/);
  assert.match(prompt, /Shop page/, 'the plan is in the prompt');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status = 'skipped'").get(p.id).n, 0);

  // Right after the session: the gap. After it, the next step.
  assert.equal(keepGoingSweep().blocked.find((b) => b.id === p.id).check, 'gap');
  assert.equal(getProject(p.id).keep_going_note, null, 'a short wait writes no note');
  assert.deepEqual(keepGoingSweep({ now: Date.now() + 3 * MINUTE }).started, [p.id]);
  await settle(p);
  // The most for one day.
  setSetting('keep_going_sessions_per_day', 2);
  const day = keepGoingSweep({ now: Date.now() + 3 * MINUTE }).blocked.find((b) => b.id === p.id);
  assert.equal(day.check, 'per_day');
  assert.equal(getProject(p.id).keep_going_note, 'It did 2 automatic sessions today, the most for one day; it continues tomorrow.');
  assert.equal(runsOf(p).length, 2);
});

test('Stop turns keep going off; turned on again, the next look starts a session', async () => {
  setSetting('keep_going_gap_minutes', 0);
  const p = keeping();
  brief(p, 'A slow page. [fake:slow]');
  assert.deepEqual(keepGoingSweep().started, [p.id]);
  await until(() => activeRunId(p.id), 'the session to start');
  await sleep(300);
  assert.equal(stopRun(p.id), true);
  await settle(p);
  assert.equal(runsOf(p).at(-1).status, 'stopped');
  const result = keepGoingSweep();
  assert.equal(result.blocked.find((b) => b.id === p.id).check, 'stopped');
  let q = getProject(p.id);
  assert.equal(q.keep_going, false);
  assert.equal(q.keep_going_note, 'Turned off because you pressed Stop.');

  brief(p, 'A quick page.');
  q = updateProject(p.id, { keep_going: true });
  assert.equal(q.keep_going_note, null);
  assert.deepEqual(keepGoingSweep().started, [p.id], 'the earlier Stop does not count any more');
  await settle(p);
  assert.deepEqual(runsOf(p).map((r) => [r.trigger, r.status]), [['continue', 'stopped'], ['continue', 'success']]);
});

test('after the no-progress stop, turning keep going on again starts a session', async () => {
  setSetting('keep_going_gap_minutes', 0);
  const now = Date.now();
  const p = keeping();
  brief(p, 'A page.');
  nothing(p, now - 3 * HOUR);
  nothing(p, now - 2 * HOUR);
  nothing(p, now - HOUR);
  assert.deepEqual(keepGoingSweep().started, []);
  let q = getProject(p.id);
  assert.equal(q.keep_going, false);
  assert.equal(q.keep_going_note, 'Stopped: the last 3 automatic sessions changed nothing.');
  q = updateProject(p.id, { keep_going: true });
  assert.deepEqual(keepGoingSweep().started, [p.id]);
  await settle(p);
  assert.equal(runsOf(p).at(-1).status, 'success');
  assert.equal(getProject(p.id).keep_going, true);
});

test('failed sessions in a row turn keep going off, with the problem', async () => {
  setSetting('keep_going_gap_minutes', 0);
  const p = keeping();
  brief(p, 'A page that breaks. [fake:fail]');
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(keepGoingSweep().started, [p.id]);
    await settle(p);
  }
  assert.deepEqual(runsOf(p).map((r) => r.status), ['failed', 'failed']);
  assert.deepEqual(keepGoingSweep().started, []);
  const q = getProject(p.id);
  assert.equal(q.keep_going, false);
  assert.match(q.keep_going_note, /^Turned off after 2 failed sessions in a row\. Last problem: /);
});

test('a continue session that runs out of usage is followed at the next look by one on the agent that takes over', async () => {
  setSetting('keep_going_gap_minutes', 0);
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', ['kimi']);
  const status = await subscriptionStatus('kimi', { refresh: true });
  assert.ok(status.installed && status.loggedIn, `the Kimi fixture should be ready: ${status.message}`);
  const p = keeping('codex');
  brief(p, 'A shop page. [fake:codex-quota-days=1]');
  assert.deepEqual(keepGoingSweep().started, [p.id]);
  await settle(p);
  let runs = runsOf(p);
  assert.deepEqual(runs.map((r) => [r.agent, r.trigger, r.status]), [['codex', 'continue', 'limit_reached']]);
  assert.match(runs[0].error, /usage limit/);
  // A usage limit is no reason to stop: the next look continues on the agent that takes over.
  assert.deepEqual(keepGoingSweep().started, [p.id]);
  await settle(p);
  runs = runsOf(p);
  assert.deepEqual(runs.map((r) => [r.agent, r.trigger, r.status]), [['codex', 'continue', 'limit_reached'], ['kimi', 'continue', 'success']]);
  assert.equal(runs[1].started_by, 'Keep going');
  const q = getProject(p.id);
  assert.equal(q.keep_going, true);
  assert.equal(q.home_agent, 'codex', 'Kimi does the work of the ChatGPT project for now');
});

test('at most this many automatic sessions at once, in the whole app', async () => {
  setSetting('keep_going_max_parallel', 2);
  const projects = [keeping(), keeping(), keeping()];
  for (const p of projects) brief(p, 'A slow page. [fake:slow]');
  const result = keepGoingSweep();
  assert.equal(result.started.length, 2);
  const waiting = projects.find((p) => !result.started.includes(p.id));
  assert.deepEqual(result.blocked.find((b) => b.id === waiting.id), { id: waiting.id, check: 'parallel', text: 'Other projects keep going now (at most 2 at once).' });
  assert.equal(getProject(waiting.id).keep_going_note, null, 'a short wait writes no note');
  for (const id of result.started) {
    await until(() => activeRunId(id), 'the session to start');
    stopRun(id);
  }
  for (const p of projects) await settle(p);
});

test('a project that becomes idle, and the timer, start the next look', async () => {
  setSetting('keep_going_gap_minutes', 0);
  // The timer is far away: only the "project-idle" event can start this one.
  process.env.RUNNER_KEEP_GOING_TICK_MS = String(HOUR);
  startKeepGoing();
  const p = project();
  plan(p, OPEN_PLAN);
  brief(p, 'A small page.');
  sendMessage(p.id, '[fake:wait=300] [fake:echo] first', {});
  updateProject(p.id, { keep_going: true });
  const run = await until(() => db.prepare("SELECT * FROM runs WHERE project_id = ? AND trigger = 'continue'").get(p.id), 'keep going to start after the chat session');
  assert.equal(run.started_by, 'Keep going');
  assert.equal(runsOf(p)[0].trigger, 'chat', 'the message went first');
  setProjectFields(p.id, { keep_going: 0 });
  await settle(p);
  stopKeepGoing();

  // A look every RUNNER_KEEP_GOING_TICK_MS.
  process.env.RUNNER_KEEP_GOING_TICK_MS = '150';
  try {
    startKeepGoing();
    const q = keeping();
    brief(q, 'Another page.');
    await until(() => db.prepare("SELECT 1 FROM runs WHERE project_id = ? AND trigger = 'continue'").get(q.id), 'the timer to start a session');
    setProjectFields(q.id, { keep_going: 0 });
    await settle(q);
  } finally {
    stopKeepGoing();
    delete process.env.RUNNER_KEEP_GOING_TICK_MS;
  }
});

test('while a keep going session works, a scheduled session does not start and writes no skipped row', async () => {
  const { removeSchedule, startScheduler } = await import('../src/scheduler.js');
  const p = keeping('kimi', { data: { enabled: true } });
  brief(p, 'A slow page. [fake:slow]');
  // The app was closed for 3 hours: the schedule's missed session is caught up 10 seconds after the start.
  setSetting('catch_up_missed', true);
  setSetting('heartbeat', iso(Date.now() - 3 * HOUR));
  try {
    startScheduler();
    assert.deepEqual(keepGoingSweep().started, [p.id]);
    await sleep(10_800);
    assert.ok(activeRunId(p.id), 'the keep going session still works');
    assert.deepEqual(db.prepare('SELECT trigger, status FROM runs WHERE project_id = ?').all(p.id).map((r) => [r.trigger, r.status]), [['continue', 'running']]);
  } finally {
    for (const { id } of db.prepare('SELECT id FROM projects').all()) removeSchedule(id);
    setProjectFields(p.id, { enabled: 0 });
    stopRun(p.id);
    await settle(p);
  }
});

test('after a restart, an interrupted keep going session is not resumed: the next look decides, with every check', async () => {
  // The probe of the review: Kimi is out, Claude would take over, but keep going must not use paid agents.
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', ['claude']);
  setSetting('api_key', 'sk-ant-test-keep-going');
  setSetting('keep_going_paid', false);
  setSetting('keep_going_gap_minutes', 0);
  // Other tests left interrupted sessions of their own projects: the restart would resume those too.
  db.prepare("UPDATE runs SET status = 'failed' WHERE status = 'interrupted'").run();
  const t0 = Date.now() - MINUTE;
  const on = keeping('kimi', { sinceMs: t0 - HOUR });
  const off = keeping('kimi', { sinceMs: t0 - HOUR });
  setProjectFields(off.id, { keep_going: 0 });
  const interrupted = (p) => addRun(p, { trigger: 'continue', status: 'interrupted', error: 'Interrupted by restart.', startedAt: iso(t0), endedAt: iso(t0 + 30_000) });
  const runOn = interrupted(on);
  const runOff = interrupted(off);
  db.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'kimi'").run(Date.now() + 5 * HOUR);
  assert.equal(why(on).text, KEEP_GOING_NOTES.paid, 'keep going itself would not start Claude');

  recoverInterruptedRuns();
  for (const [p, id] of [[on, runOn], [off, runOff]]) {
    assert.equal(activeRunId(p.id), null, 'nothing resumed');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE restart_from = ?').get(id).n, 0);
    const row = db.prepare('SELECT status, error, end_reason FROM runs WHERE id = ?').get(id);
    assert.deepEqual([row.status, row.error], ['limit_reached', KEEP_GOING_RESTARTED]);
    assert.equal(row.end_reason, 'interrupted', 'integration: the activity log counts it as ended by the restart');
    assert.deepEqual(runsOf(p).map((r) => r.id), [id], 'no other session');
  }
  // A second restart leaves it as it is.
  recoverInterruptedRuns();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id IN (?, ?)').get(on.id, off.id).n, 2);
  // The next look: the paid rule holds it back; the ended session does not count as a failure or as "no progress".
  const result = keepGoingSweep();
  assert.deepEqual(result.started, []);
  assert.deepEqual(result.blocked.find((b) => b.id === on.id), { id: on.id, check: 'paid', text: KEEP_GOING_NOTES.paid });
  assert.equal(getProject(on.id).keep_going, true);
  assert.equal(result.blocked.find((b) => b.id === off.id), undefined, 'keep going is off there');

  // Kimi is back: the next look starts a fresh session, on Kimi.
  db.prepare("UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE agent = 'kimi'").run();
  brief(on, 'A small page.');
  assert.deepEqual(keepGoingSweep().started, [on.id]);
  await settle(on);
  const runs = runsOf(on);
  assert.deepEqual(runs.map((r) => [r.agent, r.trigger, r.status, r.restart_from]), [['kimi', 'continue', 'limit_reached', null], ['kimi', 'continue', 'success', null]]);
});

test('after a restart, a message handed to a keep going session is resumed as before', async () => {
  db.prepare("UPDATE runs SET status = 'failed' WHERE status = 'interrupted'").run();
  const p = keeping();
  brief(p, 'A small page.');
  const t0 = Date.now() - MINUTE;
  const id = addRun(p, { trigger: 'continue', status: 'interrupted', error: 'Interrupted by restart.', startedAt: iso(t0), endedAt: iso(t0 + 30_000) });
  db.prepare("INSERT INTO run_logs(run_id, seq, ts, type, content) VALUES (?, 1, ?, 'user', ?)").run(id, iso(t0 + 10_000), 'Also add a footer.');
  recoverInterruptedRuns();
  const resumed = await until(() => db.prepare('SELECT * FROM runs WHERE restart_from = ?').get(id), 'the message to be resumed');
  assert.equal(resumed.trigger, 'continue');
  await settle(p);
  assert.equal(db.prepare('SELECT status FROM runs WHERE id = ?').get(id).status, 'interrupted', 'its resume replaces it');
});

test('a session starts only on the agent the checks approved: when another one would do it now, nothing starts', async () => {
  // Kimi rests for another hour. At the look's time (two hours on) the checks see Kimi; at the real start Claude
  // would take over, which the paid rule forbids.
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', ['claude']);
  setSetting('api_key', 'sk-ant-test-keep-going');
  setSetting('keep_going_gap_minutes', 0);
  const p = keeping();
  brief(p, 'A small page.');
  db.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'kimi'").run(Date.now() + HOUR);
  const later = Date.now() + 2 * HOUR;
  assert.equal(why(p, later), null, 'Kimi is back by then');
  const result = keepGoingSweep({ now: later });
  assert.deepEqual(result.started, []);
  const changed = result.blocked.find((b) => b.id === p.id);
  assert.equal(changed.check, 'agent_changed');
  assert.equal(changed.text, 'Claude would do this session instead of Kimi; keep going looks again at its next check.');
  assert.deepEqual(runsOf(p), [], 'no session, no skipped row');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?').get(p.id).n, 0);
  assert.equal(getProject(p.id).keep_going_note, null, 'a short wait: no note');
  assert.equal(getProject(p.id).agent, 'kimi', 'no swap to Claude');
  // startRun itself: the same agent starts as usual.
  db.prepare("UPDATE agent_accounts SET rest_until = NULL, reset_known = 0 WHERE agent = 'kimi'").run();
  const r = startRun(p.id, 'continue', { attribution: KEEP_GOING_ATTRIBUTION, onlyAgent: 'kimi' });
  assert.equal(r.status, 'running');
  await settle(p);
});

// ---------- The pages ----------

test('the pages: the Setup toggle with its note, and the Usage page\'s idle projects with Continue the plan', async () => {
  const { keepGoingFieldHtml, idleProjectsHtml } = await import('../public/js/idle.js');
  const settings = { keep_going_sessions_per_day: 5, keep_going_max_failures: 3 };
  let html = keepGoingFieldHtml({ agent: 'kimi', keep_going: true, keep_going_note: 'Plan is done; it continues when new steps are added.' }, settings);
  assert.match(html, /<input type="checkbox" name="keep_going" checked\/> When nothing is waiting, continue the plan by itself/);
  assert.match(html, /Kimi does the next open step of the plan, up to 5 sessions a day\./);
  assert.match(html, /after 3 failed sessions in a row/);
  assert.match(html, /data-keep-going-note>Plan is done; it continues when new steps are added\.</);
  assert.doesNotMatch(html, /pull request|costs money/);
  html = keepGoingFieldHtml({ agent: 'claude', keep_going: false, github_repo: 'me/shop' }, settings, { disabled: false });
  assert.doesNotMatch(html, /name="keep_going" checked/);
  assert.match(html, /Each session updates the pull request\./);
  assert.match(html, /Claude costs money/);
  assert.match(keepGoingFieldHtml({ agent: 'kimi', keep_going: true }, settings, { disabled: true }), /name="keep_going" disabled\/>/);

  const now = Date.parse('2026-12-07T12:00:00Z');
  assert.match(idleProjectsHtml([], now), /<h2>Idle projects<\/h2>.*No project is idle right now\./s);
  html = idleProjectsHtml([
    { id: 4, name: 'Shop', agent: 'kimi', idle_since: '2026-12-07T09:00:00Z', idle_reason: 'waiting for a task', open_plan_steps: 3, keep_going: true, keep_going_note: null },
    { id: 5, name: 'Old <b>', agent: 'gemini', idle_since: null, idle_reason: 'plan is done', open_plan_steps: 0, keep_going: false, keep_going_note: 'Turned off because you pressed Stop.', run_blocked_reason: 'Gemini was removed' },
  ], now);
  assert.match(html, /<details>\s*<summary>.*Idle projects.*2 projects with nothing to do now.*<\/summary>/s, 'folded, so the numbers below stay in sight');
  assert.match(html, /<td><a href="#\/project\/4">Shop<\/a>/);
  assert.match(html, />3 h</);
  assert.match(html, /data-continue="4"[^>]*>Continue the plan</);
  assert.doesNotMatch(html, /data-continue="5"/, 'no button for a project that cannot run');
  assert.match(html, /Off: Turned off because you pressed Stop\./);
  assert.match(html, /Old &lt;b&gt;/);
});

test('the Setup tab follows keep going: after Save, Stop or a new note, without undoing an unsaved change', async () => {
  const { keepGoingFieldHtml, syncKeepGoingField } = await import('../public/js/idle.js');
  assert.match(keepGoingFieldHtml({ agent: 'kimi', keep_going: true }, {}), /<div class="field-msg" data-keep-going-note hidden><\/div>/, 'an empty note, hidden, ready for one');
  const form = (checked, { disabled = false } = {}) => {
    const box = { checked, disabled };
    const note = { textContent: '', hidden: true };
    return { box, note, querySelector: (selector) => (selector === 'input[name="keep_going"]' ? box : selector === '[data-keep-going-note]' ? note : null) };
  };
  // Shown on; Stop turned it off in the app, with its note.
  let f = form(true);
  let saved = syncKeepGoingField(f, { keep_going: false, keep_going_note: KEEP_GOING_NOTES.stopped }, true);
  assert.equal(f.box.checked, false);
  assert.equal(saved, false, 'ticking it again is a change that Save sends');
  assert.deepEqual([f.note.textContent, f.note.hidden], [KEEP_GOING_NOTES.stopped, false]);
  // A new note while it stays on; then no note.
  f = form(true);
  saved = syncKeepGoingField(f, { keep_going: true, keep_going_note: 'Plan is done; it continues when new steps are added.' }, true);
  assert.deepEqual([f.box.checked, saved, f.note.hidden], [true, true, false]);
  syncKeepGoingField(f, { keep_going: true, keep_going_note: null }, saved);
  assert.deepEqual([f.note.textContent, f.note.hidden], ['', true]);
  // The owner ticked it and has not saved yet: the box stays ticked, the saved value follows the app.
  f = form(true);
  saved = syncKeepGoingField(f, { keep_going: false, keep_going_note: null }, false);
  assert.deepEqual([f.box.checked, saved], [true, false]);
  // The owner unticked it while the app turned it off meanwhile: nothing left to send.
  f = form(false);
  saved = syncKeepGoingField(f, { keep_going: false, keep_going_note: KEEP_GOING_NOTES.noProgress }, true);
  assert.deepEqual([f.box.checked, saved, f.note.textContent], [false, false, KEEP_GOING_NOTES.noProgress]);
  // A project that cannot run: the box stays off and disabled, and Save never sends it.
  f = form(false, { disabled: true });
  assert.equal(syncKeepGoingField(f, { keep_going: true }, false), false);
  assert.equal(f.box.checked, false);

  // The page calls it after Save and on every live update of the project while the Setup tab is open.
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(appJs, /form\.syncKeepGoing = \(fresh\) => \{\r?\n\s+if \(fresh\?\.id === p\.id\) savedKeepGoing = syncKeepGoingField\(form, fresh, savedKeepGoing\);/);
  assert.match(appJs, /await refreshProjectHeader\(\);\r?\n.*\r?\n\s+if \(!stale\(\)\) form\.syncKeepGoing\(state\.project\);/);
  assert.match(appJs, /if \(tab === 'setup'\) \$\('#setup-form'\)\?\.syncKeepGoing\?\.\(p\);\r?\n\s+if \(!content \|\| state\.editing\) return;/, 'before the check for an edit in progress');
});

test('Continue the plan sends the chat\'s standard continue message, and the toast says what happened', async () => {
  const { CONTINUE_PLAN_MESSAGE, continuePlan } = await import('../public/js/idle.js');
  assert.equal(CONTINUE_PLAN_MESSAGE, 'Continue with the next step of the plan.');
  const chatJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'chat.js'), 'utf8');
  assert.match(chatJs, /\['Continue the plan', CONTINUE_PLAN_MESSAGE\]/, 'the chat suggestion sends the same message');
  const sent = [];
  const reply = (r) => async (...args) => {
    sent.push(args);
    return r;
  };
  assert.equal(await continuePlan(4, reply({ status: 'running', runId: 9 })), 'Sent: the agent continues the plan.');
  assert.deepEqual(sent[0], ['POST', '/api/projects/4/chat', { message: CONTINUE_PLAN_MESSAGE }]);
  assert.equal(await continuePlan(4, reply({ queued: true, item: { id: 3 } })), 'Sent: it waits in the queue.');
  assert.equal(await continuePlan(4, reply({ status: 'waiting', note: 'Waiting for Kimi to be back (until today 17:30).' })), 'Waiting for Kimi to be back (until today 17:30).');
});
