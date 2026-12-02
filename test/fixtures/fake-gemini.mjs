// Gemini CLI's model list and streaming JSON protocol for tests that do not need a Google account.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fakeLogin } from './fake-login.mjs';

const args = process.argv.slice(2);
const home = process.env.GEMINI_CLI_HOME;
const settingsFile = path.join(home, '.gemini', 'settings.json');
const settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null;
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const arg = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
assert.equal(Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_CLOUD_ACCESS_TOKEN), false);
assert.equal(process.env.GEMINI_CLI_TRUST_WORKSPACE, 'false');
if (settings) {
  assert.equal(settings.security.auth.selectedType, 'oauth-personal');
  assert.equal(settings.security.auth.enforcedType, 'oauth-personal');
}

if (args.includes('--version')) {
  console.log('0.71.1');
} else if (args[0] === 'models') {
  assert.equal(arg('--output-format'), 'json');
  if (settings && process.env.FAKE_GEMINI_REVOKED === '1') {
    process.stderr.write('Manual authorization is required but the current session is non-interactive.\n');
    process.exitCode = 1;
  } else console.log(JSON.stringify([{ id: 'auto', name: 'Auto' }, { id: 'gemini-2.5-pro', name: 'Gemini Pro' }]));
} else if (args[0] === '--screen-reader' && process.env.FAKE_LOGIN_CONTROL) {
  await fakeLogin('gemini', home);
} else {
  await chat();
}

async function chat() {
  assert.equal(arg('--output-format'), 'stream-json');
  assert.equal(arg('--approval-mode'), 'yolo');
  assert.ok(args.includes('--skip-trust'));
  assert.equal(arg('--allowed-mcp-server-names'), 'agent_memory');
  assert.equal(settings.security.auth.useExternal, false);
  const model = arg('--model');
  assert.equal(settings.mcpServers.agent_memory.httpUrl, '$RUNNER_GEMINI_MEMORY_URL');
  const url = process.env.RUNNER_GEMINI_MEMORY_URL;
  const resume = arg('--resume');
  const cwd = process.cwd();
  process.stdin.setEncoding('utf8');
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  fs.appendFileSync(path.join(process.env.FAKE_GEMINI_STATE, 'gemini-starts.jsonl'), `${JSON.stringify({ model, resume, home, cwd, prompt })}\n`);

  const sessionId = resume ?? randomUUID();
  const workspace = createHash('sha256').update(cwd).digest('hex');
  const sessionFolder = path.join(home, '.gemini', 'fake-sessions', workspace);
  const session = path.join(sessionFolder, sessionId);
  if (resume && !fs.existsSync(session)) {
    process.stderr.write('Error resuming session: No sessions found.\n');
    process.exitCode = 42;
    return;
  }
  fs.mkdirSync(sessionFolder, { recursive: true });
  const turn = resume ? Number(fs.readFileSync(session, 'utf8')) + 1 : 1;
  fs.writeFileSync(session, String(turn));
  emit({ type: 'init', session_id: sessionId, model });
  emit({ type: 'message', role: 'user', content: prompt });
  const answer = (content) => emit({ type: 'message', role: 'assistant', content, delta: true });
  const complete = () => emit({ type: 'result', status: 'success', stats: { models: { 'gemini-2.5-pro': { total_tokens: 100 } } } });
  const fail = (message) => {
    emit({ type: 'result', status: 'error', error: { type: 'Error', message } });
    process.exitCode = 1;
  };
  if (prompt.includes('The app restarted while you were working. Continue the task from where you stopped; check the files first.')) {
    answer('Continued after restart.');
    return complete();
  }
  if (prompt.includes('[fake:hang]')) {
    answer('Working…');
    await sleep(60_000);
    return complete();
  }
  if (prompt.includes('[fake:wait]')) await sleep(750);
  if (prompt.includes('[fake:main-quota]') && !home.includes(`${path.sep}accounts${path.sep}`)) {
    return fail('You have exhausted your daily quota on this model. Your quota will reset after 2h30m.');
  }
  if (prompt.includes('[fake:overload]')) return fail('RESOURCE_EXHAUSTED: MODEL_CAPACITY_EXHAUSTED. The model is overloaded.');
  if (prompt.includes('[fake:answer]')) {
    answer(`Gemini reply ${turn}. `);
    answer('The phrase quota exceeded is only an example.');
    return complete();
  }

  const use = (tool_name, parameters) => emit({ type: 'tool_use', tool_name, tool_id: randomUUID(), parameters });
  const output = (text) => emit({ type: 'tool_result', status: 'success', output: text });
  if (prompt.includes('[fake:loop]')) {
    for (let i = 0; i < 100; i++) {
      use('run_shell_command', { command: 'cat index.html' });
      output('<html></html>');
      await sleep(20);
    }
    return complete();
  }
  answer('Checking the project.');
  use('run_shell_command', { command: 'echo hello' });
  output('hello');
  use('write_file', { file_path: 'hello.txt', content: 'Hello from Gemini.' });
  // Give the runner time to stop at the step limit before the stand-in writes (stopping a process is slower on Windows).
  await sleep(1000);
  fs.writeFileSync('hello.txt', 'Hello from Gemini.');
  const call = async (method, params, id) => {
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const body = await res.json();
    assert.ok(!body.error, JSON.stringify(body.error));
    return body.result;
  };
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-gemini', version: '1' } }, 1);
  const memory = (input, id) => call('tools/call', { name: 'memory', arguments: input }, id);
  const result = await memory({ command: 'view', path: '/memories/progress.md' }, 2);
  const lines = (result.content[0].text.match(/^\s*\d+\t/gm) ?? []).length;
  const input = { command: 'insert', path: '/memories/progress.md', insert_line: lines, insert_text: `\n## 2026-12-01 10:00 — Fake Gemini work\n- Done: wrote hello.txt in ${path.basename(cwd)}\n- Next step: polish\n` };
  use('mcp_agent_memory_memory', input);
  await memory(input, 3);
  output('Progress saved.');
  answer('Gemini wrote hello.txt.');
  complete();
}
