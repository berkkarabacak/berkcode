import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { codexUsageLimit, kimiUsageLimit } from '../src/agents/usageLimit.js';
import { kimiRecord, kimiTurnTrouble } from '../src/agents/kimiRecord.js';
import { removeFolder } from './fixtures/remove-folder.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-accounts-'));
const data = path.join(tmp, 'data');
process.env.RUNNER_DATA_DIR = data;
process.env.RUNNER_CODEX_HOME = path.join(tmp, 'main-codex');
process.env.KIMI_CODE_HOME = path.join(tmp, 'main-kimi');
process.env.HOME = path.join(tmp, 'home');
process.env.FAKE_CODEX_STATE = tmp;
process.env.FAKE_KIMI_STATE = tmp;
process.env.RUNNER_CODEX_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))]);
process.env.RUNNER_KIMI_COMMAND = JSON.stringify([process.execPath, fileURLToPath(new URL('./fixtures/fake-kimi.mjs', import.meta.url))]);
process.env.RUNNER_KIMI_QUIET_MS = '50';
// feat/agent-stand-in: these tests are about account switching, so no other agent takes the work.
process.env.RUNNER_AUTO_STAND_IN = 'off';

const { accountDetails, accountsFor, addAccount, extraAccountHome, isResting, orderAccounts } = await import('../src/accounts.js');
const { db } = await import('../src/db.js');
const { bus } = await import('../src/events.js');
const { mountMemoryMcp, setServerPort } = await import('../src/mcpHttp.js');
const { createProject, getProject } = await import('../src/projects.js');
const { activeRunId, sendMessage, stopRun } = await import('../src/runner.js');
const { getSetting, setSetting } = await import('../src/settings.js');
const { usageReport } = await import('../src/usage.js');

const app = express();
app.use(express.json());
mountMemoryMcp(app);
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
setServerPort(server.address().port);

beforeEach(() => {
  db.exec('DELETE FROM agent_accounts WHERE is_main = 0');
  db.exec('UPDATE agent_accounts SET position = 0, rest_until = NULL, reset_known = 0');
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  removeFolder(tmp);
});

function project(agent, name) {
  const folder = path.join(tmp, `${agent}-${name}`);
  fs.mkdirSync(folder);
  return createProject({ agent, name, folder, timezone: 'UTC', schedule: { type: 'interval', minutes: 30 } });
}

function prompts(agent) {
  const file = path.join(tmp, agent === 'codex' ? 'codex-starts.jsonl' : 'prompts.jsonl');
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      .filter((row) => agent === 'kimi' || row.command === 'exec')
    : [];
}

async function finished(p, start) {
  for (let i = 0; i < 250 && activeRunId(p.id); i++) await sleep(40);
  assert.equal(activeRunId(p.id), null, 'run did not finish in time');
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(start.runId);
}

const send = (p, message) => finished(p, sendMessage(p.id, message));
const runLogs = (run) => db.prepare('SELECT type, content FROM run_logs WHERE run_id = ? ORDER BY seq').all(run.id);
const homeOf = (agent, start) => agent === 'codex' ? start.codexHome : start.kimiHome;
const promptOf = (agent, start) => agent === 'codex' ? start.prompt : start.text;

test('switching defaults off, Main keeps the original environment, and native sessions still resume', async () => {
  assert.equal(getSetting('switch_accounts_on_limit'), false);
  for (const agent of ['codex', 'kimi']) {
    assert.deepEqual(accountsFor(agent).map((a) => a.label), ['Main']);
    const p = project(agent, 'original-folders');
    const first = await send(p, '[fake:answer] First question.');
    db.prepare('UPDATE projects SET session_account_id = NULL WHERE id = ?').run(p.id);
    const next = await send(p, '[fake:answer] Another question.');
    assert.equal(first.status, 'success', first.error);
    assert.equal(next.status, 'success', next.error);
    assert.equal(next.session_id, first.session_id);
    assert.equal(next.session_mode, 'resumed');
    assert.equal(next.account_label, 'Main');
    const start = prompts(agent).at(-1);
    assert.equal(homeOf(agent, start), agent === 'codex' ? process.env.RUNNER_CODEX_HOME : process.env.KIMI_CODE_HOME);
    if (agent === 'kimi') assert.deepEqual([start.home, start.noUpdate, start.noCron, start.steps], [process.env.HOME, '1', '1', '0']);
    assert.doesNotMatch(promptOf(agent, start), /Continuing with a new agent session/);
  }
});

test('Codex parses structured and display reset times, and Kimi requires explicit quota evidence', () => {
  const now = new Date(2026, 11, 1, 8).getTime();
  const at15 = new Date(2026, 11, 1, 15, 5).getTime();
  assert.deepEqual(codexUsageLimit({ error: { type: 'usage_limit_reached', resets_at: at15 / 1000 } }, now), { kind: 'usage_limit', resetAt: at15 });
  assert.equal(codexUsageLimit("You've hit your usage limit. Try again at 3:05 PM.", now).resetAt, at15);
  assert.equal(codexUsageLimit('You’ve hit your usage limit. Try again at Dec 2nd, 2026 3:05 PM.', now).resetAt, new Date(2026, 11, 2, 15, 5).getTime());
  assert.equal(codexUsageLimit('You’ve hit your usage limit. Try again later.', now).resetAt, null);
  assert.equal(kimiUsageLimit({ data: { kind: 'quota_exhausted' } }, now).resetAt, null);
  assert.equal(kimiUsageLimit("403 You've reached your weekly (7-day) usage limit.", now).kind, 'usage_limit');
  for (const text of ['429 Too many requests', '429 The engine is currently overloaded', 'Authentication required', 'request timed out']) {
    assert.equal(codexUsageLimit(text, now), null);
    assert.equal(kimiUsageLimit(text, now), null);
  }
});

// Kimi Code CLI 2.8 ends a turn that failed as a normal end over ACP; only its own record of the session says why.
const MONTHLY = {
  code: 'provider.api_error',
  name: 'APIProviderQuotaExhaustedError',
  message: "You've reached your monthly usage limit for this billing cycle. Your quota will reset in the next cycle. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/settings/subscription?tab=quota",
  details: { requestId: null, statusCode: 429, traceId: 'trace' },
  retryable: false,
};
const SERVER_ERROR = { code: 'provider.api_error', name: 'APIProviderError', message: 'Internal server error', details: { statusCode: 500 } };

test("Kimi's out-of-usage error: by its name, with a reset time only when the message gives one", () => {
  const now = Date.parse('2026-12-09T01:00:00Z');
  assert.deepEqual(kimiUsageLimit(MONTHLY, now), { kind: 'usage_limit', resetAt: null }, '"the next cycle" is no time');
  assert.equal(kimiUsageLimit({ name: 'APIProviderQuotaExhaustedError', message: 'Quota exhausted.' }, now).kind, 'usage_limit', 'the name alone');
  const at = (message) => kimiUsageLimit({ name: 'APIProviderQuotaExhaustedError', message }, now).resetAt;
  assert.equal(at('Your quota resets at 2026-12-09T03:30:00Z.'), Date.parse('2026-12-09T03:30:00Z'));
  assert.equal(at('Your quota resets at 2026-12-09 05:30 +03:00.'), Date.parse('2026-12-09T02:30:00Z'));
  assert.equal(at('Try again in 2h 30m.'), now + 150 * 60_000);
  assert.equal(at('It is available again in 45 minutes.'), now + 45 * 60_000);
  assert.equal(at('Your quota resets in 3 days.'), now + 3 * 86_400_000);
  assert.equal(at('Your quota resets at 2026-12-08T00:00:00Z.'), null, 'a time already past is no reset time');
  assert.equal(kimiUsageLimit(SERVER_ERROR, now), null);
});

test("Kimi's record of a session: which turns failed, and why", () => {
  const now = Date.parse('2026-12-09T01:00:00Z');
  const prompt = (turnId, trigger = 'normal') => ({ type: 'turn.prompt', turnId, trigger, origin: { kind: trigger === 'notify' ? 'task' : 'user' } });
  const ended = (turnId, reason, error) => ({ type: 'turn.ended', turnId, reason, ...(error ? { error } : {}) });
  assert.equal(kimiTurnTrouble([prompt(0), ended(0, 'completed')], now), null);
  assert.deepEqual(kimiTurnTrouble([prompt(0), ended(0, 'failed', MONTHLY)], now), { usageLimit: { kind: 'usage_limit', resetAt: null } });
  assert.deepEqual(kimiTurnTrouble([prompt(0), ended(0, 'failed', SERVER_ERROR)], now), { error: SERVER_ERROR });
  assert.deepEqual(kimiTurnTrouble([prompt(0), ended(0, 'failed')], now), { error: { message: 'the turn failed' } });
  assert.equal(kimiTurnTrouble([prompt(0), ended(0, 'cancelled')], now), null);
  // A turn Kimi started by itself (a background task finished): out of usage there means out of usage for the next prompt
  // too; another failure of its own is not the prompt's.
  assert.ok(kimiTurnTrouble([prompt(0), ended(0, 'completed'), prompt(1, 'notify'), ended(1, 'failed', MONTHLY)], now).usageLimit);
  assert.equal(kimiTurnTrouble([prompt(0), ended(0, 'completed'), prompt(1, 'notify'), ended(1, 'failed', SERVER_ERROR)], now), null);
  assert.equal(kimiTurnTrouble([ended(7, 'failed', SERVER_ERROR)], now), null, 'a turn that started before the prompt is not its own');
  assert.equal(kimiTurnTrouble([{ ...prompt(0), agentId: 'sub-1' }, { ...ended(0, 'failed', SERVER_ERROR), agentId: 'sub-1' }], now), null, "a subagent's turn");
  assert.equal(kimiTurnTrouble([], now), null);

  // The file: found by the session id in any folder of the Kimi home; read from where it stood before the prompt.
  const home = path.join(tmp, 'record-home');
  const file = path.join(home, 'sessions', 'wd_project_0123456789ab', 'session-1', 'agents', 'main', 'wire.jsonl');
  const record = kimiRecord(home, 'session-1', { fresh: true });
  record.mark();
  assert.deepEqual(record.read(), [], 'no record yet');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(prompt(0))}
${JSON.stringify(ended(0, 'completed'))}
`);
  assert.deepEqual(record.read().map((e) => e.type), ['turn.prompt', 'turn.ended'], 'a record that appears later is read from its start');
  record.mark();
  fs.appendFileSync(file, `${JSON.stringify(prompt(1))}
not json
${JSON.stringify(ended(1, 'failed', MONTHLY))}
`);
  assert.deepEqual(record.read().map((e) => e.turnId), [1, 1], 'only what came after the mark; a line that is not JSON is skipped');
  const continued = kimiRecord(home, 'session-2');
  continued.mark();
  const old = path.join(home, 'sessions', 'wd_project_0123456789ab', 'session-2', 'agents', 'main', 'wire.jsonl');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, `${JSON.stringify(prompt(0))}
${JSON.stringify(ended(0, 'failed', MONTHLY))}
`);
  assert.deepEqual(continued.read(), [], 'a continued session whose record was not there before the prompt: no telling old from new');
  const marked = kimiRecord(home, '../session-1');
  marked.mark();
  assert.deepEqual(marked.read(), [], 'not a session id');
  assert.deepEqual(kimiRecord(path.join(tmp, 'no-such-home'), 'session-1').read(), []);
});

test("Kimi's reset time: a time with a T and its zone after a space", () => {
  const now = Date.parse('2026-12-08T20:00:00Z');
  const at = (message) => kimiUsageLimit({ name: 'APIProviderQuotaExhaustedError', message }, now).resetAt;
  assert.equal(at('Your quota resets at 2026-12-09T03:00:00 UTC.'), Date.parse('2026-12-09T03:00:00Z'));
  assert.equal(at('Your quota resets at 2026-12-09T03:00:00 +03:00.'), Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(at('Your quota resets at 2026-12-09T03:00:00+0300.'), Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(at('Your quota resets at 2026-12-09 03:00 UTC.'), Date.parse('2026-12-09T03:00:00Z'));
});

// Kimi's record, written the way Kimi Code CLI 2.8 writes it: turn entries, and the loop events of each turn (its
// words and steps) with the turn's id as text.
const wirePrompt = (turnId, trigger = 'normal') => ({ type: 'turn.prompt', agentId: 'main', turnId, trigger, origin: { kind: trigger === 'notify' ? 'task' : 'user' } });
const wireEnded = (turnId, reason, error) => ({ type: 'turn.ended', agentId: 'main', turnId, reason, ...(error ? { error } : {}) });
const loopEvent = (event, agentId = 'main') => ({ type: 'context.append_loop_event', agentId, event });
const wireLines = (...entries) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
const wireFile = (home, sessionId) => path.join(home, 'sessions', 'wd_project_0123456789ab', sessionId, 'agents', 'main', 'wire.jsonl');

test("Kimi's record of a continued session that cannot be measured when the prompt goes out is not read: an old failure in it is not new", () => {
  const home = path.join(tmp, 'record-unmeasured');
  const file = wireFile(home, 'session-3');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, wireLines(wirePrompt(0), wireEnded(0, 'failed', MONTHLY)));
  const record = kimiRecord(home, 'session-3');
  const statSync = fs.statSync;
  fs.statSync = (p, ...rest) => {
    if (path.resolve(String(p)) === path.resolve(file)) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return statSync(p, ...rest);
  };
  try {
    record.mark();
  } finally {
    fs.statSync = statSync;
  }
  fs.appendFileSync(file, wireLines(wirePrompt(1), wireEnded(1, 'completed')));
  assert.deepEqual(record.read(), []);
  assert.equal(kimiTurnTrouble(record.read(), Date.parse('2026-12-09T01:00:00Z')), null, 'not out of usage');
});

test("Kimi's record of a new session that cannot be measured at its first prompt is read from its start: all of it is new", () => {
  const home = path.join(tmp, 'record-new-unmeasured');
  const file = wireFile(home, 'session-6');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const record = kimiRecord(home, 'session-6', { fresh: true });
  const statSync = fs.statSync;
  fs.statSync = (p, ...rest) => {
    if (path.resolve(String(p)) === path.resolve(file)) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return statSync(p, ...rest);
  };
  try {
    record.mark();
  } finally {
    fs.statSync = statSync;
  }
  fs.appendFileSync(file, wireLines(wirePrompt(0), wireEnded(0, 'failed', MONTHLY)));
  assert.deepEqual(record.read().map((e) => e.type), ['turn.prompt', 'turn.ended']);
  assert.ok(kimiTurnTrouble(record.read(), Date.parse('2026-12-09T01:00:00Z'))?.usageLimit, 'out of usage');
});

test("Kimi's record: only the lines about turns are parsed, and each part of the record once", () => {
  const home = path.join(tmp, 'record-long');
  const file = wireFile(home, 'session-4');
  const record = kimiRecord(home, 'session-4', { fresh: true });
  record.mark();
  const filler = (n) => wireLines(...Array.from({ length: n }, (_, i) => loopEvent({ type: 'tool.result', turnId: '0', toolCallId: `call_${i}`, result: { output: 'x'.repeat(200) } })));
  // A step's output may quote a turn entry: that line is no turn entry.
  const quoting = loopEvent({ type: 'tool.result', turnId: '0', toolCallId: 'call_q', result: { output: '{"type":"turn.ended","turnId":0,"reason":"failed"}' } });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, wireLines(wirePrompt(0)) + filler(3000) + wireLines(quoting, wireEnded(0, 'completed')));
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = (...args) => {
    parsed++;
    return parse(...args);
  };
  try {
    assert.deepEqual(record.read().map((e) => e.type), ['turn.prompt', 'turn.ended']);
    assert.equal(parsed, 3, 'the two turn entries, and the line that quotes one');
    parsed = 0;
    record.read();
    assert.equal(parsed, 0, 'what was read is not read again');
    fs.appendFileSync(file, filler(1000) + wireLines(wirePrompt(1), wireEnded(1, 'completed')));
    assert.deepEqual(record.read().map((e) => e.turnId), [0, 0, 1, 1]);
    assert.equal(parsed, 2, 'only the new turn entries');
  } finally {
    JSON.parse = parse;
  }
});

test("Kimi's record: a turn of its own, then the prompt it kept meanwhile, and what Kimi did there", () => {
  const home = path.join(tmp, 'record-unseen');
  const file = wireFile(home, 'session-5');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const record = kimiRecord(home, 'session-5', { fresh: true });
  const add = (...entries) => fs.appendFileSync(file, wireLines(...entries));
  record.mark();
  add(wirePrompt(0), loopEvent({ type: 'content.part', turnId: '0', step: 1, block: 1, part: { type: 'text', text: 'Built.' } }), wireEnded(0, 'completed'));
  assert.equal(record.busy(), false);
  assert.equal(record.promptTurn().ended.reason, 'completed', "the prompt's turn");
  // Kimi starts a turn by itself (a background task finished), and the next prompt comes meanwhile.
  add(wirePrompt(1, 'notify'));
  record.mark();
  assert.equal(record.busy(), true);
  assert.equal(record.promptTurn(), null, 'kept, not started');
  add(wireEnded(1, 'completed'));
  assert.equal(record.busy(), false);
  assert.equal(record.promptTurn(), null);
  add(wirePrompt(2));
  const started = record.promptTurn();
  assert.equal(started.prompt.turnId, 2);
  assert.equal(started.ended, null);
  assert.deepEqual(record.turnWork(started), [], 'nothing to show before it ends');
  add(
    loopEvent({ type: 'step.begin', turnId: '2', step: 1 }),
    loopEvent({ type: 'content.part', turnId: '2', step: 1, block: 0, part: { type: 'think', think: 'Post it.' } }),
    loopEvent({ type: 'content.part', turnId: '2', step: 1, block: 1, part: { type: 'text', text: 'Posting the note.' } }),
    loopEvent({ type: 'tool.call', turnId: '2', step: 1, toolCallId: 'call_1', name: 'Shell', args: { command: 'git push' } }),
    loopEvent({ type: 'tool.result', turnId: '2', toolCallId: 'call_1', result: { output: 'ok' } }),
    loopEvent({ type: 'content.part', turnId: '2', step: 1, block: 1, part: { type: 'text', text: 'A subagent.' } }, 'sub-1'),
    loopEvent({ type: 'content.part', turnId: '2', step: 2, block: 1, part: { type: 'text', text: 'Posted.' } }),
    wireEnded(2, 'completed'),
  );
  const done = record.promptTurn();
  assert.equal(done.ended.reason, 'completed');
  assert.deepEqual(record.turnWork(done), [
    { text: 'Posting the note.', step: 1 },
    { tool: { name: 'Shell', args: { command: 'git push' } }, step: 1 },
    { text: 'Posted.', step: 2 },
  ]);
  assert.equal(kimiTurnTrouble(record.read(), Date.parse('2026-12-09T01:00:00Z')), null);
});

for (const agent of ['codex', 'kimi']) {
  const label = agent === 'codex' ? 'ChatGPT' : 'Kimi';
  test(`${label} stops and rests Main with switching off even when another account is ready`, async () => {
    assert.equal(getSetting('switch_accounts_on_limit'), false);
    const extra = addAccount(agent, 'Work');
    assert.equal((await accountDetails(extra)).state, 'ready');
    const p = project(agent, 'limit-off');
    const count = prompts(agent).length;
    const run = await send(p, 'Finish this task. [fake:main-quota]');
    assert.equal(run.status, 'limit_reached', run.error);
    assert.match(run.error, new RegExp(`^${label} account Main reached its usage limit\\. ${agent === 'codex' ? 'It resets (at|tomorrow at|on) [^.]*?\\d\\d:\\d\\d\\.' : 'Reset time unknown\\.'}$`));
    assert.equal(run.account_label, 'Main');
    assert.equal(prompts(agent).length - count, 1);
    const [main] = accountsFor(agent);
    const stopped = await accountDetails(main);
    assert.equal(stopped.state, 'resting');
    assert.equal(Boolean(stopped.reset_at), agent === 'codex');
    assert.ok(main.rest_until > Date.now() + 59 * 60_000);
    assert.equal(isResting(main, main.rest_until), false);
    assert.equal(getProject(p.id).consecutive_failures, 0);
  });

  test(`${label} hands an interrupted turn to a fresh session in the same run and conversation`, async (t) => {
    setSetting('switch_accounts_on_limit', true);
    t.after(() => setSetting('switch_accounts_on_limit', false));
    const extra = addAccount(agent, 'Work');
    const p = project(agent, 'same-chat');
    const prior = await send(p, 'Earlier context for this work.');
    assert.equal(prior.status, 'success', prior.error);
    const count = prompts(agent).length;
    const request = 'Unanswered request from the owner. [fake:main-quota]';
    const run = await send(p, request);
    assert.equal(run.status, 'success', run.error);
    assert.equal(run.conversation_id, prior.conversation_id);
    assert.notEqual(run.session_id, prior.session_id);
    assert.equal(run.account_label, 'Main → Work');
    assert.equal(run.session_mode, 'fresh (account changed)');
    assert.equal(getProject(p.id).session_account_id, extra.id);
    const attempts = prompts(agent).slice(count);
    assert.equal(attempts.length, 2);
    assert.equal(homeOf(agent, attempts[1]), extraAccountHome(extra));
    if (agent === 'codex') {
      assert.equal(attempts[0].resume, prior.session_id);
      assert.equal(attempts[1].resume, null);
      assert.equal(fs.readFileSync(path.join(p.folder, 'partial.txt'), 'utf8'), 'Partial work kept.\n');
    }
    const handoff = promptOf(agent, attempts[1]);
    assert.equal(handoff.split(request).length - 1, 1);
    assert.match(handoff, /Memory snapshot/);
    assert.match(handoff, /Files may already be changed/);
    assert.match(handoff, /Owner: Earlier context for this work/);
    assert.equal(runLogs(run).filter((entry) => entry.content.includes('Saving a restore point')).length, 1);
    assert.equal(runLogs(run).filter((entry) => entry.type === 'user').length, 1);
    assert.ok(runLogs(run).some((entry) => entry.type === 'warning' && /Continuing with Work/.test(entry.content)));
    const report = usageReport('7days');
    assert.ok(report.by_agent.some((row) => row.agent === agent && row.account_label === 'Main → Work' && row.sessions === 1));
    assert.equal(report.latest.find((row) => row.id === run.id).account_label, 'Main → Work');
  });

  test(`${label} does not switch on a generic 429 or overload`, async (t) => {
    setSetting('switch_accounts_on_limit', true);
    t.after(() => setSetting('switch_accounts_on_limit', false));
    addAccount(agent, 'Work');
    const count = prompts(agent).length;
    for (const marker of ['generic-429', 'overload']) {
      const p = project(agent, marker);
      const run = await send(p, `Work. [fake:${marker}]`);
      assert.equal(run.status, 'failed');
      assert.match(run.error, /429/);
      assert.equal(run.account_label, 'Main');
    }
    assert.equal(prompts(agent).length - count, 2);
    assert.ok(accountsFor(agent).every((item) => !isResting(item)));
  });
}

test('the queued request in flight is handed over instead of replaying the first turn', async (t) => {
  setSetting('switch_accounts_on_limit', true);
  t.after(() => setSetting('switch_accounts_on_limit', false));
  const extra = addAccount('codex', 'Work');
  const p = project('codex', 'queued-handoff');
  const start = sendMessage(p.id, 'The question that finishes first. [fake:wait=300]');
  const queued = 'The queued request that hits the limit. [fake:main-quota]';
  assert.equal(sendMessage(p.id, queued).queued, true);
  const run = await finished(p, start);
  assert.equal(run.status, 'success', run.error);
  const last = prompts('codex').at(-1);
  assert.equal(last.codexHome, extraAccountHome(extra));
  assert.equal(last.prompt.split(queued).length - 1, 1);
  assert.match(last.prompt, /# Message from the owner\n\nThe queued request/);
  assert.match(last.prompt, /Owner: The question that finishes first/);
  assert.equal(runLogs(run).filter((entry) => entry.type === 'user').length, 2);
});

test('new runs skip signed-out accounts and follow the order after sign-in', async (t) => {
  process.env.FAKE_CODEX_EXTRA_AUTH = '0';
  t.after(() => delete process.env.FAKE_CODEX_EXTRA_AUTH);
  const extra = addAccount('codex', 'Work');
  const [main] = accountsFor('codex');
  orderAccounts('codex', [extra.id, main.id]);
  assert.equal((await accountDetails(extra)).state, 'signed_out');
  const p = project('codex', 'new-order');
  const first = await send(p, 'Remember this earlier request.');
  assert.equal(first.account_label, 'Main');
  delete process.env.FAKE_CODEX_EXTRA_AUTH;
  assert.equal((await accountDetails(extra, { refresh: true })).state, 'ready');
  const next = await send(p, 'This new request goes to Work.');
  assert.equal(next.status, 'success', next.error);
  assert.equal(next.account_label, 'Work');
  assert.equal(next.conversation_id, first.conversation_id);
  const last = prompts('codex').at(-1);
  assert.equal(last.resume, null);
  assert.match(last.prompt, /Owner: Remember this earlier request/);
});

test('a completed retry stays successful, and a run stops after trying both resting accounts', async (t) => {
  setSetting('switch_accounts_on_limit', true);
  t.after(() => setSetting('switch_accounts_on_limit', false));
  addAccount('codex', 'Work');
  const retry = await send(project('codex', 'retry'), 'Try again. [fake:recovered-quota]');
  assert.equal(retry.status, 'success', retry.error);
  assert.equal(retry.account_label, 'Main');
  const count = prompts('codex').length;
  const p = project('codex', 'both-resting');
  const run = await send(p, 'Continue this once. [fake:all-accounts-quota]');
  assert.equal(run.status, 'limit_reached');
  assert.match(run.error, /All signed-in ChatGPT accounts are resting/);
  assert.equal(run.account_label, 'Main → Work');
  assert.ok(accountsFor('codex').every((item) => isResting(item)));
  const next = await send(p, 'Try again while both rest.');
  assert.equal(next.status, 'limit_reached');
  assert.equal(next.conversation_id, run.conversation_id);
  assert.equal(next.account_label, null);
  assert.equal(next.restore_ref, null, 'waiting for a reset does not use a restore point');
  assert.equal(prompts('codex').length - count, 2);
});

test('Stop during handoff keeps the edits and prevents the second account from starting', async (t) => {
  setSetting('switch_accounts_on_limit', true);
  t.after(() => setSetting('switch_accounts_on_limit', false));
  addAccount('codex', 'Work');
  const p = project('codex', 'stop-handoff');
  const count = prompts('codex').length;
  const stop = ({ type, data: entry }) => {
    if (type === 'log' && entry.projectId === p.id && entry.content.includes('Continuing with Work.')) stopRun(p.id);
  };
  bus.on('event', stop);
  t.after(() => bus.off('event', stop));
  const run = await send(p, 'Start this task. [fake:main-quota]');
  assert.equal(run.status, 'stopped');
  assert.equal(run.account_label, 'Main');
  assert.equal(prompts('codex').length - count, 1);
  assert.ok(fs.existsSync(path.join(p.folder, 'partial.txt')));
});
