import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  if (process.env.FAKE_AGY_SLOW_VERSION) await delay(10000);
  console.log('1.5.23');
  process.exit(0);
}
assert.equal(args[0], 'acp');
assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
assert.ok(!Object.keys(process.env).some((key) => /^(?:DISPLAY$|WAYLAND_DISPLAY$|SSH_CONNECTION$|SSH_CLIENT$|SSH_TTY$|GEMINI_API_KEY$|GOOGLE_|AGY_ACP_)/i.test(key)));

const home = args[args.indexOf('--gemini-dir') + 1];
assert.ok(path.isAbsolute(home));
assert.equal(args[args.indexOf('--app-data-dir') + 1], 'antigravity-cli');
const profile = path.join(home, 'antigravity-cli');
const token = path.join(profile, 'antigravity-oauth-token');
const lines = readline.createInterface({ input: process.stdin });
const state = process.env.FAKE_AGY_STATE ?? process.env.FAKE_LOGIN_CONTROL;
const record = (event) => {
  if (state) fs.appendFileSync(path.join(state, 'agy-events.jsonl'), JSON.stringify({ home, ...event }) + '\n');
};

if (args.includes('--login')) {
  const actionFile = state && path.join(state, 'antigravity.action');
  const action = actionFile && fs.existsSync(actionFile) ? fs.readFileSync(actionFile, 'utf8') : '';
  const link = new URL('https://accounts.google.com/o/oauth2/auth');
  link.searchParams.set('response_type', 'code');
  link.searchParams.set('redirect_uri', 'https://antigravity.google/oauth-callback');
  link.searchParams.set('state', 'fixture-state');
  if (action === 'bad-origin') link.hostname = 'accounts.google.com.example.test';
  if (action === 'bad-state') link.searchParams.append('state', 'duplicate');
  if (action === 'bad-redirect') link.searchParams.set('redirect_uri', 'https://example.test/other');
  console.log('Open this link in a browser to log in with Google:');
  console.log(link.href);
  console.log('Then paste the authorization code, or the full URL of the page you land on, and press Enter:');
  if (action.startsWith('bad-')) {
    await delay(50);
    process.exit(1);
  }
  for await (const code of lines) {
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(token, JSON.stringify({ auth_method: 'oauth-personal', token: { fixture: code === 'fixture-callback' ? 'callback' : 'new' } }));
    if (action === 'fail') {
      console.error('Rejected authorization code:', code);
      process.exitCode = 1;
    } else console.log('Logged in as fixture@example.test');
    break;
  }
  process.exit();
}

for (const flag of ['--process-per-session', '--dangerously-skip-permissions', '--disable-telemetry']) assert.ok(args.includes(flag));
record({ method: 'acp', cwd: process.cwd(), shellHome: process.env.HOME });
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const error = (code, message, data) => Object.assign(new Error(message), { code, data });
let session, sessionId, access, cancelled;
const update = (sessionUpdate, data) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...data } } });
const say = (text) => update('agent_message_chunk', { content: { type: 'text', text } });
const option = (id, category, currentValue, values) => ({
  id, ...(category && { category }), type: 'select', currentValue,
  options: values.map(([value, name]) => ({ value, name })),
});
const configOptions = () => [
  option('which-model', 'model', session.model, [...(process.env.FAKE_AGY_UPGRADE ? [['gemini-4-hydrogen', 'Hydrogen'], ['gemini-4.1-hydrogen', 'Hydrogen 4.1']] : []), ['fixture-neon', 'Fixture Neon'], ['fixture-flash', 'Fixture Flash']]),
  option('reasoning', 'thought_level', session.thinking, [['low', 'Low'], ['high', 'High'], ['minimal', 'Minimal']]),
  option('mode', null, session.mode, [['auto', 'Auto'], ['plan', 'Plan']]),
];
const sessions = path.join(profile, 'conversations');

async function memory(method, params, id) {
  const response = await fetch(access, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
  });
  return id === undefined ? null : response.json();
}

let step = 0;
async function tool(title, kind, rawInput, work) {
  const toolCallId = String(++step);
  update('tool_call', { toolCallId, title, kind, status: 'pending', rawInput: {} });
  update('tool_call_update', { toolCallId, status: 'in_progress', rawInput });
  const result = await work();
  update('tool_call_update', { toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: result } }] });
}

async function writeProgress() {
  await memory('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-agy', version: '1' } }, 1);
  await memory('notifications/initialized', {});
  const view = await memory('tools/call', { name: 'memory', arguments: { command: 'view', path: '/memories/progress.md' } }, 2);
  assert.ok(view.result?.content?.[0]?.text);
  const line = (view.result.content[0].text.match(/^\s*\d+\t/gm) ?? []).length;
  await tool('mcp__agent_memory__memory', 'other', { command: 'insert', path: '/memories/progress.md' }, async () => {
    const result = await memory('tools/call', { name: 'memory', arguments: {
      command: 'insert', path: '/memories/progress.md', insert_line: line,
      insert_text: '\n## 2026-01-01 10:00 — Fake Antigravity work\n- Done: Fixture work.\n- Next step: Finish.\n',
    } }, 3);
    assert.ok(result.result && !result.result.isError);
    return result.result.content[0].text;
  });
}

async function handle(method, params) {
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1);
    return {
      protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.23' },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true },
        sessionCapabilities: { close: {}, ...(process.env.FAKE_AGY_LOAD_ONLY ? {} : { resume: {} }) },
        _meta: { antigravity: { systemPrompt: { append: !process.env.FAKE_AGY_NO_APPEND } } },
      },
    };
  }
  if (['session/new', 'session/resume', 'session/load'].includes(method)) {
    if (process.env.FAKE_AGY_AUTH_BROWSER) throw error(-32603, 'No browser is available here for Google sign-in.');
    if (!fs.existsSync(token) || !JSON.parse(fs.readFileSync(token, 'utf8')).token) throw error(-32000, 'Authentication required');
    if (!params.mcpServers.length) fs.writeFileSync(path.join(profile, 'probe-wrote-here'), 'private probe');
    else {
      assert.equal(params.mcpServers[0].type, 'http');
      assert.equal(params.mcpServers[0].name, 'agent_memory');
    }
    access = params.mcpServers[0]?.url;
    if (access && process.env.FAKE_AGY_STARTUP_ERROR) {
      await new Promise((resolve) => process.stderr.write([
        'Older diagnostic line.',
        'Could not open the project profile.',
        'Authorization code: fake-authorization-value; access_token="fake-access-value"',
        `Project memory at ${access}?code=fake-callback-value`,
        '',
      ].join('\n'), resolve));
      process.exit(1);
    }
    record({ method, cwd: params.cwd, append: params._meta?.antigravity?.systemPrompt?.append });
    sessionId = params.sessionId ?? randomUUID();
    assert.match(sessionId, /^[\w-]+$/);
    if (params.sessionId) {
      const file = path.join(sessions, sessionId);
      if (!fs.existsSync(file)) throw error(-32002, 'Resource not found');
      session = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (method === 'session/load') say('replayed history should be hidden');
    } else {
      session = { model: process.env.FAKE_AGY_UPGRADE ? 'gemini-4-hydrogen' : 'fixture-neon', thinking: 'low', mode: 'plan', turn: 0 };
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, sessionId), JSON.stringify(session));
    }
    return { sessionId, configOptions: configOptions() };
  }
  if (method === 'session/set_config_option') {
    const key = { 'which-model': 'model', reasoning: 'thinking', mode: 'mode' }[params.configId];
    assert.ok(key);
    session[key] = params.value;
    record({ method, id: params.configId, value: params.value });
    return { configOptions: configOptions() };
  }
  if (method === 'session/close') {
    record({ method });
    return {};
  }
  if (method === 'session/cancel') {
    cancelled = true;
    record({ method });
    return;
  }
  assert.equal(method, 'session/prompt');
  assert.equal(params.sessionId, sessionId);
  if (params.prompt[0].text === 'Reply with exactly: OK') {
    assert.ok(!access);
    if (session.model === process.env.FAKE_CHECK_REFUSE) throw error(-32603, 'Model not supported on this plan');
    say('OK');
    return { stopReason: 'end_turn' };
  }
  assert.ok(access);
  cancelled = false;
  const text = params.prompt[0].text;
  record({ method, text, sessionId });
  if (text.startsWith('The app restarted while you were working.')) {
    say('Continued after restart.');
    return { stopReason: 'end_turn' };
  }
  // stand-in markers (feat/agent-stand-in): [fake:quota-days=N] or [fake:agy-quota-days=N] (only Antigravity): the
  // quota of every account resets after N days.
  const quotaDays = text.match(/\[fake:(?:agy-)?quota-days=(\d+(?:\.\d+)?)\]/);
  if (quotaDays) {
    throw error(-32603, `HTTP 429: You have exhausted your quota. Your quota will reset after ${Math.round(Number(quotaDays[1]) * 24 * 60)}m.`);
  }
  // [fake:quota-notice]: the quota notice comes as the reply and the turn ends normally, as the real CLI does.
  if (text.includes('[fake:quota-notice]')) {
    say('⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 128h44m51s.');
    return { stopReason: 'end_turn' };
  }
  // end of stand-in markers
  if (text.includes('[fake:quota]') && home === process.env.RUNNER_ANTIGRAVITY_HOME) {
    throw error(-32603, 'HTTP 429: You have exhausted your quota. Your quota will reset after 2h30m.');
  }
  if (text.includes('[fake:capacity]')) {
    console.error('Fixture capacity diagnostic.');
    throw error(-32603, 'HTTP 503: No capacity available for model.');
  }
  if (text.includes('[fake:hang]')) {
    while (!cancelled) await delay(20);
    return { stopReason: 'cancelled' };
  }
  if (text.includes('[fake:steps]')) {
    for (let i = 0; i < 10 && !cancelled; i++) {
      await tool('Read file', 'read', { path: 'example-' + i }, async () => 'OK');
      await delay(35);
    }
    return { stopReason: cancelled ? 'cancelled' : 'end_turn' };
  }
  if (text.includes('[fake:wait]')) await delay(650);
  if (cancelled) return { stopReason: 'cancelled' };
  if (text.includes('[fake:build]')) {
    update('plan', { entries: [{ status: 'in_progress', content: 'Make the file' }] });
    await tool('Write file', 'edit', { path: 'hello.txt' }, async () => {
      fs.writeFileSync(path.join(process.cwd(), 'hello.txt'), 'Hello from Antigravity.');
      return 'File written.';
    });
  }
  if (text.includes('without appending a new entry')) await writeProgress();
  if (text.includes('[fake:show-grant]')) say(access);
  else say(`Antigravity reply ${++session.turn}.`);
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, sessionId), JSON.stringify(session));
  return { stopReason: 'end_turn' };
}

lines.on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  try {
    const result = await handle(method, params);
    if (id !== undefined) send({ id, result });
  } catch (e) {
    if (id !== undefined) send({ id, error: { code: e.code ?? -32603, message: e.message, data: e.data } });
  }
});

lines.on('close', async () => {
  if (!access || !process.env.FAKE_AGY_SLOW_CLOSE) return;
  await delay(120);
  record({ method: 'closed cleanly', sessionId });
});
