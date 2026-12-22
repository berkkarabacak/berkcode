// feat/agent-stand-in: when a project's agent is out of usage or credit, another agent takes its new work, or the work
// waits until an agent can do it. Fake agents only (test/fixtures); no real CLI and no real OpenRouter.
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import yauzl from 'yauzl';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { desktopScriptAuth } from './fixtures/mcp-auth.mjs';
import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-stand-in-'));
const agyHome = path.join(tmp, 'agy');
fs.mkdirSync(path.join(agyHome, 'antigravity-cli'), { recursive: true });
fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
const fakeAgents = {
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, fixture('fake-agy.mjs')]),
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
  // Nothing listens there: OpenRouter is never reached for real.
  RUNNER_OPENROUTER_BASE_URL: 'http://127.0.0.1:9/api/v1',
};
Object.assign(process.env, fakeAgents, {
  RUNNER_DATA_DIR: path.join(tmp, 'data'),
  RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  RUNNER_SERVER: '',
  RUNNER_CODEX_HOME: path.join(tmp, 'main-codex'),
  KIMI_CODE_HOME: path.join(tmp, 'main-kimi'),
  RUNNER_ANTIGRAVITY_HOME: agyHome,
  HOME: path.join(tmp, 'home'),
  FAKE_CODEX_STATE: tmp,
  FAKE_KIMI_STATE: tmp,
  FAKE_AGY_STATE: tmp,
  RUNNER_KIMI_QUIET_MS: '100',
});
delete process.env.RUNNER_AUTO_STAND_IN;

const { accountsFor, addAccount, removeAccount, restAccount, subscriptionStatus } = await import('../src/accounts.js');
const { db } = await import('../src/db.js');
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, getProject, setProjectFields, swapProjectAgent, swapProjectHome, updateProject, currentMonthKey } = await import('../src/projects.js');
const runner = await import('../src/runner.js');
const { activeRunId, queuedMessages, queueDelivery, recoverInterruptedRuns, releaseWaitingForAgent, sendMessage, startRun } = runner;
const { getSetting, setSetting } = await import('../src/settings.js');
const availability = await import('../src/availability.js');
const {
  HELD_WAITING_PREFIX, agentAvailability, agentCandidateReady, agentHold, availabilityFacts, clearCreditHold, pickStandIn,
  plannedAgent, setCreditHold, turnAgentBackOn, untilText,
} = availability;
const { availabilityTick, outageText, newProjectNote, projectsOnStandIn, standInText } = availability;
const { bus } = await import('../src/events.js');
const { taskLevelFacts, resolveLevel, paidAgentStatus } = await import('../src/taskLevels.js');
const { invalidateKimiStatus } = await import('../src/agents/kimiInfo.js');
const { invalidateAntigravityStatus } = await import('../src/agents/antigravityInfo.js');
const { makeBackup } = await import('../src/backup.js');
// Integration with feat/activity-log: why a session ended, in the activity history.
const { endReasonOf } = await import('../src/dailyStats.js');

const app = express();
app.use(express.json());
mountMemoryMcp(app);
const memoryServer = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
setServerPort(memoryServer.address().port);

const HOUR = 3_600_000;
const MINUTE = 60_000;
let projectCount = 0;

after(async () => {
  for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM runs WHERE status = 'running'").get(); i++) await sleep(50);
  await new Promise((resolve) => memoryServer.close(resolve));
  db.close();
  removeFolder(tmp);
});

beforeEach(() => {
  setSetting('auto_stand_in', true);
  setSetting('stand_in_order', ['codex', 'antigravity', 'kimi']);
  setSetting('switch_accounts_on_limit', false);
  setSetting('budget_paused_month', '');
  db.exec('DELETE FROM agent_holds');
  db.exec('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0, rest_minutes = NULL');
});

function project(agent, data = {}) {
  const name = `${agent}-${++projectCount}`;
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ agent, name, folder, timezone: 'UTC', schedule: { type: 'interval', minutes: 30 }, ...data });
}

/** Every account of `agent` rests until `until` (epoch ms). */
function rest(agent, until, known = true) {
  db.prepare('UPDATE agent_accounts SET rest_until = ?, reset_known = ? WHERE agent = ?').run(until, Number(known), agent);
}

/** Known installed and signed in: what the status pages and the watcher leave in the cache. */
async function ready(...agents) {
  for (const agent of agents) {
    const status = await subscriptionStatus(agent, { refresh: true });
    assert.ok(status.installed && status.loggedIn, `${agent} fixture should be ready: ${status.message}`);
  }
}

const runsOf = (p) => db.prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY id').all(p.id);
const logsOf = (run) => db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(run.id);
/** What the owner's side said in these sessions, in order. */
const userTexts = (runs) => runs.flatMap((r) => logsOf(r).filter((l) => l.type === 'user').map((l) => l.content));
const kimiPrompts = () => {
  const file = path.join(tmp, 'prompts.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

/** Waits until the project has had no session for a while (queued messages start 300 ms after a run ends). */
async function settle(p, quietMs = 900) {
  const deadline = Date.now() + 45_000;
  let quietSince = null;
  while (Date.now() < deadline) {
    if (activeRunId(p.id)) quietSince = null;
    else if (quietSince == null) quietSince = Date.now();
    else if (Date.now() - quietSince >= quietMs) return runsOf(p);
    await sleep(40);
  }
  throw new Error(`project ${p.name} did not settle`);
}

test('availability: each reason, an empty status cache, credit holds that double, and the time words', async () => {
  const now = Date.now();
  // Nothing known about Kimi yet: an empty cache never takes an agent off work.
  invalidateKimiStatus(undefined);
  assert.equal(agentAvailability('kimi', now).available, true);
  assert.equal(agentCandidateReady('kimi', now), false, 'no cached status: not a stand-in yet');

  rest('codex', now + 2 * HOUR, true);
  assert.deepEqual(agentAvailability('codex', now), { available: false, reason: 'usage', until: now + 2 * HOUR, until_known: true, detail: null });
  rest('codex', now + HOUR, false);
  assert.equal(agentAvailability('codex', now).until_known, false);
  assert.equal(agentAvailability('codex', now + HOUR + 1).available, true, 'a rest ends by itself');

  setSetting('budget_paused_month', currentMonthKey());
  const cap = agentAvailability('claude', now);
  assert.equal(cap.reason, 'cap');
  assert.equal(new Date(cap.until).getDate(), 1);
  assert.ok(cap.until > now && cap.until_known);
  setSetting('budget_paused_month', '');
  assert.equal(agentAvailability('claude', now).available, true, 'no key is not an availability reason');

  const first = setCreditHold('openrouter', { detail: 'No credit' }, now);
  assert.equal(first.hold_minutes, 360);
  assert.deepEqual(
    { ...agentAvailability('openrouter', now), detail: undefined },
    { available: false, reason: 'credit', until: now + 360 * MINUTE, until_known: false, detail: undefined }
  );
  assert.equal(setCreditHold('openrouter', {}, now + MINUTE).hold_minutes, 360, 'a hold that is on is kept');
  assert.equal(agentAvailability('openrouter', now + 361 * MINUTE).available, true, 'a hold ends by itself');
  assert.equal(clearCreditHold('openrouter'), true);
  assert.equal(setCreditHold('openrouter', {}, now + 2 * HOUR).hold_minutes, 720, 'a new hold within a day doubles');
  clearCreditHold('openrouter');
  assert.equal(setCreditHold('openrouter', {}, now + 3 * HOUR).hold_minutes, 1440);
  clearCreditHold('openrouter');
  assert.equal(setCreditHold('openrouter', {}, now + 4 * HOUR).hold_minutes, 1440, 'at most a day');
  clearCreditHold('openrouter');
  const events = db.prepare("SELECT * FROM agent_events WHERE agent = 'openrouter' AND kind = 'credit_out'").all();
  assert.equal(events.length, 4);
  assert.ok(events.every((e) => !Number.isNaN(Date.parse(e.at)) && e.at.endsWith('Z')));
  // OpenAI refusing coding agents is the same hold (a later one doubles), written as its own event for the report.
  assert.equal(setCreditHold('openai', { reason: 'refused' }, now).hold_minutes, 360);
  clearCreditHold('openai');
  assert.equal(setCreditHold('openai', {}, now + HOUR).hold_minutes, 720, 'a credit hold after a refusal doubles');
  clearCreditHold('openai');
  const openAiEvents = db.prepare("SELECT kind FROM agent_events WHERE agent = 'openai' AND kind IN ('credit_out', 'refused_out') ORDER BY id").all();
  assert.deepEqual(openAiEvents.map((e) => e.kind), ['refused_out', 'credit_out']);

  const facts = availabilityFacts(now);
  assert.deepEqual(facts.map((f) => f.agent), ['codex', 'antigravity', 'kimi', 'openai', 'claude', 'openrouter']);
  assert.deepEqual(Object.keys(facts[0]).sort(), ['agent', 'available', 'reason', 'takes_new_work_instead', 'until', 'until_known']);

  const at = Date.UTC(2026, 11, 10, 9, 0);
  assert.equal(untilText(at, 'UTC', Date.UTC(2026, 11, 10, 7, 0)), 'today 09:00');
  assert.equal(untilText(at, 'UTC', Date.UTC(2026, 11, 9, 20, 0)), 'tomorrow 09:00');
  assert.equal(untilText(at, 'UTC', Date.UTC(2026, 11, 7, 20, 0)), 'Thu 10 Dec, 09:00');
  assert.equal(availability.waitingText('codex', { reason: 'usage', until: at, until_known: true }, 'UTC', Date.UTC(2026, 11, 7)),
    'Waiting for ChatGPT: out of usage until Thu 10 Dec, 09:00.');
  assert.ok(availability.waitingText('openrouter', { reason: 'credit', until: at }, 'UTC').startsWith(`${HELD_WAITING_PREFIX}credit: OpenRouter is out of credit`));
  assert.equal(availability.waitingText('openai', { reason: 'refused', until: at }, 'UTC', Date.UTC(2026, 11, 7)),
    'Waiting for OpenAI API: not allowed to run coding agents (the app tries again Thu 10 Dec, 09:00).');
  assert.equal(availability.reasonWords('refused'), 'not allowed to run coding agents');
});

test('a rest that ends within 5 minutes waits; a longer one goes to another agent', async () => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const p = project('codex');
  const now = Date.UTC(2026, 11, 10, 12);
  for (const [at, expected] of [[now, 'today 12:03'], [Date.UTC(2026, 11, 10, 23, 58), 'tomorrow 00:01']]) {
    rest('codex', at + 3 * MINUTE);
    const short = plannedAgent(getProject(p.id), at);
    assert.equal(short.swap, 'none');
    assert.equal(short.waiting.agent, 'codex');
    assert.equal(short.waiting.text, `Waiting for ChatGPT: out of usage until ${expected}.`);
  }
  rest('codex', now + 30 * MINUTE);
  const long = plannedAgent(getProject(p.id), now);
  assert.equal(long.swap, 'stand_in');
  assert.equal(long.agent, 'kimi');
  assert.equal(long.effort, 'max', "the stand-in's default effort");
  assert.equal(long.waiting, null);
  setSetting('auto_stand_in', false);
  assert.deepEqual(plannedAgent(getProject(p.id), now), { agent: 'codex', model: null, effort: 'high', swap: 'none', waiting: null }, 'turned off: as before');
});

test('pickStandIn follows the task level, then the order; paid agents only when added', async () => {
  await ready('codex', 'kimi', 'antigravity');
  const now = Date.now();
  rest('codex', now + 2 * HOUR);
  const plain = project('codex');
  assert.equal(pickStandIn(getProject(plain.id), now).agent, 'antigravity', 'the order: ChatGPT (its own), Antigravity, Kimi');
  const easy = project('codex', { task_level: 'easy' });
  assert.equal(getProject(easy.id).task_level, 'easy');
  assert.equal(pickStandIn(getProject(easy.id), now).agent, 'kimi', "easy work's agent comes first");
  rest('codex', null);
  const hard = project('antigravity', { task_level: 'hard' });
  assert.deepEqual(pickStandIn(getProject(hard.id), now), { agent: 'codex', model: null, effort: 'high' }, "the level's model and effort");

  setSetting('api_key', 'sk-ant-fixture-never-used');
  try {
    setSetting('stand_in_order', ['kimi']);
    rest('codex', now + 2 * HOUR);
    rest('kimi', now + 2 * HOUR);
    assert.equal(pickStandIn(getProject(plain.id), now), null, 'Claude costs money: not without the owner adding it');
    setSetting('stand_in_order', ['kimi', 'claude']);
    assert.equal(pickStandIn(getProject(plain.id), now).agent, 'claude');
    setSetting('stand_in_order', []);
    assert.equal(pickStandIn(getProject(plain.id), now), null);
  } finally {
    setSetting('api_key', '');
  }
});

test('when the agent picked to take over fails its check, the app plans once more', async () => {
  await ready('kimi', 'antigravity');
  setSetting('stand_in_order', ['kimi', 'antigravity']);
  const p = project('codex');
  rest('codex', Date.now() + 2 * HOUR, true);
  const probed = [];
  // Kimi turns out to be signed out: its check finds that (here: its status is forgotten) and fails.
  const probe = async (agent) => {
    probed.push(agent);
    if (agent === 'kimi') {
      invalidateKimiStatus(undefined);
      throw new Error('Kimi is not signed in.');
    }
  };
  const plan = await availability.planWithReadyAgent(getProject(p.id), probe);
  assert.deepEqual(probed, ['kimi', 'antigravity']);
  assert.deepEqual([plan.swap, plan.agent, plan.waiting], ['stand_in', 'antigravity', null]);

  // No other agent left: the message waits instead of failing.
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const waits = await availability.planWithReadyAgent(getProject(p.id), probe);
  assert.equal(waits.waiting.agent, 'codex');

  // The project's own agent keeps its error, as before.
  rest('codex', null);
  await assert.rejects(availability.planWithReadyAgent(getProject(p.id), async () => { throw new Error('ChatGPT is not signed in.'); }), /ChatGPT is not signed in/);
  await ready('kimi');
});

test('another agent takes the work at session start, in the same conversation, with a hand-over', async () => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const p = project('codex');
  const first = sendMessage(p.id, 'Remember the blue door. [fake:echo] noted');
  const [own] = await settle(p);
  assert.equal(own.id, first.runId);
  assert.equal(own.agent, 'codex');
  assert.equal(own.status, 'success');

  rest('codex', Date.now() + 2 * 86_400_000, true);
  const second = sendMessage(p.id, 'Continue the work.');
  assert.equal(second.status, 'running');
  const runs = await settle(p);
  const stand = runs.at(-1);
  assert.equal(stand.id, second.runId);
  assert.equal(stand.agent, 'kimi');
  assert.equal(stand.status, 'success', stand.error);
  assert.equal(stand.conversation_id, own.conversation_id, 'same conversation');
  assert.equal(stand.session_mode, 'fresh (agent changed)');
  const note = logsOf(stand).find((l) => l.type === 'system' && /out of usage/.test(l.content));
  assert.match(note.content, /^ChatGPT is out of usage until .+\. Kimi does this project's new work until then\.$/);
  const prompt = kimiPrompts().filter((row) => row.text.includes('Continue the work.')).at(-1).text;
  assert.match(prompt, /# Continuing with a new agent session/);
  assert.match(prompt, /Remember the blue door/);
  const now = getProject(p.id);
  assert.equal(now.agent, 'kimi');
  assert.equal(now.home_agent, 'codex');
  assert.equal(now.home_effort, 'high');
  assert.ok(now.stand_in_since);
  assert.equal(now.fresh_pending, false);
  assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE kind = 'stand_in' AND project_id = ? AND agent = 'kimi'").get(p.id));
});

test("after a swap, a first session of the other agent that saved nothing does not lose the chat's hand-over", async () => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const kimiCommand = process.env.RUNNER_KIMI_COMMAND;
  for (const [how, cutShort, broken] of [
    ['stopped at once', async (p) => {
      for (let i = 0; i < 100 && !activeRunId(p.id); i++) await sleep(20);
      await sleep(150);
      runner.stopRun(p.id);
    }],
    // Kimi's program ends at once: the session fails before it has started.
    ['failed before any step', async () => {}, JSON.stringify([process.execPath, '-e', 'process.exit(3)'])],
  ]) {
    rest('codex', null);
    const p = project('codex');
    sendMessage(p.id, `Remember the red roof (${how}). [fake:echo] noted`);
    const [own] = await settle(p);
    assert.equal(own.agent, 'codex');
    rest('codex', Date.now() + 2 * 86_400_000, true);
    if (broken) process.env.RUNNER_KIMI_COMMAND = broken;
    let cut;
    try {
      sendMessage(p.id, 'Paint it. [fake:wait=5000] [fake:echo] painted');
      await cutShort(p);
      cut = (await settle(p)).at(-1);
    } finally {
      process.env.RUNNER_KIMI_COMMAND = kimiCommand;
    }
    assert.equal(cut.agent, 'kimi', how);
    assert.notEqual(cut.status, 'success', `${how}: ${cut.status}`);
    assert.equal(cut.conversation_id, own.conversation_id, how);
    assert.equal(getProject(p.id).session_id, null, `${how}: Kimi has no session to continue`);
    runner.clearQueue(p.id);

    sendMessage(p.id, `Which roof was it (${how})? [fake:echo] red`);
    const next = (await settle(p)).at(-1);
    assert.equal(next.agent, 'kimi', how);
    assert.equal(next.status, 'success', `${how}: ${next.error}`);
    assert.equal(next.conversation_id, own.conversation_id, `${how}: the same conversation`);
    assert.equal(next.session_mode, 'fresh (agent changed)', how);
    assert.ok(logsOf(next).some((l) => l.type === 'system' && l.content === "Kimi does this project's new work, continuing from ChatGPT."), how);
    const prompt = kimiPrompts().filter((row) => row.text.includes(`Which roof was it (${how})?`)).at(-1).text;
    assert.match(prompt, /# Continuing with a new agent session/, how);
    assert.match(prompt, /Remember the red roof/, `${how}: the hand-over has ChatGPT's part of the chat`);
    // Once Kimi's own session worked, its next session continues it as usual.
    sendMessage(p.id, `Thanks (${how}). [fake:echo] welcome`);
    const later = (await settle(p)).at(-1);
    assert.equal(later.conversation_id, own.conversation_id, how);
    assert.equal(later.session_mode, 'resumed', how);
  }
});

test("the project's own agent takes its work back after 10 + 30 minutes, or at once when turned back on", async () => {
  await ready('kimi');
  const p = project('codex');
  swapProjectAgent(p.id, { agent: 'kimi' });
  const away = getProject(p.id);
  const since = Date.parse(away.stand_in_since);
  const restEnd = since + HOUR;
  rest('codex', restEnd, true);
  assert.equal(plannedAgent(away, restEnd - MINUTE).swap, 'none', 'still out: Kimi keeps the work');
  assert.equal(plannedAgent(away, restEnd + 5 * MINUTE).swap, 'none', 'back for only 5 minutes');
  const home = plannedAgent(away, restEnd + 11 * MINUTE);
  assert.deepEqual(home, { agent: 'codex', model: null, effort: 'high', swap: 'home', waiting: null });
  rest('codex', since + 5 * MINUTE, true);
  assert.equal(plannedAgent(away, since + 20 * MINUTE).swap, 'none', 'the other agent had it for less than 30 minutes');

  rest('codex', Date.now() + 2 * HOUR, true);
  setProjectFields(p.id, { stand_in_since: new Date(Date.now() - 1000).toISOString() });
  assert.equal(plannedAgent(getProject(p.id)).swap, 'none');
  turnAgentBackOn('codex');
  assert.equal(accountsFor('codex').every((a) => a.rest_until == null), true);
  assert.equal(plannedAgent(getProject(p.id)).swap, 'home', 'Turn back on now skips the waits');
  const r = sendMessage(p.id, 'Back to you. [fake:echo] hi');
  assert.equal(r.status, 'running');
  const [run] = await settle(p);
  assert.equal(run.agent, 'codex');
  assert.equal(run.status, 'success', run.error);
  assert.ok(logsOf(run).some((l) => l.type === 'system' && /ChatGPT is available again, so it takes this project's work back from Kimi/.test(l.content)));
  const back = getProject(p.id);
  assert.equal(back.agent, 'codex');
  assert.equal(back.home_agent, null);
  assert.equal(back.stand_in_since, null);
  assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE kind = 'back_home' AND project_id = ?").get(p.id));
  assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE kind = 'turned_on' AND agent = 'codex'").get());
});

test('a round trip keeps the budget, provider choice, model and effort; edits while away are for the own agent', () => {
  const p = project('codex', { model: 'gpt-fixture', effort: 'medium', fresh_every: 4 });
  setProjectFields(p.id, { session_id: 'thread-1', runs_on_session: 2 });
  swapProjectAgent(p.id, { agent: 'kimi', model: null, effort: null });
  let now = getProject(p.id);
  assert.deepEqual([now.agent, now.model, now.effort, now.session_id, now.runs_on_session], ['kimi', null, 'max', null, 0]);
  assert.deepEqual([now.home_agent, now.home_model, now.home_effort], ['codex', 'gpt-fixture', 'medium']);
  swapProjectAgent(p.id, { agent: 'antigravity' });
  assert.equal(getProject(p.id).home_agent, 'codex', 'a second stand-in keeps the own agent');
  updateProject(p.id, { model: 'gpt-other', effort: 'low' });
  now = getProject(p.id);
  assert.deepEqual([now.model, now.home_model, now.home_effort], [null, 'gpt-other', 'low']);
  swapProjectHome(p.id);
  now = getProject(p.id);
  assert.deepEqual(
    [now.agent, now.model, now.effort, now.fresh_every, now.home_agent, now.home_model, now.home_effort, now.stand_in_since],
    ['codex', 'gpt-other', 'low', 4, null, null, null, null]
  );

  // The budget and the provider choice belong to OpenRouter: they stay on the project while Kimi stands in.
  const paid = project('openrouter', { model: 'vendor/model-fixture', budget_usd: 3, provider_sort: 'price' });
  swapProjectAgent(paid.id, { agent: 'kimi' });
  now = getProject(paid.id);
  assert.deepEqual([now.agent, now.budget_usd, now.provider_sort, now.home_agent, now.home_model], ['kimi', 3, 'price', 'openrouter', 'vendor/model-fixture']);
  swapProjectHome(paid.id);
  now = getProject(paid.id);
  assert.deepEqual([now.agent, now.model, now.budget_usd, now.provider_sort, now.home_agent], ['openrouter', 'vendor/model-fixture', 3, 'price', null]);
});

test('with no agent free, messages wait without a session row, in order, and go when the agent is back', async () => {
  setSetting('stand_in_order', []);
  const p = project('kimi');
  rest('kimi', Date.now() + 2 * 86_400_000, true);
  const one = sendMessage(p.id, 'First waiting task [fake:echo] one');
  assert.equal(one.status, 'waiting');
  assert.equal(one.queued, true);
  assert.equal(one.agent, 'kimi');
  assert.equal(one.reason, 'usage');
  assert.match(one.note, /^Waiting for Kimi: out of usage until /);
  const two = sendMessage(p.id, 'Second waiting task [fake:echo] two');
  assert.equal(two.status, 'waiting');
  const scheduled = startRun(p.id, 'schedule');
  assert.equal(scheduled.status, 'waiting');
  assert.equal(scheduled.queued, false, 'a scheduled session queues nothing');
  assert.equal(runsOf(p).length, 0, 'no session rows while waiting');
  const queue = queuedMessages(p.id);
  assert.deepEqual(queue.map((m) => m.text), ['First waiting task [fake:echo] one', 'Second waiting task [fake:echo] two']);
  assert.ok(queue.every((m) => m.held_reason.startsWith(HELD_WAITING_PREFIX)));
  assert.equal(releaseWaitingForAgent(p.id), false, 'still out: nothing goes');

  rest('kimi', null);
  db.prepare("UPDATE agent_accounts SET rest_minutes = 120 WHERE agent = 'kimi'").run();
  assert.equal(releaseWaitingForAgent(p.id), true);
  const runs = await settle(p);
  assert.equal(accountsFor('kimi')[0].rest_minutes, null, 'a session that worked ends the back-off');
  // The second message may be handed to the same session between turns, as any queued message is.
  assert.equal(runs[0].user_message, 'First waiting task [fake:echo] one');
  assert.ok(runs.every((r) => r.status === 'success' && r.agent === 'kimi'), JSON.stringify(runs.map((r) => [r.agent, r.status, r.error])));
  assert.deepEqual(userTexts(runs), ['First waiting task [fake:echo] one', 'Second waiting task [fake:echo] two']);
  assert.equal(queuedMessages(p.id).length, 0);
});

test('a request cut off by a usage limit goes to the front of the queue, and its ticket follows it', async () => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const p = project('codex');
  const first = sendMessage(p.id, 'Build the page. [fake:wait=1500] [fake:codex-quota-days=2]');
  assert.equal(first.status, 'running');
  db.prepare("INSERT INTO mcp_tickets (id, kind, project_id, run_id, queue_id) VALUES ('t_stand_in', 'message', ?, ?, NULL)").run(p.id, first.runId);
  await sleep(200);
  const second = sendMessage(p.id, 'Second request [fake:echo] two');
  assert.equal(second.queued, true);
  const runs = await settle(p);
  assert.deepEqual(runs.slice(0, 2).map((r) => [r.agent, r.status, r.user_message]), [
    ['codex', 'limit_reached', 'Build the page. [fake:wait=1500] [fake:codex-quota-days=2]'],
    ['kimi', 'success', 'Build the page. [fake:wait=1500] [fake:codex-quota-days=2]'],
  ], 'the cut-off request goes first, as it was (no steps were done)');
  assert.ok(runs.slice(1).every((r) => r.agent === 'kimi' && r.status === 'success'));
  // The second request comes after it: in a later session, or handed to the same one between turns.
  assert.deepEqual(userTexts(runs.slice(1)), ['Build the page. [fake:wait=1500] [fake:codex-quota-days=2]', 'Second request [fake:echo] two']);
  assert.match(runs[0].error, /ChatGPT account Main reached its usage limit\. It resets (at|tomorrow at|on) /);
  const ticket = db.prepare("SELECT run_id, queue_id FROM mcp_tickets WHERE id = 't_stand_in'").get();
  assert.equal(ticket.run_id, null);
  assert.equal(queueDelivery(ticket.queue_id).runId, runs[1].id, "the caller's ticket gets the stand-in's reply");
  assert.equal(getProject(p.id).consecutive_failures, 0);

  rest('codex', null);
  const q = project('codex');
  sendMessage(q.id, 'Fix the bug. [fake:codex-quota-days=2+step]');
  const [, continued] = await settle(q);
  assert.equal(continued.agent, 'kimi');
  assert.match(continued.user_message, /^The previous agent \(ChatGPT\) ran out of usage in the middle of this task\. Check the project folder and memory for what it already did, then finish the task:\n\nFix the bug\./);
});

// Kimi Code CLI 2.8 says nothing when the account is out of usage: the turn "ends normally" over ACP, with no word and no
// step. Only Kimi's own record of the session (written by the fake into KIMI_CODE_HOME, like the real one) says why.
test("Kimi out of usage: its own record shows it, Kimi rests, and another agent does the work, with the caller's ticket", async () => {
  await ready('codex');
  setSetting('stand_in_order', ['codex']);
  const p = project('kimi');
  const text = 'Review the pull request. [fake:kimi-out] [fake:echo] reviewed';
  const first = sendMessage(p.id, text);
  assert.equal(first.status, 'running');
  db.prepare("INSERT INTO mcp_tickets (id, kind, project_id, run_id, queue_id) VALUES ('t_kimi_out', 'message', ?, ?, NULL)").run(p.id, first.runId);
  const runs = await settle(p);
  assert.deepEqual(runs.map((r) => [r.agent, r.status, r.user_message]), [
    ['kimi', 'limit_reached', text],
    ['codex', 'success', text],
  ], 'not a success: the request is done again by the stand-in');
  assert.equal(runs[0].error, 'Kimi account Main reached its usage limit. Reset time unknown.');
  assert.ok(!logsOf(runs[0]).some((l) => l.type === 'result'), 'Kimi did not finish anything');
  const [main] = accountsFor('kimi');
  assert.deepEqual([main.reset_known, main.rest_minutes], [0, 60], 'no reset time given: an hour first, then longer');
  const kimi = agentAvailability('kimi');
  assert.deepEqual([kimi.available, kimi.reason, kimi.until_known], [false, 'usage', false]);
  assert.ok(kimi.until > Date.now() + 55 * MINUTE);
  assert.equal(availabilityFacts().find((f) => f.agent === 'kimi').available, false);
  const ticket = db.prepare("SELECT run_id, queue_id FROM mcp_tickets WHERE id = 't_kimi_out'").get();
  assert.equal(ticket.run_id, null);
  assert.equal(queueDelivery(ticket.queue_id).runId, runs[1].id, "the caller's ticket gets the stand-in's reply");
  assert.match(logsOf(runs[1]).filter((l) => l.type === 'assistant').at(-1).content, /^Echo \d+: reviewed$/);
  const now = getProject(p.id);
  assert.deepEqual([now.agent, now.home_agent, now.consecutive_failures], ['codex', 'kimi', 0]);
  // Task levels: easy work, Kimi's, goes to its backup while Kimi is out.
  const levels = {
    hard: { agent: 'codex', model: '', effort: '', backup: 'kimi' },
    medium: { agent: 'codex', model: '', effort: '', backup: '' },
    easy: { agent: 'kimi', model: '', effort: '', backup: 'codex' },
  };
  const easy = taskLevelFacts(levels, { codex: await subscriptionStatus('codex'), kimi: await subscriptionStatus('kimi') }).easy;
  assert.deepEqual([easy.ready, easy.effective_agent], [false, 'codex']);

  // Out of usage after a step: the stand-in is told to finish the task.
  db.exec('UPDATE agent_accounts SET rest_until = NULL, reset_known = 0, rest_minutes = NULL');
  const q = project('kimi');
  sendMessage(q.id, 'Fix the bug. [fake:kimi-out-after-step]');
  const [cut, continued] = await settle(q);
  assert.deepEqual([cut.agent, cut.status, cut.turns], ['kimi', 'limit_reached', 1]);
  assert.equal(continued.agent, 'codex');
  assert.match(continued.user_message, /^The previous agent \(Kimi\) ran out of usage in the middle of this task\. Check the project folder and memory for what it already did, then finish the task:\n\nFix the bug\./);
});

test('Kimi out of usage with a reset time in its message: Kimi rests until then, and with no other agent free the message waits', async () => {
  setSetting('stand_in_order', []);
  const resetAt = new Date(Math.ceil((Date.now() + 3 * HOUR) / 1000) * 1000).toISOString();
  const p = project('kimi');
  const text = `Write the tests. [fake:kimi-out-at=${resetAt}]`;
  const first = sendMessage(p.id, text);
  db.prepare("INSERT INTO mcp_tickets (id, kind, project_id, run_id, queue_id) VALUES ('t_kimi_wait', 'message', ?, ?, NULL)").run(p.id, first.runId);
  const runs = await settle(p);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'limit_reached');
  assert.match(runs[0].error, /^Kimi account Main reached its usage limit\. It resets (at|tomorrow at) \d\d:\d\d\.$/);
  const [main] = accountsFor('kimi');
  assert.deepEqual([main.rest_until, main.reset_known], [Date.parse(resetAt), 1]);
  const kimi = agentAvailability('kimi');
  assert.deepEqual([kimi.available, kimi.until, kimi.until_known], [false, Date.parse(resetAt), true]);
  // The message is not done: it waits in the queue for Kimi (or another agent), and its ticket with it.
  const queue = queuedMessages(p.id);
  assert.deepEqual(queue.map((m) => m.text), [text]);
  assert.match(queue[0].held_reason, /^Waiting for Kimi: out of usage until /);
  const ticket = db.prepare("SELECT run_id, queue_id FROM mcp_tickets WHERE id = 't_kimi_wait'").get();
  assert.deepEqual([ticket.run_id, ticket.queue_id], [null, queue[0].id]);
  assert.equal(queueDelivery(ticket.queue_id), null);
});

// Follow-up to PR #53: when a cut-off request goes back to the front to wait, the messages that waited already get the
// same new words at once, not only at the watcher's next look (up to a minute later).
test('a request cut off by an outage waits at the front, and the messages that waited already say the same words at once', async () => {
  setSetting('stand_in_order', []);
  const resetAt = new Date(Math.ceil((Date.now() + 3 * HOUR) / 1000) * 1000).toISOString();
  const p = project('kimi');
  assert.equal(sendMessage(p.id, `Write the tests. [fake:kimi-out-at=${resetAt}]`).status, 'running');
  // Meanwhile a message waits with words written earlier, for a plan that has changed since.
  db.prepare('INSERT INTO chat_queue (project_id, text, created_at, held_reason) VALUES (?, ?, ?, ?)')
    .run(p.id, 'Then update the docs.', new Date().toISOString(), 'Waiting for OpenAI API: monthly cap reached until tomorrow 09:00.');
  try {
    await settle(p);
    const words = queuedMessages(p.id).map((m) => m.held_reason);
    assert.equal(words.length, 2);
    assert.match(words[0], /^Waiting for Kimi: out of usage until (today|tomorrow) \d\d:\d\d\.$/);
    assert.deepEqual(words, [words[0], words[0]], 'both waiting messages say what they wait for now');
  } finally {
    db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(p.id);
  }
});

test('with an empty status cache, a usage limit makes one session row and one waiting message, without a loop', async () => {
  invalidateKimiStatus(undefined);
  invalidateAntigravityStatus(undefined);
  const p = project('codex');
  sendMessage(p.id, 'Write the report. [fake:codex-quota-days=1]');
  await settle(p);
  await sleep(2000);
  const runs = runsOf(p);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'limit_reached');
  const queue = queuedMessages(p.id);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].text, 'Write the report. [fake:codex-quota-days=1]');
  assert.match(queue[0].held_reason, /^Waiting for ChatGPT: out of usage until /);
  const next = sendMessage(p.id, 'And then this.');
  assert.equal(next.status, 'waiting', 'a new message waits behind it');
  assert.deepEqual(queuedMessages(p.id).map((m) => m.text), ['Write the report. [fake:codex-quota-days=1]', 'And then this.']);
  assert.equal(runsOf(p).length, 1);
});

test('account switching still comes first when another account is free', async (t) => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  setSetting('switch_accounts_on_limit', true);
  const work = addAccount('codex', 'Work');
  t.after(() => removeAccount(work));
  const p = project('codex');
  sendMessage(p.id, 'Carry on. [fake:main-quota]');
  const [run] = await settle(p);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.agent, 'codex');
  assert.equal(run.account_label, 'Main → Work');
  assert.equal(getProject(p.id).home_agent, null, 'no other agent was needed');
});

test('an unknown reset time backs off 60 → 120 → 240 minutes; a known one resets it', () => {
  const [main] = accountsFor('kimi');
  const t0 = Date.now();
  let a = restAccount(main, null, t0);
  assert.deepEqual([a.rest_minutes, a.rest_until, a.reset_known], [60, t0 + 60 * MINUTE, 0]);
  a = restAccount(main, null, t0 + 10 * MINUTE);
  assert.equal(a.rest_minutes, 60, 'no doubling while it still rests');
  const t1 = a.rest_until + MINUTE;
  a = restAccount(main, null, t1);
  assert.deepEqual([a.rest_minutes, a.rest_until], [120, t1 + 120 * MINUTE]);
  const t2 = a.rest_until + 2 * MINUTE;
  a = restAccount(main, null, t2);
  assert.equal(a.rest_minutes, 240);
  const t3 = a.rest_until + 4 * HOUR;
  a = restAccount(main, null, t3);
  assert.equal(a.rest_minutes, 60, 'more than 3 hours later: back to an hour');
  const t4 = a.rest_until + MINUTE;
  a = restAccount(main, t4 + 30 * MINUTE, t4);
  assert.deepEqual([a.rest_minutes, a.reset_known], [null, 1]);
  const events = db.prepare("SELECT * FROM agent_events WHERE kind = 'usage_limit' AND agent = 'kimi' AND at >= ?").all(new Date(t0).toISOString());
  assert.ok(events.length >= 5);
  assert.ok(events.every((e) => e.account_label === 'Main' && e.until.endsWith('Z')));
});

test('out of credit is not a failure: three in a row do not pause the schedule, and the hold doubles', async () => {
  setSetting('api_key', 'sk-ant-fixture-never-used');
  setSetting('stand_in_order', []);
  try {
    const p = project('claude', { enabled: true });
    for (const minutes of [360, 720, 1440]) {
      clearCreditHold('claude');
      // The cut-off request waits at the front of the queue; this test only counts the failures.
      runner.clearQueue(p.id);
      const r = sendMessage(p.id, 'Do the work. [fake:billing]');
      assert.equal(r.status, 'running');
      const run = (await settle(p)).at(-1);
      assert.equal(run.status, 'limit_reached', run.error);
      assert.match(run.error, /Claude takes no new work until/);
      assert.equal(run.end_reason, 'credit', 'integration: the activity log names a credit outage');
      assert.equal(endReasonOf({ ...run, end_reason: null }), 'credit', 'and so does the history for sessions without one');
      assert.equal(agentHold('claude').hold_minutes, minutes);
      const now = getProject(p.id);
      assert.equal(now.consecutive_failures, 0);
      assert.equal(now.enabled, true);
    }
    const waiting = sendMessage(p.id, 'One more. [fake:billing]');
    assert.equal(waiting.status, 'waiting');
    assert.match(waiting.note, /^Waiting for credit: Claude is out of credit/);
    assert.equal(runsOf(p).length, 3, 'no session while Claude waits for credit');
  } finally {
    for (const row of db.prepare("SELECT id FROM projects WHERE agent = 'claude'").all()) runner.clearQueue(row.id);
    clearCreditHold('claude');
    setSetting('api_key', '');
  }
});

async function unzipJson(zip, name) {
  const chunks = [];
  zip.outputStream.on('data', (c) => chunks.push(c));
  await once(zip.outputStream, 'end');
  const buffer = Buffer.concat(chunks);
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, file) => {
      if (err) return reject(err);
      file.on('entry', (entry) => {
        if (entry.fileName !== name) return file.readEntry();
        file.openReadStream(entry, (e, stream) => {
          if (e) return reject(e);
          const parts = [];
          stream.on('data', (c) => parts.push(c));
          stream.on('end', () => resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))));
        });
      });
      file.on('end', () => reject(new Error(`${name} not found`)));
      file.readEntry();
    });
  });
}

test('the schedule of an agent at its monthly cap runs on another agent; turned off, the cap pauses it as before', async () => {
  const { nextRunFor } = await import('../src/scheduler.js');
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  setSetting('api_key', 'sk-ant-fixture-never-used');
  const p = project('claude', { enabled: true, task_prompt: 'Keep the notes tidy. [fake:echo] scheduled' });
  setSetting('budget_paused_month', currentMonthKey());
  try {
    assert.ok(nextRunFor(getProject(p.id)), 'the schedule keeps its next run');
    const r = startRun(p.id, 'schedule');
    assert.equal(r.status, 'running');
    const [run] = await settle(p);
    assert.equal(run.agent, 'kimi');
    assert.equal(run.status, 'success', run.error);
    assert.equal(getProject(p.id).home_agent, 'claude');
    setSetting('auto_stand_in', false);
    assert.equal(nextRunFor(getProject(p.id)), null, 'turned off: the cap pauses the schedule');
  } finally {
    setSetting('budget_paused_month', '');
    setSetting('api_key', '');
  }
});

test('the backup keeps the project set up for its own agent while another stands in', async () => {
  const p = project('codex', { model: 'gpt-fixture', effort: 'medium', task_level: 'hard' });
  swapProjectAgent(p.id, { agent: 'kimi' });
  const records = await unzipJson(makeBackup(), 'projects.json');
  const record = records.find((r) => r.name === p.name);
  assert.deepEqual([record.agent, record.model, record.effort, record.task_level], ['codex', 'gpt-fixture', 'medium', 'hard']);
  assert.equal('home_agent' in record, false);
  const manifest = await unzipJson(makeBackup(), 'manifest.json');
  assert.equal(manifest.projects.find((r) => r.name === p.name).agent, 'codex');
});

function interruptedRun(p, message, agent = p.agent) {
  const at = new Date().toISOString();
  const runId = Number(db.prepare(`INSERT INTO runs (project_id, trigger, started_at, status, ended_at, error, agent, conversation_id, session_id)
    VALUES (?, 'chat', ?, 'interrupted', ?, 'Interrupted by restart.', ?, NULL, 'old-session')`).run(p.id, at, at, agent).lastInsertRowid);
  db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(runId, runId);
  db.prepare("INSERT INTO run_logs (run_id, seq, ts, type, content) VALUES (?, 1, ?, 'user', ?)").run(runId, at, message);
  setProjectFields(p.id, { conversation_id: runId, session_id: 'old-session' });
  return runId;
}

test('after a restart with its own agent out, the interrupted request goes to another agent in a fresh session', async () => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const p = project('codex');
  rest('codex', Date.now() + 2 * 86_400_000, true);
  const old = interruptedRun(p, 'Finish the landing page.');
  recoverInterruptedRuns();
  const [, restarted] = await settle(p);
  assert.equal(restarted.restart_from, old);
  assert.equal(restarted.agent, 'kimi');
  assert.equal(restarted.session_mode, 'fresh (agent changed)');
  assert.notEqual(restarted.session_id, 'old-session', 'the old session is not resumed');
  assert.equal(restarted.conversation_id, old, 'the same conversation');
  assert.equal(getProject(p.id).home_agent, 'codex');
  assert.ok(kimiPrompts().some((row) => row.text.includes('Finish the landing page.') && row.text.includes('# Continuing with a new agent session')));
});

test('after a restart with no agent free, the interrupted request waits at the front, held', async () => {
  setSetting('stand_in_order', []);
  const p = project('codex');
  rest('codex', Date.now() + 2 * 86_400_000, true);
  const old = interruptedRun(p, 'Finish the pricing page.');
  db.prepare("INSERT INTO mcp_tickets (id, kind, project_id, run_id, queue_id) VALUES ('t_restart_wait', 'message', ?, ?, NULL)").run(p.id, old);
  recoverInterruptedRuns();
  const runs = runsOf(p);
  assert.equal(runs.length, 1, 'no new session row');
  assert.equal(runs[0].status, 'limit_reached');
  assert.match(runs[0].error, /^Waiting for ChatGPT: out of usage until /);
  assert.equal(runs[0].end_reason, 'interrupted', 'integration: the activity log counts it as ended by the restart');
  const [item] = queuedMessages(p.id);
  assert.match(item.text, /^The app restarted while you were working\.[\s\S]*Original request:\nFinish the pricing page\.$/);
  assert.match(item.held_reason, /^Waiting for ChatGPT/);
  assert.equal(db.prepare("SELECT queue_id FROM mcp_tickets WHERE id = 't_restart_wait'").get().queue_id, item.id);
  assert.equal(getProject(p.id).consecutive_failures, 0);
  recoverInterruptedRuns();
  assert.equal(runsOf(p).length, 1, 'it is not recovered again');
});

test('a restart during a stand-in keeps it and continues with the agent that had the work', async () => {
  await ready('kimi');
  const p = project('codex');
  swapProjectAgent(p.id, { agent: 'kimi' });
  rest('codex', Date.now() + 2 * 86_400_000, true);
  const old = interruptedRun(getProject(p.id), '[fake:echo] keep going', 'kimi');
  recoverInterruptedRuns();
  const [, restarted] = await settle(p);
  assert.equal(restarted.restart_from, old);
  assert.equal(restarted.agent, 'kimi');
  const now = getProject(p.id);
  assert.deepEqual([now.agent, now.home_agent], ['kimi', 'codex']);
});

/**
 * What the app's own watcher does: let a project's waiting messages go when nothing works on it, and give idle
 * projects back to their own agent. Only for the projects of the test at hand: messages that earlier tests left
 * waiting, and projects they left on another agent, stay as they are.
 */
const own = new Set();
const hooks = {
  releaseWaiting: (id) => own.has(id) && !activeRunId(id) && releaseWaitingForAgent(id),
  swapHomeIdle: (id) => own.has(id) && runner.swapHomeIfIdle(id),
};

test('the watcher notes agents that are back, clears ended credit holds, and lets waiting messages go', async (t) => {
  setSetting('stand_in_order', []);
  const seen = [];
  const listen = (event) => { if (event.type === 'agents-changed') seen.push(event.data); };
  bus.on('event', listen);
  t.after(() => bus.off('event', listen));
  const p = project('kimi');
  own.add(p.id);
  const start = new Date().toISOString();
  const kimiOut = () => db.prepare("SELECT until FROM agent_events WHERE kind = 'usage_out' AND agent = 'kimi' AND at >= ?").all(start);
  rest('kimi', Date.now() + 2 * 86_400_000, true);
  // The first look lists no changes (a later look does), but it writes the outage the history did not have yet.
  assert.deepEqual((await availabilityTick({ hooks })).changes, []);
  assert.equal(kimiOut().length, 1);
  const waiting = sendMessage(p.id, 'Wait for Kimi. [fake:echo] back');
  assert.equal(waiting.status, 'waiting');
  const still = await availabilityTick({ hooks });
  assert.deepEqual(still.released, [], 'Kimi is still out: nothing goes');
  assert.equal(runsOf(p).length, 0);
  assert.equal(kimiOut().length, 1, 'the same outage is written once');

  const since = new Date().toISOString();
  rest('kimi', null);
  seen.length = 0;
  const back = await availabilityTick({ hooks });
  assert.deepEqual(back.released, [p.id]);
  assert.ok(back.changes.some((change) => change.agent === 'kimi' && change.available));
  assert.ok(seen.some((data) => data.agents?.includes('kimi')), 'the pages hear about it');
  assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE kind = 'available_again' AND agent = 'kimi' AND at >= ?").get(since));
  const [run] = await settle(p);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.user_message, 'Wait for Kimi. [fake:echo] back');
  assert.equal(queuedMessages(p.id).length, 0);
  assert.deepEqual((await availabilityTick({ hooks })).changes.filter((change) => change.agent === 'kimi'), [], 'nothing changed since');

  // A credit hold that ended is cleared; a monthly cap that is reached has its event.
  db.prepare(`INSERT OR REPLACE INTO agent_holds (agent, reason, until, until_known, set_at, hold_minutes)
    VALUES ('openrouter', 'credit', ?, 0, ?, 360)`).run(Date.now() - HOUR, new Date(Date.now() - 7 * HOUR).toISOString());
  assert.ok(agentHold('openrouter'));
  setSetting('budget_paused_month', currentMonthKey());
  try {
    await availabilityTick({ hooks });
    assert.equal(agentHold('openrouter'), null);
    assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE kind = 'cap_reached' AND agent = 'claude' AND at >= ?").get(since));
  } finally {
    setSetting('budget_paused_month', '');
  }
  await availabilityTick({ hooks });
});

test('the watcher lets waiting messages go in order, also behind a message held for another reason', async () => {
  setSetting('stand_in_order', []);
  const p = project('kimi');
  own.add(p.id);
  rest('kimi', Date.now() + 2 * 86_400_000, true);
  await availabilityTick({ hooks });
  sendMessage(p.id, 'First [fake:echo] one');
  sendMessage(p.id, 'Second [fake:echo] two');
  sendMessage(p.id, 'Third [fake:echo] three');
  // A message held for another reason (Stop) is ahead of the waiting ones: it stays held, they go.
  db.prepare('UPDATE chat_queue SET held_reason = ? WHERE project_id = ? AND text LIKE ?').run(runner.HELD_STOPPED, p.id, 'First%');
  assert.deepEqual((await availabilityTick({ hooks })).released, [], 'Kimi is still out: nothing goes');
  rest('kimi', null);
  assert.deepEqual((await availabilityTick({ hooks })).released, [p.id]);
  const runs = await settle(p);
  assert.deepEqual(userTexts(runs), ['Second [fake:echo] two', 'Third [fake:echo] three']);
  assert.ok(runs.every((r) => r.status === 'success' && r.agent === 'kimi'), JSON.stringify(runs.map((r) => [r.agent, r.status, r.error])));
  assert.deepEqual(queuedMessages(p.id).map((m) => [m.text, m.held_reason]), [['First [fake:echo] one', runner.HELD_STOPPED]], 'the stopped message stays held');
  assert.deepEqual((await availabilityTick({ hooks })).released, [], 'a message held for another reason is never let go by the watcher');
  runner.clearQueue(p.id);
});

test('a message held after Stop at the head of the queue does not keep a waiting message from going', async () => {
  setSetting('stand_in_order', []);
  const p = project('kimi');
  own.add(p.id);
  // Held after Stop first; then Kimi runs out and a new message waits behind it.
  db.prepare("INSERT INTO chat_queue(project_id, text, created_at, new_conversation, held_reason) VALUES (?, 'Old held [fake:echo] old', ?, 0, ?)")
    .run(p.id, new Date().toISOString(), runner.HELD_STOPPED);
  rest('kimi', Date.now() + 2 * 86_400_000, true);
  await availabilityTick({ hooks });
  const waiting = sendMessage(p.id, 'New task [fake:echo] new');
  assert.equal(waiting.status, 'waiting');
  rest('kimi', null);
  assert.deepEqual((await availabilityTick({ hooks })).released, [p.id]);
  const runs = await settle(p);
  assert.deepEqual(runs.map((r) => [r.agent, r.status, r.user_message]), [['kimi', 'success', 'New task [fake:echo] new']]);
  assert.deepEqual(queuedMessages(p.id).map((m) => [m.text, m.held_reason]), [['Old held [fake:echo] old', runner.HELD_STOPPED]]);
  runner.clearQueue(p.id);
});

test('an idle project goes back to its own agent by the watcher, and its next session continues the chat with a hand-over', async () => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const p = project('codex');
  own.add(p.id);
  sendMessage(p.id, 'Remember the green gate. [fake:echo] noted');
  const [first] = await settle(p);
  assert.equal(first.agent, 'codex');
  rest('codex', Date.now() + 2 * 86_400_000, true);
  sendMessage(p.id, 'Carry on with the gate. [fake:echo] carried');
  const stand = (await settle(p)).at(-1);
  assert.equal(stand.agent, 'kimi');
  assert.equal(stand.status, 'success', stand.error);

  assert.deepEqual((await availabilityTick({ hooks })).home, [], 'ChatGPT is still out: Kimi keeps the work');
  rest('codex', null);
  setProjectFields(p.id, { stand_in_since: new Date().toISOString() });
  assert.deepEqual((await availabilityTick({ hooks })).home, [], 'Kimi had the work for less than 30 minutes');

  turnAgentBackOn('codex');
  // A message about to start keeps the project where it is: that session decides. A held one does not.
  const item = db.prepare(`INSERT INTO chat_queue(project_id, text, created_at) VALUES (?, 'Not yet', ?)`).run(p.id, new Date().toISOString());
  assert.equal(runner.swapHomeIfIdle(p.id), false, 'a message is about to start');
  db.prepare('UPDATE chat_queue SET held_reason = ? WHERE id = ?').run(runner.HELD_STOPPED, item.lastInsertRowid);
  const since = new Date(Date.now() - 1000).toISOString();
  const tick = await availabilityTick({ hooks });
  assert.deepEqual(tick.home, [p.id]);
  const back = getProject(p.id);
  assert.deepEqual([back.agent, back.effort, back.home_agent, back.stand_in_since, back.session_id], ['codex', 'high', null, null, null]);
  assert.equal(standInText(back), null);
  assert.deepEqual(projectsOnStandIn().filter((row) => row.id === p.id), []);
  assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE kind = 'back_home' AND project_id = ? AND at >= ?").get(p.id, since));
  runner.clearQueue(p.id);

  sendMessage(p.id, 'Which gate was it? [fake:echo] green');
  const home = (await settle(p)).at(-1);
  assert.equal(home.agent, 'codex');
  assert.equal(home.status, 'success', home.error);
  assert.equal(home.conversation_id, first.conversation_id, 'the same conversation');
  assert.equal(home.session_mode, 'fresh (agent changed)');
  assert.ok(logsOf(home).some((l) => l.type === 'system' && l.content === "ChatGPT took this project's work back from Kimi."));
  const starts = fs.readFileSync(path.join(tmp, 'codex-starts.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const prompt = starts.filter((start) => String(start.prompt ?? '').includes('Which gate was it?')).at(-1).prompt;
  assert.match(prompt, /# Continuing with a new agent session/);
  assert.match(prompt, /Carry on with the gate/, "the hand-over has Kimi's part of the chat");

  // A later session of its own agent is an ordinary one again.
  sendMessage(p.id, 'Thanks. [fake:echo] welcome');
  const next = (await settle(p)).at(-1);
  assert.equal(next.conversation_id, first.conversation_id);
  assert.notEqual(next.session_mode, 'fresh (agent changed)');

  // Turned off, "let another agent take its new work" gives idle projects back at once.
  const q = project('codex');
  own.add(q.id);
  swapProjectAgent(q.id, { agent: 'kimi' });
  rest('codex', Date.now() + 2 * HOUR, true);
  assert.deepEqual((await availabilityTick({ hooks })).home, []);
  setSetting('auto_stand_in', false);
  assert.deepEqual((await availabilityTick({ hooks })).home, [q.id]);
  assert.equal(getProject(q.id).agent, 'codex');
});

test("OpenRouter's credit hold ends early only when its key shows spending left", async (t) => {
  let remaining = null;
  const keyApp = express();
  keyApp.get('/api/v1/key', (req, res) => res.json({ data: { label: 'fixture', limit_remaining: remaining } }));
  const keyServer = await new Promise((resolve) => {
    const listener = keyApp.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = process.env.RUNNER_OPENROUTER_BASE_URL;
  process.env.RUNNER_OPENROUTER_BASE_URL = `http://127.0.0.1:${keyServer.address().port}/api/v1`;
  setSetting('openrouter_key', 'sk-or-v1-fixture-never-used');
  t.after(async () => {
    process.env.RUNNER_OPENROUTER_BASE_URL = base;
    setSetting('openrouter_key', '');
    clearCreditHold('openrouter');
    await new Promise((resolve) => keyServer.close(resolve));
  });
  clearCreditHold('openrouter');
  setCreditHold('openrouter', { detail: 'No credit' }, Date.now() - 10 * MINUTE);
  await availabilityTick({ hooks });
  assert.ok(agentHold('openrouter'), 'not checked before 30 minutes');

  clearCreditHold('openrouter');
  setCreditHold('openrouter', { detail: 'No credit' }, Date.now() - 31 * MINUTE);
  await availabilityTick({ hooks });
  assert.ok(agentHold('openrouter'), 'a key without its own limit (null) says nothing about the credit: the hold stays');
  assert.equal(agentAvailability('openrouter').reason, 'credit');

  remaining = 0;
  clearCreditHold('openrouter');
  setCreditHold('openrouter', { detail: 'No credit' }, Date.now() - 32 * MINUTE);
  await availabilityTick({ hooks });
  assert.ok(agentHold('openrouter'), 'nothing left: the hold stays');

  remaining = 4.5;
  clearCreditHold('openrouter');
  setCreditHold('openrouter', { detail: 'No credit' }, Date.now() - 33 * MINUTE);
  const since = new Date().toISOString();
  const { changes } = await availabilityTick({ hooks });
  assert.equal(agentHold('openrouter'), null, 'spending left: OpenRouter takes new work again');
  assert.equal(agentAvailability('openrouter').available, true);
  assert.ok(changes.some((change) => change.agent === 'openrouter' && change.available));
  assert.ok(db.prepare("SELECT 1 FROM agent_events WHERE kind = 'available_again' AND agent = 'openrouter' AND at >= ?").get(since));
});

test('the watcher writes agent-level outages; a restart neither loses nor repeats them, and adding an account later keeps them', async () => {
  // Each start is a fresh process (its first look) on its own data folder, at the time given.
  const dir = path.join(tmp, 'restarts');
  const look = async (at) => {
    const child = spawn(process.execPath, [fixture('availability-look.mjs'), String(at)], {
      cwd: ROOT,
      env: { ...process.env, RUNNER_DATA_DIR: path.join(dir, 'data'), RUNNER_PROJECTS_DIR: path.join(dir, 'projects'), FAKE_CODEX_STATE: dir, FAKE_KIMI_STATE: dir, FAKE_AGY_STATE: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { errors += c; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, errors);
    return new Map(JSON.parse(output).map((entry) => [entry.agent, entry]));
  };
  const withDb = (fn) => {
    const database = new DatabaseSync(path.join(dir, 'data', 'app.db'));
    try {
      return fn(database);
    } finally {
      database.close();
    }
  };
  const events = () => withDb((database) => database.prepare('SELECT agent, kind, at, until, detail FROM agent_events ORDER BY id').all()
    .map((row) => [row.agent, row.kind, Date.parse(row.at), row.kind === 'usage_out' ? Date.parse(row.until) : null, row.detail]));
  const setCapPaused = (month) => withDb((database) => database.prepare(`INSERT INTO settings(key, value) VALUES ('budget_paused_month', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(month));
  const T = Date.now();

  await look(T - 6 * HOUR);
  const watching = [['codex', 'watch_start', T - 6 * HOUR, null, null], ['kimi', 'watch_start', T - 6 * HOUR, null, null], ['antigravity', 'watch_start', T - 6 * HOUR, null, null]];
  assert.deepEqual(events(), watching, 'every agent is available: only where the watcher began');

  // Kimi ran out just before a restart: the first look after it writes the outage.
  withDb((database) => database.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'kimi'").run(T - 2 * HOUR));
  await look(T - 5 * HOUR);
  const kimiOut = ['kimi', 'usage_out', T - 5 * HOUR, T - 2 * HOUR, null];
  assert.deepEqual(events(), [...watching, kimiOut]);

  // Restarted during the outage: not written again. Claude reached its monthly cap just before the restart: written.
  setCapPaused(currentMonthKey());
  await look(T - 3 * HOUR);
  const capRows = events().filter(([agent, kind]) => agent === 'claude' && kind === 'cap_reached');
  assert.deepEqual(capRows.map(([, , at]) => at), [T - 3 * HOUR]);
  assert.deepEqual(events(), [...watching, kimiOut, capRows[0]]);

  // While the app was off, Kimi's rest ended and the cap was raised: the first look after the start closes both.
  setCapPaused('');
  await look(T - HOUR);
  const back = [['kimi', 'available_again', T - HOUR, null, null], ['claude', 'available_again', T - HOUR, null, null]];
  assert.deepEqual(events(), [...watching, kimiOut, capRows[0], ...back]);
  let report = await look(T);
  assert.deepEqual(events(), [...watching, kimiOut, capRows[0], ...back], 'nothing changed: nothing written');
  assert.deepEqual(report.get('kimi'), { agent: 'kimi', out_hours: 3, times_out: 1, out_hours_by_reason: { usage: 3 } }, 'out until its rest ended');
  assert.deepEqual(report.get('claude'), { agent: 'claude', out_hours: 2, times_out: 1, out_hours_by_reason: { cap: 2 } });
  assert.deepEqual(report.get('codex'), { agent: 'codex', out_hours: 0, times_out: 0 });

  // A second Kimi account added afterwards does not make the outage vanish.
  withDb((database) => database.prepare("INSERT INTO agent_accounts (agent, label, is_main, position) VALUES ('kimi', 'Second', 0, 1)").run());
  report = await look(T + MINUTE);
  assert.deepEqual(report.get('kimi'), { agent: 'kimi', out_hours: 3, times_out: 1, out_hours_by_reason: { usage: 3 } });
  assert.deepEqual(events(), [...watching, kimiOut, capRows[0], ...back]);
});

test('task levels: caps, credit holds and rests count; who a new project gets now', async () => {
  await ready('codex', 'kimi', 'antigravity');
  const info = { codex: await subscriptionStatus('codex'), kimi: await subscriptionStatus('kimi'), antigravity: await subscriptionStatus('antigravity'), claude: paidAgentStatus('claude'), openrouter: paidAgentStatus('openrouter') };
  const levels = {
    hard: { agent: 'codex', model: '', effort: '', backup: 'kimi' },
    medium: { agent: 'openrouter', model: '', effort: '', backup: '' },
    easy: { agent: 'kimi', model: '', effort: '', backup: 'codex' },
  };
  let facts = taskLevelFacts(levels, info);
  assert.deepEqual([facts.hard.ready, facts.hard.effective_agent, facts.hard.backup_ready], [true, 'codex', true]);

  const now = Date.now();
  rest('codex', now + 2 * HOUR, true);
  const codexOut = { ...info, codex: await subscriptionStatus('codex') };
  facts = taskLevelFacts(levels, codexOut);
  assert.deepEqual([facts.hard.ready, facts.hard.effective_agent, facts.hard.backup_ready], [false, 'kimi', true]);
  assert.equal(facts.hard.main_available_again_at, new Date(now + 2 * HOUR).toISOString());
  assert.equal(facts.easy.backup_ready, false);

  // Both out for now: a new project still gets the level's agent; another agent does its work meanwhile.
  rest('kimi', now + 2 * HOUR, true);
  const bothOut = { ...codexOut, kimi: await subscriptionStatus('kimi') };
  facts = taskLevelFacts(levels, bothOut);
  assert.deepEqual([facts.hard.effective_agent, facts.easy.effective_agent], ['antigravity', 'antigravity']);
  setSetting('stand_in_order', []);
  facts = taskLevelFacts(levels, bothOut);
  assert.deepEqual([facts.hard.effective_agent, facts.hard.backup_ready], ['codex', false], 'no other agent: its own, and messages wait');
  const choice = await resolveLevel('hard');
  assert.deepEqual([choice.agent, choice.out], ['codex', true]);
  setSetting('auto_stand_in', false);
  await assert.rejects(resolveLevel('hard'), /Hard work goes to ChatGPT, which has no accounts with usage left .*Its backup Kimi has no accounts with usage left/);
  assert.equal(taskLevelFacts(levels, bothOut).hard.effective_agent, undefined);
  setSetting('auto_stand_in', true);

  // OpenRouter out of credit is not ready; with no backup and nobody else, a new project's messages wait.
  setSetting('openrouter_key', 'sk-or-v1-fixture-never-used');
  try {
    setCreditHold('openrouter', { detail: 'No credit' });
    facts = taskLevelFacts(levels, { ...bothOut, openrouter: paidAgentStatus('openrouter') });
    assert.equal(facts.medium.ready, false);
    assert.equal(facts.medium.problem, 'OpenRouter is out of credit (Settings → OpenRouter).');
    assert.equal(facts.medium.effective_agent, 'openrouter');
    assert.ok(facts.medium.main_available_again_at);
    assert.equal('backup_ready' in facts.medium, false);
  } finally {
    clearCreditHold('openrouter');
    setSetting('openrouter_key', '');
  }
});

test('words for an agent that is out, for a new project, and for a project on another agent', async () => {
  await ready('kimi');
  setSetting('stand_in_order', ['kimi']);
  const at = Date.UTC(2026, 11, 10, 9, 0);
  const from = Date.UTC(2026, 11, 7, 12, 0);
  assert.equal(outageText('codex', { reason: 'usage', until: at, until_known: true }, 'UTC', from), 'ChatGPT is out of usage until Thu 10 Dec, 09:00');
  assert.equal(outageText('claude', { reason: 'cap', until: at, until_known: true }, 'UTC', from), 'Claude reached its monthly cap until Thu 10 Dec, 09:00');
  assert.equal(outageText('openrouter', { reason: 'credit', until: at }, 'UTC', from), 'OpenRouter is out of credit (the app tries again Thu 10 Dec, 09:00)');
  assert.match(outageText('kimi', { reason: 'usage', until: at, until_known: false }, 'UTC', from), /^Kimi is out of usage \(reset time unknown; the app tries again /);

  const p = project('codex');
  assert.equal(newProjectNote(getProject(p.id)), null, 'ChatGPT is available');
  rest('codex', Date.now() + 2 * 86_400_000, true);
  assert.match(newProjectNote(getProject(p.id)), /^ChatGPT is out of usage until .+; Kimi will do this project's work until then\.$/);
  setSetting('stand_in_order', []);
  assert.match(newProjectNote(getProject(p.id)), /^ChatGPT is out of usage until .+; new messages will wait until then\.$/);

  swapProjectAgent(p.id, { agent: 'kimi' });
  assert.match(standInText(getProject(p.id)), /^Kimi is doing this project's work while ChatGPT is out of usage \(until .+\)\. It switches back by itself\.$/);
  assert.ok(projectsOnStandIn().some((row) => row.id === p.id && row.home_agent === 'codex' && row.agent === 'kimi' && row.since));
  swapProjectHome(p.id);
  assert.equal(standInText(getProject(p.id)), null);
  assert.equal(projectsOnStandIn().some((row) => row.id === p.id), false);
});

// Follow-up to PR #51: a Kimi project moved to OpenAI API, OpenAI refused coding agents, and its message now waits.
test('the note of a project whose stand-in cannot take work either says what its message waits for', async () => {
  await ready('kimi');
  setSetting('stand_in_order', []);
  const p = project('kimi');
  rest('kimi', Date.now() + 2 * HOUR, true);
  swapProjectAgent(p.id, { agent: 'openai' });
  setCreditHold('openai', { reason: 'refused' });
  try {
    // Nothing waits yet: OpenAI API does nothing for the project, and Kimi takes the work back by itself.
    assert.equal(standInText(getProject(p.id)),
      "OpenAI API is not allowed to run coding agents, so it does not do this project's work now. Kimi takes the work back by itself when it is back.");
    // A message waits for whichever agent comes back first (Kimi): the note is the queue's own words.
    assert.equal(sendMessage(p.id, 'Write the tests.').status, 'waiting');
    const [waiting] = queuedMessages(p.id);
    assert.match(waiting.held_reason, /^Waiting for Kimi: out of usage until /);
    assert.equal(standInText(getProject(p.id)), waiting.held_reason);
    // While OpenAI API works again, it does the project's work, as before.
    clearCreditHold('openai');
    assert.match(standInText(getProject(p.id)), /^OpenAI API is doing this project's work while Kimi is out of usage \(until .+\)\. It switches back by itself\.$/);
  } finally {
    clearCreditHold('openai');
    db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(p.id);
    swapProjectHome(p.id);
  }
});

// Follow-up to PR #52: a waiting message's words are written when it is held. While it waits, what it waits for can
// change without a new attempt; the watcher (and a newer message) keep the words true everywhere they show.
test('the words of a waiting message follow what it waits for now: the watcher and a newer message reword them', async () => {
  await ready('kimi');
  setSetting('stand_in_order', []);
  const p = project('kimi');
  rest('kimi', Date.now() + 2 * HOUR, true);
  swapProjectAgent(p.id, { agent: 'openai' });
  setCreditHold('openai', { reason: 'refused' }); // 6 to 24 hours
  const hooks = { releaseWaiting: (id) => id === p.id && releaseWaitingForAgent(id) };
  const words = () => queuedMessages(p.id).map((m) => m.held_reason);
  try {
    assert.equal(sendMessage(p.id, 'First.').status, 'waiting');
    assert.match(words()[0], /^Waiting for Kimi: out of usage until /);
    // Kimi's rest now ends after OpenAI API's hold: the message waits for OpenAI API instead, and the watcher says so.
    rest('kimi', Date.now() + 30 * HOUR, true);
    assert.deepEqual((await availabilityTick({ hooks })).released, []);
    const [later] = words();
    assert.match(later, /^Waiting for OpenAI API: not allowed to run coding agents \(the app tries again .+\)\.$/);
    assert.equal(standInText(getProject(p.id)), later, 'the project note says the same');
    // Kimi is back sooner again and a second message waits: both say the same, new words at once.
    rest('kimi', Date.now() + HOUR, true);
    assert.equal(sendMessage(p.id, 'Second.').status, 'waiting');
    const both = words();
    assert.match(both[0], /^Waiting for Kimi: out of usage until /);
    assert.deepEqual(both, [both[0], both[0]]);
    // Its time moves: the watcher writes the new time.
    rest('kimi', Date.now() + 90 * MINUTE, true);
    await availabilityTick({ hooks });
    const moved = words();
    assert.notEqual(moved[0], both[0]);
    assert.match(moved[0], /^Waiting for Kimi: out of usage until /);
    assert.deepEqual(moved, [moved[0], moved[0]]);
  } finally {
    clearCreditHold('openai');
    db.prepare('DELETE FROM chat_queue WHERE project_id = ?').run(p.id);
    swapProjectHome(p.id);
  }
});

/**
 * Starts the app itself (src/server.js) with the fake agents, its own data folder and a random port (never 4280).
 * Returns { base, dir, call(method, route, body, status = 200), tool(name, args) }, tool calling over MCP.
 */
async function startApp(t, name, env = {}) {
  const dir = path.join(tmp, name);
  const start = (port) => spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], {
    cwd: ROOT,
    env: {
      ...process.env, ...fakeAgents, RUNNER_DATA_DIR: path.join(dir, 'data'), RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
      RUNNER_SERVER: '', RUNNER_LAUNCHER: '', FAKE_CODEX_STATE: dir, FAKE_KIMI_STATE: dir, FAKE_AGY_STATE: dir, ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let base;
  // Another test file's app can already run on the random port: this app then says so and stops ("already running"),
  // and it starts again on another port.
  for (let attempt = 0; !base; attempt++) {
    const child = start(41000 + Math.floor(Math.random() * 8000));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (c) => { output += c; });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'close');
        child.kill();
        await exited;
      }
    });
    for (let i = 0; i < 300 && !base && child.exitCode === null; i++) {
      base = output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (!base) await sleep(50);
    }
    assert.ok(base || (attempt < 2 && output.includes('already running')), output);
  }
  const call = async (method, route, body, status = 200) => {
    const res = await fetch(base + route, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    const json = await res.json();
    assert.equal(res.status, status, JSON.stringify(json));
    return json;
  };
  const mcp = new Client({ name: 'stand-in-test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', base), { requestInit: { headers: await desktopScriptAuth(base) } }));
  t.after(() => mcp.close());
  const tool = async (toolName, args) => {
    const result = await mcp.callTool({ name: toolName, arguments: args });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return JSON.parse(result.content[0].text);
  };
  return { base, dir, call, tool };
}

test('the app: a waiting message is accepted with 202, run_now waits, and a ticket waits for the agent', async (t) => {
  const { base, dir, call, tool } = await startApp(t, 'server');
  await call('PUT', '/api/settings', { stand_in_order: [] });
  const p = await call('POST', '/api/projects', { name: 'Waiting app', agent: 'codex', folder: path.join(dir, 'projects', 'waiting') });
  const database = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  try {
    database.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'codex'").run(Date.now() + 2 * 86_400_000);
  } finally {
    database.close();
  }
  const accepted = await call('POST', `/api/projects/${p.id}/chat`, { message: 'Do this when you can.' }, 202);
  assert.equal(accepted.status, 'waiting');
  assert.equal(typeof accepted.queueId, 'number');
  const run = await call('POST', `/api/projects/${p.id}/run`);
  assert.equal(run.status, 'waiting');

  const now = await tool('run_now', { project: p.id, wait_seconds: 0 });
  assert.equal(now.status, 'waiting');
  assert.match(now.note, /does not start by itself/);
  const sent = await tool('send_message', { project: p.id, message: 'And this.', wait_seconds: 0 });
  assert.equal(sent.status, 'waiting_for_agent');
  assert.ok(sent.ticket);
  const again = await tool('wait_for_reply', { ticket: sent.ticket, wait_seconds: 1 });
  assert.equal(again.status, 'waiting_for_agent', 'not final: it starts by itself');
  assert.match(again.next, /starts by itself when ChatGPT is back, or when another agent can take it. Do not send it again./);
  const runs = await call('GET', `/api/projects/${p.id}/runs`).catch(() => null);
  if (Array.isArray(runs)) assert.equal(runs.length, 0);
  const idle = await tool('wait_for_reply', { project: p.id, wait_seconds: 0 });
  assert.equal(idle.waiting_for_agent, 2, 'two messages wait for ChatGPT; they are no work for now');

  // status: ChatGPT is not ready, says why and until when, and that no other agent takes its work.
  const status = await tool('status');
  assert.equal(status.codex.ready, false);
  assert.equal(status.codex.available, false);
  assert.equal(status.codex.unavailable_reason, 'out of usage');
  assert.ok(Date.parse(status.codex.available_again_at) > Date.now() + 86_400_000);
  assert.equal(status.codex.takes_new_work_instead, undefined);
  assert.match(status.codex.problem, /^ChatGPT is out of usage until /);
  assert.equal(status.kimi.available, true);
  assert.deepEqual(status.projects_on_stand_in, []);
  assert.equal(status.task_levels.hard.ready, false);
  assert.equal(status.task_levels.hard.effective_agent, 'kimi', "the backup gets a new hard project");
  assert.equal(status.task_levels.hard.main_available_again_at, status.codex.available_again_at);
  for (const [name, value] of Object.entries(status.codex)) assert.doesNotMatch(name, /token|secret|password|hash|masked|api_key/i, `${name}: ${value}`);

  // A project made for ChatGPT now says what happens to its work.
  const made = await tool('create_project', { name: 'Made while out', agent: 'codex', brief: 'A project made while ChatGPT is out of usage.' });
  assert.equal(made.agent, 'codex');
  assert.match(made.note, /^ChatGPT is out of usage until .+; new messages will wait until then\.$/);
  const byLevel = await tool('create_project', { name: 'Hard while out', level: 'hard', brief: 'A hard project made while ChatGPT is out.' });
  assert.equal(byLevel.agent, 'kimi');
  assert.match(byLevel.note, /ChatGPT has no accounts with usage left, so its backup Kimi is selected/);

  // Turn back on now: ChatGPT takes new work at once, and the waiting messages go, in order.
  assert.equal((await call('POST', '/api/agents/nobody/turn-on', undefined, 404)).error, 'Unknown agent.');
  const on = await call('POST', '/api/agents/codex/turn-on');
  assert.equal(on.availability.available, true);
  const done = await tool('wait_for_reply', { ticket: sent.ticket, wait_seconds: 60 });
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.ticket, sent.ticket, 'a final answer names its ticket');
  assert.equal(done.agent, undefined, "ChatGPT, the project's own agent, answered");
  const history = await call('GET', `/api/projects/${p.id}/runs`);
  const ran = (Array.isArray(history) ? history : history.runs).map((run) => run.user_message).filter(Boolean).reverse();
  assert.equal(ran[0], 'Do this when you can.', 'the first waiting message went first');
  const reading = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  try {
    assert.ok(reading.prepare("SELECT 1 FROM agent_events WHERE kind = 'turned_on' AND agent = 'codex'").get());
  } finally {
    reading.close();
  }

  // Another agent stands in: the reply says so, and status, list_projects and get_project show it.
  await call('PUT', '/api/settings', { stand_in_order: ['kimi'] });
  await call('GET', '/api/agents?agent=kimi');
  const restAgain = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  try {
    restAgain.prepare("UPDATE agent_accounts SET rest_until = ?, reset_known = 1 WHERE agent = 'codex'").run(Date.now() + 2 * 86_400_000);
  } finally {
    restAgain.close();
  }
  const stand = await tool('send_message', { project: p.id, message: '[fake:echo] from the other agent', wait_seconds: 60 });
  assert.equal(stand.status, 'done', JSON.stringify(stand));
  assert.match(stand.reply, /from the other agent/);
  assert.equal(stand.agent, 'kimi');
  assert.match(stand.note, /^Kimi answered because ChatGPT, the project's own agent, is out of usage\. ChatGPT takes the work back by itself\.$/);
  const after = await tool('status');
  assert.equal(after.codex.takes_new_work_instead, 'kimi');
  assert.deepEqual(after.projects_on_stand_in.map(({ id, name, home_agent, agent }) => ({ id, name, home_agent, agent })),
    [{ id: p.id, name: 'Waiting app', home_agent: 'codex', agent: 'kimi' }]);
  assert.ok(Date.parse(after.projects_on_stand_in[0].since));
  const listed = (await tool('list_projects')).find((row) => row.id === p.id);
  assert.deepEqual([listed.agent, listed.home_agent], ['kimi', 'codex']);
  assert.equal((await tool('list_projects')).find((row) => row.id === made.id).home_agent, undefined);
  const detail = await tool('get_project', { project: p.id });
  assert.deepEqual([detail.agent, detail.home_agent], ['kimi', 'codex']);
  assert.match(detail.agent_note, /^Kimi is doing this project's work while ChatGPT is out of usage \(until .+\)\. It switches back by itself\.$/);
  const v1 = await fetch(`${base}/api/v1/overview`, { headers: await desktopScriptAuth(base) }).then((res) => res.json());
  assert.equal(v1.agents.codex.ready, false);
  assert.equal(v1.agents.codex.takes_new_work_instead, 'kimi');
  assert.equal(v1.projects_on_stand_in[0].id, p.id);

  // feat/agent-stand-in (B9): the page's state has each agent's availability, counting projects by their own agent,
  // and the project page has the note and the own agent's name.
  const page = await call('GET', '/api/state');
  const facts = Object.fromEntries(page.agents_availability.map((fact) => [fact.agent, fact]));
  assert.deepEqual(Object.keys(facts).sort(), ['antigravity', 'claude', 'codex', 'kimi', 'openai', 'openrouter']);
  assert.equal(facts.codex.available, false);
  assert.equal(facts.codex.reason, 'usage');
  assert.equal(facts.codex.takes_new_work_instead, 'kimi');
  assert.equal(facts.codex.projects, 2, "the project Kimi works on for now still counts for ChatGPT");
  assert.equal(facts.kimi.available, true);
  assert.equal(facts.kimi.projects, 1);
  const shown = await call('GET', `/api/projects/${p.id}`);
  assert.equal(shown.agent_note, detail.agent_note);
  assert.equal(shown.home_agent_long, 'ChatGPT (Codex CLI, your ChatGPT subscription)');
  assert.equal((await call('GET', `/api/projects/${made.id}`)).agent_note, undefined);
});

test('the app: a caller already waiting on a request that its agent could not finish gets the reply of the agent that did', async (t) => {
  // The watcher looks every 300 ms here, so a message waiting for an agent goes soon after one can take it.
  const { dir, call, tool } = await startApp(t, 'in-flight', { RUNNER_AVAILABILITY_TICK_MS: '300' });
  await call('PUT', '/api/settings', { stand_in_order: ['kimi'] });
  await call('GET', '/api/agents?agent=kimi');
  let n = 0;
  const codexProject = (name) => call('POST', '/api/projects', { name, agent: 'codex', folder: path.join(dir, 'projects', `in-flight-${++n}`) });
  // ChatGPT works for a moment, then runs out of usage (all accounts, for 2 days) before its first step.
  const cutOff = (words) => `Build the page. [fake:wait=800] [fake:codex-quota-days=2] [fake:echo] ${words}`;
  const byKimi = /^Kimi answered because ChatGPT, the project's own agent, is out of usage\. ChatGPT takes the work back by itself\.$/;

  // send_message that is still waiting when ChatGPT runs out: Kimi's reply, with the ticket.
  const a = await codexProject('Sent and waiting');
  const sent = await tool('send_message', { project: a.id, message: cutOff('built by kimi'), wait_seconds: 60 });
  assert.equal(sent.status, 'done', JSON.stringify(sent));
  assert.equal(sent.reply, 'Echo 1: built by kimi');
  assert.equal(sent.agent, 'kimi');
  assert.match(sent.note, byKimi);
  assert.equal(sent.session.status, 'done');
  assert.match(sent.ticket, /^t_[0-9a-f]{32}$/, 'a final answer names its ticket');
  assert.deepEqual(await tool('wait_for_reply', { ticket: sent.ticket, wait_seconds: 0 }), sent, 'the ticket gives the same answer later');
  // Waiting for the project: its last session was Kimi's, and the answer says so.
  const idle = await tool('wait_for_reply', { project: a.id, wait_seconds: 5 });
  assert.equal(idle.status, 'idle', JSON.stringify(idle));
  assert.equal(idle.last_reply, 'Echo 1: built by kimi');
  assert.equal(idle.agent, 'kimi');
  assert.match(idle.note, byKimi);
  const runsA = (await call('GET', `/api/projects/${a.id}/runs`)).map((run) => [run.agent, run.status]).reverse();
  assert.deepEqual(runsA, [['codex', 'limit_reached'], ['kimi', 'success']]);

  // wait_for_reply with a ticket, already waiting when ChatGPT runs out.
  await call('POST', '/api/agents/codex/turn-on');
  const b = await codexProject('Ticket and waiting');
  const quick = await tool('send_message', { project: b.id, message: cutOff('finished by kimi'), wait_seconds: 0 });
  assert.equal(quick.status, 'working');
  const followed = await tool('wait_for_reply', { ticket: quick.ticket, wait_seconds: 60 });
  assert.equal(followed.status, 'done', JSON.stringify(followed));
  assert.match(followed.reply, /finished by kimi$/);
  assert.equal(followed.agent, 'kimi');
  assert.equal(followed.ticket, quick.ticket);

  // send_to_projects waiting for any: the request ChatGPT could not finish is not done until Kimi has finished it, and
  // stays in still_waiting until then.
  await call('POST', '/api/agents/codex/turn-on');
  const c = await codexProject('Batch and waiting');
  const slow = await call('POST', '/api/projects', { name: 'Slow Kimi', agent: 'kimi', folder: path.join(dir, 'projects', 'slow-kimi') });
  const batch = await tool('send_to_projects', {
    messages: [{ project: c.id, message: cutOff('batch by kimi') }, { project: slow.id, message: '[fake:wait=6000] [fake:echo] slow' }],
    wait_seconds: 60, wait_for: 'any',
  });
  assert.equal(batch.results[0].status, 'done', JSON.stringify(batch));
  assert.match(batch.results[0].reply, /batch by kimi$/);
  assert.equal(batch.results[0].agent, 'kimi');
  assert.equal(batch.results[1].status, 'working', JSON.stringify(batch));
  assert.deepEqual(batch.still_waiting, [batch.results[1].ticket]);
  const rest = await tool('wait_for_reply', { tickets: batch.still_waiting, wait_seconds: 60, wait_for: 'all' });
  assert.equal(rest.results[0].status, 'done', JSON.stringify(rest));

  // No agent can take it now: the waiting caller hears that it waits for an agent (not ChatGPT's limit), with its
  // ticket; the same ticket gets Kimi's reply once Kimi may take ChatGPT's work.
  await call('PUT', '/api/settings', { stand_in_order: [] });
  await call('POST', '/api/agents/codex/turn-on');
  const d = await codexProject('Waiting for an agent');
  const parked = await tool('send_message', { project: d.id, message: cutOff('done after the wait'), wait_seconds: 60 });
  assert.equal(parked.status, 'waiting_for_agent', JSON.stringify(parked));
  assert.ok(parked.ticket);
  assert.match(parked.reason, /^Waiting for ChatGPT: out of usage until /);
  const later = tool('wait_for_reply', { ticket: parked.ticket, wait_seconds: 60 });
  await sleep(500);
  await call('PUT', '/api/settings', { stand_in_order: ['kimi'] });
  const finished = await later;
  assert.equal(finished.status, 'done', JSON.stringify(finished));
  assert.match(finished.reply, /done after the wait$/);
  assert.equal(finished.agent, 'kimi');
  assert.equal(finished.ticket, parked.ticket);
});
