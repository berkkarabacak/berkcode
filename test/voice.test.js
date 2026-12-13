import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';

import { removeFolder } from './fixtures/remove-folder.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = (name) => path.join(root, 'test', 'fixtures', name);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-voice-'));
const data = path.join(temp, 'data');
const fakeState = path.join(temp, 'fake');
await fs.mkdir(fakeState, { recursive: true });
const key = 'sk-voice-fixture-only';
let app;
let fake;
let base;
let cookie;
let output = '';
let fakeOutput = '';
let sessionBody;

before(async () => {
  const api = express();
  api.use(express.json());
  api.post('/v1/realtime/client_secrets', (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    sessionBody = req.body;
    res.json({ client_secret: { value: 'ephemeral-fixture-token', expires_at: 1_900_000_000 } });
  });
  api.get('/v1/models', (req, res) => {
    if (req.headers.authorization !== `Bearer ${key}`) return res.status(401).json({ error: { message: 'Wrong key' } });
    res.json({ data: [{ id: 'gpt-realtime' }] });
  });
  api.get('/api/v1/models', (req, res) => res.json({ data: [
    { id: 'openai/gpt-realtime', pricing: { prompt: '0.000004', input_cache_read: '0.0000004', completion: '0.000016' } },
  ] }));
  fake = api.listen(0, '127.0.0.1');
  fake.on('error', () => {});
  await once(fake, 'listening');
  // A port the system says is free: a fixed range near 49000 falls inside Windows' reserved ports on CI machines.
  const freePort = async () => {
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const start = (port) => spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], {
    cwd: root,
    env: {
      ...process.env,
      RUNNER_DATA_DIR: data,
      RUNNER_PROJECTS_DIR: path.join(temp, 'projects'),
      RUNNER_SERVER: '', RUNNER_LAUNCHER: '', RUNNER_AUTO_STAND_IN: 'off',
      RUNNER_OPENAI_BASE_URL: `http://127.0.0.1:${fake.address().port}/v1`,
      RUNNER_OPENROUTER_BASE_URL: `http://127.0.0.1:${fake.address().port}/api/v1`,
      RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, fixture('fake-codex.mjs')]),
      RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, fixture('fake-kimi.mjs')]),
      RUNNER_ANTIGRAVITY_COMMAND: JSON.stringify([process.execPath, fixture('not-installed-agy.mjs')]),
      RUNNER_CLAUDE_CLI: fixture('fake-claude.mjs'),
      RUNNER_CODEX_HOME: path.join(data, 'codex'), RUNNER_CODEX_API_HOME: path.join(data, 'codex-api'),
      FAKE_CODEX_STATE: fakeState, FAKE_KIMI_STATE: fakeState, FAKE_AGY_STATE: fakeState,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Another test file's app can take that port first: this app then says so and stops ("already running"), and it
  // starts again on another port.
  for (let attempt = 0; !base; attempt++) {
    app = start(await freePort());
    output = '';
    for (const stream of [app.stdout, app.stderr]) stream.on('data', (chunk) => { output += chunk; });
    const deadline = Date.now() + 30_000;
    while (!base && app.exitCode === null && Date.now() < deadline) {
      base = output.match(/is running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (!base) await sleep(50);
    }
    assert.ok(base || (attempt < 2 && output.includes('already running')), output);
  }
  const page = await fetch(base + '/');
  cookie = page.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
});

after(async () => {
  if (app?.exitCode === null && app.signalCode === null) {
    const exited = once(app, 'close');
    app.kill();
    await exited;
  }
  if (fake) {
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(resolve));
  }
  assert.equal(output.includes(key), false, 'the saved OpenAI key never reaches app logs');
  assert.equal(fakeOutput.includes(key), false, 'the fake does not log authorization headers');
  removeFolder(temp);
});

async function call(method, route, body, expected = 200, signed = true) {
  const response = await fetch(base + route, {
    method,
    headers: { ...(signed ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify(data));
  assert.equal(JSON.stringify(data).includes(key), false, 'the key never appears in a response');
  return data;
}

async function tool(name, args = {}, expected = 200, sessionId = 'voice-test') {
  const response = await call('POST', '/api/voice/tool', { name, arguments: args, session_id: sessionId }, expected);
  return expected === 200 ? response.result : response;
}

async function propose(changes, sessionId = 'voice-test') {
  return tool('propose_change', { changes }, 200, sessionId);
}

test('voice sessions require the signed-in browser and a saved key, and return only an ephemeral credential', async () => {
  await call('POST', '/api/voice/session', { session_id: 'voice-test' }, 401, false);
  const missing = await call('POST', '/api/voice/session', { session_id: 'voice-test' }, 400);
  assert.match(missing.error, /Add your OpenAI API key/);
  assert.match(missing.error, /Settings → OpenAI API/);
  const saved = await call('PUT', '/api/settings/openai', { key });
  assert.equal(saved.ok, true, saved.message);
  const session = await call('POST', '/api/voice/session', { session_id: 'voice-test' });
  assert.deepEqual(session, { ephemeral_token: 'ephemeral-fixture-token', expires_at: 1_900_000_000 });
  assert.equal(sessionBody.session.type, 'realtime');
  assert.equal(sessionBody.session.model, 'gpt-realtime');
  assert.equal(sessionBody.session.audio.output.voice, 'marin');
  assert.equal(sessionBody.session.tool_choice, 'auto');
  assert.ok(sessionBody.session.tools.some(({ name }) => name === 'propose_change'));
  assert.match(sessionBody.session.instructions, /Only after one clear yes/);
});

test('tool allowlist, safe reads and navigation reject secrets, deletion and unknown pages', async () => {
  await tool('not_a_tool', {}, 400);
  const settings = await tool('get_settings');
  assert.equal(settings.settings.voice_minutes_per_day.value, 30);
  assert.equal(settings.settings.task_levels.value.hard.agent, 'codex');
  assert.ok(settings.settings.default_turn_limit.allowed_values === undefined);
  assert.deepEqual(settings.settings.default_turn_limit.minimum, 0);
  assert.equal('openai_key' in settings.settings, false);
  assert.equal('access_password_hash' in settings.settings, false);
  assert.equal((await tool('open_page', { page: 'task-levels' })).navigate, '#/settings/task-levels');
  assert.equal((await tool('open_page', { page: 'usage' })).navigate, '#/usage');
  await tool('open_page', { page: 'https://example.com' }, 400);
  for (const name of ['openai_key', 'api_key', 'github_token', 'access_password_hash', 'port']) {
    const denied = await tool('propose_change', { changes: [{ type: 'settings', values: { [name]: 'not-allowed' } }] }, 400);
    assert.match(denied.error, /cannot be changed by voice/);
  }
  const deleted = await tool('propose_change', { changes: [{ type: 'delete_project', project: 1 }] }, 400);
  assert.match(deleted.error, /must be done by hand/);
});

test('voice selects newest Sonnet and undo restores the choice even through the old setting name', async () => {
  const pick = async values => {
    const proposal = await propose([{ type: 'settings', values }]);
    await tool('apply_change', { change_id: proposal.change_id });
  };
  const read = async () => (await tool('get_settings')).settings.claude_default_choice;
  assert.match((await read()).note, /newest-sonnet/);
  await pick({ default_model: 'claude-haiku-5-5' });
  assert.equal((await read()).value, 'claude-haiku-5-5');
  await tool('undo_last_change');
  assert.equal((await read()).value, 'newest-sonnet');
  await pick({ claude_default_choice: 'claude-haiku-5-5' });
  await pick({ claude_default_choice: 'newest Sonnet' });
  assert.equal((await read()).value, 'newest-sonnet');
  assert.equal((await read()).current_model, 'claude-sonnet-5-5');
  await tool('undo_last_change');
  assert.equal((await read()).current_model, 'claude-haiku-5-5');
  await pick({ claude_default_choice: 'newest-sonnet' });
});

test('a hard-task proposal applies once and undo restores the complete previous level', async () => {
  await tool('apply_change', { change_id: 'change_not_proposed' }, 400);
  const before = JSON.parse((await call('GET', '/api/settings')).task_levels);
  const proposal = await propose([{ type: 'task_level', level: 'hard', value: { agent: 'antigravity', model: 'gemini-4-hydrogen', effort: 'high', backup: 'kimi' } }]);
  assert.match(proposal.summary, /Hard tasks: ChatGPT → Antigravity gemini-4-hydrogen/);
  assert.match(proposal.summary, /Backup: Kimi/);
  assert.equal(JSON.parse((await call('GET', '/api/settings')).task_levels).hard.agent, before.hard.agent, 'proposing does not save');
  const applied = await tool('apply_change', { change_id: proposal.change_id });
  assert.equal(applied.applied, true);
  assert.match(applied.card.summary, /ChatGPT → Antigravity/);
  const changed = JSON.parse((await call('GET', '/api/settings')).task_levels);
  assert.deepEqual(changed.hard, { agent: 'antigravity', model: 'gemini-4-hydrogen', effort: 'high', backup: 'kimi' });
  await tool('apply_change', { change_id: proposal.change_id }, 400);
  const undone = await tool('undo_last_change');
  assert.equal(undone.undone, true);
  assert.deepEqual(JSON.parse((await call('GET', '/api/settings')).task_levels).hard, before.hard);
  await tool('undo_last_change', {}, 400);
});

test('a new hard-task agent gets its own defaults, and a new backup when it was the backup', async () => {
  const before = JSON.parse((await call('GET', '/api/settings')).task_levels);
  assert.equal(before.hard.backup, 'kimi');
  const proposal = await propose([{ type: 'task_level', level: 'hard', value: { agent: 'kimi' } }]);
  assert.match(proposal.summary, /Hard tasks: ChatGPT → Kimi\./);
  assert.match(proposal.summary, /Backup: ChatGPT\./, 'the old agent becomes the backup instead of a question');
  await tool('apply_change', { change_id: proposal.change_id });
  assert.deepEqual(JSON.parse((await call('GET', '/api/settings')).task_levels).hard, { agent: 'kimi', model: '', effort: '', backup: 'codex' });
  await tool('undo_last_change');
  assert.deepEqual(JSON.parse((await call('GET', '/api/settings')).task_levels).hard, before.hard);
  const chosen = await propose([{ type: 'task_level', level: 'hard', value: { agent: 'kimi', backup: 'openrouter' } }]);
  assert.match(chosen.summary, /Backup: OpenRouter\./, 'a backup the owner names is kept');
  assert.doesNotMatch(chosen.summary, /The backup/);
  const spending = (cost) => {
    const db = new DatabaseSync(path.join(data, 'app.db'));
    try {
      db.prepare('INSERT INTO openrouter_spending(month, cost_usd) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET cost_usd = excluded.cost_usd')
        .run(`${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`, cost);
    } finally { db.close(); }
  };
  await call('PUT', '/api/settings', { openrouter_monthly_cap_usd: 1 });
  spending(1);
  try {
    const capped = await propose([{ type: 'task_level', level: 'hard', value: { agent: 'kimi', backup: 'openrouter' } }]);
    assert.match(capped.summary, /The backup OpenRouter is at its monthly cap until /, 'a backup that cannot work now is named on the card');
    const swapped = await propose([{ type: 'task_level', level: 'hard', value: { agent: 'openrouter' } }]);
    assert.match(swapped.summary, /OpenRouter is at its monthly cap until [^.]+\. New hard tasks use their backup Kimi until then\./);
  } finally {
    spending(0);
    await call('PUT', '/api/settings', { openrouter_monthly_cap_usd: 20 });
  }
});

// Follow-up to PR #51: an agent OpenAI refuses coding agents to is not "out of usage" on the card.
test('the card names an agent OpenAI refuses coding agents to in the shared words, never out of usage', async () => {
  const hold = (on) => {
    const db = new DatabaseSync(path.join(data, 'app.db'));
    try {
      if (!on) db.prepare("DELETE FROM agent_holds WHERE agent = 'openai'").run();
      else {
        db.prepare("INSERT INTO agent_holds (agent, reason, until, until_known, set_at, hold_minutes) VALUES ('openai', 'refused', ?, 0, ?, 360)")
          .run(Date.now() + 6 * 3_600_000, new Date().toISOString());
      }
    } finally { db.close(); }
  };
  hold(true);
  try {
    const backup = await propose([{ type: 'task_level', level: 'hard', value: { agent: 'kimi', backup: 'openai' } }]);
    // A refusal does not end at its hold's end: the app tries again then, as the pages say.
    assert.match(backup.summary, /The backup OpenAI API is not allowed to run coding agents \(the app tries again [^)]+\)\./);
    const swapped = await propose([{ type: 'task_level', level: 'hard', value: { agent: 'openai' } }]);
    assert.match(swapped.summary, /OpenAI API is not allowed to run coding agents \(the app tries again [^)]+\)\. New hard tasks use their backup Kimi until then\./);
    assert.doesNotMatch(`${backup.summary} ${swapped.summary}`, /out of usage|coding agents until/);
  } finally {
    hold(false);
  }
});

test('project edits, sidebar placement and agent changes are proposed, applied and undone together', async () => {
  const created = await call('POST', '/api/projects', { name: 'Voice project', folder: path.join(temp, 'voice-project'), agent: 'codex', model: 'gpt-5.6-sol', effort: 'high' });
  const folder = await call('POST', '/api/sidebar-folders', { name: 'Voice folder' });
  const proposal = await propose([{ type: 'project', project: created.id, fields: { agent: 'kimi', model: 'kimi-code/k3.1-pro', effort: 'max', turn_limit: 12, max_minutes: 34, sidebar_folder: folder.name } }]);
  const applied = await tool('apply_change', { change_id: proposal.change_id });
  assert.equal(applied.applied, true);
  let project = await call('GET', `/api/projects/${created.id}`);
  assert.equal(project.agent, 'kimi');
  assert.equal(project.model, 'kimi-code/k3.1-pro');
  assert.equal(project.effort, 'max');
  assert.equal(project.turn_limit, 12);
  assert.equal(project.max_minutes, 34);
  assert.equal(project.sidebar_folder_id, folder.id);
  await tool('undo_last_change');
  project = await call('GET', `/api/projects/${created.id}`);
  assert.equal(project.agent, 'codex');
  assert.equal(project.model, 'gpt-5.6-sol');
  assert.equal(project.effort, 'high');
  assert.equal(project.turn_limit, null);
  assert.equal(project.max_minutes, null);
  assert.equal(project.sidebar_folder_id, null);
  assert.equal((await tool('open_page', { page: 'setup', project: created.id })).navigate, `#/project/${created.id}/setup`);
  const longer = await call('POST', '/api/projects', { name: 'Voice project two', folder: path.join(temp, 'voice-project-two'), agent: 'codex' });
  assert.equal((await tool('get_project', { project: 'Voice project' })).id, created.id, 'an exact name wins over longer names');
  assert.equal((await tool('get_project', { project: 'project two' })).id, longer.id);
  const several = await tool('get_project', { project: 'Voice proj' }, 400);
  assert.match(several.error, /Several projects match/);
});

test('project creation and messages use the existing app actions after confirmation', async () => {
  const made = await propose([{ type: 'create_project', values: { name: 'Made by voice', agent: 'codex', brief: 'A small fixture project created to check the voice assistant flow.', steps: 7, minutes: 9 } }]);
  const applied = await tool('apply_change', { change_id: made.change_id });
  const id = applied.results[0].project.id;
  const project = await call('GET', `/api/projects/${id}`);
  assert.equal(project.name, 'Made by voice');
  assert.equal(project.turn_limit, 7);
  assert.equal(project.max_minutes, 9);
  assert.equal(applied.ui[0].navigate, `#/project/${id}`);
  const message = await propose([{ type: 'send_message', project: id, message: '[fake:echo] voice message' }]);
  const sent = await tool('apply_change', { change_id: message.change_id });
  assert.equal(sent.results[0].status, 'working');
  assert.ok(sent.results[0].ticket);
});

test('Realtime usage joins OpenAI spending, daily minutes are enforced, and the monthly cap refuses new sessions', async () => {
  await call('POST', '/api/voice/session', { session_id: 'voice-test' });
  await sleep(1100);
  const usage = {
    input_tokens: 1000, output_tokens: 100,
    input_token_details: { text_tokens: 200, audio_tokens: 800, cached_tokens: 100 },
    output_token_details: { text_tokens: 20, audio_tokens: 80 },
  };
  const recorded = await call('POST', '/api/voice/usage', { session_id: 'voice-test', response_id: 'response-1', usage });
  assert.ok(recorded.used_seconds > 0);
  assert.ok(recorded.cost_usd > 0);
  const spent = (await call('GET', '/api/state')).openai_month_cost;
  assert.ok(spent > 0);
  await sleep(5);
  await call('POST', '/api/voice/usage', { session_id: 'voice-test', response_id: 'response-1', usage, done: true });
  assert.equal((await call('GET', '/api/state')).openai_month_cost, spent, 'the same response is not priced twice');
  await call('PUT', '/api/settings', { voice_minutes_per_day: 0 });
  const off = await call('POST', '/api/voice/session', { session_id: 'voice-test' }, 400);
  assert.match(off.error, /voice assistant is off/);
  await call('PUT', '/api/settings', { voice_minutes_per_day: 0.000001 });
  const used = await call('POST', '/api/voice/session', { session_id: 'voice-test' }, 400);
  assert.match(used.error, /voice minutes are used up/);
  await call('PUT', '/api/settings', { voice_minutes_per_day: 30, openai_monthly_cap_usd: 1 });
  const db = new DatabaseSync(path.join(data, 'app.db'));
  try {
    db.prepare("INSERT INTO openai_spending(month, cost_usd) VALUES ('2999-01', 0) ON CONFLICT(month) DO UPDATE SET cost_usd = 0").run();
    const month = new Date().toISOString().slice(0, 7);
    db.prepare('INSERT INTO openai_spending(month, cost_usd) VALUES (?, 1) ON CONFLICT(month) DO UPDATE SET cost_usd = 1').run(month);
  } finally { db.close(); }
  const capped = await call('POST', '/api/voice/session', { session_id: 'voice-test' }, 400);
  assert.match(capped.error, /monthly cap is reached/);
});
