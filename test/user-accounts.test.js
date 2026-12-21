import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { removeFolder } from './fixtures/remove-folder.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'agents.example.test';
const ORIGIN = `https://${PUBLIC}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-accounts-'));
const children = [];
const execFileAsync = promisify(execFile);
process.env.RUNNER_DATA_DIR = path.join(tmp, 'route-app', 'data');
process.env.RUNNER_PROJECTS_DIR = path.join(tmp, 'route-app', 'projects');
process.env.RUNNER_SERVER = '1';
process.env.RUNNER_PUBLIC_URL = ORIGIN;

const { app } = await import('../src/server.js');
const { db: routeDb, now } = await import('../src/db.js');
const auth = await import('../src/auth.js');
const { makerMayUse, tokenHash } = await import('../src/oauthStore.js');
const {
  MEMBER_WRITE_ROUTES, OWNER_ONLY_WRITE_ROUTES, PUBLIC_WRITE_ROUTES, routeIn,
} = await import('../src/memberLimits.js');

function environment(dir, extraEnv = {}) {
  return {
    ...process.env,
    RUNNER_DATA_DIR: path.join(dir, 'data'),
    RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
    RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]),
    FAKE_KIMI_STATE: dir,
    FAKE_KIMI_VERSION_PATH: '1',
    RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
    FAKE_CODEX_STATE: dir,
    RUNNER_PUBLIC_URL: ORIGIN,
    RUNNER_SERVER: '1',
    RUNNER_HOST: '127.0.0.1',
    RUNNER_LAUNCHER: '',
    ...extraEnv,
  };
}

async function startServer(name, extraEnv = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    // Keep the entire 20-port desktop search below Windows' default dynamic range, where ports can be reserved.
    const port = crypto.randomInt(20000, 39981);
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], {
      env: environment(dir, extraEnv), stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let output = '';
    const up = await new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const onData = (data) => {
        output += data;
        const match = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) finish(Number(match[1]));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', (data) => { output += data; });
      child.once('close', () => finish(null));
      const timer = setTimeout(() => finish(null), 30_000);
      timer.unref();
    });
    if (up) return { name, dir, child, port: up, output: () => output };
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    // Retry from a new starting port after either a single clash or an exhausted desktop search.
    if (attempt === 3 || !/already (running|in use)|No free port found between/.test(output)) {
      throw new Error(`The server did not start:\n${output}`);
    }
  }
  throw new Error('No free port was found.');
}

let addressNumber = 10;
const nextAddress = () => `198.51.100.${addressNumber++}`;
function call(server, method, urlPath, { body, cookie, headers = {}, host = PUBLIC } = {}) {
  // A URLSearchParams body is sent as a form, as the OAuth consent page and token endpoint take it.
  const form = body instanceof URLSearchParams;
  const data = body === undefined ? null : Buffer.from(form ? body.toString() : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.port, method, path: urlPath,
      headers: {
        Host: host,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': nextAddress(),
        ...(data ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': data.length, Origin: ORIGIN } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buffer.toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, buffer, text: buffer.toString('utf8') });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const cookieOf = (res) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];
async function signIn(server, password, { email, ip } = {}) {
  const response = await call(server, 'POST', '/api/login', {
    body: { ...(email !== undefined ? { email } : {}), password },
    headers: ip ? { 'X-Forwarded-For': ip } : {},
  });
  assert.equal(response.status, 200);
  return { cookie: cookieOf(response), response };
}
function withDb(server, fn) {
  const db = new DatabaseSync(path.join(server.dir, 'data', 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try { return fn(db); } finally { db.close(); }
}

let web;
let ownerPassword;
before(async () => {
  web = await startServer('web');
  ownerPassword = fs.readFileSync(path.join(web.dir, 'data', 'initial-password.txt'), 'utf8').trim();
});

after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
  }
  routeDb.close();
  removeFolder(tmp);
});

test('every non-GET Express route, including mounted routers, has an explicit permission', () => {
  const routes = [];
  const join = (prefix, routePath) => `/${[prefix, routePath].join('/').split('/').filter(Boolean).join('/')}`;
  const walk = (stack, prefix = '') => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) routes.push({ method: method.toUpperCase(), path: join(prefix, layer.route.path) });
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack, join(prefix, layer.rawPath ?? ''));
      }
    }
  };
  walk(app.router.stack);
  assert.ok(routes.some((route) => route.method === 'POST' && route.path === '/api/invites/:token/accept'));
  assert.ok(routes.some((route) => route.method === 'POST' && route.path === '/oauth/token'), 'mounted OAuth routers are walked');
  const unclassified = routes.filter(({ method, path }) => method !== 'GET' &&
    !routeIn(MEMBER_WRITE_ROUTES, method, path) && !routeIn(OWNER_ONLY_WRITE_ROUTES, method, path) &&
    !routeIn(PUBLIC_WRITE_ROUTES, method, path));
  assert.deepEqual(unclassified, []);
});

test('the invite and reset links’ routes are open only for their own methods', () => {
  const token = 'x'.repeat(43);
  for (const [method, url, open] of [
    ['GET', `/api/invites/${token}`, true], ['HEAD', `/api/invites/${token}`, true], ['POST', `/api/invites/${token}/accept`, true],
    ['DELETE', '/api/invites/5', false], ['POST', `/api/invites/${token}`, false], ['GET', `/api/invites/${token}/accept`, false],
    ['GET', `/api/reset/${token}`, true], ['HEAD', `/api/reset/${token}`, true], ['POST', `/api/reset/${token}`, true],
    ['PUT', `/api/reset/${token}`, false], ['DELETE', `/api/reset/${token}`, false], ['GET', '/api/people', false],
    ['POST', '/api/login', true], ['GET', '/api/login/options', true],
    ['GET', `/invite/${token}`, true], ['POST', `/invite/${token}`, false], ['GET', `/reset/${token}/`, true],
    ['GET', '/signup', true], ['GET', '/js/signinPages.js', true], ['GET', '/js/agentIcons.js', true],
    ['GET', '/about', true], ['HEAD', '/about', true], ['GET', '/Privacy/', true], ['GET', '/privacy.html', false],
    ['GET', '/privacy/x', false], ['POST', '/privacy', false], ['DELETE', '/about', false],
  ]) assert.equal(auth.isOpenPath(method, url), open, `${method} ${url}`);
});

test('at the start, the main owner takes back a password and owner sessions an older version made', async () => {
  const { setSetting } = await import('../src/settings.js');
  auth.ensureOwner();
  const owner = auth.mainOwner();
  assert.ok(owner);
  // An older version, put back for a while, changes only the shared-password setting and makes sessions without a person.
  const olderPassword = 'password set by the older version';
  setSetting('access_password_hash', auth.hashPassword(olderPassword));
  const at = now();
  const until = new Date(Date.now() + 86_400_000).toISOString();
  const insert = routeDb.prepare(`INSERT INTO sessions(token_hash, created_at, last_seen, expires_at, ip, user_agent, role, user_id)
    VALUES (?, ?, ?, ?, '', '', ?, NULL)`);
  insert.run(tokenHash('older owner session'), at, at, until, 'owner');
  insert.run(tokenHash('older guest session'), at, at, until, 'guest');
  assert.equal(auth.ensureOwner(), null);
  assert.ok(auth.verifyPassword(olderPassword, auth.mainOwner().password_hash));
  const personOf = (token) => routeDb.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get(tokenHash(token)).user_id;
  assert.equal(personOf('older owner session'), owner.id);
  assert.equal(personOf('older guest session'), null);
});

test('move-over keeps the shared password, owner sessions and guest password', async () => {
  const dir = path.join(tmp, 'migration');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const sharedPassword = 'old shared password 2026';
  const guestPassword = 'old guest password 2026';
  const oldToken = 'existing-browser-session-token';
  const old = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen TEXT NOT NULL,
      expires_at TEXT NOT NULL, ip TEXT, user_agent TEXT, role TEXT NOT NULL DEFAULT 'owner');`);
  const put = old.prepare('INSERT INTO settings(key, value) VALUES (?, ?)');
  put.run('access_password_hash', auth.hashPassword(sharedPassword));
  put.run('guest_password_hash', auth.hashPassword(guestPassword));
  old.prepare(`INSERT INTO sessions(token_hash, created_at, last_seen, expires_at, ip, user_agent, role)
    VALUES (?, ?, ?, ?, '', 'old browser', 'owner')`).run(tokenHash(oldToken), now(), now(), new Date(Date.now() + 86_400_000).toISOString());
  old.close();

  const server = await startServer('migration');
  const login = await signIn(server, sharedPassword);
  assert.equal(login.response.json.needs_email, true);
  const owner = (await call(server, 'GET', '/api/me', { cookie: login.cookie })).json;
  assert.equal(owner.email, null);
  assert.equal(owner.role, 'owner');
  const existing = await call(server, 'GET', '/api/me', { cookie: `ar_session=${oldToken}` });
  assert.equal(existing.status, 200);
  assert.equal(existing.json.id, owner.id);
  const guest = await signIn(server, guestPassword);
  assert.equal((await call(server, 'GET', '/api/me', { cookie: guest.cookie })).json.role, 'guest');
  const people = withDb(server, (db) => db.prepare('SELECT email, role FROM users').all().map((row) => ({ ...row })));
  assert.deepEqual(people, [{ email: null, role: 'owner' }]);
});

test('a brand-new server makes the main owner and a working password file', async () => {
  const options = await call(web, 'GET', '/api/login/options');
  assert.deepEqual(options.json, {
    main_owner_needs_email: true, demo: false, signup: 'invite', github: false, google: false, mail: false,
  });
  const login = await signIn(web, ownerPassword);
  assert.equal(login.response.json.needs_email, true);
  const owner = withDb(web, (db) => ({ ...db.prepare('SELECT name, email, role FROM users').get() }));
  assert.deepEqual(owner, { name: 'Owner', email: null, role: 'owner' });
});

test('email sign-in handles right, wrong and unknown emails alike, then locks the address out', async () => {
  const owner = await signIn(web, ownerPassword);
  // The main owner's first email needs their password: a signed-in browser alone can't add one.
  for (const password of [undefined, 'wrong password']) {
    const refused = await call(web, 'PATCH', '/api/me', {
      cookie: owner.cookie, body: { name: 'Main Owner', email: 'owner@example.test', ...(password && { current_password: password }) },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, 'The current password is not right.');
  }
  assert.equal(withDb(web, (db) => db.prepare('SELECT email FROM users WHERE id = 1').get().email), null);
  const updated = await call(web, 'PATCH', '/api/me', {
    cookie: owner.cookie, body: { name: '  Main   Owner  ', email: ' Owner@Example.TEST ', current_password: ownerPassword },
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.json, {
    id: 1, name: 'Main Owner', email: 'owner@example.test', role: 'owner', needs_email: false, main_owner: true, has_password: true, email_proven: false,
  });
  assert.equal((await signIn(web, ownerPassword, { email: 'OWNER@example.test' })).response.json.needs_email, false);

  const wrong = await call(web, 'POST', '/api/login', { body: { email: 'owner@example.test', password: 'wrong password' } });
  const unknown = await call(web, 'POST', '/api/login', { body: { email: 'nobody@example.test', password: 'wrong password' } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(unknown.json, wrong.json);
  const ip = '203.0.113.80';
  for (let i = 0; i < 8; i++) {
    const response = await call(web, 'POST', '/api/login', {
      body: { email: 'nobody@example.test', password: 'wrong password' }, headers: { 'X-Forwarded-For': ip },
    });
    assert.equal(response.status, 401);
  }
  const held = await call(web, 'POST', '/api/login', {
    body: { email: 'owner@example.test', password: ownerPassword }, headers: { 'X-Forwarded-For': ip },
  });
  assert.equal(held.status, 429);
  assert.match(held.json.error, /Too many wrong passwords/);
});

test('a password typed again in a signed-in browser counts with the wrong passwords at sign-in', async () => {
  const owner = await signIn(web, ownerPassword);
  const ip = '203.0.113.81';
  const from = (method, url, body) => call(web, method, url, { cookie: owner.cookie, body, headers: { 'X-Forwarded-For': ip } });
  // Nothing typed is no guess.
  for (let i = 0; i < 10; i++) {
    const missing = await from('PATCH', '/api/me', { email: 'someone.else@example.test' });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'The current password is not right.');
  }
  // Wrong ones count wherever they are typed: for a new email, a new password or the shared password.
  const tries = [
    ['PATCH', '/api/me', { email: 'someone.else@example.test', current_password: 'wrong password' }],
    ['POST', '/api/me/password', { current: 'wrong password', password: 'another password 1' }],
    ['POST', '/api/password', { current: 'wrong password', password: 'another password 1' }],
  ];
  for (let i = 0; i < 8; i++) {
    const [method, url, body] = tries[i % tries.length];
    const wrong = await from(method, url, body);
    assert.equal(wrong.status, 400, `${url}: ${wrong.text}`);
    assert.equal(wrong.json.error, 'The current password is not right.');
  }
  // Then even the right password waits there, at sign-in too. (The same password again: had it gone through, nothing
  // would change for the tests after this one.)
  const held = await from('POST', '/api/me/password', { current: ownerPassword, password: ownerPassword });
  assert.equal(held.status, 429);
  assert.equal(held.json.error, 'Too many wrong passwords. Try again in 15 minutes.');
  const signInHeld = await call(web, 'POST', '/api/login', {
    body: { email: 'owner@example.test', password: ownerPassword }, headers: { 'X-Forwarded-For': ip },
  });
  assert.equal(signInHeld.status, 429);
  // Nothing changed, and other addresses are not held.
  assert.equal((await call(web, 'GET', '/api/me', { cookie: owner.cookie })).json.email, 'owner@example.test');
  assert.equal((await signIn(web, ownerPassword, { email: 'owner@example.test' })).response.status, 200);
});

let memberCookie;
let memberPassword = 'member invite password';
let memberId;
let memberEmail = 'member@example.test';
test('invites are owner-only, single-use, expiring and cannot duplicate an account', async () => {
  const owner = await signIn(web, ownerPassword);
  const made = await call(web, 'POST', '/api/invites', {
    cookie: owner.cookie, body: { email: ' Member@Example.test ', role: 'member' },
  });
  assert.equal(made.status, 200);
  assert.equal(made.json.email, 'member@example.test');
  const token = new URL(made.json.link).pathname.split('/').at(-1);
  const shown = await call(web, 'GET', `/api/invites/${token}`);
  assert.deepEqual(shown.json, {
    email: memberEmail, role: 'member', inviter: 'Main Owner', expires_at: made.json.expires_at,
  });
  const accepted = await call(web, 'POST', `/api/invites/${token}/accept`, {
    body: { name: 'Invite   Member', password: memberPassword },
  });
  assert.equal(accepted.status, 200);
  memberCookie = cookieOf(accepted);
  memberId = (await call(web, 'GET', '/api/me', { cookie: memberCookie })).json.id;
  assert.equal((await call(web, 'GET', '/api/me', { cookie: memberCookie })).json.role, 'member');
  assert.equal((await call(web, 'POST', `/api/invites/${token}/accept`, {
    body: { name: 'Again', password: 'another password' },
  })).status, 404);
  assert.equal((await call(web, 'POST', '/api/invites', {
    cookie: memberCookie, body: { email: 'other@example.test', role: 'member' },
  })).status, 403);

  const expired = await call(web, 'POST', '/api/invites', {
    cookie: owner.cookie, body: { email: 'expired@example.test', role: 'member' },
  });
  withDb(web, (db) => db.prepare('UPDATE invites SET expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', expired.json.id));
  const expiredToken = new URL(expired.json.link).pathname.split('/').at(-1);
  assert.equal((await call(web, 'GET', `/api/invites/${expiredToken}`)).status, 404);

  const race = await call(web, 'POST', '/api/invites', {
    cookie: owner.cookie, body: { email: 'race@example.test', role: 'member' },
  });
  withDb(web, (db) => db.prepare(`INSERT INTO users(email, name, role, password_hash, created_at)
    VALUES ('race@example.test', 'Already here', 'member', ?, ?)`).run(auth.hashPassword('already here password'), now()));
  const raceToken = new URL(race.json.link).pathname.split('/').at(-1);
  assert.equal((await call(web, 'POST', `/api/invites/${raceToken}/accept`, {
    body: { name: 'Too late', password: 'too late password' },
  })).status, 409);
  assert.equal((await call(web, 'POST', '/api/invites', {
    cookie: owner.cookie, body: { email: memberEmail, role: 'member' },
  })).status, 409);
});

test('password-only always finds the main owner, never a Member', async () => {
  const owner = await signIn(web, ownerPassword);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: owner.cookie })).json.id, 1);
  const member = await call(web, 'POST', '/api/login', { body: { password: memberPassword } });
  assert.equal(member.status, 401);
});

test('wrong invite and reset tokens share the password lock-out', async () => {
  const ip = '203.0.113.91';
  const token = 'x'.repeat(43);
  for (let i = 0; i < 8; i++) {
    const kind = i % 2 ? 'reset' : 'invites';
    const response = await call(web, 'GET', `/api/${kind}/${token}`, { headers: { 'X-Forwarded-For': ip } });
    assert.equal(response.status, 404);
  }
  const held = await call(web, 'GET', `/api/invites/${token}`, { headers: { 'X-Forwarded-For': ip } });
  assert.equal(held.status, 429);
  assert.match(held.json.error, /Too many wrong passwords/);
});

test('only an owner’s own sign-in clears wrong tries, never a Member, the demo password or a valid link', async () => {
  const owner = await signIn(web, ownerPassword);
  const demo = await call(web, 'POST', '/api/guest-login', { cookie: owner.cookie, body: {} });
  assert.equal(demo.status, 200);
  const invite = await call(web, 'POST', '/api/invites', {
    cookie: owner.cookie, body: { email: 'lockout@example.test', role: 'member' },
  });
  assert.equal(invite.status, 200);
  const inviteToken = new URL(invite.json.link).pathname.split('/').at(-1);
  const from = (ip) => ({ 'X-Forwarded-For': ip });
  const passwordTry = (ip, password, email) => call(web, 'POST', '/api/login', {
    body: { ...(email ? { email } : {}), password }, headers: from(ip),
  });
  const cases = [
    ['a Member signs in', '203.0.113.101', (ip) => passwordTry(ip, memberPassword, memberEmail), true],
    ['the demo password', '203.0.113.102', (ip) => passwordTry(ip, demo.json.password), true],
    ['a valid invite link', '203.0.113.103', (ip) => call(web, 'GET', `/api/invites/${inviteToken}`, { headers: from(ip) }), true],
    ['the owner signs in', '203.0.113.104', (ip) => passwordTry(ip, ownerPassword), false],
  ];
  for (const [what, ip, rightTry, stillHeld] of cases) {
    for (let i = 0; i < 7; i++) assert.equal((await passwordTry(ip, 'wrong password')).status, 401, what);
    assert.equal((await rightTry(ip)).status, 200, what);
    assert.equal((await passwordTry(ip, 'wrong password')).status, 401, what);
    assert.equal((await passwordTry(ip, ownerPassword)).status, stillHeld ? 429 : 200, what);
  }
  assert.equal((await call(web, 'DELETE', '/api/guest-login', { cookie: owner.cookie, body: {} })).status, 200);
  assert.equal((await call(web, 'DELETE', `/api/invites/${invite.json.id}`, { cookie: owner.cookie, body: {} })).status, 200);
});

test('Member limits allow project work but hide owner data and protect other people’s projects', async () => {
  const owner = await signIn(web, ownerPassword);
  const ownerProject = (await call(web, 'POST', '/api/projects', {
    cookie: owner.cookie, body: { name: 'Owner project', agent: 'kimi' },
  })).json;
  const mine = await call(web, 'POST', '/api/projects', {
    cookie: memberCookie, body: { name: 'Member project', agent: 'kimi' },
  });
  assert.equal(mine.status, 200);
  assert.equal(mine.json.created_by_user_id, memberId);
  assert.equal(mine.json.created_by, 'Invite Member');
  assert.equal(mine.json.created_by_label, 'Invite Member');
  const chat = await call(web, 'POST', `/api/projects/${mine.json.id}/chat`, {
    cookie: memberCookie, body: { message: '[fake:echo] member message' },
  });
  assert.equal(chat.status, 200);
  const state = await call(web, 'GET', '/api/state', { cookie: memberCookie });
  assert.equal(state.json.me.role, 'member');
  assert.equal(state.json.me.id, memberId);
  // feat/agent-credits: the fuel gauge (what each agent has left) is the owner's.
  assert.equal((await call(web, 'GET', '/api/credits', { cookie: memberCookie })).status, 403);
  // Nor through /api/v1, which a Member's browser cookie opens: credits, suggestions and money figures are left out.
  for (const url of ['/api/v1/status', '/api/v1/status?detail=true', '/api/v1/overview', '/api/v1/usage']) {
    const res = await call(web, 'GET', url, { cookie: memberCookie });
    assert.equal(res.status, 200, url);
    assert.doesNotMatch(res.text, /"(picture_jobs|credits|suggested_order|not_suggested|left_usd|cap_usd|monthly_cap_usd|spent_usd|spent_this_month_usd|cost_usd)"/, url);
  }
  const memberVoice = await call(web, 'POST', '/api/voice/tool', { cookie: memberCookie, body: { name: 'get_status', arguments: {}, session_id: 'member-voice' } });
  assert.equal(memberVoice.status, 200);
  assert.doesNotMatch(memberVoice.text, /"(credits|suggested_order|left_usd|spent_this_month_usd|monthly_cap_usd)"/, 'nor in the voice assistant');

  for (const [method, url, body] of [
    ['GET', '/api/backup/info'], ['GET', '/api/access-tokens'], ['GET', '/api/diagnostics'],
    ['GET', '/api/connected-apps'], ['GET', '/api/agents/kimi/accounts'], ['GET', '/api/guest-login'],
    ['GET', '/api/people'], ['GET', '/oauth/authorize'], ['PUT', '/api/settings', {}],
    ['POST', '/api/agents/kimi/turn-on', {}], ['POST', '/api/access-tokens', { name: 'not allowed' }],
    ['POST', '/api/access-tokens', { name: 'No link', agent_link: true }],
  ]) {
    const response = await call(web, method, url, { cookie: memberCookie, body });
    assert.equal(response.status, 403, `${method} ${url}`);
    assert.equal(response.json.owner_only, true);
  }
  const proposed = await call(web, 'POST', '/api/voice/tool', {
    cookie: memberCookie,
    body: {
      name: 'propose_change', session_id: 'member-settings-check',
      arguments: { changes: [{ type: 'settings', values: { stuck_minutes: 31 } }] },
    },
  });
  assert.equal(proposed.status, 200);
  const voiceRefusal = await call(web, 'POST', '/api/voice/tool', {
    cookie: memberCookie,
    body: {
      name: 'apply_change', session_id: 'member-settings-check',
      arguments: { change_id: proposed.json.result.change_id },
    },
  });
  assert.equal(voiceRefusal.status, 403);
  assert.equal(voiceRefusal.json.error, 'Only the owner of this Subcrew can change settings.');

  const refused = await call(web, 'DELETE', `/api/projects/${ownerProject.id}`, { cookie: memberCookie, body: {} });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error, 'Only the owner of this Subcrew can delete a project someone else made.');

  const disposable = await call(web, 'POST', '/api/projects', {
    cookie: memberCookie, body: { name: 'Member disposable', agent: 'kimi' },
  });
  assert.equal((await call(web, 'DELETE', `/api/projects/${disposable.json.id}`, {
    cookie: memberCookie, body: {},
  })).status, 200);
});

test('an Authorization header next to a Member’s cookie changes nothing', async () => {
  for (const [method, url, body] of [
    ['PUT', '/api/settings', { max_steps: 5 }], ['GET', '/api/backup/info'], ['POST', '/api/guest-login', {}], ['GET', '/api/access-tokens'],
  ]) {
    const response = await call(web, method, url, { cookie: memberCookie, body, headers: { Authorization: 'Bearer nonsense' } });
    assert.equal(response.status, 403, `${method} ${url}`);
    assert.equal(response.json.owner_only, true, `${method} ${url}`);
  }
});

test('a reset link ends other sessions, signs this browser in and works only once', async () => {
  const owner = await signIn(web, ownerPassword);
  const other = await signIn(web, memberPassword, { email: memberEmail });
  const made = await call(web, 'POST', `/api/people/${memberId}/reset-link`, { cookie: owner.cookie, body: {} });
  assert.equal(made.status, 200);
  // Never for the main owner: another owner could take over that account and the shared password with it.
  const mainOwnerLink = await call(web, 'POST', '/api/people/1/reset-link', { cookie: owner.cookie, body: {} });
  assert.equal(mainOwnerLink.status, 409);
  assert.match(mainOwnerLink.json.error, /changes their password under Your account/);
  assert.equal(mainOwnerLink.json.link, undefined);
  const token = new URL(made.json.link).pathname.split('/').at(-1);
  assert.deepEqual((await call(web, 'GET', `/api/reset/${token}`)).json, { email: memberEmail });
  memberPassword = 'member reset password 2026';
  const reset = await call(web, 'POST', `/api/reset/${token}`, { body: { password: memberPassword } });
  assert.equal(reset.status, 200);
  memberCookie = cookieOf(reset);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: memberCookie })).status, 200);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: other.cookie })).status, 401);
  assert.equal((await call(web, 'POST', `/api/reset/${token}`, { body: { password: 'cannot reuse this link' } })).status, 404);
});

test('a person’s own password change ends their other sessions', async () => {
  const other = await signIn(web, memberPassword, { email: memberEmail });
  memberPassword = 'member own new password 2026';
  const changed = await call(web, 'POST', '/api/me/password', {
    cookie: memberCookie, body: { current: 'member reset password 2026', password: memberPassword },
  });
  assert.equal(changed.status, 200);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: memberCookie })).status, 200);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: other.cookie })).status, 401);
});

test('role changes and removal apply on the next request and never touch the main owner', async () => {
  const owner = await signIn(web, ownerPassword);
  const mainOwnerError = "The main owner of this Subcrew can't be removed or made a Member.";
  const touchMainOwner = async (cookie) => {
    for (const [method, url] of [['PATCH', '/api/people/1'], ['DELETE', '/api/people/1']]) {
      const response = await call(web, method, url, { cookie, body: method === 'PATCH' ? { role: 'member' } : {} });
      assert.equal(response.status, 409, `${method} ${url}`);
      assert.equal(response.json.error, mainOwnerError);
    }
  };
  await touchMainOwner(owner.cookie);
  assert.equal((await call(web, 'PATCH', `/api/people/${memberId}`, {
    cookie: owner.cookie, body: { role: 'owner' },
  })).status, 200);
  assert.equal((await call(web, 'GET', '/api/people', { cookie: memberCookie })).status, 200);
  // As an owner they invite someone else: that invite is not theirs to take when they are removed (checked below).
  const madeByMember = await call(web, 'POST', '/api/invites', {
    cookie: memberCookie, body: { email: 'invited-by-second-owner@example.test', role: 'member' },
  });
  assert.equal(madeByMember.status, 200);
  // Settings → People and Your account mark the main owner: only the lowest-id owner, never the second owner.
  const people = (await call(web, 'GET', '/api/people', { cookie: owner.cookie })).json.people;
  assert.deepEqual(people.filter(({ main_owner: main }) => main).map(({ id }) => id), [1]);
  assert.equal(people.find(({ id }) => id === memberId).main_owner, false);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: owner.cookie })).json.main_owner, true);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: memberCookie })).json.main_owner, false);
  assert.equal((await call(web, 'GET', '/api/state', { cookie: owner.cookie })).json.me.main_owner, true);
  // A second owner can't take the main owner's place either: the main owner's password is the server's own.
  await touchMainOwner(memberCookie);
  assert.equal(withDb(web, (db) => db.prepare('SELECT role FROM users WHERE id = 1').get().role), 'owner');
  assert.equal((await call(web, 'PATCH', `/api/people/${memberId}`, {
    cookie: owner.cookie, body: { role: 'member' },
  })).status, 200);
  assert.equal((await call(web, 'GET', '/api/people', { cookie: memberCookie })).status, 403);

  // Removal takes what is kept about the person (the Privacy page says so): their sign-ins, their sign-in and reset links,
  // and the invites to their email address. Other people's stay, and so do the invites the person made for someone else.
  // Here the person has moved on from the address they joined with: a later invite to that one is for whoever uses it now.
  const later = new Date(Date.now() + 900_000).toISOString();
  const earlier = new Date(Date.now() - 86_400_000).toISOString();
  const moved = 'moved-on@example.test';
  const joinedWith = withDb(web, (db) => {
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(moved, memberId);
    return db.prepare('SELECT email FROM invites WHERE used_by = ?').get(memberId).email;
  });
  assert.notEqual(joinedWith.toLowerCase(), moved);
  withDb(web, (db) => {
    const link = db.prepare('INSERT INTO sign_in_links(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)');
    link.run('removal-check-member-link', memberId, now(), later);
    link.run('removal-check-main-owner-link', 1, now(), later);
    db.prepare(`INSERT INTO reset_links(token_hash, user_id, created_by, created_at, expires_at)
      VALUES ('removal-check-member-reset', ?, 1, ?, ?)`).run(memberId, now(), later);
    const invite = db.prepare(`INSERT INTO invites(token_hash, email, role, created_by, created_at, expires_at)
      VALUES (?, ?, 'member', 1, ?, ?)`);
    // To the address they joined with: an expired one from before they joined goes, a later one for someone else stays.
    invite.run('removal-check-joined-expired', joinedWith.toUpperCase(), earlier, earlier);
    invite.run('removal-check-joined-for-someone-else', joinedWith, now(), later);
    // To the address they use now: an expired one goes, and so does one they never used (they joined another way).
    invite.run('removal-check-current-expired', moved, earlier, earlier);
    invite.run('removal-check-current-unused', moved.toUpperCase(), earlier, later);
  });
  const kept = (db) => ({
    test_invites: db.prepare("SELECT token_hash FROM invites WHERE token_hash LIKE 'removal-check-%' ORDER BY token_hash").all()
      .map((row) => row.token_hash),
    joined_with: db.prepare('SELECT COUNT(*) AS n FROM invites WHERE used_by = ?').get(memberId).n,
    made_by_them: db.prepare('SELECT COUNT(*) AS n FROM invites WHERE created_by = ?').get(memberId).n,
    other_invites: db.prepare(`SELECT COUNT(*) AS n FROM invites WHERE (used_by IS NULL OR used_by != ?)
      AND token_hash NOT LIKE 'removal-check-%'`).get(memberId).n,
    member_links: db.prepare('SELECT COUNT(*) AS n FROM sign_in_links WHERE user_id = ?').get(memberId).n,
    member_resets: db.prepare('SELECT COUNT(*) AS n FROM reset_links WHERE user_id = ?').get(memberId).n,
    main_owner_links: db.prepare('SELECT COUNT(*) AS n FROM sign_in_links WHERE user_id = 1').get().n,
    member_sessions: db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(memberId).n,
  });
  try {
    const before = withDb(web, kept);
    assert.deepEqual(before.test_invites, [
      'removal-check-current-expired', 'removal-check-current-unused', 'removal-check-joined-expired',
      'removal-check-joined-for-someone-else',
    ]);
    assert.equal(before.joined_with, 1);
    assert.equal(before.made_by_them, 1);
    assert.ok(before.other_invites > 1 && before.member_links >= 1 && before.member_resets >= 1 && before.member_sessions > 0, JSON.stringify(before));
    assert.equal((await call(web, 'DELETE', `/api/people/${memberId}`, { cookie: owner.cookie, body: {} })).status, 200);
    assert.equal((await call(web, 'GET', '/api/me', { cookie: memberCookie })).status, 401);
    assert.deepEqual(withDb(web, kept), {
      test_invites: ['removal-check-joined-for-someone-else'], joined_with: 0, made_by_them: 1, other_invites: before.other_invites,
      member_links: 0, member_resets: 0, main_owner_links: before.main_owner_links, member_sessions: 0,
    });
  } finally {
    withDb(web, (db) => {
      db.prepare("DELETE FROM sign_in_links WHERE token_hash = 'removal-check-main-owner-link'").run();
      db.prepare("DELETE FROM invites WHERE token_hash LIKE 'removal-check-%'").run();
    });
    await call(web, 'DELETE', `/api/invites/${madeByMember.json.id}`, { cookie: owner.cookie, body: {} });
  }
});

// ---------- Access tokens and app connections belong to the owner who made them ----------

const REDIRECT_URI = 'http://localhost:26000/callback';
const MCP_RESOURCE = `${ORIGIN}/api/mcp`;
const VERIFIER = 'v'.repeat(43);
let oauthClientId;

/** An app such as Claude Code or ChatGPT asks to connect and this browser's owner allows it: the code it gets back. */
async function approveApp(cookie) {
  if (!oauthClientId) {
    const registered = await call(web, 'POST', '/oauth/register', {
      body: { client_name: 'Fake Claude', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' },
    });
    assert.equal(registered.status, 201, registered.text);
    oauthClientId = registered.json.client_id;
  }
  const query = new URLSearchParams({
    client_id: oauthClientId, response_type: 'code', redirect_uri: REDIRECT_URI, resource: MCP_RESOURCE,
    code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(VERIFIER).digest('base64url'), state: 'state',
  });
  const page = await call(web, 'GET', `/oauth/authorize?${query}`, { cookie });
  assert.equal(page.status, 200, page.text);
  const request = page.text.match(/name="request" value="([^"]+)"/)[1];
  const allowed = await call(web, 'POST', '/oauth/consent', { cookie, body: new URLSearchParams({ request, decision: 'allow', write: 'yes' }) });
  assert.equal(allowed.status, 303, allowed.text);
  return new URL(allowed.headers.location).searchParams.get('code');
}
const exchangeCode = (code) => call(web, 'POST', '/oauth/token', { body: new URLSearchParams({
  grant_type: 'authorization_code', client_id: oauthClientId, code, redirect_uri: REDIRECT_URI, code_verifier: VERIFIER, resource: MCP_RESOURCE,
}) });
const refreshApp = (tokens) => call(web, 'POST', '/oauth/token', { body: new URLSearchParams({
  grant_type: 'refresh_token', client_id: oauthClientId, refresh_token: tokens.refresh_token, resource: MCP_RESOURCE,
}) });
/** Connects an app with this browser's owner's approval: its access and refresh tokens. */
async function connectApp(cookie) {
  const exchanged = await exchangeCode(await approveApp(cookie));
  assert.equal(exchanged.status, 200, exchanged.text);
  return exchanged.json;
}
async function makeToken(cookie, name) {
  const made = await call(web, 'POST', '/api/access-tokens', { cookie, body: { name } });
  assert.equal(made.status, 200, made.text);
  return made.json;
}
/** /api/mcp's answer to a bearer token (an access token or an app's access token): 200 works, 401 does not. */
const mcpStatus = async (token) => (await call(web, 'POST', '/api/mcp', {
  headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
  body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
})).status;
/** Another owner, with a signed-in browser. */
async function addOwner(name, email) {
  const password = 'second owner password 2026';
  const id = withDb(web, (db) => Number(db.prepare(`INSERT INTO users(email, name, role, password_hash, created_at)
    VALUES (?, ?, 'owner', ?, ?)`).run(email, name, auth.hashPassword(password), now()).lastInsertRowid));
  return { id, ...await signIn(web, password, { email }) };
}
const madeBy = (id) => withDb(web, (db) => Object.fromEntries(['access_tokens', 'oauth_grants', 'oauth_codes']
  .map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE created_by = ?`).get(id).n])));
const madeByOf = (list, id) => list.find((row) => row.id === id)?.made_by;

test('removing an owner deletes the access tokens and app connections they made, and nobody else’s', async () => {
  const main = await signIn(web, ownerPassword);
  const leaving = await addOwner('Leaving Owner', 'leaving-owner@example.test');
  const mainToken = await makeToken(main.cookie, 'Main owner script');
  const mainApp = await connectApp(main.cookie);
  const token = await makeToken(leaving.cookie, 'Their script');
  const app = await connectApp(leaving.cookie);
  const code = await approveApp(leaving.cookie); // allowed, but the app has not used it yet
  try {
    for (const bearer of [mainToken.token, mainApp.access_token, token.token, app.access_token]) assert.equal(await mcpStatus(bearer), 200);
    // Settings shows who made each one.
    const tokens = (await call(web, 'GET', '/api/access-tokens', { cookie: main.cookie })).json;
    assert.deepEqual(madeByOf(tokens, token.id), { id: leaving.id, name: 'Leaving Owner', role: 'owner' });
    const { id: mainId, role: mainRole } = madeByOf(tokens, mainToken.id);
    assert.deepEqual([mainId, mainRole], [1, 'owner']);
    const apps = (await call(web, 'GET', '/api/connected-apps', { cookie: main.cookie })).json;
    assert.deepEqual(apps.map(({ made_by: by }) => by.id).sort(), [1, leaving.id]);
    assert.deepEqual(madeBy(leaving.id), { access_tokens: 1, oauth_grants: 1, oauth_codes: 1 });

    assert.equal((await call(web, 'DELETE', `/api/people/${leaving.id}`, { cookie: main.cookie, body: {} })).status, 200);
    // They went with the person, before anything tried them again.
    assert.deepEqual(madeBy(leaving.id), { access_tokens: 0, oauth_grants: 0, oauth_codes: 0 });
    assert.equal(await mcpStatus(token.token), 401);
    assert.equal(await mcpStatus(app.access_token), 401);
    assert.equal((await refreshApp(app)).json.error, 'invalid_grant');
    assert.equal((await exchangeCode(code)).json.error, 'invalid_grant');
    // The main owner's keep working.
    assert.equal(await mcpStatus(mainToken.token), 200);
    assert.equal(await mcpStatus(mainApp.access_token), 200);
    assert.equal((await refreshApp(mainApp)).status, 200);
    assert.deepEqual((await call(web, 'GET', '/api/access-tokens', { cookie: main.cookie })).json.map(({ id }) => id), [mainToken.id]);
    assert.deepEqual((await call(web, 'GET', '/api/connected-apps', { cookie: main.cookie })).json.map(({ made_by: by }) => by.id), [1]);
  } finally {
    await call(web, 'DELETE', `/api/access-tokens/${mainToken.id}`, { cookie: main.cookie });
    for (const { id } of (await call(web, 'GET', '/api/connected-apps', { cookie: main.cookie })).json) {
      await call(web, 'DELETE', `/api/connected-apps/${id}`, { cookie: main.cookie });
    }
  }
});

test('a token or app connection works only while its maker is an owner; older ones with no maker keep working', async () => {
  const main = await signIn(web, ownerPassword);
  const owner = await addOwner('Second Owner', 'second-owner@example.test');
  const token = await makeToken(owner.cookie, 'Second owner script');
  let app = await connectApp(owner.cookie);
  const code = await approveApp(owner.cookie);
  const makeThem = async (role) => assert.equal((await call(web, 'PATCH', `/api/people/${owner.id}`, {
    cookie: main.cookie, body: { role },
  })).status, 200);
  const v1Status = async (bearer) => (await call(web, 'GET', '/api/v1/projects', { headers: { Authorization: `Bearer ${bearer}` } })).status;
  let olderId = '';
  try {
    // A Member may not use /api/mcp, so nothing they made as an owner does either. Settings still lists it.
    await makeThem('member');
    assert.equal(await mcpStatus(token.token), 401);
    assert.equal(await v1Status(token.token), 401);
    assert.equal(await mcpStatus(app.access_token), 401);
    assert.equal((await refreshApp(app)).json.error, 'invalid_grant');
    assert.equal((await exchangeCode(code)).json.error, 'invalid_grant');
    const member = { id: owner.id, name: 'Second Owner', role: 'member' };
    assert.deepEqual(madeByOf((await call(web, 'GET', '/api/access-tokens', { cookie: main.cookie })).json, token.id), member);
    assert.deepEqual((await call(web, 'GET', '/api/connected-apps', { cookie: main.cookie })).json.map(({ made_by: by }) => by), [member]);
    // As an owner again, they all work again.
    await makeThem('owner');
    assert.equal(await mcpStatus(token.token), 200);
    assert.equal(await v1Status(token.token), 200);
    assert.equal(await mcpStatus(app.access_token), 200);
    const refreshed = await refreshApp(app);
    assert.equal(refreshed.status, 200, refreshed.text);
    app = refreshed.json;
    assert.equal(await mcpStatus(app.access_token), 200);

    // One made before Subcrew kept who made it: it keeps working, and Settings knows no maker for it.
    withDb(web, (db) => db.prepare('UPDATE access_tokens SET created_by = NULL WHERE id = ?').run(token.id));
    assert.equal(await mcpStatus(token.token), 200);
    assert.equal(madeByOf((await call(web, 'GET', '/api/access-tokens', { cookie: main.cookie })).json, token.id), null);
    // The same for an app connection: it keeps working and refreshing.
    const older = await connectApp(owner.cookie);
    olderId = withDb(web, (db) => db.prepare('UPDATE oauth_grants SET created_by = NULL WHERE access_hash = ? RETURNING id')
      .get(tokenHash(older.access_token)).id);
    assert.equal(await mcpStatus(older.access_token), 200);
    const refreshedOlder = await refreshApp(older);
    assert.equal(refreshedOlder.status, 200, refreshedOlder.text);
    assert.equal(await mcpStatus(refreshedOlder.json.access_token), 200);
    assert.equal(madeByOf((await call(web, 'GET', '/api/connected-apps', { cookie: main.cookie })).json, olderId), null);

    // Its maker is gone but it is still here (an older version of Subcrew removed them): it stops and goes, on its
    // next use or refresh.
    const second = await connectApp(owner.cookie);
    withDb(web, (db) => {
      db.prepare('UPDATE access_tokens SET created_by = 999999 WHERE id = ?').run(token.id);
      db.prepare('UPDATE oauth_grants SET created_by = 999999 WHERE created_by = ?').run(owner.id);
    });
    assert.equal(await mcpStatus(token.token), 401);
    assert.equal(await mcpStatus(app.access_token), 401);
    assert.equal((await refreshApp(second)).json.error, 'invalid_grant');
    assert.deepEqual(madeBy(999999), { access_tokens: 0, oauth_grants: 0, oauth_codes: 0 });
  } finally {
    await call(web, 'DELETE', `/api/people/${owner.id}`, { cookie: main.cookie, body: {} });
    withDb(web, (db) => {
      db.prepare('DELETE FROM access_tokens WHERE id = ?').run(token.id);
      db.prepare('DELETE FROM oauth_grants WHERE created_by = 999999 OR id = ?').run(olderId);
    });
  }
});

test('the web version makes no access token or app connection that nobody could remove later', async () => {
  // A browser signed in as an owner without a person: only an older version of Subcrew makes one, and the next start
  // joins it to the main owner. Nothing it made would have a maker, so it may not make a token or connect an app.
  const browser = crypto.randomBytes(32).toString('base64url');
  withDb(web, (db) => db.prepare(`INSERT INTO sessions(token_hash, created_at, last_seen, expires_at, ip, user_agent, role, user_id)
    VALUES (?, ?, ?, ?, '', '', 'owner', NULL)`).run(tokenHash(browser), now(), now(), new Date(Date.now() + 86_400_000).toISOString()));
  const cookie = `${auth.SESSION_COOKIE}=${browser}`;
  const withoutMaker = () => withDb(web, (db) => ['access_tokens', 'oauth_codes', 'oauth_grants']
    .map((table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE created_by IS NULL`).get().n));
  const before = withoutMaker();
  try {
    const made = await call(web, 'POST', '/api/access-tokens', { cookie, body: { name: 'Nobody’s script' } });
    assert.equal(made.status, 403, made.text);
    assert.equal(made.json.error, 'Sign in again to make an access token.');
    assert.equal(await approveApp(cookie), null, 'the app gets access_denied instead of a code');
    assert.deepEqual(withoutMaker(), before);
  } finally {
    withDb(web, (db) => db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(browser)));
  }
  // Only a row that says it has no maker counts as one: a row read without its maker does not work.
  assert.equal(makerMayUse(null, null), true);
  assert.equal(makerMayUse(undefined, undefined), false);
});

test('sign-up modes open only on purpose and limit five new accounts per address per hour', async () => {
  const owner = await signIn(web, ownerPassword);
  for (const mode of ['invite', 'closed']) {
    assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner.cookie, body: { mode } })).status, 200);
    const response = await call(web, 'POST', '/api/signup', {
      body: { name: 'Not Open', email: `${mode}@example.test`, password: 'not open password' },
    });
    assert.equal(response.status, 403);
    assert.equal(response.json.error, 'New accounts need an invite from the owner.');
  }
  assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner.cookie, body: { mode: 'open' } })).status, 200);
  const opened = await call(web, 'POST', '/api/signup', {
    body: { name: 'Open Member', email: 'open@example.test', password: 'open member password' },
  });
  assert.equal(opened.status, 200);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: cookieOf(opened) })).json.role, 'member');
  const ip = '203.0.113.90';
  for (let i = 0; i < 5; i++) {
    const response = await call(web, 'POST', '/api/signup', {
      body: { name: `Person ${i}`, email: `person-${i}@example.test`, password: 'new account password' },
      headers: { 'X-Forwarded-For': ip },
    });
    assert.equal(response.status, 200);
  }
  const limited = await call(web, 'POST', '/api/signup', {
    body: { name: 'One Too Many', email: 'one-too-many@example.test', password: 'new account password' },
    headers: { 'X-Forwarded-For': ip },
  });
  assert.equal(limited.status, 429);
});

test('Nobody new turns off invite links too, also links made before, until the owner changes it back', async () => {
  const owner = await signIn(web, ownerPassword);
  const setMode = async (mode) => assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner.cookie, body: { mode } })).status, 200);
  await setMode('invite');
  const made = await call(web, 'POST', '/api/invites', { cookie: owner.cookie, body: { email: 'closed-later@example.test', role: 'member' } });
  assert.equal(made.status, 200);
  const token = new URL(made.json.link).pathname.split('/').at(-1);
  await setMode('closed');
  const refused = await call(web, 'POST', '/api/invites', { cookie: owner.cookie, body: { email: 'not-now@example.test', role: 'member' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'Who may join is set to Nobody new. Change it to make an invite link.');
  const closedError = 'This Subcrew is not taking new people right now. Ask the owner.';
  const shown = await call(web, 'GET', `/api/invites/${token}`);
  assert.deepEqual([shown.status, shown.json.error], [403, closedError]);
  const accepted = await call(web, 'POST', `/api/invites/${token}/accept`, { body: { name: 'Too Early', password: 'closed mode password' } });
  assert.deepEqual([accepted.status, accepted.json.error], [403, closedError]);
  assert.equal(withDb(web, (db) => db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'closed-later@example.test'").get().n), 0);
  await setMode('invite');
  assert.equal((await call(web, 'GET', `/api/invites/${token}`)).status, 200, 'the link works again while it has not expired');
  assert.equal((await call(web, 'DELETE', `/api/invites/${made.json.id}`, { cookie: owner.cookie, body: {} })).status, 200);
  await setMode('open');
});

test('the people and make-owner admin commands work without printing password hashes', async () => {
  const listed = await execFileAsync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'people'], {
    env: environment(web.dir), timeout: 30_000,
  });
  assert.match(listed.stdout, /owner@example\.test/);
  assert.match(listed.stdout, /open@example\.test/);
  assert.doesNotMatch(listed.stdout, /scrypt\$/);
  const promoted = await execFileAsync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'make-owner', 'open@example.test'], {
    env: environment(web.dir), timeout: 30_000,
  });
  assert.match(promoted.stdout, /is now an owner/);
  assert.equal(withDb(web, (db) => db.prepare("SELECT role FROM users WHERE email = 'open@example.test'").get().role), 'owner');
  withDb(web, (db) => db.prepare("UPDATE users SET role = 'member' WHERE email = 'open@example.test'").run());
});

test('the main owner’s password change removes access tokens and app connections', async () => {
  const mine = await signIn(web, ownerPassword);
  const theirs = await signIn(web, ownerPassword);
  const access = await call(web, 'POST', '/api/access-tokens', { cookie: mine.cookie, body: { name: 'Password cleanup' } });
  assert.equal(access.status, 200);
  const accessToken = access.json.token;
  withDb(web, (db) => {
    db.prepare(`INSERT INTO oauth_clients(id, name, metadata, last_seen) VALUES ('fixture-client', 'Fixture', '{}', ?)`)
      .run(Date.now());
    db.prepare(`INSERT INTO oauth_grants(id, client_id, resource, scope, created_at, access_hash, access_expires_at, refresh_hash, refresh_expires_at)
      VALUES ('fixture-grant', 'fixture-client', ?, 'write', ?, ?, ?, ?, ?)`)
      .run(`${ORIGIN}/api/mcp`, now(), tokenHash('fixture access'), Date.now() + 60_000, tokenHash('fixture refresh'), Date.now() + 60_000);
  });
  const nextPassword = 'new main owner password 2026';
  const changed = await call(web, 'POST', '/api/me/password', {
    cookie: mine.cookie, body: { current: ownerPassword, password: nextPassword },
  });
  assert.equal(changed.status, 200);
  ownerPassword = nextPassword;
  assert.equal((await call(web, 'GET', '/api/me', { cookie: mine.cookie })).status, 200);
  assert.equal((await call(web, 'GET', '/api/me', { cookie: theirs.cookie })).status, 401);
  assert.deepEqual((await call(web, 'GET', '/api/access-tokens', { cookie: mine.cookie })).json, []);
  assert.deepEqual((await call(web, 'GET', '/api/connected-apps', { cookie: mine.cookie })).json, []);
  assert.equal(fs.existsSync(path.join(web.dir, 'data', 'initial-password.txt')), false);
  const oldToken = await call(web, 'POST', '/api/mcp', {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(oldToken.status, 401);
});

test('without RUNNER_SERVER there is still no account sign-in and /api/state has no person', async () => {
  const desktop = await startServer('desktop', { RUNNER_SERVER: '' });
  const state = await call(desktop, 'GET', '/api/state', { host: '127.0.0.1' });
  assert.equal(state.status, 200);
  assert.equal(state.json.me, null);
  assert.equal((await call(desktop, 'GET', '/api/login/options', { host: '127.0.0.1' })).status, 404);
  assert.equal(fs.existsSync(path.join(desktop.dir, 'data', 'initial-password.txt')), false);
  assert.equal(withDb(desktop, (db) => db.prepare('SELECT COUNT(*) AS n FROM users').get().n), 0);
});

test('deploy/smoke-test.sh passes against a local server', { skip: process.platform === 'win32' }, async () => {
  const server = await startServer('smoke');
  const result = await execFileAsync('bash', [path.join(ROOT, 'deploy', 'smoke-test.sh')], {
    env: {
      ...process.env,
      CONFIG_FILE: path.join(tmp, 'no-deploy-config'),
      BASE: `http://127.0.0.1:${server.port}`,
      HOST_HEADER: PUBLIC,
      PASSWORD_FILE: path.join(server.dir, 'data', 'initial-password.txt'),
    },
    timeout: 30_000,
  });
  assert.match(result.stdout, /All checks passed\./);
});
