// A stand-in for "kimi acp" used by the tests: speaks the Agent Client Protocol over stdin/stdout,
// reads and writes the project memory through the MCP address it is given, and edits files in its folder.
// Behaviour switches come from markers in the prompt: [fake:no-progress], [fake:slow], [fake:loop] (the same step 100
// times), [fake:many] (100 different steps), [fake:hang] (a command that never ends, until cancelled), [fake:hang-hard]
// (ignores the cancel too), [fake:answer], [fake:continues], [fake:fail] (an error after the first step), [fake:wait]
// (1.5 s before working) or [fake:wait=<ms>], [fake:echo] <text> (only a reply "Echo <n>: <text>", n counting the
// echoes of this process), and [fake:chatty] (like the real Kimi: a few words before each step, then the answer, then
// the progress note). Activity log: [fake:activity] with [fake:think-ms=<ms>], [fake:step-ms=<ms>] and [fake:parallel]
// (see the "activity markers" block).
// Like Kimi Code CLI 2.8, a turn that fails ends "normally" (stopReason end_turn) with no word; only Kimi's own record
// of the session says why (written when the tests give Kimi a home, KIMI_CODE_HOME: see record()). [fake:kimi-out]: every
// Kimi account is out of usage (no reset time given); [fake:kimi-out-at=<ISO time>]: out of usage, and the message says
// when it resets; [fake:kimi-out-after-step]: out of usage after one step; [fake:kimi-turn-fails]: the turn fails for
// another reason ([fake:kimi-turn-fails=<ms>]: after <ms>, still with no word and no step); [fake:kimi-model-refused]: the
// turn fails at once because the plan may not use the model; [fake:kimi-silent]: the turn ends at once, no word, no
// step, and the record says nothing went wrong.
// [fake:own-turn=<ms>] (3000 if no number): after its answer, Kimi starts a turn of its own (a background task finished)
// that lasts <ms>. ACP shows nothing of it, and a prompt that comes meanwhile is kept and answered at once, with no word
// and no step. Like Kimi Code CLI 2.8, Kimi works on the prompts it kept after its own turn, one by one; ACP shows none
// of that work either, but the record has it (its words and steps), and unseen.jsonl lists those prompts. Kimi drops
// its own turn and the prompts it kept when the app closes its input.
// [fake:own-turn=kept] waits for the next prompt before finishing that turn.
// [fake:kimi-exits=signal] waits for the test to create crash-now in the fake state folder.
// [fake:ignore-once]: the first time a prompt with this line comes (in any process of the test), it is answered at once
// and never started, as if Kimi had lost it; [fake:never-progress]: this session answers the reminder to write a
// progress entry without writing one; [fake:kimi-fails-after-step]: the turn fails for a reason other than usage after
// one step (only the record says so).
// Kimi Code CLI quits by itself, as in a crash (exit code 1), and its turn never ends, in ACP or in the record:
// [fake:kimi-exits=<ms>]: <ms> after it started on the prompt (and said a few words); [fake:own-turn-exits]: at the end
// of the turn of its own ([fake:own-turn]), before it works on the prompts it kept.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import { fakeLogin, fakeLoginReady } from './fake-login.mjs';
import { changeJson, readJson } from './json-state.mjs';

const args = process.argv.slice(2);
const version = '2.8.1';
if (args[0] === '--version') {
  if (process.env.FAKE_KIMI_VERSION_PATH === '1') process.stdout.write(`${process.execPath}\n`);
  process.stdout.write(`${version}\n`);
  process.exit(0);
}
const home = process.env.KIMI_CODE_HOME;
if (args[0] === 'login' && process.env.FAKE_LOGIN_CONTROL) {
  await fakeLogin('kimi', home);
  process.exit();
}
// "kimi web --json": the local server that updates the saved model list. FAKE_KIMI_WEB: "new" (a model was added),
// "same", "early" (added while the server started, so it answers that nothing changed), "failed" (Kimi could not read the list) or "silent" (stops before it is ready).
if (args[0] === 'web' && process.env.FAKE_KIMI_WEB) {
  if (process.env.FAKE_KIMI_WEB === 'silent') process.exit(1);
  if (process.env.FAKE_KIMI_WEB === 'early') fs.appendFileSync(path.join(home, 'config.toml'), '[models."kimi-code/k3.2-flash"]\n');
  const { createServer } = await import('node:http');
  const token = 'one-time';
  const port = Number(args[args.indexOf('--port') + 1]);
  const web = createServer((req, res) => {
    const good = req.method === 'POST' && req.url === '/api/v1/providers:refresh_oauth' && req.headers.authorization === `Bearer ${token}`;
    const list = (name) => (process.env.FAKE_KIMI_WEB === name ? [{ provider: 'managed:kimi-code', reason: 'offline' }] : []);
    if (good) fs.appendFileSync(path.join(process.env.FAKE_KIMI_STATE, 'web.jsonl'), `${JSON.stringify({ pid: process.pid, home: home ?? null })}\n`);
    res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(good ? { code: 0, data: { changed: list('new'), unchanged: [], failed: list('failed') } } : { code: 401 }));
  });
  await new Promise((resolve) => web.listen(port, '127.0.0.1', resolve));
  process.stdout.write(`Starting\n${JSON.stringify({ origin: `http://127.0.0.1:${port}`, token })}\n`);
  await new Promise(() => {});
}
if (args[0] !== 'acp') process.exit(2);
const extra = path.basename(path.dirname(home ?? '')) === 'kimi' && path.basename(path.dirname(path.dirname(home ?? ''))) === 'accounts';
const stateFile = path.join(process.env.FAKE_KIMI_STATE, extra ? `sessions-${path.basename(home)}.json` : 'sessions.json');
const emptyState = () => ({ sessions: {}, loads: 0, counter: 0 });
const loadState = () => readJson(stateFile, emptyState);
// The Kimi processes of one test share this file, and two can start a session at the same moment: every change is one
// locked step, so they get two ids and neither entry is lost.
const changeState = (change) => changeJson(stateFile, emptyState, change);

const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
// While Kimi works on a prompt it kept ({ sid, turnId, step, calls }), its updates go only to its record.
let unseen = null;
const update = (sessionId, u) => (unseen ? recordUnseen(u) : send({ method: 'session/update', params: { sessionId, update: u } }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cancelled = new Set();
let echoes = 0;
let neverProgress = false;

// Kimi's own record of a session: <home>/sessions/wd_<folder>/<session>/agents/main/wire.jsonl. Only with a home given
// by the tests, so that a test never writes into a real ~/.kimi-code.
let turnCount = 0;
function record(sid, entry) {
  if (!home) return;
  const file = path.join(home, 'sessions', 'wd_fake', sid, 'agents', 'main', 'wire.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ...entry, agentId: 'main', time: Date.now() })}\n`);
}
function beginTurn(sid, trigger = 'normal') {
  const turnId = `${process.pid}.${++turnCount}`;
  record(sid, { type: 'turn.prompt', turnId, trigger, origin: { kind: trigger === 'notify' ? 'task' : 'user' } });
  return turnId;
}
const endTurn = (sid, turnId, reason, error) => record(sid, { type: 'turn.ended', turnId, reason, ...(error ? { error } : {}) });
const outOfUsage = (resetAt) => ({
  code: 'provider.api_error',
  name: 'APIProviderQuotaExhaustedError',
  message: resetAt
    ? `You've reached your 5-hour usage limit. Your quota resets at ${resetAt}.`
    : "You've reached your monthly usage limit for this billing cycle. Your quota will reset in the next cycle. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/settings/subscription?tab=quota",
  details: { requestId: null, statusCode: 429, traceId: 'fake' },
  retryable: false,
});

// Kimi's loop: busy while a turn that no prompt waits for runs (its own turn, then the prompts it kept meanwhile).
let busy = false;
let closed = false;
let ownTurn = null;
const kept = [];
const loopEvent = (event) => record(unseen.sid, { type: 'context.append_loop_event', event: { ...event, turnId: String(unseen.turnId) } });
// Like the real Kimi, the words of a step are recorded as one block (when the step calls a tool, or the turn ends), and
// a call with its arguments.
function recordUnseenWords() {
  if (!unseen.words) return;
  loopEvent({ type: 'content.part', step: unseen.step, block: 1, part: { type: 'text', text: unseen.words } });
  unseen.words = '';
}
function recordUnseen(u) {
  if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
    unseen.words += u.content.text;
  } else if (u.sessionUpdate === 'tool_call') {
    unseen.calls.set(u.toolCallId, { name: u.title, recorded: false });
  } else if (u.sessionUpdate === 'tool_call_update' && unseen.calls.get(u.toolCallId)?.recorded === false) {
    const call = unseen.calls.get(u.toolCallId);
    call.recorded = true;
    recordUnseenWords();
    loopEvent({ type: 'tool.call', step: unseen.step, toolCallId: u.toolCallId, name: call.name, args: u.rawInput ?? {} });
    unseen.step++;
  }
}
async function workUnseen(params) {
  const text = params.prompt.map((p) => p.text ?? '').join('\n');
  const sid = params.sessionId;
  const turnId = beginTurn(sid);
  unseen = { sid, turnId, step: 1, calls: new Map(), words: '' };
  let result;
  try {
    result = await work(params, text);
  } catch (err) {
    result = { failed: { code: 'provider.api_error', name: 'APIProviderError', message: err.message } };
  } finally {
    recordUnseenWords();
    unseen = null;
  }
  endTurn(sid, turnId, result.failed ? 'failed' : 'completed', result.failed);
  fs.appendFileSync(path.join(process.env.FAKE_KIMI_STATE, 'unseen.jsonl'), `${JSON.stringify({ sessionId: sid, text })}\n`);
}
function startOwnTurn(sid, ms, exits = false) {
  if (closed) return;
  busy = true;
  const turnId = beginTurn(sid, 'notify');
  ownTurn = { sid, turnId };
  const finish = async () => {
    if (exits) crash();
    endTurn(sid, turnId, 'completed');
    ownTurn = null;
    while (kept.length && !closed) await workUnseen(kept.shift());
    busy = false;
  };
  if (ms === 'kept') ownTurn.onKept = finish;
  else ownTurn.timer = setTimeout(finish, ms);
}

const configOptions = (session) => [
  { id: 'model', currentValue: session.model, options: [...(process.env.FAKE_KIMI_UPGRADE ? [{ value: 'kimi-code/k3.2-pro', name: 'K3.2 Pro' }] : []), { value: 'kimi-code/k3.1-pro', name: 'K3.1 Pro' }, { value: 'kimi-code/k3', name: 'K3' }] },
  { id: 'thinking', currentValue: session.thinking, options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
  { id: 'mode', currentValue: session.mode, options: [{ value: 'default' }, { value: 'auto' }] },
];

async function mcp(url, method, params, id) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }),
  });
  if (!id) return null;
  return res.json();
}

async function memoryCall(session, input) {
  await mcp(session.mcpUrl, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-kimi', version: '1' } }, 1);
  await mcp(session.mcpUrl, 'notifications/initialized', {});
  const r = await mcp(session.mcpUrl, 'tools/call', { name: 'memory', arguments: input }, 2);
  return r.result?.content?.[0]?.text ?? JSON.stringify(r.error);
}

let toolId = 0;
async function tool(sessionId, title, kind, rawInput, run) {
  const toolCallId = `call_${++toolId}`;
  // Like the real Kimi: the call is announced with an empty input, which is filled in by a later update.
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'pending', rawInput: {} });
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', rawInput });
  const text = await run();
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text } }] });
}

async function writeProgress(session, sessionId, cwd, title) {
  const view = await memoryCall(session, { command: 'view', path: '/memories/progress.md' });
  const lines = (view.match(/^\s*\d+\t/gm) ?? []).length;
  await tool(sessionId, 'mcp__agent_memory__memory', 'other', { command: 'insert', path: '/memories/progress.md' }, () =>
    memoryCall(session, {
      command: 'insert',
      path: '/memories/progress.md',
      insert_line: lines,
      insert_text: `\n## 2026-01-01 10:00 — ${title}\n- Done: wrote hello.txt in ${path.basename(cwd)}\n- Next step: polish\n`,
    })
  );
}

async function prompt(params) {
  const text = params.prompt.map((p) => p.text ?? '').join('\n');
  const sid = params.sessionId;
  cancelled.delete(sid);
  fs.appendFileSync(path.join(process.env.FAKE_KIMI_STATE, 'prompts.jsonl'), `${JSON.stringify({
    sessionId: sid, text, home: process.env.HOME, kimiHome: home ?? null,
    noUpdate: process.env.KIMI_CODE_NO_AUTO_UPDATE, noCron: process.env.KIMI_DISABLE_CRON, steps: process.env.KIMI_LOOP_MAX_STEPS_PER_TURN,
  })}\n`);
  if (text.includes('[fake:never-progress]')) neverProgress = true;
  const ignoreLine = text.split('\n').find((line) => line.includes('[fake:ignore-once]'))?.trim();
  if (ignoreLine) {
    const ignoredFile = path.join(process.env.FAKE_KIMI_STATE, 'ignored-once.json');
    const first = changeJson(ignoredFile, () => [], (ignored) => {
      if (ignored.includes(ignoreLine)) return false;
      ignored.push(ignoreLine);
      return true;
    });
    if (first) return { stopReason: 'end_turn' };
  }
  if (busy) {
    kept.push(params);
    if (ownTurn?.onKept) {
      ownTurn.timer = setTimeout(ownTurn.onKept, 0);
      ownTurn.onKept = null;
    }
    return { stopReason: 'end_turn' };
  }
  const turnId = beginTurn(sid);
  let result;
  try {
    result = await work(params, text);
  } catch (err) {
    endTurn(sid, turnId, 'failed', { code: 'provider.api_error', name: 'APIProviderError', message: err.message });
    throw err;
  }
  if (result.failed) {
    endTurn(sid, turnId, 'failed', result.failed);
    return { stopReason: 'end_turn' };
  }
  endTurn(sid, turnId, result.stopReason === 'cancelled' ? 'cancelled' : 'completed');
  const own = text.match(/\[fake:own-turn(?:=(\d+|kept))?\]/);
  if (own?.[1] === 'kept') startOwnTurn(sid, 'kept');
  else if (own) setTimeout(() => startOwnTurn(sid, Number(own[1] ?? 3000), text.includes('[fake:own-turn-exits]')), 20);
  return result;
}

/** Kimi Code CLI quits by itself, as in a crash: no turn ends, in ACP or in the record. */
function crash() {
  process.stderr.write('Kimi Code CLI crashed.\n');
  process.exit(1);
}

async function work(params, prompted) {
  const state = loadState();
  const session = state.sessions[params.sessionId];
  if (prompted === 'Reply with exactly: OK') {
    if (session.model === process.env.FAKE_CHECK_REFUSE) throw new Error('Model not supported on this plan');
    if (process.env.FAKE_CHECK_ERROR) throw new Error(process.env.FAKE_CHECK_ERROR);
    const text = session.mcpUrl ? 'Memory is connected' : 'OK';
    update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    return { stopReason: 'end_turn' };
  }
  let text = prompted;
  const sid = params.sessionId;
  if (text.startsWith('The app restarted while you were working.')) {
    text = process.env.FAKE_RESTART_WAIT ? '[fake:hang-hard]' : '[fake:echo] Continued after restart.';
  }
  // stand-in markers (feat/agent-stand-in): [fake:quota-days=N] or [fake:kimi-quota-days=N] (only Kimi): the quota of
  // every account is used up until N days from now (N may be a fraction).
  const quotaDays = text.match(/\[fake:(?:kimi-)?quota-days=(\d+(?:\.\d+)?)\]/);
  if (quotaDays) {
    const reset_at = new Date(Date.now() + Number(quotaDays[1]) * 86_400_000).toISOString();
    throw Object.assign(new Error('Quota exceeded'), { code: -32000, data: { code: 'exceeded_current_quota_error', reset_at } });
  }
  // end of stand-in markers
  const outAt = text.match(/\[fake:kimi-out-at=([^\]]+)\]/);
  if (outAt || text.includes('[fake:kimi-out]')) return { stopReason: 'end_turn', failed: outOfUsage(outAt?.[1]) };
  const failsAfter = text.match(/\[fake:kimi-turn-fails=(\d+)\]/);
  if (failsAfter) await sleep(Number(failsAfter[1]));
  if (failsAfter || text.includes('[fake:kimi-turn-fails]')) {
    return { stopReason: 'end_turn', failed: { code: 'provider.api_error', name: 'APIProviderError', message: 'Internal server error', details: { statusCode: 500 } } };
  }
  if (text.includes('[fake:kimi-silent]')) return { stopReason: 'end_turn' };
  if (text.includes('[fake:kimi-model-refused]')) {
    return { stopReason: 'end_turn', failed: { code: 'provider.api_error', name: 'APIProviderError', message: 'HTTP 403: the model is not available on your plan', details: { statusCode: 403 } } };
  }
  const exits = text.match(/\[fake:kimi-exits(?:=(\d+|signal))?\]/);
  if (exits) {
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting on it.' } });
    if (exits[1] === 'signal') {
      const deadline = Date.now() + 30_000;
      while (!fs.existsSync(path.join(process.env.FAKE_KIMI_STATE, 'crash-now'))) {
        if (Date.now() >= deadline) throw new Error('Missing test crash signal');
        await sleep(50);
      }
    } else await sleep(Number(exits[1] ?? 0));
    crash();
  }
  if (!extra && text.includes('[fake:main-quota]')) {
    throw Object.assign(new Error('Authentication required'), { code: -32000, data: { code: 'exceeded_current_quota_error' } });
  }
  if (text.includes('[fake:generic-429]')) throw Object.assign(new Error('HTTP 429: Too many requests.'), { code: -32603 });
  if (text.includes('[fake:overload]')) throw Object.assign(new Error('HTTP 429: The engine is currently overloaded.'), { code: -32603 });
  if (/without appending a new entry/.test(text)) {
    if (neverProgress) {
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'No progress entry this time.' } });
      return { stopReason: 'end_turn' };
    }
    await writeProgress(session, sid, session.cwd, 'Progress written after reminder');
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Progress entry written.' } });
    return { stopReason: 'end_turn' };
  }
  if (/\[fake:answer\]/.test(text)) {
    // A question that needs no work: just an answer, no tools, no files.
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is my answer: the site has three pages.' } });
    return { stopReason: 'end_turn' };
  }
  const wait = text.match(/\[fake:wait(?:=(\d+))?\]/);
  if (wait) await sleep(Number(wait[1] ?? 1500));
  const echo = text.match(/\[fake:echo\]\s*([^\n]*)/);
  if (echo) {
    // Replies that tell messages apart, even messages with the same text.
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Echo ${++echoes}: ${echo[1].trim()}` } });
    return { stopReason: 'end_turn' };
  }
  // activity markers: a thinking burst (two thought chunks <ms> apart), a command of <ms>, and with [fake:parallel] two
  // commands that run at the same time and report their ends in reverse order.
  if (text.includes('[fake:activity]')) {
    const think = Number(text.match(/\[fake:think-ms=(\d+)\]/)?.[1] ?? 0);
    const stepMs = Number(text.match(/\[fake:step-ms=(\d+)\]/)?.[1] ?? 0);
    if (think) {
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking.' } });
      await sleep(think);
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Done thinking.' } });
    }
    if (text.includes('[fake:parallel]')) {
      const ids = [`call_${++toolId}`, `call_${++toolId}`];
      for (const [i, toolCallId] of ids.entries()) {
        update(sid, { sessionUpdate: 'tool_call', toolCallId, title: 'Shell', kind: 'execute', status: 'in_progress', rawInput: { command: `npm test -- part${i + 1}` } });
      }
      await sleep(stepMs);
      for (const toolCallId of [...ids].reverse()) {
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] });
      }
    } else {
      await tool(sid, 'Shell', 'execute', { command: 'npm test' }, async () => {
        await sleep(stepMs);
        return 'ok';
      });
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Activity done.' } });
    return { stopReason: 'end_turn' };
  }
  if (/\[fake:chatty\]/.test(text)) {
    const say = (words) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } });
    say("I'll build a small number game, then test it.");
    await tool(sid, 'Write game.html', 'edit', { path: 'game.html' }, async () => {
      fs.writeFileSync(path.join(session.cwd, 'game.html'), '<h1>Sum Orbit</h1>\n');
      return 'File written.';
    });
    say("The game is built. I'm checking the page.");
    await tool(sid, 'Shell', 'execute', { command: 'node --check game.js' }, async () => 'ok');
    say('## Sum Orbit\n\nPick the moons that add up to the target.\n\n**Files made**\n- game.html');
    await writeProgress(session, sid, session.cwd, 'Sum Orbit built');
    return { stopReason: 'end_turn' };
  }
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking memory first. ' } });
  await tool(sid, 'mcp__agent_memory__memory', 'other', { command: 'view', path: '/memories' }, () => memoryCall(session, { command: 'view', path: '/memories' }));
  if (text.includes('[fake:kimi-out-after-step]')) return { stopReason: 'end_turn', failed: outOfUsage() };
  if (text.includes('[fake:kimi-fails-after-step]')) {
    return { stopReason: 'end_turn', failed: { code: 'provider.api_error', name: 'APIProviderError', message: 'Internal server error', details: { statusCode: 500 } } };
  }
  if (/\[fake:fail\]/.test(text)) {
    // The session breaks after some work, for example because it has grown too long for the model.
    throw Object.assign(new Error('Internal error: the conversation is too long for the model'), { code: -32603 });
  }
  if (/\[fake:slow\]/.test(text)) {
    for (let i = 0; i < 300 && !cancelled.has(sid); i++) await sleep(100);
    return { stopReason: cancelled.has(sid) ? 'cancelled' : 'end_turn' };
  }
  if (/\[fake:loop\]/.test(text)) {
    for (let i = 0; i < 100 && !cancelled.has(sid); i++) {
      await tool(sid, 'Read index.html', 'read', { path: 'index.html' }, async () => 'ok');
      await sleep(20);
    }
    return { stopReason: cancelled.has(sid) ? 'cancelled' : 'end_turn' };
  }
  if (/\[fake:many\]/.test(text)) {
    for (let i = 0; i < 100 && !cancelled.has(sid); i++) {
      await tool(sid, `Read page-${i}.html`, 'read', { path: `page-${i}.html` }, async () => `page ${i}`);
      await sleep(10);
    }
    return { stopReason: cancelled.has(sid) ? 'cancelled' : 'end_turn' };
  }
  const hang = text.match(/\[fake:hang(-hard)?\]/);
  if (hang) {
    // A command that never ends, like a server started in the foreground: announced, then nothing more.
    const toolCallId = `call_${++toolId}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId, title: 'Shell', kind: 'execute', status: 'pending', rawInput: {} });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', rawInput: { command: 'npm run dev' } });
    // -hard: Kimi itself hangs and ignores the cancel too, so only ending its process helps.
    if (hang[1]) await new Promise(() => {});
    while (!cancelled.has(sid)) await sleep(100);
    return { stopReason: 'cancelled' };
  }
  await tool(sid, 'Write hello.txt', 'edit', { path: 'hello.txt' }, async () => {
    fs.writeFileSync(path.join(session.cwd, 'hello.txt'), `hello from session ${sid}\n`);
    return 'File written.';
  });
  if (/\[fake:continues\]/.test(text)) {
    // Like Kimi after a background task finishes: answer now, then keep working in a new turn by itself.
    setTimeout(async () => {
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'The background task finished, continuing.' } });
      await sleep(400);
      await writeProgress(session, sid, session.cwd, 'Finished in a second turn');
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished the work in a second turn.' } });
    }, 300);
    return { stopReason: 'end_turn' };
  }
  if (!/\[fake:no-progress\]/.test(text)) await writeProgress(session, sid, session.cwd, 'Fake session work');
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done: wrote hello.txt and recorded progress.' } });
  return { stopReason: 'end_turn' };
}

async function handle(msg) {
  const { method, params } = msg;
  switch (method) {
    case 'initialize':
      if (process.env.FAKE_CHECK_HANDSHAKE) throw new Error(process.env.FAKE_CHECK_HANDSHAKE);
      return { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: [{ id: 'login' }], agentInfo: { name: 'Fake Kimi', version } };
    case 'session/new': {
      if (process.env.FAKE_KIMI_AUTH === '1' && !fakeLoginReady(home)) throw Object.assign(new Error('Authentication required'), { code: -32000 });
      const [id, session] = changeState((state) => {
        const id = extra ? `session_fake_${path.basename(home)}_${++state.counter}` : `session_fake_${++state.counter}`;
        state.sessions[id] = { cwd: params.cwd, mcpUrl: params.mcpServers?.[0]?.url, model: 'kimi-code/k3.1-pro', thinking: 'high', mode: 'default' };
        return [id, state.sessions[id]];
      });
      return { sessionId: id, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] }, configOptions: configOptions(session) };
    }
    case 'session/load': {
      const s = changeState((state) => {
        const s = state.sessions[params.sessionId];
        if (!s) throw Object.assign(new Error(`Session not found: ${params.sessionId}`), { code: -32602 });
        s.mcpUrl = params.mcpServers?.[0]?.url;
        state.loads++;
        return s;
      });
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED OLD HISTORY' } });
      return { configOptions: configOptions(s) };
    }
    case 'session/set_mode':
    case 'session/set_config_option': {
      const s = changeState((state) => {
        const s = state.sessions[params.sessionId];
        if (method === 'session/set_mode') s.mode = params.modeId;
        else if (params.configId === 'model') s.model = params.value;
        else if (params.configId === 'thinking') s.thinking = params.value;
        return s;
      });
      return { configOptions: configOptions(s) };
    }
    case 'session/prompt':
      return prompt(params);
    case 'session/delete':
      changeState((state) => {
        delete state.sessions[params.sessionId];
      });
      return {};
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

// Like Kimi Code CLI, which shuts down when the app closes its input: a turn of its own ends there, and the prompts
// it kept are dropped.
process.stdin.on('end', () => {
  closed = true;
  kept.length = 0;
  if (!ownTurn) return;
  clearTimeout(ownTurn.timer);
  endTurn(ownTurn.sid, ownTurn.turnId, 'cancelled');
  ownTurn = null;
  busy = false;
});

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/cancel') {
    cancelled.add(msg.params.sessionId);
    return;
  }
  if (!msg.method) return;
  handle(msg).then(
    (result) => send({ id: msg.id, result }),
    // A network problem says what went wrong ("fetch failed (ECONNREFUSED)"), so that a failed test can tell.
    (err) => send({ id: msg.id, error: { code: err.code ?? -32603, message: err.cause ? `${err.message} (${err.cause.code ?? err.cause.message})` : err.message, ...(err.data ? { data: err.data } : {}) } })
  );
});
