// The web version end to end: the real server in server mode (RUNNER_SERVER=1), spoken to over HTTP the way nginx
// passes requests on, and the same server in normal mode to show that nothing changed for the app on a computer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'agents.example.test';
const ORIGIN = `https://${PUBLIC}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-server-mode-'));
const children = [];

function launchServer(name, extraEnv) {
  const port = 41000 + Math.floor(Math.random() * 8000);
  const dir = path.join(tmp, name);
  const env = {
    ...process.env,
    RUNNER_DATA_DIR: path.join(dir, 'data'),
    RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
    RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]),
    FAKE_KIMI_STATE: dir,
    FAKE_KIMI_VERSION_PATH: '1',
    RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
    FAKE_CODEX_STATE: dir,
    RUNNER_PUBLIC_URL: ORIGIN,
    RUNNER_SERVER: '',
    RUNNER_HOST: '127.0.0.1',
    RUNNER_LAUNCHER: '',
    ...extraEnv,
  };
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  children.push(child);
  return { dir, child, output: () => output };
}

function call(server, method, urlPath, { host = PUBLIC, headers = {}, body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.port,
        method,
        path: urlPath,
        headers: {
          Host: host,
          'X-Forwarded-Proto': 'https',
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length, Origin: ORIGIN } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buffer.toString('utf8'));
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, headers: res.headers, buffer, text: buffer.toString('utf8'), json });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function startServer(name, extraEnv) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const server = launchServer(name, extraEnv);
    for (let i = 0; i < 200; i++) {
      const port = server.output().match(/is running at http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      if (port) return { ...server, port: Number(port) };
      if (server.child.exitCode !== null || server.child.signalCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    // A port in use (on a server), or one another test file's app already runs on ("already running"): another port.
    if (attempt === 3 || !/already (running|in use)/.test(server.output())) {
      throw new Error(`The server did not start:\n${server.output()}`);
    }
  }
}

const cookieOf = (res) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];

let web;
let desktop;
before(async () => {
  [web, desktop] = await Promise.all([startServer('web', { RUNNER_SERVER: '1' }), startServer('desktop', {})]);
});

after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    }
  }
  removeFolder(tmp);
});

test('the web version lets nobody in without the password', async () => {
  const ping = await call(web, 'GET', '/api/ping');
  assert.equal(ping.status, 200);
  assert.deepEqual(Object.keys(ping.json).sort(), ['app', 'version'], 'the health check reveals nothing about the server');

  const home = await call(web, 'GET', '/');
  assert.equal(home.status, 302);
  assert.equal(home.headers.location, '/login');
  assert.equal((await call(web, 'GET', '/app.js')).status, 302);
  const projects = await call(web, 'GET', '/api/projects');
  assert.equal(projects.status, 401);
  assert.equal(projects.json.sign_in, true);
  assert.equal((await call(web, 'GET', '/api/search?q=test')).status, 401);
  assert.equal((await call(web, 'GET', '/api/usage?period=today')).status, 401);
  assert.equal((await call(web, 'GET', '/api/projects/1/files')).status, 401);
  assert.equal((await call(web, 'GET', '/api/events')).status, 401);
  assert.equal((await call(web, 'GET', '/preview/1/')).status, 302);

  const login = await call(web, 'GET', '/login');
  assert.equal(login.status, 200);
  assert.match(login.text, /Sign in to Subcrew/);
  assert.match(login.text, /<title>Sign in · Subcrew<\/title>/);
  assert.equal((await call(web, 'GET', '/style.css')).status, 200);
  assert.equal((await call(web, 'GET', '/js/theme.js')).status, 200);
  for (const asset of ['/js/login.js', '/js/signinPages.js', '/js/agentIcons.js']) {
    assert.equal((await call(web, 'GET', asset)).status, 200, asset);
  }
  for (const page of ['/signup', '/invite/fixture-token', '/reset/fixture-token']) {
    const response = await call(web, 'GET', page);
    assert.equal(response.status, 200, page);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.match(response.text, /class="signin-shell"/);
    assert.equal(response.text.includes('fixture-token'), false, 'the token is never written into the page');
  }
  assert.equal((await call(web, 'GET', '/invite/')).status, 302, 'a token page without a token is not open');
  assert.equal((await call(web, 'GET', '/', { host: 'evil.example' })).status, 403, 'other host names are refused');
});

test('signed-out account pages can load every sign-in script and its imports', async () => {
  for (const page of ['/login', '/signup', '/invite/fixture-token', '/reset/fixture-token', '/login/link/fixture-token']) {
    const response = await call(web, 'GET', page);
    assert.equal(response.status, 200, page);
    assert.match(response.text, /<form id="login-form" method="post">/);
    const visited = new Set();
    const visit = async (path) => {
      if (visited.has(path)) return;
      visited.add(path);
      const script = await call(web, 'GET', path);
      assert.equal(script.status, 200, `${page} needs ${path} while signed out`);
      assert.match(script.headers['content-type'], /javascript/, path);
      const dependencies = script.text.matchAll(/^\s*(?:import|export)\s+(?:[^'";]*?\bfrom\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/gm);
      for (const [, imported, dynamic] of dependencies) {
        await visit(new URL(imported ?? dynamic, ORIGIN + path).pathname);
      }
    };
    for (const [, src] of response.text.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)) {
      await visit(new URL(src, ORIGIN + page).pathname);
    }
    assert.ok(visited.has('/js/login.js'), page);
  }
});

test('signing in: wrong passwords are refused and held back; the right one gives a safe cookie', async () => {
  const wrong = await call(web, 'POST', '/api/login', { body: { password: 'not it' }, headers: { 'X-Forwarded-For': '203.0.113.1' } });
  assert.equal(wrong.status, 401);
  const foreign = await call(web, 'POST', '/api/login', { body: { password: 'x' }, headers: { Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403, 'other websites cannot post to the app');

  for (let i = 0; i < 8; i++) await call(web, 'POST', '/api/login', { body: { password: `guess ${i}` }, headers: { 'X-Forwarded-For': '203.0.113.2' } });
  const held = await call(web, 'POST', '/api/login', { body: { password: 'one more guess' }, headers: { 'X-Forwarded-For': '203.0.113.2' } });
  assert.equal(held.status, 429);
  assert.match(held.json.error, /Too many wrong passwords/);

  const password = fs.readFileSync(path.join(web.dir, 'data', 'initial-password.txt'), 'utf8').trim();
  assert.match(password, /^[a-z]+-[a-z]+-[a-z]+-\d{4}$/);
  const ok = await call(web, 'POST', '/api/login', { body: { password }, headers: { 'X-Forwarded-For': '203.0.113.3' } });
  assert.equal(ok.status, 200);
  const setCookie = String(ok.headers['set-cookie']);
  for (const part of ['ar_session=', 'HttpOnly', 'SameSite=Lax', 'Secure', 'Path=/']) assert.ok(setCookie.includes(part), `cookie has ${part}`);
  assert.ok(!web.output().includes(password), 'the password never appears in the log');
});

async function signIn(ip = '203.0.113.4', userAgent = '') {
  const password = fs.existsSync(path.join(web.dir, 'data', 'initial-password.txt'))
    ? fs.readFileSync(path.join(web.dir, 'data', 'initial-password.txt'), 'utf8').trim()
    : 'family password 2026';
  return cookieOf(await call(web, 'POST', '/api/login', {
    body: { password },
    headers: { 'X-Forwarded-For': ip, ...(userAgent ? { 'User-Agent': userAgent } : {}) },
  }));
}

test('the About and Privacy pages are open to everyone, signed in or not, and the sign-in page links to them', async () => {
  // Google's sign-in screen links to the app's home page and privacy policy: Google's checks need them public.
  const cookie = await signIn('203.0.113.30');
  assert.match(cookie, /^ar_session=/, 'the signed-in half really is signed in');
  for (const [page, title, says] of [['/about', 'About', /Hand off the work/], ['/privacy', 'Privacy', /Google API Services User Data Policy/]]) {
    for (const who of [{}, { cookie }]) {
      const response = await call(web, 'GET', page, who);
      assert.equal(response.status, 200, `${page} ${who.cookie ? 'signed in' : 'signed out'}`);
      assert.match(response.text, new RegExp(`<title>${title} · Subcrew</title>`));
      assert.match(response.text, says);
      assert.match(response.text, /href="\/privacy"/, `${page} links to the privacy page`);
    }
    assert.equal((await call(web, 'GET', `${page}/`)).status, 200, `${page}/ too`);
    assert.equal((await call(web, 'HEAD', page)).status, 200, `HEAD ${page}`);
  }
  const login = await call(web, 'GET', '/login');
  assert.match(login.text, /<a href="\/about">About Subcrew<\/a><a href="\/privacy">Privacy<\/a>/);
  // Only these two pages are opened: what is under them, and the app itself, stay behind the sign-in.
  assert.equal((await call(web, 'GET', '/privacy/more')).status, 302);
  assert.equal((await call(web, 'GET', '/about.html')).status, 302);
  assert.equal((await call(web, 'GET', '/')).status, 302);
});

test('only a signed-in web browser can save a valid web address', async () => {
  const endpoint = '/api/settings/web-address';
  const address = 'https://app.example.test:8443';
  const body = { web_address: address };
  const cookie = await signIn();
  const save = (web_address) => call(web, 'PUT', endpoint, { cookie, body: { web_address } });
  assert.equal((await call(web, 'PUT', endpoint, { body })).status, 401);
  assert.equal((await call(web, 'PUT', endpoint, { cookie, body, headers: { Authorization: 'Bearer fixture' } })).status, 401);
  assert.equal((await call(web, 'PUT', endpoint, { cookie, body, headers: { Origin: 'https://evil.example' } })).status, 403);
  const local = { host: 'localhost', headers: { Origin: `http://localhost:${desktop.port}` }, body };
  assert.equal((await call(desktop, 'PUT', endpoint, local)).status, 404);
  for (const [server, options] of [[desktop, local], [web, { cookie, body }]]) {
    assert.equal((await call(server, 'PUT', '/api/settings', options)).json.web_address, '', 'the general settings API cannot save it');
  }

  for (const value of [undefined, null, 123, ['https://app.example.test'], 'app.example.test', 'https://', 'https://.',
    'https://app.example.test/path', 'https://app.example.test/?', 'https://app.example.test#', 'https://app.example.test:65536',
    'https://user@app.example.test', 'https://app.example.test\\path', 'https://app.example.test;command',
    'http://public.example.test', 'http://2.28.215.62:8443', 'http://172.32.0.1', 'http://[2001:db8::1]', 'http://127.1']) {
    assert.equal((await save(value)).status, 400, JSON.stringify(value));
  }
  for (const [input, expected] of [['  HTTPS://APP.EXAMPLE.TEST:8443/  ', address],
    ['http://localhost:8080', 'http://localhost:8080'], ['http://127.0.0.1', 'http://127.0.0.1'], ['http://[::1]:8080', 'http://[::1]:8080'],
    ['http://10.2.3.4', 'http://10.2.3.4'], ['http://172.16.0.5', 'http://172.16.0.5'], ['http://192.168.0.10', 'http://192.168.0.10'],
    ['http://[fd00::1]', 'http://[fd00::1]'], ['', '']]) {
    const saved = await save(input);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.web_address, expected);
    assert.equal((await call(web, 'GET', '/api/state', { cookie })).json.settings.web_address, expected);
  }
});

test('Settings can refresh just one subscription agent and get its server sign-in command', async () => {
  const cookie = await signIn();
  for (const [agent, command] of [['codex', /codex .*login --device-auth/], ['kimi', /kimi login/], ['antigravity', /agy acp --login --gemini-dir/]]) {
    const res = await call(web, 'GET', `/api/agents?agent=${agent}&refresh=1`, { cookie });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.json), [agent]);
    assert.match(res.json[agent].login_command, command);
    if (agent === 'kimi') assert.equal(res.json.kimi.version, '2.8.1');
  }
  assert.equal((await call(web, 'GET', '/api/agents?agent=claude', { cookie })).status, 404);
  assert.equal((await call(web, 'GET', '/api/agents?agent=kimi')).status, 401);
});

test('subscription account routes require sign-in and manage only the selected agent', async () => {
  const codex = '/api/agents/codex/accounts';
  const kimi = '/api/agents/kimi/accounts';
  for (const [method, url, body] of [
    ['GET', codex],
    ['POST', codex, { label: 'Work' }],
    ['PUT', `${codex}/order`, { ids: [1] }],
    ['DELETE', `${codex}/1`],
    ['POST', `${codex}/1/check`, {}],
  ]) {
    const r = await call(web, method, url, { body });
    assert.equal(r.status, 401, `${method} ${url}`);
  }

  const cookie = await signIn();
  const request = (method, url, body) => call(web, method, url, { cookie, body });
  assert.equal((await request('GET', '/api/settings')).json.switch_accounts_on_limit, false);
  assert.equal((await request('PUT', '/api/settings', { switch_accounts_on_limit: true })).status, 200);
  assert.equal((await request('GET', '/api/settings')).json.switch_accounts_on_limit, true);
  assert.equal((await request('PUT', '/api/settings', { switch_accounts_on_limit: false })).status, 200);
  assert.equal((await request('GET', '/api/agents/claude/accounts')).status, 404);
  for (const endpoint of [codex, kimi]) {
    const original = await request('GET', endpoint);
    assert.equal(original.status, 200, original.text);
    assert.deepEqual(original.json.map((row) => row.label), ['Main']);
    const [main] = original.json;
    assert.equal(main.state, 'ready');
    assert.equal((await request('DELETE', `${endpoint}/${main.id}`)).status, 400);
    const created = await request('POST', endpoint, { label: 'Work' });
    assert.equal(created.status, 200, created.text);
    const id = created.json.id;
    assert.equal((await request('POST', endpoint, { label: 'work' })).status, 409);
    assert.equal((await request('PUT', `${endpoint}/order`, { ids: [id, id] })).status, 400);
    assert.equal((await request('PUT', `${endpoint}/order`, { ids: [id, main.id] })).status, 200);
    assert.deepEqual((await request('GET', endpoint)).json.map((row) => row.label), ['Work', 'Main']);
    const checked = await request('POST', `${endpoint}/${id}/check`, {});
    assert.equal(checked.status, 200, checked.text);
    assert.equal(checked.json.state, 'ready');
    const agent = endpoint === codex ? 'codex' : 'kimi';
    const variable = agent === 'codex' ? 'CODEX_HOME' : 'KIMI_CODE_HOME';
    const home = path.join(web.dir, 'data', 'accounts', agent, String(id));
    assert.ok(checked.json.login_command.startsWith(`docker exec -it -e ${variable}='${home}' agent-runner `));
    assert.ok(checked.json.login_command.endsWith(agent === 'codex' ? 'login --device-auth' : 'kimi login'));
    assert.ok(fs.existsSync(home));
    assert.equal((await request('DELETE', `${endpoint === codex ? kimi : codex}/${id}`)).status, 404);
    assert.equal((await request('DELETE', `${endpoint}/${id}`)).status, 200);
    assert.deepEqual((await request('GET', endpoint)).json.map((row) => row.label), ['Main']);
    assert.ok(fs.existsSync(home), 'removal leaves the login folder on disk');
  }
});

test('signed in: the app works; folders are chosen by the app; the website preview runs in a sandbox', async () => {
  const cookie = await signIn();
  const state = await call(web, 'GET', '/api/state', { cookie });
  assert.equal(state.status, 200);
  assert.equal(state.json.server_mode, true);
  assert.equal(state.json.public_url, ORIGIN);
  assert.equal((await call(web, 'GET', '/', { cookie })).status, 200);

  const created = await call(web, 'POST', '/api/projects', {
    cookie,
    body: { name: 'Family site', agent: 'kimi', folder: 'C:\\Windows', brief: 'A small family website with photos.', schedule: { type: 'interval', minutes: 60 } },
  });
  assert.equal(created.status, 200, created.text);
  const project = created.json;
  const projectsDir = path.join(web.dir, 'projects');
  assert.ok(project.folder.startsWith(projectsDir), `the folder asked for is ignored: ${project.folder}`);

  fs.writeFileSync(path.join(project.folder, 'index.html'), '<h1>Hello family</h1>');
  fs.writeFileSync(path.join(project.folder, '.env'), 'SECRET=1');
  const page = await call(web, 'GET', `/preview/${project.id}/`, { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /Hello family/);
  assert.match(page.headers['content-security-policy'], /^sandbox /);
  assert.equal((await call(web, 'GET', `/preview/${project.id}/.env`, { cookie })).status, 403, 'hidden files are not served');
  const outside = await call(web, 'GET', `/preview/${project.id}/..%2f..%2fdata%2finitial-password.txt`, { cookie });
  assert.ok([403, 404].includes(outside.status), 'nothing outside the project folder');
  assert.ok(!outside.text.includes('-'), 'and certainly not the password');

  const zip = await call(web, 'GET', `/api/projects/${project.id}/download`, { cookie });
  assert.equal(zip.status, 200);
  assert.equal(zip.headers['content-type'], 'application/zip');
  assert.equal(zip.buffer.subarray(0, 2).toString(), 'PK');
});

test('web projects and runs keep the signed-in person, including in Usage and chat', async () => {
  const cookie = await signIn('203.0.113.10', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36');
  const created = await call(web, 'POST', '/api/projects', {
    cookie,
    body: { name: 'Browser attribution', agent: 'kimi', brief: 'A project used to check who started browser work.' },
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.created_by_kind, 'web');
  assert.equal(created.json.created_by, 'Owner');
  assert.match(created.json.created_by_id, /^user:\d+$/);
  assert.equal(created.json.created_by_label, 'Owner');

  const started = await call(web, 'POST', `/api/projects/${created.json.id}/chat`, { cookie, body: { message: '[fake:echo] browser attribution' } });
  assert.equal(started.status, 200, started.text);
  const run = (await call(web, 'GET', `/api/runs/${started.json.runId}`, { cookie })).json;
  assert.equal(run.started_by_kind, 'web');
  assert.equal(run.started_by, 'Owner');
  assert.equal(run.started_by_id, created.json.created_by_id);
  assert.equal(run.started_by_label, created.json.created_by_label);

  const conversation = (await call(web, 'GET', `/api/projects/${created.json.id}/conversations/${started.json.conversationId}`, { cookie })).json;
  assert.equal(conversation.runs.find((r) => r.id === run.id).started_by_label, run.started_by_label);
  const usage = (await call(web, 'GET', '/api/usage?period=today', { cookie })).json;
  assert.equal(usage.latest.find((r) => r.id === run.id).started_by_label, run.started_by_label);
});

test('the Files view lists folders and previews bounded project text', async () => {
  const cookie = await signIn();
  const { json: project } = await call(web, 'POST', '/api/projects', { cookie, body: { name: 'Files test', agent: 'kimi' } });
  const endpoint = `/api/projects/${project.id}/files`;
  const read = (relative) => call(web, 'GET', `${endpoint}?path=${encodeURIComponent(relative)}`, { cookie });
  const folder = project.folder;
  fs.mkdirSync(path.join(folder, 'src'));
  fs.mkdirSync(path.join(folder, 'node_modules'));
  fs.writeFileSync(path.join(folder, '.env'), 'fixture');
  fs.writeFileSync(path.join(folder, 'src', 'my file.txt'), '<p>Project text</p>');
  fs.writeFileSync(path.join(folder, 'large.txt'), 'a'.repeat(256 * 1024 + 128));
  fs.writeFileSync(path.join(folder, 'image.bin'), Buffer.from([0, 0xff]));
  if (process.platform !== 'win32') fs.symlinkSync(path.dirname(folder), path.join(folder, 'link'));

  const root = await read('');
  assert.equal(root.headers['cache-control'], 'no-store');
  assert.deepEqual(root.json.entries, [
    { name: 'src', directory: true },
    { name: 'image.bin', directory: false },
    { name: 'large.txt', directory: false },
  ]);
  assert.deepEqual((await read('src')).json.entries, [{ name: 'my file.txt', directory: false }]);
  assert.deepEqual((await read('src/my file.txt')).json, { text: '<p>Project text</p>', truncated: false });
  assert.deepEqual((await read('image.bin')).json, { binary: true });
  const large = (await read('large.txt')).json;
  assert.equal(large.truncated, true);
  assert.equal(large.text.length, 256 * 1024);
  for (const relative of ['.env', 'node_modules', '../', 'src/../large.txt', '/large.txt', 'link']) {
    assert.equal((await read(relative)).status, 404, relative);
  }
});

test('the web version: a long project name still gets a folder; a name that is too long gets a plain answer', async () => {
  const cookie = await signIn();
  const long = await call(web, 'POST', '/api/projects', { cookie, body: { name: 'ğ'.repeat(200), agent: 'kimi', brief: 'A project with a very long name.' } });
  assert.equal(long.status, 200, long.text);
  assert.equal(path.basename(long.json.folder), 'ğ'.repeat(60));
  assert.ok(fs.existsSync(long.json.folder));
  const tooLong = await call(web, 'POST', '/api/projects', { cookie, body: { name: 'x'.repeat(201), agent: 'kimi' } });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.json.error, /at most 200 letters/);
  const renamed = await call(web, 'PUT', `/api/projects/${long.json.id}`, { cookie, body: { name: 'y'.repeat(201) } });
  assert.equal(renamed.status, 400);
  assert.equal((await call(web, 'DELETE', `/api/projects/${long.json.id}`, { cookie, headers: { Origin: ORIGIN } })).status, 200);
});

test('features for one computer are switched off in the web version', async () => {
  const cookie = await signIn('203.0.113.5');
  for (const [url, body] of [['/api/open', { what: 'data' }], ['/api/pick-folder', {}], ['/api/shutdown', {}], ['/api/validate-folder', { folder: 'C:\\' }], ['/api/share-copy', {}]]) {
    const r = await call(web, 'POST', url, { cookie, body });
    assert.equal(r.status, 400, url);
  }
  const kimi = await call(web, 'POST', '/api/agents/kimi/setup', { cookie, body: { action: 'login' } });
  assert.equal(kimi.status, 400);
  assert.match(kimi.json.error, /Settings → Kimi.*Sign in/);
  const codex = await call(web, 'POST', '/api/agents/codex/setup', { cookie, body: { action: 'login' } });
  assert.equal(codex.status, 400);
  assert.match(codex.json.error, /Settings → ChatGPT.*Sign in/);
});

test('changing the password signs everybody else out; signing out ends the session', async () => {
  const mine = await signIn('203.0.113.6');
  const theirs = await signIn('203.0.113.7');
  const current = fs.readFileSync(path.join(web.dir, 'data', 'initial-password.txt'), 'utf8').trim();
  assert.equal((await call(web, 'POST', '/api/password', { cookie: mine, body: { current: 'wrong', password: 'family password 2026' } })).status, 400);
  assert.equal((await call(web, 'POST', '/api/password', { cookie: mine, body: { current, password: 'family password 2026' } })).status, 200);
  assert.equal((await call(web, 'GET', '/api/projects', { cookie: theirs })).status, 401);
  assert.equal((await call(web, 'GET', '/api/projects', { cookie: mine })).status, 200);

  assert.equal((await call(web, 'POST', '/api/logout', { cookie: mine, body: {} })).status, 200);
  assert.equal((await call(web, 'GET', '/api/projects', { cookie: mine })).status, 401);
  const again = await call(web, 'POST', '/api/login', { body: { password: 'family password 2026' }, headers: { 'X-Forwarded-For': '203.0.113.8' } });
  assert.equal(again.status, 200);
});

test("a web version's older database: its project folders were made by the app, so Claude Code may delete them", async () => {
  // The database of a version from before the app noted which folders it made itself.
  const dir = path.join(tmp, 'older');
  const made = path.join(dir, 'projects', 'Old site');
  const outside = path.join(dir, 'elsewhere', 'Old notes');
  for (const folder of [made, outside]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'index.html'), '<h1>Old</h1>');
  }
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const old = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  old.exec(`CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, folder TEXT NOT NULL,
    task_prompt TEXT NOT NULL DEFAULT '', model TEXT, schedule TEXT NOT NULL DEFAULT '{"type":"daily","time":"09:00"}',
    timezone TEXT NOT NULL DEFAULT 'Europe/Istanbul', enabled INTEGER NOT NULL DEFAULT 0, restore_mode TEXT NOT NULL DEFAULT 'zip',
    session_id TEXT, runs_on_session INTEGER NOT NULL DEFAULT 0, fresh_every INTEGER NOT NULL DEFAULT 10,
    fresh_pending INTEGER NOT NULL DEFAULT 0, turn_limit INTEGER, budget_usd REAL, max_minutes INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, paused_reason TEXT, created_at TEXT NOT NULL)`);
  const add = old.prepare("INSERT INTO projects(name, folder, created_at) VALUES (?, ?, '2026-11-01T00:00:00.000Z')");
  add.run('Old site', made);
  add.run('Old notes', outside);
  old.close();

  const older = await startServer('older', { RUNNER_SERVER: '1' });
  const password = fs.readFileSync(path.join(older.dir, 'data', 'initial-password.txt'), 'utf8').trim();
  const cookie = cookieOf(await call(older, 'POST', '/api/login', { body: { password }, headers: { 'X-Forwarded-For': '203.0.113.9' } }));
  const migrated = await call(older, 'GET', '/api/projects', { cookie });
  assert.equal(migrated.status, 200);
  assert.ok(migrated.json.every((project) => project.provider_sort === 'automatic'), 'older databases gain the Automatic provider preference');
  const token = (await call(older, 'POST', '/api/access-tokens', { cookie, body: { name: 'Claude Code' } })).json.token;
  const tool = async (name, args) => {
    const r = await call(older, 'POST', '/api/mcp', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    const line = r.text.split('\n').find((l) => l.startsWith('data: '));
    return JSON.parse(JSON.parse(line.slice(6)).result.content[0].text);
  };

  const site = await tool('delete_project', { project: 'Old site', confirm_name: 'Old site', delete_files: true });
  assert.equal(site.files, 'deleted', JSON.stringify(site));
  assert.ok(!fs.existsSync(made));
  const notes = await tool('delete_project', { project: 'Old notes', confirm_name: 'Old notes', delete_files: true });
  assert.equal(notes.files, `kept at ${outside}`, 'a folder outside the projects folder is never deleted');
  assert.ok(fs.existsSync(path.join(outside, 'index.html')));
});

test('the guest demo login: guests look at everything but change, download and see no secrets', async () => {
  const owner = await signIn('203.0.113.20');
  const { json: project } = await call(web, 'POST', '/api/projects', { cookie: owner, body: { name: 'Guest demo', agent: 'kimi' } });
  fs.writeFileSync(path.join(project.folder, 'notes.md'), 'Key: sk-ant-api03-abcdefghijklmnop and token ghp_abcdefghijklmnopqrstuvwxyz0123');
  fs.writeFileSync(path.join(project.folder, 'credentials.json'), '{"secret":1}');

  assert.deepEqual((await call(web, 'GET', '/api/guest-login', { cookie: owner })).json, { on: false, signed_in: 0 });
  const made = await call(web, 'POST', '/api/guest-login', { cookie: owner, body: {} });
  assert.equal(made.status, 200);
  const guestPassword = made.json.password;
  assert.match(guestPassword, /^[a-z]+-[a-z]+-[a-z]+-\d{4}$/);
  const login = await call(web, 'POST', '/api/login', { body: { password: guestPassword }, headers: { 'X-Forwarded-For': '203.0.113.21' } });
  assert.equal(login.status, 200);
  const guest = cookieOf(login);

  const state = await call(web, 'GET', '/api/state', { cookie: guest });
  assert.equal(state.json.guest, true);
  assert.equal((await call(web, 'GET', '/api/state', { cookie: owner })).json.guest, false);
  assert.equal((await call(web, 'GET', '/', { cookie: guest })).status, 200);
  assert.equal((await call(web, 'GET', '/api/projects', { cookie: guest })).status, 200);
  assert.equal((await call(web, 'GET', '/api/usage?period=today', { cookie: guest })).status, 200);
  assert.deepEqual((await call(web, 'GET', '/api/guest-login', { cookie: owner })).json, { on: true, signed_in: 1 });

  const files = `/api/projects/${project.id}/files`;
  const notes = await call(web, 'GET', `${files}?path=notes.md`, { cookie: guest });
  assert.equal(notes.status, 200);
  assert.ok(!notes.text.includes('abcdefghijklmnop'), `keys are hidden from guests: ${notes.text}`);
  assert.equal((await call(web, 'GET', `${files}?path=credentials.json`, { cookie: guest })).status, 403);
  assert.equal((await call(web, 'GET', `${files}?path=credentials.json`, { cookie: owner })).status, 200, 'the owner still sees it');

  for (const [method, url] of [
    ['POST', '/api/projects'],
    ['PATCH', `/api/projects/${project.id}`],
    ['DELETE', `/api/projects/${project.id}`],
    ['POST', '/api/settings'],
    ['POST', '/api/password'],
    ['POST', '/api/guest-login'],
    ['DELETE', '/api/guest-login'],
    ['GET', '/api/guest-login'],
    ['GET', `/api/projects/${project.id}/download`],
    ['GET', '/api/backup'],
    ['GET', '/api/access-tokens'], ['POST', '/api/access-tokens'],
    ['GET', '/api/diagnostics'],
    // feat/agent-credits: what each agent has left (money for the paid ones) is the owner's.
    ['GET', '/api/credits'],
  ]) {
    const res = await call(web, method, url, { cookie: guest, body: method === 'GET' ? undefined : {} });
    assert.equal(res.status, 403, `${method} ${url}: ${res.status} ${res.text.slice(0, 120)}`);
    assert.match(res.json.error, /view-only demo login/);
  }
  // An Authorization header next to the guest's cookie must not get past the limits (it used to skip them).
  for (const authorization of ['Bearer nonsense', 'Basic eDp5']) {
    for (const [method, url, body] of [
      ['PUT', `/api/projects/${project.id}`, { name: 'Changed by a guest' }],
      ['PUT', '/api/settings', { default_max_minutes: 7 }],
      ['DELETE', `/api/projects/${project.id}`, {}],
      ['GET', '/api/backup', undefined],
    ]) {
      const res = await call(web, method, url, { cookie: guest, body, headers: { Authorization: authorization } });
      assert.equal(res.status, 403, `${method} ${url} with ${authorization.split(' ')[0]}: ${res.status} ${res.text.slice(0, 120)}`);
    }
  }
  assert.equal((await call(web, 'GET', '/api/projects', { cookie: owner })).json.filter((p) => p.name === 'Guest demo').length, 1, 'nothing was changed');
  const voice = (name, args = {}) => call(web, 'POST', '/api/voice/tool', { cookie: guest, body: { name, arguments: args, session_id: 'guest-voice' } });
  assert.equal((await voice('get_settings')).status, 200, 'the voice assistant answers guests');
  // feat/agent-credits: the owner sees what each agent has left; the voice assistant leaves it out for a guest.
  const credits = await call(web, 'GET', '/api/credits', { cookie: owner });
  assert.equal(credits.status, 200);
  assert.equal(credits.json.credits.claude.kind, 'paid');
  assert.equal(credits.json.credits.kimi.kind, 'subscription');
  const guestStatus = await voice('get_status');
  assert.equal(guestStatus.status, 200);
  assert.ok(Object.values(guestStatus.json.result.agents).every((agent) => !('credits' in agent)), 'no credits for a guest');
  assert.ok(Object.values(guestStatus.json.result.task_levels).every((level) => !('suggested_order' in level)));
  assert.doesNotMatch(JSON.stringify(guestStatus.json.result), /left_usd|left_percent|spent_this_month_usd|monthly_cap_usd/);
  // /api/v1 opens with the guest's cookie too: everything but the credits, suggestions and money figures.
  for (const url of ['/api/v1/status', '/api/v1/status?detail=true', '/api/v1/overview', '/api/v1/usage']) {
    const res = await call(web, 'GET', url, { cookie: guest });
    assert.equal(res.status, 200, url);
    assert.doesNotMatch(res.text, /"(picture_jobs|credits|suggested_order|not_suggested|left_usd|cap_usd|monthly_cap_usd|spent_usd|spent_this_month_usd|cost_usd)"/, url);
  }
  const ownerStatus = await call(web, 'GET', '/api/v1/status?detail=true', { cookie: owner });
  assert.ok(ownerStatus.json.claude.credits && 'monthly_cap_usd' in ownerStatus.json.claude, 'the owner still gets them');
  for (const name of ['apply_change', 'undo_last_change']) {
    const refused = await voice(name, { change_id: 'change_x' });
    assert.equal(refused.status, 403, name);
    assert.match(refused.json.error, /view-only demo login/);
  }

  assert.equal((await call(web, 'POST', '/api/logout', { cookie: guest, body: {} })).status, 200, 'guests can sign out');
  const again = cookieOf(await call(web, 'POST', '/api/login', { body: { password: guestPassword }, headers: { 'X-Forwarded-For': '203.0.113.22' } }));
  assert.equal((await call(web, 'DELETE', '/api/guest-login', { cookie: owner, body: {} })).status, 200);
  assert.equal((await call(web, 'GET', '/api/projects', { cookie: again })).status, 401, 'turning it off signs guests out');
  assert.equal((await call(web, 'POST', '/api/login', { body: { password: guestPassword }, headers: { 'X-Forwarded-For': '203.0.113.23' } })).status, 401);
  assert.ok(!web.output().includes(guestPassword), 'the guest password never appears in the log');
});

test('without RUNNER_SERVER nothing changes: no sign-in, and only this computer may use the app', async () => {
  const ping = await call(desktop, 'GET', '/api/ping', { host: '127.0.0.1' });
  assert.ok(ping.json.root, 'the normal health check, as before');
  assert.equal((await call(desktop, 'GET', '/api/projects', { host: '127.0.0.1' })).status, 200);
  assert.equal((await call(desktop, 'GET', '/', { host: PUBLIC })).status, 403, 'a public address is refused without server mode');
  assert.equal((await call(desktop, 'GET', '/signup', { host: '127.0.0.1' })).status, 404, 'the new pages are web-only');
  assert.equal((await call(desktop, 'GET', '/invite/fixture-token', { host: '127.0.0.1' })).status, 404, 'the token pages are web-only');
  assert.ok(!fs.existsSync(path.join(desktop.dir, 'data', 'initial-password.txt')));
});
