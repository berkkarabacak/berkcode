// A stand-in for OpenAI's Codex CLI used by the tests. It answers "--version", "login status" and the readiness check
// over "app-server" (initialize, account/read, model/list), and runs "exec --json" like the real one: the prompt on
// stdin, JSONL events on stdout, "exec ... resume <thread> -" to continue a thread. It reads and writes the project
// memory through the MCP address it is given (-c mcp_servers.agent_memory.url=...) and edits files in its folder.
// Every start is recorded in $FAKE_CODEX_STATE/codex-starts.jsonl (command, settings, prompt, environment).
// Environment: FAKE_CODEX_AUTH=0 (not signed in) or apikey (signed in with an OpenAI API key); FAKE_CODEX_EXEC_AUTH=0
// (the check says ready, but the run gets "401 Unauthorized"); FAKE_CODEX_SWITCH=1 (resuming opens a new thread);
// FAKE_CODEX_APPSERVER=broken (the app server stops at once).
// Markers in the prompt: [fake:answer], [fake:echo] <text> (reply "Echo <n>: <text>", n counting per thread),
// [fake:wait] or [fake:wait=<ms>], [fake:slow], [fake:hang], [fake:loop], [fake:fail], [fake:usage-limit],
// [fake:no-progress], [fake:no-credit], [fake:codex-refused], [fake:rate-limits=used,minutes,seconds] (the account's
// rate limits in the session file), [fake:usage=input,cached,output] (this turn's
// tokens). "login --with-api-key" reads the key on stdin. Activity log: [fake:activity] with [fake:think-ms=<ms>] and
// [fake:step-ms=<ms>] (see the "activity markers" block). turn.completed reports the thread's running token totals,
// like the real CLI.
// Output ends by itself (no process.exit), so nothing written to a pipe is lost.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fakeLogin, fakeLoginReady } from './fake-login.mjs';
import { changeJson, readJson } from './json-state.mjs';

const STATE = process.env.FAKE_CODEX_STATE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
const HOME = process.env.CODEX_HOME;
const EXTRA = path.basename(path.dirname(HOME ?? '')) === 'codex' &&
  path.basename(path.dirname(path.dirname(HOME ?? ''))) === 'accounts';
let AUTH = fakeLoginReady(HOME) ? '1' : (EXTRA ? process.env.FAKE_CODEX_EXTRA_AUTH : undefined) ?? process.env.FAKE_CODEX_AUTH ??
  (HOME && fs.existsSync(path.join(HOME, 'auth.json')) ? 'apikey' : '1');

// ---- Command line: -c key=value settings may come before or after the command.
const VALUE_FLAGS = new Set(['--cd', '-C', '--sandbox', '-s', '--model', '-m']);
const config = {};
const flags = {};
const positionals = [];
const argv = process.argv.slice(2);
const parseValue = (v) => {
  if (/^"[\s\S]*"$/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  if (v === 'true' || v === 'false') return v === 'true';
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-c' || a === '--config') {
    const kv = argv[++i];
    const eq = kv.indexOf('=');
    config[kv.slice(0, eq)] = parseValue(kv.slice(eq + 1));
  } else if (VALUE_FLAGS.has(a)) {
    flags[a] = argv[++i];
  } else if (a.startsWith('--') || a === '-V') {
    flags[a] = true;
  } else {
    positionals.push(a);
  }
}

function record(entry) {
  fs.appendFileSync(
    path.join(STATE, 'codex-starts.jsonl'),
    `${JSON.stringify({ ...entry, config, codexHome: process.env.CODEX_HOME ?? null, apiKeyInEnv: Boolean(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) })}\n`
  );
}

const MODELS = [
  ...(process.env.FAKE_CODEX_UPGRADE ? [{ id: 'gpt-5.7-sol', name: 'GPT-5.7-Sol', isDefault: false, efforts: ['high'], defaultEffort: 'high' }] : []),
  { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
  { id: 'gpt-5.5', name: 'GPT-5.5', isDefault: false, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  { id: 'gpt-secret', name: 'Hidden', isDefault: false, hidden: true, efforts: ['low'], defaultEffort: 'low' },
].map((m) => ({
  id: m.id,
  model: m.id,
  displayName: m.name,
  isDefault: m.isDefault,
  hidden: Boolean(m.hidden),
  supportedReasoningEfforts: m.efforts.map((e) => ({ reasoningEffort: e, description: e })),
  defaultReasoningEffort: m.defaultEffort,
}));

function appServer() {
  record({ command: 'app-server' });
  if (process.env.FAKE_CODEX_APPSERVER === 'broken') {
    process.exitCode = 3;
    process.stdin.destroy();
    return;
  }
  const account =
    AUTH === '0' ? null : AUTH === 'apikey' ? { type: 'apiKey' } : { type: 'chatgpt', email: 'owner@example.com', planType: 'plus' };
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) return; // notifications such as "initialized"
    const results = {
      initialize: { userAgent: 'fake-codex/0.172.0', codexHome: process.env.CODEX_HOME, platformFamily: 'test', platformOs: 'test' },
      'account/read': { account, requiresOpenaiAuth: true },
      'model/list': { data: MODELS, nextCursor: null },
    };
    if (results[msg.method]) emit({ id: msg.id, result: results[msg.method] });
    else emit({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  });
}

// ---- exec

const threadsFile = path.join(STATE, 'codex-threads.json');
const loadThreads = () => readJson(threadsFile, () => ({}));
// Every exec (one per session, and sessions run side by side) shares this file: each change is one locked step, so no
// thread, echo count or token total is lost.
const changeThreads = (change) => changeJson(threadsFile, () => ({}), change);

let itemNo = 0;
const nextId = () => `item_${itemNo++}`;
const memoryUrl = () => config['mcp_servers.agent_memory.url'];

async function mcp(method, params, id) {
  const res = await fetch(memoryUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }),
  });
  return id ? res.json() : null;
}

async function memoryCall(input) {
  await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-codex', version: '1' } }, 1);
  await mcp('notifications/initialized', {});
  const r = await mcp('tools/call', { name: 'memory', arguments: input }, 2);
  return r.result?.content?.[0]?.text ?? JSON.stringify(r.error);
}

async function memoryTool(input) {
  const item = { id: nextId(), type: 'mcp_tool_call', server: 'agent_memory', tool: 'memory', arguments: input, status: 'in_progress' };
  emit({ type: 'item.started', item });
  const text = await memoryCall(input);
  emit({ type: 'item.completed', item: { ...item, status: 'completed', result: { content: [{ type: 'text', text }], structured_content: null } } });
  return text;
}

function command(line, output, exitCode = 0) {
  const id = nextId();
  emit({ type: 'item.started', item: { id, type: 'command_execution', command: line, aggregated_output: '', status: 'in_progress' } });
  emit({ type: 'item.completed', item: { id, type: 'command_execution', command: line, aggregated_output: output, exit_code: exitCode, status: exitCode ? 'failed' : 'completed' } });
}

const message = (text) => emit({ type: 'item.completed', item: { id: nextId(), type: 'agent_message', text } });
// The thread of this exec (its running token totals are kept in the threads file).
let usageThread = null;
const TURN_USAGE = { input_tokens: 1200, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 80, reasoning_output_tokens: 20 };
// Reports the thread's running totals after adding this turn's tokens (TURN_USAGE, or the [fake:usage=...] numbers).
const completed = (turnUsage = TURN_USAGE) => {
  let usage = turnUsage;
  if (usageThread) {
    usage = changeThreads((threads) => {
      const thread = threads[usageThread] ?? {};
      const before = thread.usage ?? {};
      const fields = new Set([...Object.keys(before), ...Object.keys(turnUsage)]);
      const total = Object.fromEntries([...fields].map((k) => [k, (before[k] ?? 0) + (turnUsage[k] ?? 0)]));
      threads[usageThread] = { ...thread, usage: total };
      return total;
    });
  }
  emit({ type: 'turn.completed', usage });
};
const completedFor = (prompt) => {
  const usage = prompt.match(/\[fake:usage=(\d+),(\d+),(\d+)\]/);
  return completed(usage ? { input_tokens: Number(usage[1]), cached_input_tokens: Number(usage[2]), output_tokens: Number(usage[3]) } : undefined);
};

// feat/agent-credits: [fake:rate-limits=<used %>,<window minutes>,<resets in seconds>] (a second window after ";"):
// like the real CLI, a token_count event with the account's rate limits is added to the thread's session file
// ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl).
function writeRateLimits(threadId, prompt) {
  const marker = prompt.match(/\[fake:rate-limits=([\d.,;]+)\]/);
  if (!marker || !HOME) return;
  const [primary, secondary] = marker[1].split(';').map((part) => {
    const [used, minutes, seconds] = part.split(',').map(Number);
    return { used_percent: used, window_minutes: minutes, resets_at: Math.floor(Date.now() / 1000 + seconds) };
  });
  const now = new Date();
  const day = path.join(HOME, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  const existing = fs.readdirSync(day).find((name) => name.endsWith(`${threadId}.jsonl`));
  const file = path.join(day, existing ?? `rollout-${now.toISOString().slice(0, 19).replace(/:/g, '-')}-${threadId}.jsonl`);
  const event = { timestamp: now.toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null,
    rate_limits: { limit_id: 'codex', primary, secondary: secondary ?? null, plan_type: 'plus', rate_limit_reached_type: null } } };
  fs.appendFileSync(file, `${JSON.stringify(event)}
`);
}

function failTurn(text, fields = {}) {
  emit({ type: 'error', message: text });
  emit({ type: 'turn.failed', error: { message: text, ...fields } });
  process.exitCode = 1;
}

async function writeProgress(cwd, title) {
  const view = await memoryCall({ command: 'view', path: '/memories/progress.md' });
  const lines = (view.match(/^\s*\d+\t/gm) ?? []).length;
  await memoryTool({
    command: 'insert',
    path: '/memories/progress.md',
    insert_line: lines,
    insert_text: `\n## 2026-01-01 10:00 — ${title}\n- Done: wrote hello.txt in ${path.basename(cwd)}\n- Next step: polish\n`,
  });
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function exec() {
  const rest = positionals.slice(1);
  const resumeId = rest[0] === 'resume' ? rest[1] : null;
  const prompt = await readStdin();
  const cwd = flags['--cd'] ?? flags['-C'] ?? process.cwd();
  record({ command: 'exec', resume: resumeId, model: flags['--model'] ?? flags['-m'] ?? null, sandbox: flags['--sandbox'] ?? null, json: Boolean(flags['--json']), cwd, prompt });

  const threads = loadThreads();
  if (resumeId && !threads[resumeId]) {
    process.stderr.write(`2026-01-01T10:00:00.000000Z ERROR codex_exec: resume failed\nError: thread/resume: thread/resume failed: no rollout found for thread id ${resumeId} (code -32600)\n`);
    process.exitCode = 1;
    return;
  }
  let threadId = resumeId;
  const switched = Boolean(resumeId) && process.env.FAKE_CODEX_SWITCH === '1';
  if (!resumeId || switched) {
    threadId = crypto.randomUUID();
    changeThreads((all) => {
      all[threadId] = { cwd, echoes: 0 };
    });
  }
  usageThread = threadId;
  emit({ type: 'thread.started', thread_id: threadId });
  emit({ type: 'turn.started' });
  writeRateLimits(threadId, prompt);
  // activity markers: thinking time, then one command that takes a while (item ids restart at item_0 in every exec,
  // like the real CLI).
  if (prompt.includes('[fake:activity]')) {
    const think = prompt.match(/\[fake:think-ms=(\d+)\]/);
    if (think) {
      await sleep(Number(think[1]));
      emit({ type: 'item.completed', item: { id: nextId(), type: 'reasoning', text: 'Thinking.' } });
    }
    const stepMs = Number(prompt.match(/\[fake:step-ms=(\d+)\]/)?.[1] ?? 0);
    const id = nextId();
    emit({ type: 'item.started', item: { id, type: 'command_execution', command: 'npm test', aggregated_output: '', status: 'in_progress' } });
    await sleep(stepMs);
    emit({ type: 'item.completed', item: { id, type: 'command_execution', command: 'npm test', aggregated_output: 'ok', exit_code: 0, status: 'completed' } });
    message('Activity done.');
    return completed();
  }
  // Like a model thinking before its first step; the app stops a switched session before that.
  if (switched) await sleep(3000);
  if (prompt.startsWith('The app restarted while you were working.')) {
    message('Continued after restart.');
    return completedFor(prompt);
  }

  if (AUTH === '0' || process.env.FAKE_CODEX_EXEC_AUTH === '0' || prompt.includes('[fake:auth]')) {
    const problem = 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses';
    process.stderr.write('2026-01-01T10:00:00.000000Z ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 401 Unauthorized\n');
    emit({ type: 'error', message: `Reconnecting... 1/5 (${problem})` });
    emit({ type: 'error', message: `Reconnecting... 2/5 (${problem})` });
    failTurn(problem);
    return;
  }

  if (process.env.FAKE_CODEX_REFUSE && flags['--model'] === process.env.FAKE_CODEX_REFUSE) {
    return failTurn('The model is not supported when using Codex with a ChatGPT account.');
  }
  if (prompt === 'Reply with exactly: OK') {
    if (process.env.FAKE_CHECK_ERROR) return failTurn(process.env.FAKE_CHECK_ERROR);
    if (process.env.FAKE_CHECK_BAD_JSON) return process.stdout.write('broken JSON\n');
    message(memoryUrl() ? 'Memory is connected' : process.env.FAKE_CHECK_REPLY ?? 'OK');
    return completedFor(prompt);
  }
  if (prompt.includes('[fake:no-credit]') && AUTH === 'apikey') {
    return failTurn('Quota exceeded. Check your plan and billing details.', { code: 'insufficient_quota', type: 'insufficient_quota' });
  }
  // OpenAI refuses coding agents for an organization that gets the free API credits of a ChatGPT subscription (the
  // API's error as Codex CLI passed it on in a live session).
  if (prompt.includes('[fake:codex-refused]') && AUTH === 'apikey') {
    return failTurn(JSON.stringify({ type: 'error', error: { message: 'This organization cannot be used for Codex usage because it is enrolled in the monthly API Credits benefit with ChatGPT subscriptions. To enable Codex usage, an Organization Owner must cancel the benefit on https://platform.openai.com/settings/organization/billing/overview.', type: 'invalid_request_error', param: null, code: 'codex_byok_restricted_by_api_credit_promo' }, status: 400 }));
  }

  const wait = prompt.match(/\[fake:wait(?:=(\d+))?\]/);
  if (wait) await sleep(Number(wait[1] ?? 1500));

  // stand-in markers (feat/agent-stand-in): [fake:quota-days=N] or [fake:codex-quota-days=N] (only ChatGPT): a usage
  // limit on every account that resets in N days (N may be a fraction). With "+step" ([fake:codex-quota-days=N+step])
  // the agent runs one command first.
  const quotaDays = prompt.match(/\[fake:(?:codex-)?quota-days=(\d+(?:\.\d+)?)(\+step)?\]/);
  if (quotaDays) {
    if (quotaDays[2]) command('echo started', 'started\n');
    return failTurn('The turn was blocked.', { type: 'usage_limit_reached', resets_at: Math.floor(Date.now() / 1000 + Number(quotaDays[1]) * 86_400) });
  }
  // end of stand-in markers

  if ((!EXTRA && prompt.includes('[fake:main-quota]')) || prompt.includes('[fake:all-accounts-quota]')) {
    fs.writeFileSync(path.join(cwd, 'partial.txt'), 'Partial work kept.\n');
    emit({ type: 'item.completed', item: { id: nextId(), type: 'file_change', changes: [{ path: path.join(cwd, 'partial.txt'), kind: 'add' }], status: 'completed' } });
    return failTurn('The turn was blocked.', { type: 'usage_limit_reached', resets_at: Math.floor(Date.now() / 1000) + 3600 });
  }
  if (prompt.includes('[fake:generic-429]')) return failTurn('HTTP 429: Too many requests.');
  if (prompt.includes('[fake:overload]')) return failTurn('HTTP 429: server_is_overloaded.');
  if (prompt.includes('[fake:recovered-quota]')) {
    emit({ type: 'error', message: 'Reconnecting... 1/5 (usage_limit_reached)' });
    message('The retry recovered.');
    return completedFor(prompt);
  }

  if (/without appending a new entry/.test(prompt)) {
    await writeProgress(cwd, 'Progress written after reminder');
    message('Progress entry written.');
    return completedFor(prompt);
  }
  if (/\[fake:answer\]/.test(prompt)) {
    message('Here is my answer: the site has three pages.');
    return completedFor(prompt);
  }
  const echo = prompt.match(/\[fake:echo\]\s*([^\n]*)/);
  if (echo) {
    const echoes = changeThreads((threads) => {
      threads[threadId].echoes = (threads[threadId].echoes ?? 0) + 1;
      return threads[threadId].echoes;
    });
    message(`Echo ${echoes}: ${echo[1].trim()}`);
    return completedFor(prompt);
  }

  emit({ type: 'item.completed', item: { id: nextId(), type: 'reasoning', text: 'Thinking about the plan.' } });
  message('Checking memory first.');
  await memoryTool({ command: 'view', path: '/memories' });
  if (/\[fake:fail\]/.test(prompt)) return failTurn('The conversation is too long for the model.');
  if (/\[fake:usage-limit\]/.test(prompt)) {
    return failTurn("You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 3:05 PM.");
  }
  if (/\[fake:hang\]/.test(prompt)) {
    // Like a command that never ends: no more events at all.
    await sleep(60_000);
    return completedFor(prompt);
  }
  if (/\[fake:slow\]/.test(prompt)) {
    for (let i = 0; i < 300; i++) await sleep(100);
    message('Slow work done.');
    return completedFor(prompt);
  }
  if (/\[fake:loop\]/.test(prompt)) {
    for (let i = 0; i < 100; i++) {
      command('cat index.html', '<html></html>');
      await sleep(20);
    }
    return completedFor(prompt);
  }
  // Codex's own transport notices: not problems for the owner.
  emit({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' });
  emit({ type: 'item.completed', item: { id: nextId(), type: 'error', message: 'Falling back from WebSockets to HTTPS transport. stream disconnected' } });
  command('echo hi', 'hi\n');
  command('npm test', 'Error: no test specified\n', 1);
  fs.writeFileSync(path.join(cwd, 'hello.txt'), `hello from thread ${threadId}\n`);
  emit({ type: 'item.completed', item: { id: nextId(), type: 'file_change', changes: [{ path: path.join(cwd, 'hello.txt'), kind: 'add' }], status: 'completed' } });
  emit({ type: 'item.completed', item: { id: nextId(), type: 'todo_list', items: [{ text: 'Write hello.txt', completed: true }, { text: 'Record progress', completed: false }] } });
  if (!/\[fake:no-progress\]/.test(prompt)) await writeProgress(cwd, 'Fake session work');
  message('Done: wrote hello.txt and recorded progress.');
  completedFor(prompt);
}

const command0 = positionals[0];
if (flags['--version'] || flags['-V']) {
  process.stdout.write(process.env.FAKE_CHECK_VERSION ?? 'codex-cli 0.172.0\n');
} else if (command0 === 'app-server') {
  appServer();
} else if (command0 === 'login' && positionals[1] === 'status') {
  record({ command: 'login status' });
  process.stderr.write(AUTH === '0' ? 'Not logged in\n' : AUTH === 'apikey' ? 'Logged in using an API key - sk-proj-***\n' : 'Logged in using ChatGPT\n');
  process.exitCode = AUTH === '0' ? 1 : 0;
} else if (command0 === 'login' && flags['--with-api-key']) {
  const key = await readStdin();
  record({ command: 'login --with-api-key', keyStdin: true, keyInArguments: argv.includes(key) });
  if (!/^sk-[A-Za-z0-9_-]{8,}$/.test(key)) {
    process.stderr.write('Invalid API key\n');
    process.exitCode = 1;
  } else {
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(path.join(HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
    AUTH = 'apikey';
  }
} else if (command0 === 'login' && process.env.FAKE_LOGIN_CONTROL) {
  await fakeLogin('codex', HOME);
} else if (command0 === 'exec') {
  await exec();
} else {
  process.stderr.write(`fake codex: unknown command ${argv.join(' ')}\n`);
  process.exitCode = 2;
}
