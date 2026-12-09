import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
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

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(root, 'test', 'fixtures', name);
const fakeAgentCommands = {
  RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
  RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
  RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, fixture('fake-agy.mjs')]),
  RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
};
const model = 'deepseek/deepseek-v4.1-flash-1017';
const cheap = 'fixture/cheap-tools';
const key = 'sk-or-fixture-key-never-used-outside-tests';
const memory = 'mcp__agent_memory__memory';
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-openrouter-'));
const data = path.join(temp, 'data');
const requests = [];
const requestTimes = [];
const generationCosts = new Map();
const generationLookups = [];
const requestCount = (task) => requests.filter(({ messages }) => messages.findLast(({ role }) => role === 'user').content.includes(task)).length;
let requestedStop;
let requestClosed = false;
let catalogHasPreferred = true;
let modelRequestCount = 0;
let child;
let fake;
let mcp;
let base;
let output = '';

function stream(res, id) {
  res.type('text/event-stream');
  res.write(': keep-alive\r\n\r\n');
  return (value) => res.write(`data: ${JSON.stringify({ id, ...value })}\r\n\r\n`);
}

const toolCall = (id, name, input, index) => ({ index, id, type: 'function', function: { name, arguments: JSON.stringify(input) } });
const delta = (content, finish_reason = null) => ({ choices: [{ index: 0, delta: content, finish_reason }] });

function fakeOpenRouter() {
  const app = express();
  app.use(express.json());
  app.get('/api/v1/models', (req, res) => {
    assert.equal(req.query.supported_parameters, 'tools');
    assert.equal(req.headers.authorization, undefined);
    modelRequestCount++;
    const item = (id, supported_parameters, prompt = '0.00000010', context_length = 20_000) => ({
      id, name: id, supported_parameters, context_length, pricing: { prompt, completion: '0.00000025' },
    });
    res.json({ data: [
      ...(catalogHasPreferred ? [item(model, ['tools'], '0.0000004', 1_000_000)] : []),
      item(cheap, ['tools']), item('fixture/no-tools', []),
    ] });
  });
  const auth = (req, res, next) => {
    if (req.headers.authorization !== `Bearer ${key}`) res.status(401).json({ error: { code: 401 } });
    else next();
  };
  app.get('/api/v1/key', auth, (_, res) => res.json({ data: { limit_remaining: 8.5, label: key } }));
  app.get('/api/v1/generation', auth, (req, res) => {
    generationLookups.push(req.query.id);
    if (!generationCosts.has(req.query.id)) return res.status(404).json({});
    res.json({ data: { total_cost: generationCosts.get(req.query.id) } });
  });
  app.post('/api/v1/chat/completions', auth, (req, res) => {
    const { messages, tools, provider, stream: streaming } = req.body;
    assert.equal(streaming, true);
    assert.equal(req.body.usage, undefined);
    assert.equal(req.body.stream_options, undefined);
    assert.ok(tools.every(({ function: tool }) => tool.parameters.type === 'object'));
    assert.equal(JSON.stringify(messages).includes(key), false);
    assert.equal(messages[0].role, 'system');
    assert.ok(messages[0].content.startsWith(`You are ${req.body.model} running through OpenRouter as a coding agent.`));
    const task = messages.findLast(({ role }) => role === 'user').content;
    const preference = task.match(/Provider preference (automatic|throughput|price|latency)/g)?.at(-1)?.split(' ').at(-1);
    assert.deepEqual(provider, { require_parameters: true, ...(preference && preference !== 'automatic' ? { sort: preference } : {}) });
    const last = messages.at(-1);
    const id = `gen-${requests.push(req.body)}`;
    requestTimes.push(Date.now());
    const status = task.match(/Test HTTP (\d{3})/)?.[1];
    if (status) return res.status(Number(status)).json({ error: { code: Number(status), message: `No endpoints support tool use. ${key}` } });
    if (task.includes('Wait to retry')) return res.set('Retry-After', '120').status(429).json({ error: { code: 429 } });
    if (task.includes('Recover transient failures')) {
      const attempt = requestCount('Recover transient failures');
      if (attempt === 1) return res.set('Retry-After', '1').status(429).json({ error: { code: 429 } });
      if (attempt === 2) return res.status(503).json({ error: { code: 503 } });
      if (attempt === 3) return req.socket.destroy();
    }
    if (task.includes('Provider context limit')) {
      return res.status(400).json({ error: { code: 'context_length_exceeded', message: `Maximum context length exceeded. ${key}` } });
    }
    const send = stream(res, id);
    if (task.includes('Hold the stream')) {
      requestedStop = id;
      generationCosts.set(id, 0.000017);
      send(delta({ role: 'assistant', content: 'Starting…' }));
      res.once('close', () => { requestClosed = true; });
      return;
    }
    const finish = (text, cost) => {
      send(delta({ role: 'assistant', content: text }));
      send(delta({}, 'stop'));
      send({ choices: [], usage: { cost } });
      res.end('data: [DONE]\r\n\r\n');
    };
    if (task.includes('Missing usage after finish')) {
      generationCosts.set(id, 0.000023);
      send(delta({ content: 'Finished before usage arrived.' }, 'stop'));
      res.write(': end of reply\r\n\r\n', () => res.destroy());
      return;
    }
    if (task.includes('Bill a partial stream') && requestCount('Bill a partial stream') === 1) {
      generationCosts.set(id, 0.000021);
      send(delta({ tool_calls: [toolCall('unfinished', 'Write', { file_path: 'unfinished.txt', content: 'ignored' }, 0)] }));
      return res.end();
    }
    if (task.includes('Trim tool history')) {
      const results = messages.filter((message) => message.role === 'tool').length;
      if (results >= 6) return finish('Read all six files.', 0.000001);
      send(delta({ tool_calls: [toolCall(`read-${results}`, 'Read', { file_path: `read-${results}.txt` }, 0)] }, 'tool_calls'));
      send({ choices: [], usage: { cost: 0.000001 } });
      return res.end('data: [DONE]\r\n\r\n');
    }
    if (task.includes('Seed long history')) return finish('An earlier long reply. '.repeat(1700), 0.000001);
    if (task.includes('Resume after context reset')) return finish('Continued with project memory.', 0.000001);
    if (task.includes('Context after tool work')) {
      const calls = task.includes('before repeating any steps')
        ? [toolCall('allowed', 'List', {}, 0), toolCall('over-limit', 'Write', { file_path: 'over-limit.txt', content: 'ignored' }, 1)]
        : [0, 1, 2].map((i) => toolCall(`read-${i}`, 'Read', { file_path: `read-${i}.txt` }, i));
      send(delta({ tool_calls: calls }, 'tool_calls'));
      send({ choices: [], usage: { cost: 0.000001 } });
      return res.end('data: [DONE]\r\n\r\n');
    }
    if (last.role === 'tool') {
      if (task.includes('Use file tools')) {
        const previous = messages.findLast(({ role, tool_calls }) => role === 'assistant' && tool_calls?.length);
        assert.equal(previous.reasoning_details[0].text, 'check the file');
        assert.equal(messages.slice(-3).map((m) => m.tool_call_id).join(','), 'file,shell,memory');
        assert.match(messages.at(-2).content, /shell ran/);
        return finish(`The file is ready. Sensitive output: ${key}`, 0.000053);
      }
      return finish('Tools completed.', 0.000001);
    }
    if (task.includes('Use file tools')) {
      const file = toolCall('file', 'Write', { file_path: 'result.txt', content: 'OpenRouter created this.\n' }, 0);
      const args = file.function.arguments;
      file.function.arguments = args.slice(0, 15);
      send(delta({ reasoning_details: [{ index: 0, type: 'reasoning.text', text: 'check ' }], tool_calls: [file] }));
      send(delta({ reasoning_details: [{ index: 0, text: 'the file' }], tool_calls: [
        { index: 0, function: { arguments: args.slice(15) } },
        toolCall('shell', 'Shell', { command: `node -e "console.log('shell ran')"` }, 1),
        toolCall('memory', memory, { command: 'insert', path: '/memories/progress.md', insert_line: 5, insert_text: '\n## 2026-12-01 20:15 — Test\n- Done: saved file\n' }, 2),
      ] }));
      send(delta({}, 'tool_calls'));
      send({ choices: [], usage: { cost: 0.000031 } });
      return res.end('data: [DONE]\r\n\r\n');
    }
    if (task.includes('Hold the shell')) {
      const command = `node -e "require('node:fs').writeFileSync('running.txt','started');setTimeout(()=>{},60000)"`;
      send(delta({ tool_calls: [toolCall('shell', 'Shell', { command }, 0)] }, 'tool_calls'));
      send({ choices: [], usage: { cost: 0.000018 } });
      return res.end('data: [DONE]\r\n\r\n');
    }
    if (task.includes('Test budget') || task.includes('Test step limit')) {
      send(delta({ tool_calls: [
        toolCall('one', 'List', {}, 0),
        ...(task.includes('Test step limit') ? [toolCall('two', 'Write', { file_path: 'extra.txt', content: 'extra' }, 1)] : []),
      ] }, 'tool_calls'));
      send({ choices: [], usage: { cost: 0.125 } });
      return res.end('data: [DONE]\r\n\r\n');
    }
    if (task.includes('Test resume')) {
      assert.ok(messages.some((m) => m.content?.includes('The file is ready. Sensitive output: [REDACTED]')));
      assert.equal(req.body.model, model);
    }
    return finish('I remember the file.', task.includes('Reach monthly cap') ? 1 : 0.000045);
  });
  return app;
}

async function until(check, description) {
  const deadline = Date.now() + 30_000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

before(async () => {
  const app = fakeOpenRouter();
  fake = app.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const start = (port) => spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], {
    cwd: root,
    env: { ...process.env, RUNNER_DATA_DIR: data, RUNNER_PROJECTS_DIR: path.join(temp, 'projects'), RUNNER_SERVER: '',
      RUNNER_LAUNCHER: '', RUNNER_OPENROUTER_BASE_URL: `http://127.0.0.1:${fake.address().port}/api/v1`,
      // feat/agent-stand-in: these tests are about OpenRouter alone, so no other agent takes its work; never a real CLI.
      RUNNER_AUTO_STAND_IN: 'off', ...fakeAgentCommands },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Another test file's app can already run on the random port: this app then says so and stops ("already running"),
  // and it starts again on another port.
  for (let attempt = 0; !base; attempt++) {
    child = start(41000 + Math.floor(Math.random() * 8000));
    output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (c) => { output += c; });
    const running = await until(() => output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? (child.exitCode !== null), 'the app to start');
    if (running !== true) base = running;
    else if (attempt === 2 || !output.includes('already running')) throw new Error(`The app did not start:\n${output}`);
  }
  mcp = new Client({ name: 'openrouter-test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', base), {
    requestInit: { headers: await desktopScriptAuth(base) },
  }));
});

after(async () => {
  await mcp?.close();
  if (child?.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'close');
    child.kill();
    await exited;
  }
  if (fake) {
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(resolve));
  }
  removeFolder(temp);
});

async function call(method, route, body, status = 200) {
  const binary = Buffer.isBuffer(body);
  const headers = body == null ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' };
  const res = await fetch(base + route, {
    method, headers, body: body == null || binary ? body : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  const result = res.headers.get('content-type')?.includes('application/zip') ? Buffer.from(await res.arrayBuffer()) : await res.json();
  assert.equal(JSON.stringify(result).includes(key), false, 'the app never sends the saved key to the browser');
  assert.equal(res.status, status, result?.error);
  return result;
}

async function tool(name, args = {}) {
  const result = await mcp.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}

const chat = (p, message) => call('POST', `/api/projects/${p.id}/chat`, { message });
const details = (run) => call('GET', `/api/runs/${run.runId}`);
const ended = (run) => until(async () => {
  const record = await details(run);
  return record.status !== 'running' && { run: record, logs: record.logs };
}, `run ${run.runId} to end`);

async function project(name, options = {}) {
  return call('POST', '/api/projects', { name, folder: path.join(temp, 'projects', name), agent: 'openrouter', ...options });
}

function unpack(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const files = new Map();
      zip.on('error', reject);
      zip.on('end', () => resolve(files));
      zip.on('entry', (entry) => {
        zip.openReadStream(entry, async (err, stream) => {
          if (err) return reject(err);
          try {
            files.set(entry.fileName, await new Response(stream).text());
            zip.readEntry();
          } catch (problem) { reject(problem); }
        });
      });
      zip.readEntry();
    });
  });
}

test('OpenRouter checks masked keys and lists tool-capable models even before a key is saved', async () => {
  const unauthenticated = await call('GET', '/api/agents/openrouter/models');
  assert.deepEqual(unauthenticated.models.map((m) => m.id), [cheap, model]);
  assert.equal(unauthenticated.default_model, model);
  assert.ok(Math.abs(unauthenticated.models[0].input_price - 0.1) < 1e-12);
  assert.equal(unauthenticated.models[0].output_price, 0.25);
  assert.equal(unauthenticated.models[0].context_length, 20_000);
  assert.equal((await call('GET', '/api/state')).settings.openrouter_monthly_cap_usd, 20);

  catalogHasPreferred = false;
  assert.equal((await call('GET', '/api/agents/openrouter/models?refresh=1')).default_model, cheap);
  catalogHasPreferred = true;
  await call('GET', '/api/agents/openrouter/models?refresh=1');
  assert.equal(modelRequestCount, 3);

  const invalid = await call('PUT', '/api/settings/openrouter', { key: 'sk-or-rejected-fixture-key' });
  assert.match(invalid.message, /rejected the API key/i);
  assert.equal(invalid.masked, '');
  const valid = await call('PUT', '/api/settings/openrouter', { key });
  assert.deepEqual(valid, { ok: true, masked: '••••••••', remaining: 8.5, message: 'OpenRouter key is valid.' });
  assert.equal((await call('GET', '/api/settings')).openrouter_key_masked, valid.masked);
  assert.ok((await fs.readFile(path.join(data, 'openrouter.key'), 'utf8')) === key, 'the key is kept in its own file');
  const db = new DatabaseSync(path.join(data, 'app.db'), { readOnly: true });
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'openrouter_key'").get(), undefined);
  db.close();
  const rejected = await call('POST', '/api/projects', { name: 'No tools', agent: 'openrouter', model: 'fixture/no-tools' }, 400);
  assert.match(rejected.error, /supports tool calls/);
  const task_levels = JSON.parse((await call('GET', '/api/settings')).task_levels);
  task_levels.hard = { agent: 'openrouter', model: 'fixture/no-tools', effort: '', backup: 'kimi' };
  const levelRejected = await call('PUT', '/api/settings', { task_levels }, 400);
  assert.match(levelRejected.error, /OpenRouter does not offer the model/);
  task_levels.hard.model = model;
  assert.deepEqual(JSON.parse((await call('PUT', '/api/settings', { task_levels })).task_levels), task_levels);
});

test('OpenRouter edits a file, uses the shell and memory, resumes, and records the exact run cost', async () => {
  const p = await project('OpenRouter project');
  const first = await chat(p, 'Use file tools.');
  const { run, logs } = await ended(first);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.turns, 3);
  assert.equal(run.model, model);
  assert.ok(Math.abs(run.cost_usd - 0.000084) < 1e-12);
  assert.ok(run.memory_written.includes('/memories/progress.md'));
  assert.ok(run.changed_files.added.includes('result.txt'));
  assert.equal(await fs.readFile(path.join(p.folder, 'result.txt'), 'utf8'), 'OpenRouter created this.\n');
  assert.ok(logs.some((entry) => entry.type === 'assistant' && entry.content.includes('[REDACTED]')));

  const second = await chat(p, `Test resume. ${key}`);
  const continued = (await ended(second)).run;
  assert.equal(continued.status, 'success', continued.error);
  assert.equal(continued.session_id, run.session_id);
  assert.equal(continued.session_mode, 'resumed');
  assert.equal(second.conversationId, first.conversationId);
  assert.equal(continued.cost_usd, 0.000045);
  const history = await call('GET', `/api/projects/${p.id}/runs`);
  assert.equal(history.find((row) => row.id === first.runId).cost_usd, run.cost_usd);
  const usage = await call('GET', '/api/usage?period=today');
  assert.equal(usage.latest.find((row) => row.id === first.runId).cost_usd, run.cost_usd);
  assert.ok(Math.abs(usage.by_agent.find((row) => row.agent === 'openrouter').cost_usd - 0.000129) < 1e-12);
  await call('POST', `/api/runs/${first.runId}/restore`);
  await assert.rejects(fs.access(path.join(p.folder, 'result.txt')), { code: 'ENOENT' });
});

test('OpenRouter model selection works through MCP and project Setup', async () => {
  const created = await tool('create_project', { name: 'MCP OpenRouter project', agent: 'openrouter', model: cheap, brief: 'Check the OpenRouter MCP project setup.' });
  assert.equal((await tool('get_project', { project: created.id })).model, cheap);
  assert.equal((await tool('list_projects')).find((p) => p.id === created.id).agent, 'openrouter');
  const { openrouter } = await tool('status', { detail: true });
  assert.equal(openrouter.ready, true);
  assert.equal(openrouter.default_model, model);
  assert.deepEqual(openrouter.models, [cheap, model]);
  assert.equal(openrouter.key_limit_remaining_usd, 8.5);
  // feat/agent-credits: the key's own limit ($8.50) is less than the monthly cap leaves, so it is what is left.
  assert.equal(openrouter.credits.left_usd, 8.5);
  assert.equal(openrouter.credits.key_limit_remaining_usd, 8.5);
  assert.equal(openrouter.credits.confidence, 'exact');
  assert.equal((await tool('status')).openrouter.models, undefined, 'the compact status has no model list');
  const changed = await call('PUT', `/api/projects/${created.id}`, { model });
  assert.equal(changed.model, model);
  const reply = await tool('send_message', { project: created.id, message: 'Hello from MCP.', wait_seconds: 10 });
  assert.equal(reply.reply, 'I remember the file.');
  assert.equal(reply.session.cost_usd, 0.000045);
});

test('OpenRouter provider preference is saved per project and sent as provider.sort', async () => {
  const p = await project('OpenRouter provider preference', {
    provider_sort: 'automatic', turn_limit: 23, max_minutes: 34, budget_usd: 2.5,
  });
  assert.equal(p.provider_sort, 'automatic');
  assert.equal(p.turn_limit, 23);
  assert.equal(p.max_minutes, 34);
  assert.equal(p.budget_usd, 2.5);
  for (const value of ['automatic', 'throughput', 'price', 'latency']) {
    const updated = await call('PUT', `/api/projects/${p.id}`, { provider_sort: value });
    assert.equal(updated.provider_sort, value);
    const before = requests.length;
    const { run } = await ended(await chat(p, `Provider preference ${value}.`));
    assert.equal(run.status, 'success', run.error);
    assert.equal(requests.length, before + 1);
    assert.deepEqual(requests.at(-1).provider, {
      require_parameters: true,
      ...(value === 'automatic' ? {} : { sort: value }),
    });
  }
  const invalid = await call('PUT', `/api/projects/${p.id}`, { provider_sort: 'fastest' }, 400);
  assert.match(invalid.error, /Automatic, Fastest, Cheapest or Lowest latency/);
  const claude = await project('Claude provider preference', { agent: 'claude' });
  const wrongAgent = await call('PUT', `/api/projects/${claude.id}`, { provider_sort: 'throughput' }, 400);
  assert.match(wrongAgent.error, /only available for OpenRouter/);
  const database = new DatabaseSync(path.join(data, 'app.db'), { readOnly: true });
  assert.equal(database.prepare('SELECT provider_sort FROM projects WHERE id = ?').get(p.id).provider_sort, 'latency');
  database.close();
});

test('Stop cancels the stream and records the cost from the generation lookup', async () => {
  const p = await project('OpenRouter stopped');
  const run = await chat(p, 'Hold the stream.');
  await until(() => requestedStop, 'the OpenRouter stream');
  await call('POST', `/api/projects/${p.id}/stop`);
  await until(() => requestClosed, 'the stream to close');
  const { run: endedRun } = await ended(run);
  assert.equal(endedRun.status, 'stopped');
  assert.equal(endedRun.cost_usd, 0.000017);
});

test('Stop ends a running shell command', async () => {
  const p = await project('OpenRouter stopped shell');
  const run = await chat(p, 'Hold the shell.');
  await until(() => fs.access(path.join(p.folder, 'running.txt')).then(() => true, () => false), 'the shell command to start');
  await call('POST', `/api/projects/${p.id}/stop`);
  const { run: endedRun } = await ended(run);
  assert.equal(endedRun.status, 'stopped');
  assert.equal(endedRun.cost_usd, 0.000018);
  assert.equal(endedRun.turns, 1);
});

test('The shared time limit and stuck check stop an OpenRouter stream', async () => {
  for (const [settings, error] of [
    [{ default_max_minutes: 0.08, stuck_minutes: 0 }, /Time limit reached/],
    [{ default_max_minutes: 0, stuck_minutes: 0.035 }, /seemed stuck/],
  ]) {
    await call('PUT', '/api/settings', settings);
    const p = await project(`OpenRouter limit ${settings.default_max_minutes}`);
    const { run } = await ended(await chat(p, 'Hold the stream.'));
    assert.equal(run.status, 'limit_reached');
    assert.match(run.error, error);
  }
  await call('PUT', '/api/settings', { default_max_minutes: 60, stuck_minutes: 30 });
});

test('OpenRouter explains HTTP failures without printing the response body', async () => {
  for (const [status, message, attempts] of [
    [401, /rejected the API key/, 1], [402, /no credit/, 1], [403, /refused access/, 1], [404, /supports tools/, 1],
    [429, /limiting requests/, 4], [500, /could not complete/, 4],
  ]) {
    const p = await project(`OpenRouter HTTP ${status}`);
    const task = `Test HTTP ${status}`;
    const { run } = await ended(await chat(p, task));
    // feat/agent-stand-in: out of credit is not a failure: OpenRouter takes no new work for a while.
    assert.equal(run.status, status === 402 ? 'limit_reached' : 'failed');
    assert.match(run.error, message);
    assert.equal(run.cost_usd, null);
    assert.equal(requestCount(task), attempts);
    if (status === 402) {
      // Integration with feat/activity-log: the HTTP 402 (errorKind 'credit') is the session's end reason.
      assert.equal(run.end_reason, 'credit');
      assert.equal((await call('GET', `/api/projects/${p.id}`)).consecutive_failures, 0);
      const database = new DatabaseSync(path.join(data, 'app.db'));
      try {
        assert.equal(database.prepare("SELECT reason FROM agent_holds WHERE agent = 'openrouter'").get()?.reason, 'credit');
        database.exec("DELETE FROM agent_holds WHERE agent = 'openrouter'");
      } finally {
        database.close();
      }
    }
  }
  assert.equal(output.includes(key), false);
});

test('A long OpenRouter chat trims older tool output and keeps recent results paired with their calls', async () => {
  const p = await project('OpenRouter compacted history', { model: cheap });
  for (let i = 0; i < 6; i++) {
    await fs.writeFile(path.join(p.folder, `read-${i}.txt`), `File ${i} output.\n${'content '.repeat(1250)}`);
  }
  const { run } = await ended(await chat(p, 'Trim tool history.'));
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.turns, 6);
  const { messages } = requests.at(-1);
  const calls = messages.flatMap((message) => message.tool_calls ?? []).map((call) => call.id);
  const outputs = messages.filter((message) => message.role === 'tool');
  assert.deepEqual(outputs.map((message) => message.tool_call_id), calls);
  assert.match(outputs[0].content, /^\[older output removed: 100\d\d characters\]$/);
  assert.ok(outputs.slice(-3).every((message) => message.content.length > 10_000));
  const resumed = (await ended(await chat(p, 'Check retained tool history.'))).run;
  assert.equal(resumed.session_id, run.session_id);
  assert.equal(requests.at(-1).messages.find((message) => message.tool_call_id === 'read-0').content, outputs[0].content);
});

test('An oversized resume starts fresh with the project memory and the latest request', async () => {
  const p = await project('OpenRouter context reset', { model: cheap, brief: 'Remember the project marker for the next turn.' });
  const first = (await ended(await chat(p, 'Seed long history.'))).run;
  assert.equal(first.status, 'success', first.error);
  const before = requests.length;
  const task = 'Resume after context reset. ' + 'Keep this current message. '.repeat(500);
  const { run, logs } = await ended(await chat(p, task));
  assert.equal(run.status, 'success', run.error);
  assert.notEqual(run.session_id, first.session_id);
  assert.equal(run.session_mode, 'fresh (resume failed)');
  assert.equal(requests.length, before + 1);
  assert.match(logs.find((line) => /grew too long/.test(line.content)).content, /Starting a fresh session with the project memory/);
  const { messages } = requests.at(-1);
  assert.deepEqual(messages.map((message) => message.role), ['system', 'user']);
  assert.match(messages[1].content, /Remember the project marker/);
  assert.ok(messages[1].content.endsWith(task.trimEnd() + '\n'));
});

test('A context reset mid-turn keeps the active task and the remaining step budget', async () => {
  const p = await project('OpenRouter context after tools', { model: cheap });
  await call('PUT', `/api/projects/${p.id}`, { turn_limit: 4 });
  for (let i = 0; i < 3; i++) await fs.writeFile(path.join(p.folder, `read-${i}.txt`), 'content '.repeat(2750));
  const { run } = await ended(await chat(p, 'Context after tool work.'));
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /Step limit/);
  assert.equal(run.turns, 4);
  assert.equal(run.cost_usd, 0.000002);
  assert.equal(requestCount('Context after tool work'), 2);
  assert.match(requests.at(-1).messages.at(-1).content, /Check the project files and memory before repeating any steps/);
  await assert.rejects(fs.access(path.join(p.folder, 'over-limit.txt')), { code: 'ENOENT' });
});

test('OpenRouter explains a context-length rejection and does not retry the same prompt', async () => {
  const p = await project('OpenRouter provider context');
  const { run } = await ended(await chat(p, 'Provider context limit.'));
  assert.equal(run.status, 'failed');
  assert.match(run.error, /too long for the OpenRouter model.*shorter request.*larger context window/);
  assert.equal(requestCount('Provider context limit'), 1);
});

test('OpenRouter records streaming usage and retries transient failures without billing duplicate replies', async () => {
  const p = await project('OpenRouter transient failures');
  const before = requests.length;
  const lookups = generationLookups.length;
  const { run, logs } = await ended(await chat(p, 'Recover transient failures.'));
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.cost_usd, 0.000045);
  assert.equal(requestCount('Recover transient failures'), 4);
  assert.deepEqual(requests.slice(before).map((body) => body.messages), Array(4).fill(requests[before].messages));
  assert.ok(requestTimes[before + 1] - requestTimes[before] >= 900, 'the 429 Retry-After is respected');
  assert.equal(logs.filter((line) => /Retrying in/.test(line.content)).length, 3);
  assert.equal(generationLookups.length, lookups, 'a stream with usage needs no generation lookup');
});

test('Generation accounting covers missing usage and paid partial replies without replaying tools', async () => {
  const p = await project('OpenRouter generation fallback');
  const lookups = generationLookups.length;
  const completed = (await ended(await chat(p, 'Missing usage after finish.'))).run;
  assert.equal(completed.status, 'success', completed.error);
  assert.equal(completed.cost_usd, 0.000023);
  assert.equal(requestCount('Missing usage after finish'), 1);
  const partial = (await ended(await chat(p, 'Bill a partial stream.'))).run;
  assert.equal(partial.status, 'success', partial.error);
  assert.ok(Math.abs(partial.cost_usd - 0.000066) < 1e-12);
  assert.equal(requestCount('Bill a partial stream'), 2);
  assert.equal(generationLookups.length, lookups + 2);
  await assert.rejects(fs.access(path.join(p.folder, 'unfinished.txt')), { code: 'ENOENT' });
});

test('Stop cancels a capped Retry-After wait before another request', async () => {
  const p = await project('OpenRouter stopped during retry');
  const run = await chat(p, 'Wait to retry.');
  await until(async () => (await details(run)).logs.some((line) => /Retrying in 10s/.test(line.content)), 'the capped retry delay');
  const at = Date.now();
  await call('POST', `/api/projects/${p.id}/stop`);
  assert.equal((await ended(run)).run.status, 'stopped');
  assert.ok(Date.now() - at < 7_000, 'Stop cancels the wait');
  assert.equal(requestCount('Wait to retry'), 1);
});

test('OpenRouter respects step and session budget limits, then pauses at its own monthly cap', async () => {
  const p = await project('OpenRouter limited');
  await call('PUT', `/api/projects/${p.id}`, { turn_limit: 1 });
  const steps = (await ended(await chat(p, 'Test step limit.'))).run;
  assert.equal(steps.status, 'limit_reached');
  assert.equal(steps.turns, 1);
  await assert.rejects(fs.access(path.join(p.folder, 'extra.txt')), { code: 'ENOENT' });

  await call('PUT', `/api/projects/${p.id}`, { budget_usd: 0.1 });
  const before = requests.length;
  const budget = (await ended(await chat(p, 'Test budget.'))).run;
  assert.equal(budget.status, 'limit_reached');
  assert.match(budget.error, /Budget limit/);
  assert.equal(budget.cost_usd, 0.125);
  assert.equal(requests.length, before + 1);

  await call('PUT', '/api/settings', { openrouter_monthly_cap_usd: 1 });
  const scheduled = await project('OpenRouter scheduled', { enabled: true });
  const claude = await project('Claude schedule', { agent: 'claude', enabled: true });
  const last = (await ended(await chat(p, 'Reach monthly cap.'))).run;
  assert.equal(last.cost_usd, 1);
  const state = await call('GET', '/api/state');
  assert.equal(state.openrouter_budget_paused, true);
  assert.equal(state.budget_paused, false);
  assert.equal(state.month_cost, 0);
  const held = await call('GET', `/api/projects/${scheduled.id}`);
  assert.equal(held.enabled, true);
  assert.equal(held.next_run, null);
  assert.ok((await call('GET', `/api/projects/${claude.id}`)).next_run);
  const blocked = await call('POST', `/api/projects/${scheduled.id}/chat`, { message: 'Starting now' }, 409);
  assert.match(blocked.error, /OpenRouter reached its monthly budget cap/);
  const manual = await call('POST', `/api/projects/${scheduled.id}/run`);
  assert.equal(manual.status, 'skipped');
  await call('DELETE', `/api/projects/${p.id}`);
  assert.equal((await call('GET', '/api/state')).openrouter_budget_paused, true);
  await call('PUT', '/api/settings', { openrouter_monthly_cap_usd: 20 });
  assert.ok((await call('GET', `/api/projects/${scheduled.id}`)).next_run);
});

test('Backups carry the project model, provider preference and cap while leaving the key out', async () => {
  const p = await project('OpenRouter backup', { model: cheap, provider_sort: 'price' });
  await call('PUT', '/api/settings', { openrouter_monthly_cap_usd: 24 });
  const backup = await call('GET', '/api/backup?files=1');
  const files = await unpack(backup);
  for (const [name, content] of files) {
    assert.equal(name.endsWith('openrouter.key'), false);
    assert.equal(content.includes(key), false);
  }
  assert.equal((await call('DELETE', '/api/settings/openrouter')).masked, '');
  await assert.rejects(fs.access(path.join(data, 'openrouter.key')), { code: 'ENOENT' });
  await call('DELETE', `/api/projects/${p.id}`);
  const restored = await call('POST', '/api/backup/import', backup);
  const imported = restored.imported.find((row) => row.name === p.name);
  assert.equal(imported.agent, 'openrouter');
  assert.equal((await call('GET', `/api/projects/${imported.id}`)).model, cheap);
  assert.equal((await call('GET', `/api/projects/${imported.id}`)).provider_sort, 'price');
  assert.equal((await call('GET', '/api/settings')).openrouter_monthly_cap_usd, 24);
  assert.ok(restored.set_again.some((line) => /OpenRouter key/.test(line)));
});
