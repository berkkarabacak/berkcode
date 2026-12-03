import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { geminiLoginOutput } from '../src/agents/geminiLoginOutput.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-login-sessions-'));
// Starting a fresh Node process, especially the first one on Windows, can take several seconds.
const loginTimeout = process.platform === 'win32' ? 30_000 : 5_000;
const agents = ['codex', 'kimi', 'gemini', 'antigravity'];
const servers = [];
let web;
let desktop;
let cookie;

async function until(check, timeout = loginTimeout + 5_000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for the login test');
}

async function startServer(name, webMode) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const data = path.join(dir, 'data');
  const env = {
    ...process.env,
    RUNNER_SERVER: webMode ? '1' : '',
    RUNNER_HOST: '127.0.0.1',
    RUNNER_PUBLIC_URL: webMode ? 'http://agents.example.test' : '',
    RUNNER_LAUNCHER: '',
    RUNNER_DATA_DIR: data,
    RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
    RUNNER_LOGIN_TIMEOUT_MS: String(loginTimeout),
    RUNNER_CODEX_HOME: path.join(data, 'codex'),
    RUNNER_GEMINI_HOME: path.join(data, 'gemini'),
    KIMI_CODE_HOME: path.join(data, 'kimi'),
    FAKE_CODEX_AUTH: '0',
    FAKE_KIMI_AUTH: '1',
    FAKE_CODEX_STATE: dir,
    FAKE_KIMI_STATE: dir,
    FAKE_LOGIN_CONTROL: dir,
    OPENAI_API_KEY: 'fake-api-key',
  };
  for (const agent of agents) {
    const fixture = agent === 'antigravity' ? 'agy' : agent;
    env[`RUNNER_${agent.toUpperCase()}_COMMAND`] = JSON.stringify([process.execPath, path.join(root, 'test', 'fixtures', `fake-${fixture}.mjs`)]);
  }
  const port = 41000 + Math.floor(Math.random() * 8000);
  const child = spawn(process.execPath, [path.join(root, 'src', 'server.js'), `--port=${port}`], {
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const server = { dir, data, child, exited: once(child, 'close'), output: '' };
  servers.push(server);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { server.output += data; });
  await until(() => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Login test server did not start.\n${server.output}`);
    const file = path.join(data, 'runtime.json');
    if (!fs.existsSync(file)) return false;
    server.port = JSON.parse(fs.readFileSync(file, 'utf8')).port;
    return server.port;
  }, 20_000);
  return server;
}

async function call(server, method, url, { body, cookie, headers = {}, raw } = {}) {
  const res = await fetch(`http://127.0.0.1:${server.port}${url}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : null };
}

const sessionCookie = (res) => res.headers.get('set-cookie').split(';', 1)[0];

async function webCookie() {
  const password = fs.readFileSync(path.join(web.data, 'initial-password.txt'), 'utf8').trim();
  const response = await call(web, 'POST', '/api/login', { body: { password } });
  assert.equal(response.status, 200);
  return sessionCookie(response);
}

async function rowsFor(server, agent, cookie) {
  const response = await call(server, 'GET', `/api/agents/${agent}/accounts`, { cookie });
  assert.equal(response.status, 200);
  return response.json;
}

const accountUrl = (agent, id) => `/api/agents/${agent}/accounts/${id}/login`;
const record = (server, agent) => JSON.parse(fs.readFileSync(path.join(server.dir, `${agent}.json`), 'utf8'));
const act = (server, agent, action) => fs.writeFileSync(path.join(server.dir, `${agent}.action`), action);

function waitFor(server, url, cookie, state) {
  return until(async () => {
    const response = await call(server, 'GET', url, { cookie });
    assert.equal(response.status, 200);
    if (response.json.state === state) return response.json;
    assert.ok(!['done', 'cancelled', 'failed'].includes(response.json.state), response.text);
    return false;
  });
}

function gone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return true;
  }
}

before(async () => {
  [web, desktop] = await Promise.all([startServer('web', true), startServer('desktop', false)]);
  cookie = await webCookie();
});
after(async () => {
  for (const server of servers) {
    if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill();
    await server.exited;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

test('Gemini reads the URL and paste prompt through fragmented ConPTY redraws', () => {
  const link = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=fake';
  const title = 'C:\\Program Files\\nodejs\\node.exe';
  for (const end of ['\x07', '\x1b\\']) {
    const raw = 'Please visit the following URL:\x1b[2;1H' + link + '\x1b]0;' + title + end +
      '\x1b[?25l\x1b[3;1HEnter the author\x1b[4;1Hization code: ';
    // The title, its terminator, the cursor moves, and the URL can each span writes.
    for (let split = 0; split <= raw.length; split++) {
      const read = geminiLoginOutput();
      const parts = [read(raw.slice(0, split)), read(raw.slice(split))];
      assert.deepEqual(parts.map((part) => part.link).filter(Boolean), [link]);
      assert.equal(parts.filter((part) => part.needsCode).length, 1);
      assert.equal(parts.map((part) => part.text).join(''),
        'Please visit the following URL:\n' + link + '\n\nEnter the author\nization code: ');
    }
  }
});

test('Gemini accepts only allowlisted Google links and waits for a new prompt on retry', () => {
  const read = geminiLoginOutput();
  const link = 'https://accounts.google.com/o/oauth2/v2/auth?state=fake';
  const prompt = 'Enter the authorization code: ';
  for (const invalid of [
    link.replace('https:', 'http:'),
    link.replace('.google.com', '.google.com.example.test'),
    link.replace('/auth?', '/other?'),
    link + '&access_token=fake-token',
    link + '#fragment',
    '\x1b]0;' + link + '\x07',
  ]) {
    assert.deepEqual(read(invalid + '\n' + prompt), { text: invalid.startsWith('\x1b]') ? '\n\n' + prompt : invalid + '\n' + prompt,
      link: undefined, needsCode: false });
  }
  assert.equal(read(link + '\n').needsCode, false, 'earlier prompts do not count for a new link');
  assert.equal(read(prompt).needsCode, true);
  assert.equal(read(link + '\n' + prompt).needsCode, false, 'an earlier challenge redrawn after submission does not count');
  const retry = read(link + '-retry\x1b[2;1HEnter the author\r\nization code: ');
  assert.equal(retry.link, link + '-retry');
  assert.equal(retry.needsCode, true);
});

for (const [agent, host, code] of [
  ['codex', 'auth.openai.com', 'ABCD-EFGH'],
  ['kimi', 'www.kimi.ai', 'JKLM-NPQR'],
  ['gemini', 'accounts.google.com', undefined],
]) {
  test(`${agent} signs in through its CLI and refreshes the account's cached status`, async () => {
    const [main] = await rowsFor(web, agent, cookie);
    assert.equal(main.state, 'signed_out');
    const url = accountUrl(agent, main.id);
    const started = await call(web, 'POST', url, { cookie });
    assert.equal(started.headers.get('cache-control'), 'no-store');
    assert.equal(started.json.state, 'starting');
    const challenge = await waitFor(web, url, cookie, agent === 'gemini' ? 'needs_code' : 'waiting_for_user');
    assert.equal(new URL(challenge.link).hostname, host);
    assert.equal(challenge.code, code);
    assert.ok(challenge.instructions);
    const { home, pid } = record(web, agent);
    assert.equal(home, path.join(web.data, agent));

    if (agent === 'gemini') {
      const bad = await call(web, 'POST', url + '/code', { cookie, body: { code: 'fake\nsecond command' } });
      assert.equal(bad.status, 400);
      const accepted = await call(web, 'POST', url + '/code', { cookie, body: { code: '4/correct-google-code' } });
      assert.equal(accepted.json.state, 'waiting_for_user');
      assert.ok(!accepted.text.includes('4/correct-google-code'));
    } else {
      assert.equal((await call(web, 'POST', url + '/code', { cookie, body: { code: 'ignored' } })).status, 409);
      act(web, agent, 'finish');
    }
    const done = await waitFor(web, url, cookie, 'done');
    assert.deepEqual(done, { state: 'done', identity: `${agent}@example.test` });
    assert.equal((await rowsFor(web, agent, cookie))[0].state, 'ready');
    await until(() => gone(pid));
  });
}

test('an extra account uses its own CLI home and cancellation kills its process', async () => {
  const response = await call(web, 'POST', '/api/agents/codex/accounts', { cookie, body: { label: 'Work' } });
  const { id } = response.json;
  const url = accountUrl('codex', id);
  await call(web, 'POST', url, { cookie });
  await waitFor(web, url, cookie, 'waiting_for_user');
  const first = record(web, 'codex');
  const home = path.join(web.data, 'accounts', 'codex', String(id));
  assert.equal(first.home, home);

  const other = await webCookie();
  assert.equal((await call(web, 'GET', url, { cookie: other })).status, 404);
  assert.equal((await call(web, 'POST', url, { cookie: other })).status, 409);
  assert.equal((await call(web, 'DELETE', url, { cookie: other })).status, 404);
  assert.equal((await call(web, 'POST', url, { cookie })).json.state, 'waiting_for_user');
  assert.equal(record(web, 'codex').pid, first.pid);

  assert.deepEqual((await call(web, 'DELETE', url, { cookie })).json, { state: 'cancelled' });
  assert.deepEqual((await call(web, 'GET', url, { cookie })).json, { state: 'cancelled' });
  await until(() => gone(first.pid));
  assert.equal((await rowsFor(web, 'codex', cookie)).find((row) => row.id === id).state, 'signed_out');

  await call(web, 'POST', url, { cookie });
  await waitFor(web, url, cookie, 'waiting_for_user');
  act(web, 'codex', 'finish');
  await waitFor(web, url, cookie, 'done');
  assert.equal((await rowsFor(web, 'codex', cookie)).find((row) => row.id === id).state, 'ready');
  assert.ok(fs.existsSync(path.join(home, 'fake-logged-in')));
});

test('Gemini retries a code and keeps the existing login until a replacement succeeds', async () => {
  const [main] = await rowsFor(web, 'gemini', cookie);
  const url = accountUrl('gemini', main.id);
  const mainHome = path.join(web.data, 'gemini');
  const credentials = path.join(mainHome, '.gemini', 'oauth_creds.json');
  fs.writeFileSync(credentials, JSON.stringify({ refresh_token: 'original-fake-token' }));
  await call(web, 'POST', url, { cookie });
  const first = await waitFor(web, url, cookie, 'needs_code');
  const staged = record(web, 'gemini').home;
  assert.equal(path.dirname(staged), mainHome);
  const badCode = '4/wrong-google-code';
  await call(web, 'POST', url + '/code', { cookie, body: { code: badCode } });
  const second = await waitFor(web, url, cookie, 'needs_code');
  assert.notEqual(first.link, second.link);
  const secondCode = '4/second-wrong-code';
  await call(web, 'POST', url + '/code', { cookie, body: { code: secondCode } });
  const failed = await waitFor(web, url, cookie, 'failed');
  assert.ok(failed.output.some((line) => /Failed codes/.test(line)));
  for (const code of [badCode, secondCode, encodeURIComponent(secondCode)]) {
    assert.ok(!JSON.stringify(failed).includes(code));
    assert.ok(!web.output.includes(code));
  }
  assert.equal(JSON.parse(fs.readFileSync(credentials)).refresh_token, 'original-fake-token');
  assert.equal(fs.existsSync(staged), false);

  await call(web, 'POST', url, { cookie });
  await waitFor(web, url, cookie, 'needs_code');
  const replacement = record(web, 'gemini');
  assert.notEqual(replacement.home, mainHome);
  await call(web, 'POST', url + '/code', { cookie, body: { code: '4/correct-google-code' } });
  await waitFor(web, url, cookie, 'done');
  await until(() => gone(replacement.pid) && !fs.existsSync(replacement.home));
  assert.equal(JSON.parse(fs.readFileSync(credentials)).refresh_token, 'fake-google-token');
});

test('failed login returns only the latest 20 lines, with credentials and links removed', async () => {
  const [main] = await rowsFor(web, 'codex', cookie);
  const url = accountUrl('codex', main.id);
  await call(web, 'POST', url, { cookie });
  await waitFor(web, url, cookie, 'waiting_for_user');
  act(web, 'codex', 'fail');
  const failed = await waitFor(web, url, cookie, 'failed');
  assert.equal(failed.output.length, 20);
  assert.equal(failed.output[0], 'Diagnostic 11');
  assert.equal(failed.output.at(-1), 'Could not connect to the provider.');
  for (const value of ['secret-credential', 'fake-bearer-secret', 'secret-redirect', 'ABCD-EFGH', '\x1b']) {
    assert.ok(!JSON.stringify(failed).includes(value));
    assert.ok(!web.output.includes(value));
  }
});

test('login expires and kills the CLI without any polling requirement', async () => {
  const [main] = await rowsFor(web, 'kimi', cookie);
  const url = accountUrl('kimi', main.id);
  await call(web, 'POST', url, { cookie });
  await waitFor(web, url, cookie, 'waiting_for_user');
  const { pid } = record(web, 'kimi');
  await until(() => gone(pid));
  const result = await waitFor(web, url, cookie, 'failed');
  assert.match(result.error, /timed out/i);
  assert.equal(result.link, undefined);
});

test('access tokens and anonymous requests cannot use any of the four routes', async () => {
  const [main] = await rowsFor(web, 'gemini', cookie);
  const url = accountUrl('gemini', main.id);
  const token = (await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: 'Login test' } })).json.token;
  assert.ok(token);
  for (const [method, suffix] of [['GET', ''], ['POST', ''], ['DELETE', ''], ['POST', '/code']]) {
    const body = suffix ? { code: 'fake-code' } : undefined;
    assert.equal((await call(web, method, url + suffix, { body })).status, 401);
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await call(web, method, url + suffix, { body, headers })).status, 401);
    assert.equal((await call(web, method, url + suffix, { body, headers, cookie })).status, 401);
  }
  const bad = await call(web, 'POST', url + '/code', { cookie, raw: '{"code":secret-malformed-paste}' });
  assert.equal(bad.status, 400);
  assert.ok(!bad.text.includes('secret-malformed-paste'));
  assert.ok(!web.output.includes('secret-malformed-paste'));
});

test('the desktop browser can start sign-in and app shutdown ends its PTY', async () => {
  const [main] = await rowsFor(desktop, 'gemini');
  const url = accountUrl('gemini', main.id);
  assert.equal((await call(desktop, 'POST', url)).status, 401);
  const browser = sessionCookie(await call(desktop, 'GET', '/'));
  assert.equal((await call(desktop, 'POST', url, { cookie: browser })).json.state, 'starting');
  await waitFor(desktop, url, browser, 'needs_code');
  const { pid } = record(desktop, 'gemini');
  assert.equal((await call(desktop, 'POST', '/api/shutdown')).status, 200);
  await desktop.exited;
  await until(() => gone(pid));
});

test('Antigravity accepts a code or callback URL and only replaces the old sign-in on success', async () => {
  const agent = 'antigravity';
  const [main] = await rowsFor(web, agent, cookie);
  assert.equal(main.state, 'signed_out');
  assert.match(main.login_command, /docker exec -it agent-runner agy acp --login --gemini-dir .* --app-data-dir antigravity-cli/);
  const url = accountUrl(agent, main.id);
  const home = path.join(web.data, 'antigravity');
  const token = path.join(home, 'antigravity-cli', 'antigravity-oauth-token');

  async function begin() {
    await until(async () => (await call(web, 'POST', url, { cookie })).status === 200);
    const challenge = await waitFor(web, url, cookie, 'needs_code');
    const link = new URL(challenge.link);
    assert.equal(link.origin, 'https://accounts.google.com');
    assert.equal(link.pathname, '/o/oauth2/auth');
    assert.deepEqual(link.searchParams.getAll('redirect_uri'), ['https://antigravity.google/oauth-callback']);
    assert.deepEqual(link.searchParams.getAll('response_type'), ['code']);
    assert.equal(link.searchParams.getAll('state').length, 1);
  }
  const submit = (code) => call(web, 'POST', url + '/code', { cookie, body: { code } });

  await begin();
  for (const bad of ['fixture\ncode', 'two words', 'https://antigravity.google.example.test/oauth-callback?code=fixture',
    'https://antigravity.google/oauth-callback?code=one&code=two', 'https://antigravity.google/oauth-callback?code=fixture#fragment']) {
    assert.equal((await submit(bad)).status, 400);
  }
  assert.equal((await submit('fixture-code')).status, 200);
  assert.deepEqual(await waitFor(web, url, cookie, 'done'), { state: 'done', identity: 'fixture@example.test' });
  assert.equal((await rowsFor(web, agent, cookie))[0].state, 'ready');
  const first = fs.readFileSync(token, 'utf8');
  assert.equal(fs.readFileSync(token + '.runner-backup', 'utf8'), first);

  await begin();
  assert.equal((await call(web, 'DELETE', url, { cookie })).json.state, 'cancelled');
  await until(() => !fs.readdirSync(home).some((item) => item.startsWith('.runner-login-')));
  assert.equal(fs.readFileSync(token, 'utf8'), first);

  act(web, agent, 'fail');
  await begin();
  assert.equal((await submit('fixture-invalid-code')).status, 200);
  const failed = await waitFor(web, url, cookie, 'failed');
  assert.doesNotMatch(JSON.stringify(failed), /fixture-invalid-code/);
  assert.equal(fs.readFileSync(token, 'utf8'), first);

  act(web, agent, '');
  await begin();
  const response = await submit('https://antigravity.google/oauth-callback?state=fixture-state&code=fixture-callback');
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.text, /fixture-callback/);
  assert.equal((await waitFor(web, url, cookie, 'done')).state, 'done');
  assert.equal(JSON.parse(fs.readFileSync(token, 'utf8')).token.fixture, 'callback');
  assert.equal(fs.readFileSync(token + '.runner-backup', 'utf8'), fs.readFileSync(token, 'utf8'));
});

test('Antigravity never forwards an invalid Google authorization link', async () => {
  const agent = 'antigravity';
  const added = await call(web, 'POST', '/api/agents/antigravity/accounts', { cookie, body: { label: 'Invalid link' } });
  const url = accountUrl(agent, added.json.id);
  const home = path.join(web.data, 'accounts', agent, String(added.json.id));
  for (const kind of ['bad-origin', 'bad-state', 'bad-redirect']) {
    act(web, agent, kind);
    await until(async () => (await call(web, 'POST', url, { cookie })).status === 200);
    const response = await until(async () => {
      const current = await call(web, 'GET', url, { cookie });
      assert.equal(current.json.link, undefined);
      if (current.json.state === 'failed') return current;
    });
    assert.ok(response.json.error);
    assert.equal(fs.readdirSync(home).length, 0);
  }
});
