// Search over HTTP: names, titles and owner/agent messages, with normalization, safety and result limits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-search-'));
process.env.RUNNER_DATA_DIR = path.join(tmp, 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'projects');

const { db, now } = await import('../src/db.js');
const { createProject } = await import('../src/projects.js');
const { updateConversation, setConversationDeleted } = await import('../src/conversations.js');

let child = null;
let port = null;
const ids = {};

function make(name) {
  const folder = path.join(tmp, 'projects', name);
  fs.mkdirSync(folder, { recursive: true });
  return createProject({ name, agent: 'kimi', folder });
}

function conversation(projectId, title) {
  const res = db.prepare("INSERT INTO runs (project_id, trigger, started_at, status, conversation_id) VALUES (?, 'chat', ?, 'success', NULL)").run(projectId, now());
  const id = Number(res.lastInsertRowid);
  db.prepare('UPDATE runs SET conversation_id = ? WHERE id = ?').run(id, id);
  updateConversation(projectId, id, { title });
  return id;
}

function log(runId, seq, type, content) {
  db.prepare('INSERT INTO run_logs (run_id, seq, ts, type, content) VALUES (?, ?, ?, ?, ?)').run(runId, seq, now(), type, content);
}

async function startServer() {
  for (let attempt = 0; ; attempt++) {
    const candidate = 42000 + Math.floor(Math.random() * 7000);
    const env = { ...process.env, RUNNER_SERVER: '', RUNNER_LAUNCHER: '' };
    child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${candidate}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const up = await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        output += d;
        const match = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) resolve(Number(match[1]));
      });
      child.stderr.on('data', (d) => (output += d));
      child.once('exit', () => resolve(null));
      setTimeout(() => resolve(null), 30_000).unref();
    });
    if (up) return up;
    child.kill();
    if (attempt >= 2) throw new Error(`The server did not start:\n${output}`);
  }
}

function call(query) {
  const urlPath = `/api/search?q=${encodeURIComponent(query)}`;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers: { Host: '127.0.0.1' } }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function search(query) {
  const result = await call(query);
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.deepEqual(Object.keys(result.json).sort(), ['chats', 'messages', 'projects']);
  return result.json;
}

before(async () => {
  const light = make('Işık İstanbul');
  const second = make('Second search project');
  ids.light = light.id;
  ids.titled = conversation(light.id, 'Weekly ÇALIŞMA plan');
  ids.owner = conversation(light.id, 'Owner notes');
  log(ids.owner, 1, 'user', 'Please remember owner-message-needle.');
  ids.agent = conversation(second.id, 'Agent answer');
  log(ids.agent, 1, 'assistant', 'This reply holds agent-message-needle.');
  ids.words = conversation(second.id, 'Word order');
  log(ids.words, 1, 'user', 'The second word is beta-token; the first is alpha-token.');
  ids.split = conversation(second.id, 'Words in separate messages');
  log(ids.split, 1, 'user', 'Only split-first-token is here.');
  log(ids.split, 2, 'assistant', 'Only split-second-token is here.');

  ids.tools = conversation(second.id, 'Tool output');
  log(ids.tools, 1, 'tool', 'tool-only-needle in a call');
  log(ids.tools, 2, 'tool_result', 'tool-only-needle in output');
  log(ids.tools, 3, 'tool_error', 'tool-only-needle in an error');
  log(ids.tools, 4, 'prompt', 'tool-only-needle in app instructions');
  ids.deleted = conversation(second.id, 'deleted-title-needle');
  log(ids.deleted, 1, 'assistant', 'deleted-message-needle');
  setConversationDeleted(second.id, ids.deleted, true);

  ids.older = conversation(second.id, 'Older matching chat');
  log(ids.older, 1, 'assistant', 'newest-first-token in the older chat');
  ids.newer = conversation(light.id, 'Newer matching chat');
  log(ids.newer, 1, 'user', 'newest-first-token in the newer chat');
  log(ids.older, 2, 'assistant', 'A newer newest-first-token match in the older chat');

  ids.snippet = conversation(second.id, 'Snippet');
  log(ids.snippet, 1, 'assistant', `A long answer with <unsafe> markup and ${'padding '.repeat(14)} then snippet-token and adjacent CAFÉİYI near the end.`);

  ids.literal = conversation(second.id, 'Literal wildcards');
  log(ids.literal, 1, 'user', 'Literal %_ wildcard-token');
  ids.notLiteral = conversation(second.id, 'Other wildcards');
  log(ids.notLiteral, 1, 'user', 'Anything ZZ wildcard-token');

  const limited = make('Limit holder');
  ids.limitedProject = limited.id;
  ids.limitChats = [];
  for (let i = 1; i <= 22; i++) {
    make(`limit-token project ${String(i).padStart(2, '0')}`);
    const id = conversation(limited.id, `chat-limit-token ${String(i).padStart(2, '0')}`);
    ids.limitChats.push(id);
    log(id, 1, 'user', `message-limit-token ${String(i).padStart(2, '0')}`);
  }
  ids.longProject = make('x'.repeat(200)).id;
  port = await startServer();
});

after(() => {
  child?.kill();
  db.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* ignore */
  }
});

test('project names and chat titles match without case, accents or word order mattering', async () => {
  const projects = await search('istanbul isik');
  assert.deepEqual(projects.projects.map((p) => [p.id, p.name]), [[ids.light, 'Işık İstanbul']]);
  assert.deepEqual(projects.chats, []);
  assert.deepEqual(projects.messages, []);

  const titles = await search('plan calisma');
  assert.deepEqual(titles.chats.map((c) => [c.id, c.project_id, c.title, c.project_name]), [[ids.titled, ids.light, 'Weekly ÇALIŞMA plan', 'Işık İstanbul']]);
  assert.deepEqual(titles.projects, []);
  assert.deepEqual(titles.messages, []);
});

test('owner and agent messages match, but all words must be in the same message', async () => {
  assert.deepEqual((await search('OWNER-MESSAGE-NEEDLE')).messages.map((m) => m.id), [ids.owner]);
  assert.deepEqual((await search('agent-message-needle')).messages.map((m) => m.id), [ids.agent]);
  const words = await search('alpha-token beta-token');
  assert.deepEqual(words.messages.map((m) => m.id), [ids.words]);
  assert.deepEqual((await search('split-first-token split-second-token')).messages, []);
});

test('tools, their output, app instructions and deleted chats are never searched', async () => {
  for (const query of ['tool-only-needle', 'deleted-title-needle', 'deleted-message-needle']) {
    const result = await search(query);
    assert.deepEqual(result, { projects: [], chats: [], messages: [] }, query);
  }
});

test('one message result per chat, newest match first, with ids for its exact message', async () => {
  const result = await search('newest-first-token');
  assert.deepEqual(result.messages.map((m) => [m.id, m.seq]), [[ids.older, 2], [ids.newer, 1]]);
  assert.equal(result.messages.length, 2);
  for (const message of result.messages) {
    assert.equal(Number.isSafeInteger(message.project_id), true);
    assert.equal(Number.isSafeInteger(message.run_id), true);
    assert.ok(message.title);
    assert.ok(message.project_name);
    assert.ok(message.snippet.includes('newest-first-token'));
  }
});

test('snippets stay on one line and mark the original matched words, including Turkish and accents', async () => {
  const result = await search('iyi snippet-token cafe');
  assert.equal(result.messages.length, 1);
  const message = result.messages[0];
  assert.equal(message.id, ids.snippet);
  assert.equal(message.run_id, ids.snippet);
  assert.equal(message.seq, 1);
  assert.ok(!message.snippet.includes('\n'));
  const marked = message.marks.map(([start, length]) => message.snippet.slice(start, start + length));
  assert.ok(marked.includes('snippet-token'), marked.join(', '));
  assert.ok(marked.includes('CAFÉ'), marked.join(', '));
  assert.ok(marked.includes('İYI'), marked.join(', '));
});

test('LIKE wildcards are literal search characters', async () => {
  const result = await search('%_ wildcard-token');
  assert.deepEqual(result.messages.map((m) => m.id), [ids.literal]);
  const ordinary = await search('ZZ wildcard-token');
  assert.deepEqual(ordinary.messages.map((m) => m.id), [ids.notLiteral]);
});

test('each group returns at most 20 results', async () => {
  assert.equal((await search('limit-token')).projects.length, 20);
  assert.equal((await search('chat-limit-token')).chats.length, 20);
  const messages = await search('message-limit-token');
  assert.equal(messages.messages.length, 20);
  assert.equal(new Set(messages.messages.map((m) => m.id)).size, 20);
  assert.deepEqual(messages.messages[0].id, ids.limitChats.at(-1));
});

test('queries under 2 or over 200 characters are empty; exactly 200 is allowed', async () => {
  for (const query of ['', 'a', ' a ', '   ', 'x'.repeat(201)]) {
    assert.deepEqual(await search(query), { projects: [], chats: [], messages: [] }, query.slice(0, 20));
  }
  const longest = await search('x'.repeat(200));
  assert.deepEqual(longest.projects.map((p) => p.id), [ids.longProject]);
});
