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
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-openai-'));
const data = path.join(temp, 'data');
const fakeState = path.join(temp, 'fake');
await fs.mkdir(fakeState, { recursive: true });
process.env.RUNNER_DATA_DIR = data;
process.env.RUNNER_PROJECTS_DIR = path.join(temp, 'projects');
process.env.RUNNER_SERVER = '';
process.env.RUNNER_AUTO_STAND_IN = 'off';
const { openAiUsageCost, openAiRealtimeUsageCost, openAiProblem } = await import('../src/openaiApi.js');
const { redact } = await import('../src/redact.js');
const { db: parentDb } = await import('../src/db.js');

const key = 'sk-fixture-only-openai';
const wrongKey = 'sk-fixture-wrong-openai';
const noCreditKey = 'sk-fixture-no-credit-openai';
const priceCatalog = { models: [
  { id: 'gpt-5.6-sol', input_price: 1, cached_input_price: 0.1, output_price: 2 },
  { id: 'gpt-5.5', input_price: 3, cached_input_price: 0.3, output_price: 6 },
] };
let creditAvailable = true;
let child;
let fake;
let mcp;
let base;
let output = '';

function fakeApis() {
  const app = express();
  app.use(express.json());
  app.get('/v1/models', (req, res) => {
    const token = req.headers.authorization;
    if (token === `Bearer ${wrongKey}`) return res.status(401).json({ error: { code: 'invalid_api_key', message: 'Incorrect API key' } });
    if (token === `Bearer ${noCreditKey}` || (token === `Bearer ${key}` && !creditAvailable)) {
      return res.status(429).json({ error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'You exceeded your current quota, please check your plan and billing details' } });
    }
    if (token !== `Bearer ${key}`) return res.status(401).json({ error: { code: 'invalid_api_key' } });
    res.json({ data: [{ id: 'gpt-5.6-sol' }, { id: 'gpt-5.5' }] });
  });
  app.get('/api/v1/models', (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    res.json({ data: [
      { id: 'openai/gpt-5.6-sol', pricing: { prompt: '0.000001', input_cache_read: '0.0000001', completion: '0.000002' } },
      { id: 'openai/gpt-5.5', pricing: { prompt: '0.000003', input_cache_read: '0.0000003', completion: '0.000006' } },
      { id: 'other/expensive', pricing: { prompt: '0.0001', input_cache_read: '0.00001', completion: '0.0002' } },
    ] });
  });
  return app;
}

async function until(check, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

before(async () => {
  fake = fakeApis().listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const start = (port) => spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], {
    cwd: root,
    env: {
      ...process.env,
      RUNNER_DATA_DIR: data,
      RUNNER_PROJECTS_DIR: path.join(temp, 'projects'),
      RUNNER_LAUNCHER: '',
      RUNNER_AVAILABILITY_TICK_MS: '50',
      RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
      RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
      RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, fixture('fake-agy.mjs')]),
      RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
      RUNNER_CODEX_HOME: path.join(data, 'codex'),
      RUNNER_CODEX_API_HOME: path.join(data, 'codex-api'),
      RUNNER_OPENAI_BASE_URL: `http://127.0.0.1:${fake.address().port}/v1`,
      RUNNER_OPENROUTER_BASE_URL: `http://127.0.0.1:${fake.address().port}/api/v1`,
      OPENAI_API_KEY: 'sk-parent-fixture-must-not-reach-codex',
      FAKE_CODEX_STATE: fakeState,
      FAKE_KIMI_STATE: fakeState,
      FAKE_AGY_STATE: fakeState,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Another test file's app can already run on the random port: this app then says so and stops ("already running"),
  // and it starts again on another port.
  for (let attempt = 0; !base; attempt++) {
    child = start(41000 + Math.floor(Math.random() * 8000));
    output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    const running = await until(() => output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? (child.exitCode !== null), 'the app to start');
    if (running !== true) base = running;
    else if (attempt === 2 || !output.includes('already running')) throw new Error(`The app did not start:\n${output}`);
  }
  mcp = new Client({ name: 'openai-test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL('/api/mcp', base), {
    requestInit: { headers: { ...await desktopScriptAuth(base), Connection: 'close' } },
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
  parentDb.close();
  removeFolder(temp);
});

async function call(method, route, body, status = 200) {
  const binary = Buffer.isBuffer(body);
  const headers = body == null ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' };
  const response = await fetch(base + route, {
    method, headers: { Connection: 'close', ...headers }, body: body == null || binary ? body : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  const result = response.headers.get('content-type')?.includes('application/zip') ? Buffer.from(await response.arrayBuffer()) : await response.json();
  assert.equal(response.status, status, result?.error);
  if (!binary) assert.equal(JSON.stringify(result).includes(key), false, 'the app never returns the saved key');
  return result;
}

async function tool(name, args = {}) {
  const result = await mcp.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}

const chat = (project, message) => call('POST', `/api/projects/${project.id}/chat`, { message });
const details = (run) => call('GET', `/api/runs/${run.runId}`);
const ended = (run) => until(async () => {
  const record = await details(run);
  return record.status !== 'running' && { run: record, logs: record.logs };
}, `run ${run.runId} to end`);

async function project(name, options = {}) {
  return call('POST', '/api/projects', { name, folder: path.join(temp, 'projects', name), agent: 'openai', ...options });
}

function database() {
  const db = new DatabaseSync(path.join(data, 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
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

test('price calculation uses cached tokens and conservative fallbacks; errors and logs stay safe', async () => {
  const exact = await openAiUsageCost('gpt-5.6-sol', { input_tokens: 2000, cached_input_tokens: 500, output_tokens: 100 }, priceCatalog);
  assert.ok(Math.abs(exact.cost - 0.00175) < 1e-12);
  const unknown = await openAiUsageCost('gpt-unknown', { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100 }, priceCatalog);
  assert.ok(Math.abs(unknown.cost - 0.00306) < 1e-12);
  assert.equal(unknown.fallback, true);
  const noCatalog = await openAiUsageCost('gpt-unknown', { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100 }, null);
  assert.ok(Math.abs(noCatalog.cost - 0.021) < 1e-12);
  assert.equal(openAiProblem(429, { code: 'rate_limit_exceeded', message: 'Rate limit reached' }).code, 'rate_limit');
  assert.equal(openAiProblem(429, { code: 'insufficient_quota' }).code, 'credit');
  assert.equal(openAiProblem(401).code, 'auth');
  const realtimeCatalog = { models: [{ id: 'gpt-realtime', input_price: 4, cached_input_price: 0.4, output_price: 16, audio_input_price: 32, audio_output_price: 64 }] };
  const realtime = await openAiRealtimeUsageCost({
    input_token_details: { text_tokens: 200, audio_tokens: 800, cached_tokens_details: { text_tokens: 50 } },
    output_token_details: { text_tokens: 20, audio_tokens: 80 },
  }, realtimeCatalog);
  assert.ok(Math.abs(realtime - 0.03566) < 1e-12, 'tokens at the listed prices plus captions for the new input audio');
  assert.equal(await openAiRealtimeUsageCost({}, { models: [] }), 0, 'time without a response costs nothing');
  const published = await openAiRealtimeUsageCost({
    input_token_details: { text_tokens: 200, audio_tokens: 800, cached_tokens_details: { text_tokens: 50, audio_tokens: 300 } },
    output_token_details: { text_tokens: 20, audio_tokens: 80 },
  }, { models: [] });
  assert.ok(Math.abs(published - 0.02468) < 1e-12, 'without a catalog entry the published gpt-realtime prices apply, cached audio at its own price');
  const totals = await openAiRealtimeUsageCost({ input_tokens: 1000, output_tokens: 100, input_token_details: { cached_tokens: 200 } }, null);
  assert.ok(Math.abs(totals - 0.00488) < 1e-12, 'totals-only usage is priced as text');
  assert.equal(redact(`${key} and sk-proj-fixture-only-openai`), '[REDACTED] and [REDACTED]');
});

test('Save validates the key, uses stdin for the isolated Codex login, and masks every public view', async () => {
  assert.equal((await call('GET', '/api/settings')).openai_monthly_cap_usd, 50);
  assert.equal((await call('GET', '/api/settings')).openai_default_budget_usd, 5);
  const wrong = await call('PUT', '/api/settings/openai', { key: wrongKey });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'auth');
  assert.match(wrong.message, /rejected the API key/);
  assert.equal(wrong.masked, '');
  const noCredit = await call('PUT', '/api/settings/openai', { key: noCreditKey });
  assert.equal(noCredit.ok, false);
  assert.equal(noCredit.code, 'credit');
  assert.match(noCredit.message, /no credit left/);
  await assert.rejects(fs.access(path.join(data, 'openai.key')), { code: 'ENOENT' });

  const saved = await call('PUT', '/api/settings/openai', { key });
  assert.deepEqual(saved, { ok: true, code: null, masked: '••••••••', message: 'OpenAI API key is valid and ready.' });
  assert.equal(await fs.readFile(path.join(data, 'openai.key'), 'utf8'), key);
  assert.ok(JSON.parse(await fs.readFile(path.join(data, 'codex-api', 'auth.json'), 'utf8')).OPENAI_API_KEY);
  const settings = await call('GET', '/api/settings');
  assert.equal(settings.openai_key_masked, saved.masked);
  assert.equal('openai_key' in settings, false);
  const db = database();
  try {
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'openai_key'").get(), undefined);
  } finally {
    db.close();
  }
  const starts = await fs.readFile(path.join(fakeState, 'codex-starts.jsonl'), 'utf8');
  assert.equal(starts.includes(key), false);
  const login = starts.trim().split('\n').map((line) => JSON.parse(line)).find((entry) => entry.command === 'login --with-api-key');
  assert.equal(login.keyStdin, true);
  assert.equal(login.keyInArguments, false);
  assert.equal(login.apiKeyInEnv, false);
  assert.equal(login.codexHome, path.join(data, 'codex-api'));
});

test('Agent, MCP status, model choices and availability expose OpenAI API without the key', async () => {
  const agents = await call('GET', '/api/agents?refresh=1');
  assert.equal(agents.openai.ready, true);
  assert.equal(agents.openai.installed, true);
  assert.equal(agents.openai.loggedIn, true);
  assert.equal(agents.openai.preferredModel, 'gpt-5.6-sol');
  assert.deepEqual(agents.openai.models.map((model) => model.id), ['gpt-5.6-sol', 'gpt-5.5']);
  assert.equal(agents.codex.loggedIn, true, 'ChatGPT keeps its own sign-in');
  const status = await tool('status', { detail: true });
  assert.equal(status.openai.ready, true);
  assert.equal(status.openai.available, true);
  assert.equal(status.openai.default_model, 'gpt-5.6-sol');
  assert.deepEqual(status.openai.models, ['gpt-5.6-sol', 'gpt-5.5']);
  assert.equal(status.openai.spent_this_month_usd, 0);
  assert.equal(status.openai.monthly_cap_usd, 50);
  const created = await tool('create_project', { name: 'OpenAI MCP model', agent: 'openai', model: 'gpt-5.5', effort: 'xhigh', brief: 'Check OpenAI API model selection through MCP.' });
  assert.equal(created.agent, 'openai');
  assert.equal(created.model, 'gpt-5.5');
  const state = await call('GET', '/api/state');
  assert.ok(state.openai_projects >= 1);
  assert.ok(state.agents_availability.some((fact) => fact.agent === 'openai' && fact.available));
});

test('A real run uses the API home, records exact usage cost and never logs the key', async () => {
  const p = await project('OpenAI cost');
  const first = await chat(p, `[fake:usage=2000,500,100] Private text: ${key}`);
  const { run, logs } = await ended(first);
  assert.equal(run.status, 'success', run.error);
  assert.equal(run.agent, 'openai');
  assert.equal(run.model, 'gpt-5.6-sol');
  assert.ok(Math.abs(run.cost_usd - 0.00175) < 1e-12);
  assert.ok(logs.some((line) => line.type === 'result' && /about \$0\.001750 from your OpenAI credits/.test(line.content)));
  assert.equal(JSON.stringify(logs).includes(key), false);
  const starts = await fs.readFile(path.join(fakeState, 'codex-starts.jsonl'), 'utf8');
  assert.equal(starts.includes(key), false);
  const exec = starts.trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.command === 'exec').at(-1);
  assert.equal(exec.codexHome, path.join(data, 'codex-api'));
  assert.equal(exec.apiKeyInEnv, false);
  assert.match(exec.prompt, /Private text: \[REDACTED\]/);
  const usage = await call('GET', '/api/usage?period=today');
  assert.ok(Math.abs(usage.by_agent.find((row) => row.agent === 'openai').cost_usd - 0.00175) < 1e-12);
  // A follow-up continues the same Codex thread, whose token counters keep growing: only the new turn is priced.
  const next = await ended(await chat(p, '[fake:usage=2000,500,100] One more turn.'));
  assert.equal(next.run.status, 'success', next.run.error);
  assert.equal(next.run.session_id ?? null, run.session_id ?? null);
  assert.ok(Math.abs(next.run.cost_usd - 0.00175) < 1e-12, `follow-up priced ${next.run.cost_usd}`);
  assert.equal(output.includes(key), false);
});

test('The per-session budget ends after the turn that reaches it', async () => {
  const p = await project('OpenAI session budget', { budget_usd: 0.01 });
  const { run } = await ended(await chat(p, '[fake:usage=20000,5000,1000] Reach the session budget.'));
  assert.equal(run.status, 'limit_reached');
  assert.match(run.error, /Budget limit for one run reached \(\$0\.01\)/);
  assert.ok(Math.abs(run.cost_usd - 0.0175) < 1e-12);
  const state = await call('GET', '/api/state');
  assert.equal(state.openai_budget_paused, false);
});

test('The monthly cap ends the current turn, refuses new sessions and marks availability cap', async () => {
  await call('PUT', '/api/settings', { openai_monthly_cap_usd: 1 });
  const p = await project('OpenAI monthly cap');
  const { run } = await ended(await chat(p, '[fake:usage=1000000,0,500000] Reach the monthly cap.'));
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /OpenAI API reached its monthly budget cap/);
  assert.ok(Math.abs(run.cost_usd - 2) < 1e-12);
  const state = await call('GET', '/api/state');
  assert.equal(state.openai_budget_paused, true);
  assert.equal(state.budget_paused, false);
  assert.equal(state.month_cost, 0);
  assert.equal(state.agents_availability.find((fact) => fact.agent === 'openai').reason, 'cap');
  const blocked = await project('OpenAI cap blocked');
  const skipped = await call('POST', `/api/projects/${blocked.id}/run`);
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.reason, /OpenAI API reached its monthly budget cap/);
  const status = await tool('status', { detail: true });
  assert.equal(status.openai.ready, false);
  assert.equal(status.openai.available, false);
  assert.equal(status.openai.unavailable_reason, 'monthly cap reached');
  // feat/agent-credits: at its cap it has nothing left until the month ends, and it is not suggested.
  assert.equal(status.openai.credits.left_usd, 0);
  assert.equal(status.openai.credits.held, true);
  assert.ok(status.not_suggested.some((item) => item.agent === 'openai'));
  assert.ok(Object.values(status.task_levels).every((level) => level.suggested_order.every((entry) => entry.agent !== 'openai')));
  assert.ok(status.openai.spent_this_month_usd >= 2);
  await call('PUT', '/api/settings', { openai_monthly_cap_usd: 50 });
});

test('Rate limits and rejected sign-ins are not credit outages', async () => {
  const rate = await project('OpenAI rate limit');
  const limited = (await ended(await chat(rate, '[fake:generic-429]'))).run;
  assert.equal(limited.status, 'failed');
  assert.match(limited.error, /rate limit, not a credit problem/);
  const auth = await project('OpenAI rejected login');
  const rejected = (await ended(await chat(auth, '[fake:auth]'))).run;
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.error, /Check the key under Settings → OpenAI API/);
  const db = database();
  try {
    assert.equal(db.prepare("SELECT * FROM agent_holds WHERE agent = 'openai'").get(), undefined);
  } finally {
    db.close();
  }
});

test('Keep going refuses OpenAI API while paid keep-going is off', async () => {
  const p = await project('OpenAI keep going');
  await tool('memory', { action: 'write', project: p.id, path: '/memories/plan.md', content: '# Plan\n\n- [ ] Do the next step\n' });
  await call('PUT', '/api/settings', { keep_going_paid: false });
  const result = await tool('set_schedule', { project: p.id, keep_going: true });
  assert.match(result.keep_going_note, /Keep going does not use paid agents/);
  await call('PUT', `/api/projects/${p.id}`, { keep_going: false });
});

test('Insufficient quota holds OpenAI API, hands the request to a subscription agent, and the watcher rechecks the key', async () => {
  await call('PUT', '/api/settings', { auto_stand_in: true, stand_in_order: ['codex', 'kimi', 'openai'] });
  await call('GET', '/api/agents?refresh=1');
  const p = await project('OpenAI credit handover');
  const first = await chat(p, '[fake:no-credit] Finish this after the credit failure.');
  const { run } = await ended(first);
  assert.equal(run.status, 'limit_reached', run.error);
  assert.match(run.error, /OpenAI API has no credit left/);
  const db = database();
  try {
    assert.equal(db.prepare("SELECT reason FROM agent_holds WHERE agent = 'openai'").get()?.reason, 'credit');
  } finally {
    db.close();
  }
  const state = await call('GET', '/api/state');
  assert.equal(state.agents_availability.find((fact) => fact.agent === 'openai').reason, 'credit');
  const standIn = await until(async () => {
    const runs = await call('GET', `/api/projects/${p.id}/runs`);
    return runs.find((entry) => entry.agent === 'codex' && entry.status === 'success');
  }, 'ChatGPT to finish the handed-over request');
  assert.equal(standIn.cost_usd, null);
  const current = await call('GET', `/api/projects/${p.id}`);
  assert.equal(current.agent, 'codex');
  assert.equal(current.home_agent, 'openai');

  creditAvailable = true;
  const write = database();
  try {
    write.prepare("UPDATE agent_holds SET set_at = ? WHERE agent = 'openai'").run(new Date(Date.now() - 31 * 60_000).toISOString());
  } finally {
    write.close();
  }
  await until(() => {
    const db = database();
    try {
      return db.prepare("SELECT 1 FROM agent_holds WHERE agent = 'openai'").get() === undefined;
    } finally {
      db.close();
    }
  }, 'the availability watcher to clear the OpenAI credit hold');
  await call('PUT', '/api/settings', { auto_stand_in: false });
});

test('OpenAI refusing coding agents to the key is its own kind of problem: not out of credit, not a key problem', async () => {
  const { explainOpenAiCodexError } = await import('../src/agents/codexInfo.js');
  // As Codex CLI passed it on in a live session, and in a shorter form with a status that would read as a key problem.
  const live = JSON.stringify({ type: 'error', error: { message: 'This organization cannot be used for Codex usage because it is enrolled in the monthly API Credits benefit with ChatGPT subscriptions. To enable Codex usage, an Organization Owner must cancel the benefit on https://platform.openai.com/settings/organization/billing/overview.', type: 'invalid_request_error', param: null, code: 'codex_byok_restricted_by_api_credit_promo' }, status: 400 });
  for (const message of [live, 'HTTP 403 Forbidden: this organization cannot be used for Codex usage.']) {
    const sorted = explainOpenAiCodexError(message, 'gpt-5.5');
    assert.deepEqual([sorted.code, sorted.errorKind, sorted.fatal], ['refused', 'refused', true], message);
    assert.equal(sorted.text, 'OpenAI does not let this API key run coding agents while your OpenAI organization gets the free monthly API credits that come with a ChatGPT subscription. The owner of the organization can leave that benefit on platform.openai.com (Settings → Billing).');
  }
  assert.equal(explainOpenAiCodexError('Quota exceeded. Check your plan and billing details.').code, 'credit', 'out of credit stays out of credit');
});

test('OpenAI refusing coding agents holds OpenAI API in its own words, hands the message to a subscription agent, and only Turn back on ends it', async () => {
  await call('PUT', '/api/settings', { auto_stand_in: true, stand_in_order: ['codex', 'kimi', 'openai'] });
  await call('GET', '/api/agents?refresh=1');
  const p = await project('OpenAI refused handover');
  const sent = await tool('send_message', { project: p.id, message: '[fake:codex-refused] Finish this after the refusal.', wait_seconds: 0 });
  const outOfCredit = /out of credit|no credit left|add credit/i;

  // The message is never failed: its ticket follows it to ChatGPT, which does it.
  const reply = await tool('wait_for_reply', { ticket: sent.ticket, wait_seconds: 60 });
  assert.equal(reply.status, 'done', JSON.stringify(reply));
  assert.equal(reply.agent, 'codex');
  assert.ok(reply.note.endsWith("ChatGPT answered because OpenAI API, the project's own agent, is not allowed to run coding agents. OpenAI API takes the work back by itself."), reply.note);
  const { sessions } = await tool('get_conversation', { project: p.id });
  assert.deepEqual(sessions.map((session) => session.status), ['limit_reached', 'done'], JSON.stringify(sessions));
  const [refused, done] = await Promise.all(sessions.map((session) => details({ runId: session.id })));
  assert.deepEqual([refused.agent, done.agent], ['openai', 'codex']);
  assert.equal(refused.end_reason, 'refused');
  assert.match(refused.error, /^OpenAI does not let this API key run coding agents while your OpenAI organization gets the free monthly API credits that come with a ChatGPT subscription\. .+ OpenAI API takes no new work until .+, or until you turn it back on once the benefit is off\.$/);
  assert.doesNotMatch(refused.error, outOfCredit);
  assert.ok(done.logs.some((entry) => entry.type === 'user' && entry.content === '[fake:codex-refused] Finish this after the refusal.'), 'the same message, once');
  assert.ok(done.logs.some((entry) => entry.type === 'system' && entry.content === "OpenAI API is not allowed to run coding agents. ChatGPT does this project's new work until it is back."),
    JSON.stringify(done.logs.filter((entry) => entry.type === 'system')));

  // The agent is held, and status says so in true words.
  const hold = () => {
    const db = database();
    try {
      return db.prepare("SELECT reason FROM agent_holds WHERE agent = 'openai'").get()?.reason ?? null;
    } finally {
      db.close();
    }
  };
  assert.equal(hold(), 'refused');
  const state = await call('GET', '/api/state');
  assert.equal(state.agents_availability.find((fact) => fact.agent === 'openai').reason, 'refused');
  const status = await tool('status');
  assert.equal(status.openai.unavailable_reason, 'not allowed to run coding agents');
  assert.match(status.openai.problem, /^OpenAI API is not allowed to run coding agents \(the app tries again .+\)\.$/);
  assert.doesNotMatch(JSON.stringify(status.openai), outOfCredit);

  // The key works all along, so the watcher's key check (which ends a credit hold) leaves this one on ...
  const write = database();
  try {
    write.prepare("UPDATE agent_holds SET set_at = ? WHERE agent = 'openai'").run(new Date(Date.now() - 31 * 60_000).toISOString());
  } finally {
    write.close();
  }
  await sleep(1500);
  assert.equal(hold(), 'refused', 'the watcher looked many times and kept the hold');
  // ... and "Turn back on now" ends it.
  await call('POST', '/api/agents/openai/turn-on');
  assert.equal(hold(), null);
  await call('PUT', '/api/settings', { auto_stand_in: false });
});

test('Backups exclude the key and Codex API login; Remove deletes both and leaves ChatGPT strict', async () => {
  const backup = await call('GET', '/api/backup?files=0');
  const files = await unpack(backup);
  for (const [name, content] of files) {
    assert.equal(/(?:openai\.key|codex-api\/auth\.json)$/.test(name), false, name);
    assert.equal(content.includes(key), false, name);
  }
  const manifest = JSON.parse(files.get('manifest.json'));
  assert.ok(manifest.left_out.secrets.some((entry) => entry.name === 'openai_key'));
  assert.ok(manifest.left_out.secrets.some((entry) => entry.name === 'openai_login'));
  assert.equal((await call('DELETE', '/api/settings/openai')).masked, '');
  await assert.rejects(fs.access(path.join(data, 'openai.key')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(data, 'codex-api', 'auth.json')), { code: 'ENOENT' });
  const agents = await call('GET', '/api/agents?refresh=1');
  assert.equal(agents.openai.ready, false);
  assert.equal(agents.openai.loggedIn, false);
  assert.match(agents.openai.message, /No OpenAI API key is saved/);
  assert.equal(agents.codex.loggedIn, true);
  assert.equal(output.includes(key), false);
});
