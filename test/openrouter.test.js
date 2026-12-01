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

const root = fileURLToPath(new URL('..', import.meta.url));
const model = 'deepseek/deepseek-v4.1-flash-1017';
const cheap = 'fixture/cheap-tools';
const key = 'sk-or-fixture-key-never-used-outside-tests';
const memory = 'mcp__agent_memory__memory';
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-openrouter-'));
const data = path.join(temp, 'data');
const requests = [];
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
    const item = (id, supported_parameters, prompt = '0.00000010') => ({
      id, name: id, supported_parameters, pricing: { prompt, completion: '0.00000025' },
    });
    res.json({ data: [
      ...(catalogHasPreferred ? [item(model, ['tools'], '0.0000004')] : []),
      item(cheap, ['tools']), item('fixture/no-tools', []),
    ] });
  });
  const auth = (req, res, next) => {
    if (req.headers.authorization !== `Bearer ${key}`) res.status(401).json({ error: { code: 401 } });
    else next();
  };
  app.get('/api/v1/key', auth, (_, res) => res.json({ data: { limit_remaining: 8.5, label: key } }));
  app.get('/api/v1/generation', auth, (req, res) => {
    assert.equal(req.query.id, requestedStop);
    res.json({ data: { total_cost: 0.000017 } });
  });
  app.post('/api/v1/chat/completions', auth, (req, res) => {
    const { messages, tools, provider, stream: streaming } = req.body;
    assert.equal(streaming, true);
    assert.deepEqual(provider, { require_parameters: true });
    assert.ok(tools.every(({ function: tool }) => tool.parameters.type === 'object'));
    assert.equal(JSON.stringify(messages).includes(key), false);
    assert.equal(messages[0].role, 'system');
    const task = messages.findLast(({ role }) => role === 'user').content;
    const last = messages.at(-1);
    const id = `gen-${requests.push(req.body)}`;
    const status = task.match(/Test HTTP (\d{3})/)?.[1];
    if (status) return res.status(Number(status)).json({ error: { code: Number(status), message: `No endpoints support tool use. ${key}` } });
    const send = stream(res, id);
    if (task.includes('Hold the stream')) {
      requestedStop = id;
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
  const port = 41000 + Math.floor(Math.random() * 8000);
  child = spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], {
    cwd: root,
    env: { ...process.env, RUNNER_DATA_DIR: data, RUNNER_PROJECTS_DIR: path.join(temp, 'projects'), RUNNER_SERVER: '',
      RUNNER_LAUNCHER: '', RUNNER_OPENROUTER_BASE_URL: `http://127.0.0.1:${fake.address().port}/api/v1` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (c) => { output += c; });
  base = await until(() => output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1], 'the app to start');
  mcp = new Client({ name: 'openrouter-test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', base)));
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
  await fs.rm(temp, { recursive: true, force: true });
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
  const { openrouter } = await tool('status');
  assert.equal(openrouter.ready, true);
  assert.equal(openrouter.default_model, model);
  assert.deepEqual(openrouter.models, [cheap, model]);
  assert.equal(openrouter.key_limit_remaining_usd, 8.5);
  const changed = await call('PUT', `/api/projects/${created.id}`, { model });
  assert.equal(changed.model, model);
  const reply = await tool('send_message', { project: created.id, message: 'Hello from MCP.', wait_seconds: 10 });
  assert.equal(reply.reply, 'I remember the file.');
  assert.equal(reply.session.cost_usd, 0.000045);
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
  for (const [status, message] of [[401, /rejected the API key/], [402, /no credit/], [429, /limiting requests/], [404, /supports tools/]]) {
    const p = await project(`OpenRouter HTTP ${status}`);
    const { run } = await ended(await chat(p, `Test HTTP ${status}`));
    assert.equal(run.status, 'failed');
    assert.match(run.error, message);
    assert.equal(run.cost_usd, null);
  }
  assert.equal(output.includes(key), false);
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

test('Backups carry the project model and cap while leaving the key out', async () => {
  const p = await project('OpenRouter backup', { model: cheap });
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
  assert.equal((await call('GET', '/api/settings')).openrouter_monthly_cap_usd, 24);
  assert.ok(restored.set_again.some((line) => /OpenRouter key/.test(line)));
});
