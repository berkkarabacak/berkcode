// feat/activity-log: the detailed activity log (src/activity.js): steps, run timing, tokens, end reasons, queue wait
// and app up/down events. Every agent is a stand-in from test/fixtures, and OpenRouter is a local test server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { removeFolder } from './fixtures/remove-folder.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = (agent) => path.join(root, 'test', 'fixtures', `fake-${agent}.mjs`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-activity-'));
const data = path.join(tmp, 'data');
const agyHome = path.join(data, 'antigravity');
fs.mkdirSync(path.join(agyHome, 'antigravity-cli'), { recursive: true });
fs.writeFileSync(path.join(agyHome, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ auth_method: 'oauth-personal', token: { fixture: 'main' } }));

// A local stand-in for OpenRouter: the first request asks for one tool call, the second answers.
const openRouterRequests = [];
const openRouter = http.createServer(async (req, res) => {
  if (req.url.startsWith('/models?')) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'fixture/activity', supported_parameters: ['tools'], context_length: 100_000 }] }));
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages } = JSON.parse(body);
  openRouterRequests.push(messages);
  res.setHeader('content-type', 'text/event-stream');
  const send = (event) => res.write(`data: ${JSON.stringify({ id: `gen-${openRouterRequests.length}`, ...event })}\n\n`);
  if (!messages.some((m) => m.role === 'tool')) {
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [
      { index: 0, id: 'call_list', type: 'function', function: { name: 'List', arguments: JSON.stringify({ path: '.' }) } },
    ] }, finish_reason: 'tool_calls' }] });
    send({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 10, cost: 0,
      completion_tokens_details: { reasoning_tokens: 3 }, prompt_tokens_details: { cached_tokens: 5 } } });
  } else {
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Listed.' }, finish_reason: 'stop' }] });
    send({ choices: [], usage: { prompt_tokens: 70, completion_tokens: 5, cost: 0 } });
  }
  res.end('data: [DONE]\n\n');
});
await new Promise((resolve) => openRouter.listen(0, '127.0.0.1', resolve));

Object.assign(process.env, {
  RUNNER_SERVER: '',
  RUNNER_DATA_DIR: data,
  RUNNER_PROJECTS_DIR: path.join(tmp, 'projects'),
  FAKE_CODEX_STATE: tmp,
  FAKE_KIMI_STATE: tmp,
  FAKE_AGY_STATE: tmp,
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, cli('codex')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, cli('kimi')]),
  RUNNER_KIMI_QUIET_MS: '300',
  RUNNER_ANTIGRAVITY_HOME: agyHome,
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, cli('agy')]),
  RUNNER_CLAUDE_CLI: cli('claude'),
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  RUNNER_OPENROUTER_BASE_URL: `http://127.0.0.1:${openRouter.address().port}`,
});
delete process.env.RUNNER_CODEX_HOME;

const express = (await import('express')).default;
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, getProject, updateProject } = await import('../src/projects.js');
const { ensureStandardEntries } = await import('../src/memory.js');
const { startRun, activeRunId, sendMessage, releaseQueued } = await import('../src/runner.js');
const { setSetting } = await import('../src/settings.js');
const { db } = await import('../src/db.js');
const activity = await import('../src/activity.js');
const { bus } = await import('../src/events.js');

const app = express();
app.use(express.json({ limit: '5mb' }));
mountMemoryMcp(app);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
setServerPort(server.address().port);

after(() => {
  server.close();
  openRouter.close();
  openRouter.closeAllConnections();
  db.close();
  removeFolder(tmp);
});

function newProject(name, agent, extra = {}) {
  const folder = path.join(tmp, name);
  fs.mkdirSync(folder, { recursive: true });
  const project = createProject({ name, folder, agent, task_prompt: extra.task ?? 'Keep going.', schedule: { type: 'interval', minutes: 30 }, model: extra.model });
  if (extra.turn_limit) updateProject(project.id, { turn_limit: extra.turn_limit });
  ensureStandardEntries(project.id);
  return getProject(project.id);
}

async function waitIdle(projectId) {
  for (let i = 0; i < 400 && activeRunId(projectId); i++) await sleep(100);
  assert.equal(activeRunId(projectId), null, 'run did not finish in time');
}

const run = (runId) => db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
const stepsOf = (runId) => db.prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY id').all(runId);
const logsOf = (runId) => db.prepare('SELECT seq, type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(runId);
const span = (step) => Date.parse(step.ended_at) - Date.parse(step.started_at);

function assertTimedSteps(steps) {
  for (const step of steps) {
    assert.ok(step.duration_ms > 0, `step ${step.call_key}: ${step.duration_ms}`);
    assert.equal(step.duration_ms, span(step));
  }
}

function assertThinkingTime(r) {
  assert.ok(Number.isInteger(r.thinking_ms) && r.thinking_ms > 0 && r.thinking_ms <= r.model_ms,
    `thinking ${r.thinking_ms}, model ${r.model_ms}`);
}

function assertTimingParts(r) {
  for (const field of ['setup_ms', 'tool_ms', 'test_ms', 'model_ms']) assert.ok(Number.isInteger(r[field]) && r[field] >= 0, `${field}: ${r[field]}`);
  assert.ok(r.agent_started_at && r.agent_ended_at && r.agent_started_at <= r.agent_ended_at);
  const agentMs = Date.parse(r.agent_ended_at) - Date.parse(r.agent_started_at);
  assert.ok(r.tool_ms <= agentMs + 1, `tool ${r.tool_ms} > agent ${agentMs}`);
  assert.ok(r.test_ms <= r.tool_ms);
}

// ---------- Pure parts ----------

test('unionMs counts overlapping and parallel intervals once and clips them to the window', () => {
  assert.equal(activity.unionMs([]), 0);
  assert.equal(activity.unionMs([[0, 10], [20, 30]]), 20);
  assert.equal(activity.unionMs([[0, 10], [5, 15]]), 15);
  assert.equal(activity.unionMs([[0, 100], [10, 20], [30, 40]]), 100);
  assert.equal(activity.unionMs([[20, 30], [0, 10], [10, 20]]), 30);
  assert.equal(activity.unionMs([[0, 100]], 20, 50), 30);
  assert.equal(activity.unionMs([[0, 10], [5, NaN], [30, 20]]), 10);
});

test('isTestCommand finds test runs and leaves other commands alone', () => {
  for (const label of [
    '$ npm test', '$ npm run test', '$ npm run test:unit', '$ pnpm test', '$ yarn test --watch=false', 'PS> npm test',
    '$ node --test test/activity.test.js', '$ node --test-reporter=spec --test', '$ pytest -q', '$ python -m pytest tests/',
    '$ npx jest', '$ npx vitest run', '$ npx playwright test', '$ go test ./...', '$ cargo test', '$ cd app && npm test',
    '$ CI=1 npm test', '$ timeout 120 npm test', '$ node scripts/run-browsers.mjs', '$ node tools/browser-home.cjs',
    '$ git add . ; npm test',
  ]) assert.equal(activity.isTestCommand(label), true, label);
  for (const label of [
    '$ cat jest.config.js', '$ grep -r pytest .', '$ npm install', '$ npm run build', '$ echo npm test is next',
    '$ node server.js', '$ ls test', '$ git commit -m "fix tests"', '$ npm run lint', '$ vim vitest.config.ts', null, '',
  ]) assert.equal(activity.isTestCommand(label), false, String(label));
});

test('step kinds and labels', () => {
  assert.equal(activity.toolStepKind('Bash'), 'command');
  assert.equal(activity.toolStepKind('Shell'), 'command');
  assert.equal(activity.toolStepKind('Edit'), 'edit');
  assert.equal(activity.toolStepKind('Grep'), 'search');
  assert.equal(activity.toolStepKind('mcp__agent_memory__memory'), 'memory');
  assert.equal(activity.toolStepKind('mcp__github__get_issue'), 'mcp');
  assert.equal(activity.toolStepKind('TodoWrite'), null);
  assert.equal(activity.acpStepKind('execute', 'Shell'), 'command');
  assert.equal(activity.acpStepKind('other', 'mcp__agent_memory__memory'), 'memory');
  assert.equal(activity.acpStepKind('fetch', 'x'), 'web');
  assert.equal(activity.codexStepKind({ type: 'reasoning' }), null);
  assert.equal(activity.codexStepKind({ type: 'mcp_tool_call', server: 'agent_memory' }), 'memory');
  assert.equal(activity.stepLabel(`$ echo one\nsecond line ${'x'.repeat(300)}`), '$ echo one');
  assert.equal(activity.stepLabel('x'.repeat(300)).length, 200);
  assert.equal(activity.stepLabel('$ curl -H "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"').includes('abcdefghijklmnop'), false);
});

test('token deltas: a counter that went down means the new reading is what was used', () => {
  assert.deepEqual(activity.usageSince({ input: 300, output: 30 }, { input: 100, output: 10 }), { input: 200, output: 20 });
  assert.deepEqual(activity.usageSince({ input: 50, output: 5 }, { input: 100, output: 10 }), { input: 50, output: 5 });
  assert.deepEqual(activity.usageSince({ input: 50 }, null), { input: 50 });
  assert.deepEqual(activity.addUsage({ input: 1 }, { input: 2, output: 3, reasoning: undefined }), { input: 3, output: 3 });
});

test('Claude\'s token counters come from modelUsage, summed over its models', async () => {
  const { claudeUsage } = await import('../src/agents/claude.js');
  const model = (fields) => ({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0,
    costUSD: 0, contextWindow: 200_000, maxOutputTokens: 32_000, ...fields });
  assert.deepEqual(claudeUsage({
    'claude-opus': model({ inputTokens: 100, cacheCreationInputTokens: 10, cacheReadInputTokens: 50, outputTokens: 25, thinkingTokens: 5 }),
    'claude-haiku': model({ inputTokens: 30, outputTokens: 6 }),
  }), { input: 190, output: 31, cached: 50, reasoning: 5 });
  assert.deepEqual(claudeUsage({ 'claude-opus': model({ inputTokens: 1, outputTokens: 2 }) }), { input: 1, output: 2, cached: 0 }, 'no thinking field: reasoning unknown');
  assert.equal(claudeUsage({ 'claude-opus': model({}) }), null, 'the zeroed counters of a crash are no reading');
  assert.equal(claudeUsage(undefined), null);
  assert.equal(claudeUsage({}), null);
});

test('runEndReason maps how a run ended', () => {
  const r = activity.runEndReason;
  assert.equal(r({ status: 'success' }), 'success');
  assert.equal(r({ status: 'stopped', stopReason: 'stopped' }), 'stopped');
  assert.equal(r({ status: 'failed', stopReason: 'timeout' }), 'time_limit');
  assert.equal(r({ status: 'failed', stopReason: 'stuck' }), 'stuck');
  assert.equal(r({ status: 'failed', stopReason: 'looping' }), 'loop');
  assert.equal(r({ status: 'interrupted', stopReason: 'shutdown' }), 'interrupted');
  assert.equal(r({ status: 'limit_reached', quotaMessage: 'resting' }), 'usage_limit');
  assert.equal(r({ status: 'limit_reached', outcome: 'max_turns' }), 'step_limit');
  assert.equal(r({ status: 'limit_reached', outcome: 'max_budget' }), 'budget');
  // Integration (feat/agent-stand-in): out of credit (the adapter's errorKind 'credit') is its own reason, not an error.
  assert.equal(r({ status: 'limit_reached', outcome: 'error', outage: 'credit' }), 'credit');
  assert.equal(r({ status: 'limit_reached', outcome: 'max_budget', outage: 'cap' }), 'budget', 'the monthly cap stays a budget');
  assert.equal(r({ status: 'stopped', stopReason: 'stopped', outage: 'credit' }), 'stopped', 'Stop wins');
  assert.equal(r({ status: 'failed', error: 'No Kimi account is signed in. Open Settings to check your sign-in.' }), 'auth');
  assert.equal(r({ status: 'failed', error: 'The agent stopped unexpectedly.' }), 'error');
});

// ---------- Agents ----------

test('ChatGPT: two turns with reused item ids are two steps, timed, with thinking and token deltas', async () => {
  const project = newProject('codex-activity', 'codex');
  const started = sendMessage(project.id, '[fake:activity] [fake:think-ms=500] [fake:step-ms=700] first');
  assert.equal(sendMessage(project.id, '[fake:activity] [fake:step-ms=300] second').queued, true);
  await waitIdle(project.id);
  const r = run(started.runId);
  assert.equal(r.status, 'success', r.error);
  assert.equal(r.end_reason, 'success');
  const steps = stepsOf(r.id);
  // Both turns' commands are item_0 in their own codex process: still two steps, one per turn.
  assert.deepEqual(steps.map((s) => [s.turn, s.call_key, s.kind, s.label, s.is_test, s.status, s.exit_code]), [
    [1, '1:item_1', 'command', '$ npm test', 1, 'ok', 0],
    [2, '2:item_0', 'command', '$ npm test', 1, 'ok', 0],
  ]);
  const logs = logsOf(r.id);
  for (const step of steps) {
    assert.equal(logs.find((l) => l.seq === step.log_seq)?.content, '$ npm test');
    assert.equal(logs.find((l) => l.seq === step.result_seq)?.type, 'tool_result');
  }
  assertTimedSteps(steps);
  assertTimingParts(r);
  assert.equal(r.tool_calls, 2);
  assert.equal(r.tool_errors, 0);
  assert.ok(r.tool_ms > 0, `tool ${r.tool_ms}`);
  assert.equal(r.test_ms, r.tool_ms);
  assertThinkingTime(r);
  // Codex reports the thread's running totals (1200 input per turn in the stand-in): the run counts what it used.
  assert.deepEqual([r.input_tokens, r.output_tokens, r.reasoning_tokens, r.cached_tokens], [2400, 160, 40, 200]);
  const saved = JSON.parse(getProject(project.id).session_usage_json);
  assert.equal(saved.session, r.session_id);
  assert.equal(saved.input, 2400);

  // The next run resumes the same thread: only its own tokens count.
  const next = sendMessage(project.id, '[fake:activity] third');
  await waitIdle(project.id);
  const r2 = run(next.runId);
  assert.equal(r2.status, 'success', r2.error);
  assert.equal(r2.session_id, r.session_id);
  assert.deepEqual([r2.input_tokens, r2.output_tokens], [1200, 80]);
  assert.equal(JSON.parse(getProject(project.id).session_usage_json).input, 3600);
});

// feat/activity-log: the chat learns each step's time from a light 'step' event (one per finished step).
test('a finished step sends one step event with its log line and duration, nothing more', async () => {
  const project = newProject('step-events', 'codex');
  const events = [];
  const listen = (event) => {
    if (event.type === 'step' && event.data.projectId === project.id) events.push(event.data);
  };
  bus.on('event', listen);
  try {
    const started = sendMessage(project.id, '[fake:activity] [fake:step-ms=300] go');
    await waitIdle(project.id);
    const r = run(started.runId);
    assert.equal(r.status, 'success', r.error);
    const steps = stepsOf(r.id);
    assert.equal(steps.length, 1);
    assert.equal(events.length, 1, JSON.stringify(events));
    const [event] = events;
    assert.equal(event.runId, r.id);
    assert.equal(event.conversationId, r.conversation_id);
    assert.deepEqual(event.step, {
      log_seq: steps[0].log_seq, kind: 'command', is_test: true, started_at: steps[0].started_at, ended_at: steps[0].ended_at,
      duration_ms: steps[0].duration_ms, status: 'ok',
    });
    assert.equal(Object.hasOwn(event.step, 'label'), false, 'the event carries no command text');
  } finally {
    bus.off('event', listen);
  }
});

test('Kimi: parallel steps count once in tool time, and thinking bursts are timed', async () => {
  const project = newProject('kimi-activity', 'kimi');
  const started = sendMessage(project.id, '[fake:activity] [fake:parallel] [fake:think-ms=400] [fake:step-ms=600]');
  await waitIdle(project.id);
  const r = run(started.runId);
  assert.equal(r.status, 'success', r.error);
  const steps = stepsOf(r.id);
  assert.deepEqual(steps.map((s) => [s.kind, s.is_test, s.status]), [['command', 1, 'ok'], ['command', 1, 'ok']]);
  assert.deepEqual(steps.map((s) => s.label), ['$ npm test -- part1', '$ npm test -- part2']);
  assertTimedSteps(steps);
  assertTimingParts(r);
  // Use the recorded intervals so the expected overlap follows when the runner received the events.
  const [first, second] = steps;
  const overlap = Math.max(0, Math.min(Date.parse(first.ended_at), Date.parse(second.ended_at))
    - Math.max(Date.parse(first.started_at), Date.parse(second.started_at)));
  assert.equal(r.tool_ms, first.duration_ms + second.duration_ms - overlap, 'overlap contributes once to tool time');
  assert.equal(r.test_ms, r.tool_ms);
  assertThinkingTime(r);
  // Kimi's start-up and session load are setup: the agent's time starts with the prompt.
  const sessionLine = logsOf(r.id).find((l) => l.type === 'system' && /^Kimi started a new session/.test(l.content));
  assert.ok(sessionLine, 'no session line');
  const sessionTs = db.prepare('SELECT ts FROM run_logs WHERE run_id = ? AND seq = ?').get(r.id, sessionLine.seq).ts;
  assert.ok(r.agent_started_at >= sessionTs, `${r.agent_started_at} < ${sessionTs}`);
  assert.ok(r.setup_ms > 0, `setup ${r.setup_ms}`);
  // Kimi's quiet wait after its answer is not model time.
  const agentMs = Date.parse(r.agent_ended_at) - Date.parse(r.agent_started_at);
  assert.ok(r.model_ms + r.tool_ms < agentMs, `model ${r.model_ms} + tool ${r.tool_ms} vs agent ${agentMs}`);
  assert.equal(r.input_tokens, null);
});

test('Antigravity: each tool call is a step', async () => {
  const project = newProject('agy-activity', 'antigravity');
  const started = sendMessage(project.id, '[fake:steps] Loop.');
  await waitIdle(project.id);
  const r = run(started.runId);
  assert.equal(r.status, 'success', r.error);
  const steps = stepsOf(r.id);
  assert.equal(steps.length, 10);
  assert.ok(steps.every((s) => s.kind === 'read' && s.status === 'ok' && s.ended_at && s.label));
  assert.equal(r.tool_calls, 10);
  assertTimingParts(r);
});

test('Claude: tool steps from tool_use and tool_result, thinking, and the session\'s token totals from modelUsage', async () => {
  setSetting('api_key', 'sk-ant-fixture-only');
  const project = newProject('claude-activity', 'claude');
  const started = sendMessage(project.id, '[fake:activity] [fake:tools] [fake:think-ms=300] [fake:step-ms=800]');
  assert.equal(sendMessage(project.id, 'and once more').queued, true);
  await waitIdle(project.id);
  const r = run(started.runId);
  assert.equal(r.status, 'success', r.error);
  const steps = stepsOf(r.id);
  // The to-do list is not a step; the second turn runs no tools.
  assert.deepEqual(steps.map((s) => [s.turn, s.call_key, s.kind, s.label, s.is_test, s.status]), [
    [1, 'toolu_1', 'command', '$ npm test', 1, 'failed'],
    [1, 'toolu_2', 'read', 'Read README.md', 0, 'ok'],
  ]);
  assertTimedSteps(steps);
  assertTimingParts(r);
  assert.equal(r.tool_calls, 2);
  assert.equal(r.tool_errors, 1);
  assert.equal(r.test_ms, steps[0].duration_ms, 'only the test command contributes to test time');
  assertThinkingTime(r);
  // Tokens come from modelUsage, the session's running total (a result's `usage` is its own turn only): two turns of
  // 160 input tokens are 320, not 160 + 320, nor the last turn's 160. The 5 thinking tokens are part of the output.
  assert.deepEqual([r.input_tokens, r.output_tokens, r.reasoning_tokens, r.cached_tokens], [320, 45, 5, 100]);
  const saved = JSON.parse(getProject(project.id).session_usage_json);
  assert.deepEqual(saved, { session: r.session_id, input: 320, output: 45, cached: 100, reasoning: 5 });

  // The next run continues the session, whose counters carry on from the saved totals: only its own tokens count.
  const next = sendMessage(project.id, '[fake:activity] a third turn');
  await waitIdle(project.id);
  const r2 = run(next.runId);
  assert.equal(r2.status, 'success', r2.error);
  assert.equal(r2.session_id, r.session_id);
  assert.deepEqual([r2.input_tokens, r2.output_tokens, r2.reasoning_tokens, r2.cached_tokens], [160, 20, 0, 50]);

  // Without a saved reading (the first run after the update that brings the activity log) a continued session's share
  // is not known: its tokens stay empty, never the whole session's, and its reading is kept for the next run.
  db.prepare('UPDATE projects SET session_usage_json = NULL WHERE id = ?').run(project.id);
  const third = sendMessage(project.id, '[fake:activity] a fourth turn');
  await waitIdle(project.id);
  const r3 = run(third.runId);
  assert.equal(r3.status, 'success', r3.error);
  assert.equal(r3.session_id, r.session_id);
  assert.deepEqual([r3.input_tokens, r3.output_tokens, r3.reasoning_tokens, r3.cached_tokens], [null, null, null, null]);
  assert.equal(JSON.parse(getProject(project.id).session_usage_json).input, 640);
  const fourth = sendMessage(project.id, '[fake:activity] a fifth turn');
  await waitIdle(project.id);
  assert.deepEqual([run(fourth.runId).input_tokens, run(fourth.runId).output_tokens], [160, 20]);
});

test('ChatGPT: a continued thread without a saved reading gets no tokens, and its reading is kept', async () => {
  const project = newProject('codex-no-baseline', 'codex');
  const first = sendMessage(project.id, '[fake:activity] first');
  await waitIdle(project.id);
  const r1 = run(first.runId);
  assert.equal(r1.status, 'success', r1.error);
  assert.deepEqual([r1.input_tokens, r1.output_tokens], [1200, 80]);
  db.prepare('UPDATE projects SET session_usage_json = NULL WHERE id = ?').run(project.id);
  const second = sendMessage(project.id, '[fake:activity] second');
  await waitIdle(project.id);
  const r2 = run(second.runId);
  assert.equal(r2.status, 'success', r2.error);
  assert.equal(r2.session_id, r1.session_id);
  assert.deepEqual([r2.input_tokens, r2.output_tokens, r2.reasoning_tokens, r2.cached_tokens], [null, null, null, null]);
  assert.equal(JSON.parse(getProject(project.id).session_usage_json).input, 2400);
  const third = sendMessage(project.id, '[fake:activity] third');
  await waitIdle(project.id);
  assert.deepEqual([run(third.runId).input_tokens, run(third.runId).output_tokens], [1200, 80]);
});

test('OpenRouter: a tool call is a step, and every request\'s tokens are added up', async () => {
  setSetting('openrouter_key', 'sk-or-fixture-only');
  const project = newProject('openrouter-activity', 'openrouter', { model: 'fixture/activity' });
  fs.writeFileSync(path.join(project.folder, 'notes.txt'), 'hello');
  const started = sendMessage(project.id, 'List the files.');
  await waitIdle(project.id);
  const r = run(started.runId);
  assert.equal(r.status, 'success', r.error);
  const steps = stepsOf(r.id);
  assert.deepEqual(steps.map((s) => [s.call_key, s.kind, s.status]), [['call_list', 'read', 'ok']]);
  assert.match(steps[0].label, /^List /);
  assert.ok(steps[0].output_chars > 0);
  assert.equal(logsOf(r.id).find((l) => l.seq === steps[0].result_seq)?.type, 'tool_result');
  assertTimingParts(r);
  assert.equal(r.thinking_ms, null);
  assert.deepEqual([r.input_tokens, r.output_tokens, r.reasoning_tokens, r.cached_tokens], [120, 15, 3, 5]);
});

test("Claude: a subagent's own tool calls are not steps of their own", async () => {
  setSetting('api_key', 'sk-ant-fixture-only');
  const project = newProject('claude-subagent', 'claude');
  const started = sendMessage(project.id, '[fake:activity] [fake:subagent] [fake:step-ms=400]');
  await waitIdle(project.id);
  const r = run(started.runId);
  assert.equal(r.status, 'success', r.error);
  const steps = stepsOf(r.id);
  // The Task is one step; the command its subagent ran inside it (not in the log either) is not counted a second time.
  assert.deepEqual(steps.map((s) => [s.call_key, s.kind, s.label, s.status]), [['toolu_task', 'other', 'Sub-agent: Look around', 'ok']]);
  assert.equal(logsOf(r.id).some((l) => l.content === '$ ls'), false);
  assert.equal(r.tool_calls, 1);
  // Under load, the runner can read the start event late and measure less than the fixture's sleep.
  assert.ok(r.tool_ms > 0, `tool ${r.tool_ms}`);
  assert.equal(r.tool_ms, span(steps[0]), 'the Task contributes its measured duration once');
  // The subagent's tokens (its own model in modelUsage) count with the main loop's.
  assert.deepEqual([r.input_tokens, r.output_tokens, r.reasoning_tokens, r.cached_tokens], [160 + 30, 20 + 6, null, 50]);
});

// ---------- How the times nest ----------

test('thinking during a tool is not thinking, the quiet wait is not model time, and times are clipped to the agent', () => {
  const project = newProject('timing-math', 'kimi');
  const t0 = Date.parse('2026-01-05T10:00:00.000Z');
  const at = (s) => new Date(t0 + s * 1000).toISOString();
  const runId = Number(db.prepare(`INSERT INTO runs (project_id, trigger, started_at, status, ended_at, agent)
    VALUES (?, 'manual', ?, 'success', ?, 'kimi')`).run(project.id, at(0), at(70)).lastInsertRowid);
  const step = db.prepare(`INSERT INTO run_steps (run_id, project_id, kind, is_test, started_at, ended_at, duration_ms, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  step.run(runId, project.id, 'command', 1, at(10), at(30), 20_000, 'ok'); // a test, 10-30 s
  step.run(runId, project.id, 'read', 0, at(20), at(40), 20_000, 'failed'); // in parallel, 20-40 s: tools 10-40 s
  // The agent worked from 5 s (its prompt) to 65 s; it thought 2-8 s and 25-45 s, and the last 60-70 s were a quiet wait.
  const steps = {
    ...activity.NO_STEPS,
    facts: () => ({ windows: [[t0 + 5_000, t0 + 65_000]], thinking: [[t0 + 2_000, t0 + 8_000], [t0 + 25_000, t0 + 45_000]],
      idle: [[t0 + 60_000, t0 + 70_000]], usage: {}, sessionUsage: undefined }),
  };
  activity.finishRunActivity(runId, { steps, startedMs: t0, projectId: project.id, agent: 'kimi', endReason: 'success' });
  const r = run(runId);
  assert.equal(r.agent_started_at, at(5));
  assert.equal(r.agent_ended_at, at(65));
  assert.equal(r.setup_ms, 5_000);
  assert.equal(r.tool_ms, 30_000, 'parallel steps count once');
  assert.equal(r.test_ms, 20_000, 'tests are part of the tool time');
  // Agent time 60 s, less 5 s of quiet wait inside it, less 30 s of tools.
  assert.equal(r.model_ms, 25_000);
  // Thinking 5-8 s (clipped to the agent's start) and 40-45 s; 25-40 s was during the tools.
  assert.equal(r.thinking_ms, 8_000);
  assert.ok(r.thinking_ms <= r.model_ms);
  assert.deepEqual([r.tool_calls, r.tool_errors, r.end_reason], [2, 1, 'success']);
});

// ---------- End reasons and queue wait ----------

test('end reasons: auth, skipped and step limit', async () => {
  setSetting('api_key', '');
  const claude = newProject('claude-no-key', 'claude');
  const noKey = sendMessage(claude.id, 'hello');
  await waitIdle(claude.id);
  assert.equal(run(noKey.runId).end_reason, 'auth');
  setSetting('api_key', 'sk-ant-fixture-only');

  const loop = newProject('codex-loop-activity', 'codex', { task: 'Loop. [fake:loop]', turn_limit: 3 });
  const looping = startRun(loop.id, 'manual');
  const skipped = startRun(loop.id, 'schedule');
  assert.equal(skipped.status, 'skipped');
  assert.equal(run(skipped.runId).end_reason, 'skipped');
  await waitIdle(loop.id);
  const r = run(looping.runId);
  assert.equal(r.status, 'limit_reached', r.error);
  assert.equal(r.end_reason, 'step_limit');
  assert.ok(r.tool_calls >= 3);
});

test('queue wait leaves out the time a message was held', async () => {
  const project = newProject('codex-queue', 'codex');
  const first = sendMessage(project.id, '[fake:answer]');
  const { item } = sendMessage(project.id, '[fake:answer] queued');
  db.prepare("UPDATE chat_queue SET held_reason = 'test hold' WHERE id = ?").run(item.id);
  // Give the queued message a known wait before it was held. Releasing it stamps the actual hold duration.
  const heldAt = '2026-01-05T10:00:00.000Z';
  const queuedAt = '2026-01-05T09:59:59.250Z';
  db.prepare('UPDATE chat_queue SET created_at = ?, held_at = ? WHERE id = ?').run(queuedAt, heldAt, item.id);
  await waitIdle(project.id);
  const { ts: beforeRelease } = db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS ts").get();
  assert.equal(releaseQueued(project.id, item.id), true);
  await waitIdle(project.id);
  const delivery = db.prepare('SELECT * FROM chat_queue_deliveries WHERE queue_id = ?').get(item.id);
  assert.equal(delivery.queued_at, queuedAt);
  assert.ok(delivery.delivered_at);
  const deliveredMs = Date.parse(delivery.delivered_at);
  const heldSince = Date.parse(heldAt);
  assert.ok(delivery.held_ms >= Date.parse(beforeRelease) - heldSince && delivery.held_ms <= deliveredMs - heldSince,
    `held ${delivery.held_ms}, released between ${beforeRelease} and ${delivery.delivered_at}`);
  const second = run(delivery.run_id);
  assert.notEqual(second.id, first.runId);
  assert.equal(delivery.seq, 1);
  assert.equal(second.queue_wait_ms, deliveredMs - Date.parse(queuedAt) - delivery.held_ms);
  assert.equal(run(first.runId).queue_wait_ms, null);
});

// ---------- App up and down ----------

test('noteBeat and recordAppStart record app_gap only after a long pause', () => {
  const events = () => db.prepare("SELECT kind, at, detail FROM app_events WHERE kind = 'app_gap' ORDER BY id").all();
  const before = events().length;
  const t0 = Date.parse('2026-12-01T10:00:00.000Z');
  activity.noteBeat(t0);
  activity.noteBeat(t0 + 60_000);
  assert.equal(events().length, before);
  activity.noteBeat(t0 + 60_000 + 600_000);
  const gaps = events().slice(before);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].at, new Date(t0 + 660_000).toISOString());
  assert.deepEqual(JSON.parse(gaps[0].detail), { from: new Date(t0 + 60_000).toISOString() });

  activity.recordAppStart(new Date(t0).toISOString(), t0 + 120_000);
  assert.equal(events().length, before + 1);
  activity.recordAppStart(new Date(t0).toISOString(), t0 + 400_000);
  assert.equal(events().length, before + 2);
  const starts = db.prepare("SELECT detail FROM app_events WHERE kind = 'app_start' ORDER BY id DESC LIMIT 1").get();
  assert.deepEqual(JSON.parse(starts.detail), { last_beat: new Date(t0).toISOString() });
});

test('after a restart, open steps end at the run\'s last sign of life', () => {
  const project = newProject('cut-run', 'codex');
  const iso = (ms) => new Date(ms).toISOString();
  const t0 = Date.parse('2026-12-02T08:00:00.000Z');
  const runId = Number(db.prepare(`INSERT INTO runs (project_id, trigger, started_at, status, agent, agent_started_at)
    VALUES (?, 'manual', ?, 'running', 'codex', ?)`).run(project.id, iso(t0), iso(t0 + 2_000)).lastInsertRowid);
  const insertStep = db.prepare(`INSERT INTO run_steps (run_id, project_id, turn, call_key, kind, label, is_test, started_at)
    VALUES (?, ?, 1, ?, 'command', '$ npm test', 1, ?)`);
  insertStep.run(runId, project.id, 'a', iso(t0 + 5_000));
  insertStep.run(runId, project.id, 'b', iso(t0 + 50_000));
  db.prepare("INSERT INTO run_logs (run_id, seq, ts, type, content) VALUES (?, 1, ?, 'tool', '$ npm test')").run(runId, iso(t0 + 30_000));
  // The app's last beat came after the last log entry; it restarted hours later.
  activity.closeInterruptedSteps(iso(t0 + 40_000));
  const steps = stepsOf(runId);
  assert.deepEqual(steps.map((s) => [s.status, s.ended_at, s.duration_ms]), [
    ['interrupted', iso(t0 + 40_000), 35_000],
    // A step that started after the last sign of life ends where it started.
    ['interrupted', iso(t0 + 50_000), 0],
  ]);
  const r = run(runId);
  assert.equal(r.end_reason, 'interrupted');
  assert.equal(r.agent_ended_at, iso(t0 + 40_000));
  assert.equal(r.setup_ms, 2_000);
  assert.equal(r.tool_ms, 35_000);
  assert.equal(r.test_ms, 35_000);
  assert.equal(r.model_ms, 3_000);
  // Nothing is left open, so a second start-up changes nothing.
  activity.closeInterruptedSteps(iso(t0 + 90_000));
  assert.deepEqual(stepsOf(runId).map((s) => s.ended_at), steps.map((s) => s.ended_at));
  db.prepare("UPDATE runs SET status = 'interrupted', ended_at = ? WHERE id = ?").run(iso(t0 + 40_000), runId);
});

// ---------- The real server ----------

test('the server records app_start, app_gap and app_stop, and closes a step a crash cut off', { timeout: 90_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-activity-app-'));
  const appData = path.join(dir, 'data');
  const home = path.join(appData, 'antigravity');
  fs.mkdirSync(path.join(home, 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { fixture: true } }));
  const children = [];
  let output = '';
  let port = 31000 + Math.floor(Math.random() * 4000);
  t.after(async () => {
    for (const { child, exited } of children) {
      child.kill('SIGKILL');
      await exited;
    }
    removeFolder(dir);
  });
  const query = (sql, ...args) => {
    const conn = new DatabaseSync(path.join(appData, 'app.db'));
    try {
      return conn.prepare(sql).all(...args);
    } finally {
      conn.close();
    }
  };
  const until = async (check, description) => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const result = await check();
      if (result) return result;
      await sleep(50);
    }
    assert.fail(`${description}\n${output}`);
  };
  async function start() {
    const env = {
      ...process.env,
      RUNNER_DATA_DIR: appData,
      RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
      RUNNER_SERVER: '',
      RUNNER_LAUNCHER: '1',
      RUNNER_NO_TRAY: '1',
      RUNNER_SHUTDOWN_GRACE_MS: '2000',
      RUNNER_KIMI_QUIET_MS: '300',
      RUNNER_HISTORY_DELAY_MS: '500',
      RUNNER_ANTIGRAVITY_HOME: home,
      FAKE_CODEX_STATE: dir,
      FAKE_KIMI_STATE: dir,
      FAKE_AGY_STATE: dir,
    };
    let child;
    let exited;
    let info;
    // Another test file's app can already run on the port: this app then says so and stops ("already running"), and it
    // starts again on another port.
    for (let attempt = 0; !info; attempt++) {
      output = '';
      child = spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      exited = new Promise((resolve) => child.once('exit', resolve));
      children.push({ child, exited });
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      const running = await until(() => {
        if (child.exitCode !== null) return 'stopped';
        try {
          const runtime = JSON.parse(fs.readFileSync(path.join(appData, 'runtime.json'), 'utf8'));
          if (runtime.pid === child.pid) return runtime;
        } catch {
          /* starting */
        }
      }, 'The server did not start');
      if (running !== 'stopped') info = running;
      else {
        assert.ok(attempt < 2 && output.includes('already running'), output);
        port = 31000 + Math.floor(Math.random() * 4000);
      }
    }
    port = info.port;
    const base = `http://127.0.0.1:${port}`;
    const post = async (route, body) => {
      const response = await fetch(new URL(route, base), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const json = await response.json();
      assert.ok(response.ok, JSON.stringify(json));
      return json;
    };
    return {
      post,
      crash: async () => {
        child.kill('SIGKILL');
        await exited;
      },
      stop: async () => {
        await post('/api/restart', {});
        assert.equal(await exited, 75, output);
      },
    };
  }

  const first = await start();
  const { id } = await first.post('/api/projects', { name: 'kimi', agent: 'kimi', folder: path.join(dir, 'kimi') });
  await first.post(`/api/projects/${id}/chat`, { message: '[fake:hang] work' });
  const cut = await until(() => query("SELECT * FROM run_steps WHERE kind = 'command' AND ended_at IS NULL")[0], 'No open step');
  await sleep(300);
  await first.crash();
  const lastLog = query('SELECT MAX(ts) AS ts FROM run_logs WHERE run_id = ?', cut.run_id)[0].ts;
  const oldBeat = new Date(Date.now() - 10 * 60_000).toISOString();
  query("UPDATE settings SET value = ? WHERE key = 'heartbeat'", oldBeat);

  const restartedAt = new Date().toISOString();
  const second = await start();
  // feat/activity-log: after its start the app brings the daily history up to date, today included.
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await until(() => query("SELECT 1 FROM daily_stats WHERE day = ? AND project_id = 0 AND agent = '' AND computed_at >= ?", today, restartedAt)[0],
    'The daily history was not brought up to date after the start');
  // runtime.json is written before the start-up work, so wait for it.
  const step = await until(() => query('SELECT * FROM run_steps WHERE id = ? AND ended_at IS NOT NULL', cut.id)[0], 'The cut step was not closed');
  assert.equal(step.status, 'interrupted');
  assert.equal(step.ended_at, lastLog > step.started_at ? lastLog : step.started_at);
  const cutRun = query('SELECT * FROM runs WHERE id = ?', cut.run_id)[0];
  assert.equal(cutRun.end_reason, 'interrupted');
  // Its agent time ends at its last sign of life too, not at the restart.
  assert.ok(cutRun.agent_started_at && cutRun.agent_started_at <= step.started_at);
  assert.equal(cutRun.agent_ended_at, step.ended_at);
  assert.ok(cutRun.tool_ms >= span(step), `tool ${cutRun.tool_ms}`);
  assert.ok(cutRun.tool_calls >= 2);
  await second.stop();

  const events = query('SELECT kind, detail FROM app_events ORDER BY id');
  assert.deepEqual(events.map((e) => e.kind), ['app_start', 'app_gap', 'app_start', 'app_stop']);
  assert.deepEqual(JSON.parse(events[1].detail), { from: oldBeat });
  assert.deepEqual(JSON.parse(events[2].detail), { last_beat: oldBeat });
});
