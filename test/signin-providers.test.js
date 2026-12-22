// Sign-in and accounts, part 4: GitHub and Google sign-in, and email (invites, reset links and sign-in links), in the
// web version. The app runs as its own process; GitHub, Google and the mail server are fakes on this machine
// (test/fixtures/fake-oauth.mjs, fake-smtp.mjs). No real network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import yauzl from 'yauzl';

import { removeFolder } from './fixtures/remove-folder.mjs';
import { startFakeOAuth } from './fixtures/fake-oauth.mjs';
import { startFakeSmtp } from './fixtures/fake-smtp.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = 'agents.example.test';
const ORIGIN = `https://${PUBLIC}`;
const GITHUB = { id: 'Iv1.fakegithubclient', secret: 'gh-secret-ShouldNeverLeak-7f3a' };
const GOOGLE = { id: '1234-fake.apps.googleusercontent.com', secret: 'GOCSPX-ShouldNeverLeak-9c1e' };
const SMTP_PASSWORD = 'abcdefghijklmnop';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-signin4-'));
const children = [];
// Every code, token and link seen in these tests: none may reach the logs.
const neverLogged = [GITHUB.secret, GOOGLE.secret, SMTP_PASSWORD];

let fake;
let smtp;
let web;
let owner;
let ownerPassword;

async function startServer(name, extraEnv = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    const port = 30000 + Math.floor(Math.random() * 25000);
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), `--port=${port}`], {
      env: {
        ...process.env,
        RUNNER_DATA_DIR: path.join(dir, 'data'),
        RUNNER_PROJECTS_DIR: path.join(dir, 'projects'),
        RUNNER_KIMI_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-kimi.mjs')]),
        FAKE_KIMI_STATE: dir,
        RUNNER_CODEX_COMMAND: JSON.stringify([process.execPath, path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs')]),
        FAKE_CODEX_STATE: dir,
        RUNNER_PUBLIC_URL: ORIGIN,
        RUNNER_SERVER: '1',
        RUNNER_HOST: '127.0.0.1',
        RUNNER_LAUNCHER: '',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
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
      child.stdout.on('data', (data) => {
        output += data;
        const match = output.match(/is running at http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) finish(Number(match[1]));
      });
      child.stderr.on('data', (data) => { output += data; });
      child.once('exit', () => finish(null));
      const timer = setTimeout(() => finish(null), 30_000);
      timer.unref();
    });
    if (up) return { dir, child, port: up, output: () => output };
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    if (attempt === 3 || !/already (running|in use)/.test(output)) throw new Error(`The server did not start:\n${output}`);
  }
  throw new Error('No free port was found.');
}

let addressNumber = 10;
function call(server, method, urlPath, { body, cookie, headers = {} } = {}) {
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.port, method, path: urlPath,
      headers: {
        Host: PUBLIC,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-For': `203.0.113.${addressNumber++ % 250}`,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length, Origin: ORIGIN } : {}),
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

function getRaw(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    }).on('error', reject);
  });
}

/** Waits until the app's log says `pattern` (some emails are sent after the answer). */
async function waitForLog(pattern, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (!pattern.test(web.output())) {
    if (Date.now() > until) throw new Error(`The log never said ${pattern}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const setCookies = (res) => [].concat(res.headers['set-cookie'] ?? []);
const cookieLine = (res, name) => setCookies(res).find((line) => line.startsWith(`${name}=`)) ?? '';
const cookieNamed = (res, name) => cookieLine(res, name).split(';')[0];

async function signIn(server, body) {
  const response = await call(server, 'POST', '/api/login', { body });
  assert.equal(response.status, 200, response.text);
  return cookieNamed(response, 'ar_session');
}

function withDb(fn) {
  const db = new DatabaseSync(path.join(web.dir, 'data', 'app.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try { return fn(db); } finally { db.close(); }
}
const userCount = () => withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
const me = async (cookie) => (await call(web, 'GET', '/api/me', { cookie })).json;
const settings = async () => (await call(web, 'GET', '/api/settings/sign-in', { cookie: owner })).json;
const tokenOf = (link) => link.split('/').pop();

async function invite(email, role) {
  const response = await call(web, 'POST', '/api/invites', { cookie: owner, body: { email, role } });
  assert.equal(response.status, 200, response.text);
  neverLogged.push(tokenOf(response.json.link));
  return response.json;
}

/** Signs in with GitHub or Google as the fake provider's next person, the way a browser would. `also`: more cookies. */
async function providerSignIn(provider, profile, { query = '', cookie, also = '' } = {}) {
  fake.setProfile(provider, profile);
  const start = await call(web, 'GET', `/api/login/${provider}${query}`);
  assert.equal(start.status, 302, start.text);
  if (!start.headers.location.startsWith(fake.base)) return { start, location: start.headers.location };
  const target = new URL(start.headers.location);
  const state = cookieNamed(start, 'ar_signin_state');
  const authorize = await getRaw(target.href);
  const back = new URL(authorize.headers.location);
  if (back.searchParams.get('code')) neverLogged.push(back.searchParams.get('code'));
  const done = await call(web, 'GET', back.pathname + back.search, { cookie: cookie ?? [state, also].filter(Boolean).join('; ') });
  assert.equal(done.status, 302, done.text);
  return { start, target, state, back, done, location: done.headers.location, session: cookieNamed(done, 'ar_session') };
}
const refused = (code, provider = 'github', page = '/login') => `${page}?signin_error=${code}&with=${provider}`;
const github = (email, extra = {}) => ({ name: 'Octo Person', emails: [{ email, primary: true, verified: true, visibility: 'private' }], ...extra });
const google = (email, verified = true, name = 'Google Person') => ({ email, email_verified: verified, name });

before(async () => {
  fake = await startFakeOAuth({ github: GITHUB, google: GOOGLE });
  smtp = await startFakeSmtp({ user: 'mailer@example.com', pass: SMTP_PASSWORD, echo: true, rejectRcpt: 'gone@example.com' });
  web = await startServer('web', { RUNNER_TEST_SIGNIN_PROVIDERS: fake.base });
  ownerPassword = fs.readFileSync(path.join(web.dir, 'data', 'initial-password.txt'), 'utf8').trim();
  owner = await signIn(web, { password: ownerPassword });
});

after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
  }
  await fake?.close();
  await smtp?.close();
  await removeFolder(tmp);
});

test('GitHub, Google and email are off by default: the sign-in page offers none and their routes only send people back', async () => {
  assert.deepEqual((await call(web, 'GET', '/api/login/options')).json, {
    main_owner_needs_email: true, demo: false, signup: 'invite', github: false, google: false, mail: false,
  });
  assert.equal((await call(web, 'GET', '/api/login/github')).headers.location, refused('off'));
  assert.equal((await call(web, 'GET', '/api/login/google')).headers.location, refused('off', 'google'));
  assert.equal((await call(web, 'GET', '/api/login/google/callback?state=x&code=y')).headers.location, refused('state', 'google'));
  const link = await call(web, 'POST', '/api/login/email-link', { body: { email: 'kim@example.com', purpose: 'reset' } });
  assert.equal(link.status, 409);
  assert.match(link.json.error, /can't send email\. Ask the owner of this Subcrew for a reset link\./);
  assert.equal(fake.seen.length, 0, 'nothing reached GitHub or Google');

  const view = await settings();
  assert.deepEqual(view.github, {
    client_id: '', secret_saved: false, secret_ends: '', ready: false, on: false, callback: `${ORIGIN}/api/login/github/callback`,
  });
  assert.equal(view.google.callback, `${ORIGIN}/api/login/google/callback`);
  assert.deepEqual(view.mail, { host: 'smtp.gmail.com', port: 587, user: '', password_saved: false, password_ends: '', from: '', ready: false, on: false });
  const early = await call(web, 'PUT', '/api/settings/sign-in/github', { cookie: owner, body: { on: true } });
  assert.equal(early.status, 400);
  assert.equal(early.json.error, 'Save the client ID and client secret of your GitHub app first.');
  assert.equal((await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { on: true } })).status, 400);
});

let kim;
test('only an owner sees and changes them; a secret is saved once and shown only by its last 4 characters', async () => {
  const saved = await call(web, 'PUT', '/api/settings/sign-in/github', { cookie: owner, body: { client_id: GITHUB.id, client_secret: GITHUB.secret } });
  assert.equal(saved.status, 200, saved.text);
  assert.doesNotMatch(saved.text, /ShouldNeverLeak/);
  assert.deepEqual({ ...saved.json.github, callback: undefined }, {
    client_id: GITHUB.id, secret_saved: true, secret_ends: '7f3a', ready: true, on: false, callback: undefined,
  });
  const badGoogle = await call(web, 'PUT', '/api/settings/sign-in/google', { cookie: owner, body: { client_id: 'not-a-google-id', client_secret: GOOGLE.secret } });
  assert.equal(badGoogle.status, 400);
  assert.equal(badGoogle.json.error, 'A Google client ID ends in .apps.googleusercontent.com.');
  assert.equal((await call(web, 'PUT', '/api/settings/sign-in/google', { cookie: owner, body: { client_id: GOOGLE.id, client_secret: GOOGLE.secret } })).status, 200);
  // Saving only the ID keeps the saved secret.
  const idOnly = await call(web, 'PUT', '/api/settings/sign-in/google', { cookie: owner, body: { client_id: GOOGLE.id } });
  assert.equal(idOnly.json.google.secret_ends, '9c1e');

  // A Member, and the view-only demo login, get nothing.
  const kimInvite = await invite('kim@example.com', 'member');
  const accepted = await call(web, 'POST', `/api/invites/${tokenOf(kimInvite.link)}/accept`, { body: { name: 'Kim', password: 'kim password 1' } });
  assert.equal(accepted.status, 200);
  kim = cookieNamed(accepted, 'ar_session');
  const demo = await call(web, 'POST', '/api/guest-login', { cookie: owner, body: {} });
  const guest = await signIn(web, { password: demo.json.password });
  for (const cookie of [kim, guest]) {
    for (const [method, route, body] of [
      ['GET', '/api/settings/sign-in'], ['PUT', '/api/settings/sign-in/github', { on: true }], ['DELETE', '/api/settings/sign-in/google', {}],
      ['PUT', '/api/settings/mail', { host: 'evil.example.com' }], ['POST', '/api/settings/mail/test', { to: 'kim@example.com' }],
      ['POST', '/api/settings/mail/test-link', {}],
    ]) {
      const response = await call(web, method, route, { cookie, body });
      assert.equal(response.status, 403, `${method} ${route}`);
      assert.doesNotMatch(response.text, /ShouldNeverLeak|7f3a|fakegithubclient/);
    }
    for (const route of ['/api/state', '/api/settings']) {
      const response = await call(web, 'GET', route, { cookie });
      assert.doesNotMatch(response.text, /ShouldNeverLeak|fakegithubclient|googleusercontent|github_client|smtp_/, route);
    }
  }
  for (const route of ['/api/state', '/api/settings']) {
    assert.doesNotMatch((await call(web, 'GET', route, { cookie: owner })).text, /ShouldNeverLeak|github_client|smtp_password/, route);
  }
  // The general settings route can't change them.
  await call(web, 'PUT', '/api/settings', { cookie: owner, body: { github_signin: true, github_client_secret: 'replaced-by-settings', mail_on: true } });
  const after = await settings();
  assert.equal(after.github.on, false);
  assert.equal(after.github.secret_ends, '7f3a');
  assert.equal(after.mail.on, false);
  await call(web, 'DELETE', '/api/guest-login', { cookie: owner, body: {} });
});

test('GitHub sign-in: PKCE and a state cookie, an existing account found by a verified email, and "Last used"', async () => {
  const on = await call(web, 'PUT', '/api/settings/sign-in/github', { cookie: owner, body: { on: true } });
  assert.equal(on.json.github.on, true);
  assert.equal((await call(web, 'GET', '/api/login/options')).json.github, true);
  assert.equal((await call(web, 'GET', '/api/login/options')).json.google, false, 'Google is saved but not turned on');
  assert.equal((await call(web, 'GET', '/api/login/google')).headers.location, refused('off', 'google'));

  const flow = await providerSignIn('github', {
    name: 'Kim K',
    emails: [
      { email: 'kim.other@example.com', primary: true, verified: true },
      { email: 'unverified@example.com', primary: false, verified: false },
      { email: 'KIM@example.com', primary: false, verified: true },
    ],
  });
  const query = flow.target.searchParams;
  assert.equal(flow.target.pathname, '/github/authorize');
  assert.equal(query.get('client_id'), GITHUB.id);
  assert.equal(query.get('redirect_uri'), `${ORIGIN}/api/login/github/callback`);
  assert.equal(query.get('scope'), 'read:user user:email');
  assert.equal(query.get('code_challenge_method'), 'S256');
  assert.match(query.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(query.get('state'), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(flow.start.headers['referrer-policy'], 'no-referrer');
  const stateCookie = cookieLine(flow.start, 'ar_signin_state');
  for (const part of ['HttpOnly', 'SameSite=Lax', 'Path=/api/login', 'Max-Age=600', 'Secure']) assert.ok(stateCookie.includes(part), part);
  assert.equal(flow.location, '/');
  assert.ok(flow.session);
  assert.match(cookieLine(flow.done, 'ar_signin_state'), /Max-Age=0/);
  assert.match(cookieLine(flow.done, 'subcrew_last_signin'), /^subcrew_last_signin=github; Path=\/; SameSite=Lax; Max-Age=31536000; Secure$/);
  const person = await me(flow.session);
  assert.equal(person.email, 'kim@example.com');
  assert.equal(person.role, 'member');
  assert.equal(person.has_password, true, 'her password still works');
  assert.ok(fake.seen.filter(({ path: route }) => route.startsWith('/github/user')).every(({ userAgent }) => userAgent === 'Subcrew'));
});

test('the state must come back to the same browser, once, for the same provider', async () => {
  const take = async (provider, profile) => {
    fake.setProfile(provider, profile);
    const start = await call(web, 'GET', `/api/login/${provider}`);
    const authorize = await getRaw(start.headers.location);
    const back = new URL(authorize.headers.location);
    neverLogged.push(back.searchParams.get('code'));
    return { cookie: cookieNamed(start, 'ar_signin_state'), path: back.pathname + back.search, back };
  };
  const one = await take('github', github('kim@example.com'));
  assert.equal((await call(web, 'GET', one.path)).headers.location, refused('state'), 'no cookie');
  assert.equal((await call(web, 'GET', one.path, { cookie: one.cookie })).headers.location, refused('state'), 'used once');

  const two = await take('github', github('kim@example.com'));
  const three = await take('github', github('kim@example.com'));
  assert.equal((await call(web, 'GET', two.path, { cookie: three.cookie })).headers.location, refused('state'), "another flow's cookie");
  const onGoogle = `/api/login/google/callback${three.back.search}`;
  assert.equal((await call(web, 'GET', onGoogle, { cookie: three.cookie })).headers.location, refused('state', 'google'), 'another provider');

  assert.equal((await providerSignIn('github', null)).location, refused('denied'), 'cancelled at GitHub');

  // GitHub refuses the code when the saved secret is wrong: the log says which step failed, never the code.
  await call(web, 'PUT', '/api/settings/sign-in/github', { cookie: owner, body: { client_secret: 'gh-secret-wrong-one' } });
  assert.equal((await providerSignIn('github', github('kim@example.com'))).location, refused('failed'));
  assert.match(web.output(), /GitHub sign-in failed: the code was not accepted \(200 bad_verification_code\)/);
  await call(web, 'PUT', '/api/settings/sign-in/github', { cookie: owner, body: { client_secret: GITHUB.secret } });
  assert.equal((await providerSignIn('github', github('kim@example.com'))).location, '/');
});

test('sign-ins are started on the web address, and one network starts at most 20 at a time', async () => {
  // Started on another address of this server: moved to the web address first (once), so the state cookie comes back.
  const elsewhere = await call(web, 'GET', '/api/login/github?invite=abc', { headers: { Host: '127.0.0.1' } });
  assert.equal(elsewhere.status, 302);
  assert.equal(elsewhere.headers.location, `${ORIGIN}/api/login/github?invite=abc&moved=1`);
  assert.equal(cookieLine(elsewhere, 'ar_signin_state'), '');
  const again = await call(web, 'GET', '/api/login/github?moved=1', { headers: { Host: '127.0.0.1' } });
  assert.ok(again.headers.location.startsWith(fake.base), 'never moved twice');

  // An IPv6 network (/64) counts as one address: one home or phone usually has a whole one.
  const from = (ip) => call(web, 'GET', '/api/login/github', { headers: { 'X-Forwarded-For': ip } });
  for (let i = 1; i <= 20; i += 1) assert.ok((await from(`2001:db8:5:6::${i.toString(16)}`)).headers.location.startsWith(fake.base), i);
  assert.equal((await from('2001:db8:5:6:ffff:1:2:3')).headers.location, refused('busy'));
  assert.equal((await from('2001:0db8:0005:0006::99')).headers.location, refused('busy'), 'written out in full');
  assert.ok((await from('2001:db8:5:7::1')).headers.location.startsWith(fake.base), 'another network');
});

test('who may join decides about new people, and the main owner is found only by its own verified email', async () => {
  const count = userCount();
  assert.equal((await providerSignIn('github', github('new@example.com'))).location, refused('no_account'));
  await invite('invited@example.com', 'member');
  assert.equal((await providerSignIn('github', github('invited@example.com'))).location, refused('use_invite'));
  assert.equal((await providerSignIn('github', { emails: [{ email: 'kim@example.com', primary: true, verified: false }] })).location, refused('no_email'));
  // The main owner has no email yet, so no GitHub or Google account can reach it.
  assert.equal((await providerSignIn('github', github('owner@example.test'))).location, refused('no_account'));
  assert.equal(userCount(), count, 'nobody new');

  // Anyone with the address: a new Member, with no password.
  assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner, body: { mode: 'open' } })).status, 200);
  const fresh = await providerSignIn('github', github('fresh@example.com', { name: '  Fresh   Person ' }));
  assert.equal(fresh.location, '/');
  assert.deepEqual(await me(fresh.session), {
    id: count + 1, name: 'Fresh Person', email: 'fresh@example.com', role: 'member', needs_email: false, main_owner: false, has_password: false,
    email_proven: true,
  });
  // Its "password" matches nothing.
  assert.equal((await call(web, 'POST', '/api/login', { body: { email: 'fresh@example.com', password: '!' } })).status, 401);
  // A main owner without an email is never matched, even with sign-up open: that is a new Member.
  const stranger = await providerSignIn('github', github('owner@example.test'));
  assert.equal((await me(stranger.session)).role, 'member');
  withDb((db) => db.prepare('DELETE FROM users WHERE email = ?').run('owner@example.test'));

  // The main owner's first email needs their password: a signed-in browser alone can't add one.
  const noPassword = await call(web, 'PATCH', '/api/me', { cookie: owner, body: { email: 'owner@example.test' } });
  assert.equal(noPassword.status, 400);
  assert.equal(noPassword.json.error, 'The current password is not right.');
  assert.equal((await me(owner)).email, null);
  // Once the main owner adds the email, only a verified one finds it. That email was only typed here, so the first time
  // the owner's password is asked for once; after that Google signs in.
  const added = await call(web, 'PATCH', '/api/me', { cookie: owner, body: { email: 'owner@example.test', current_password: ownerPassword } });
  assert.equal(added.status, 200, added.text);
  assert.equal((await providerSignIn('github', { emails: [{ email: 'owner@example.test', primary: true, verified: false }] })).location, refused('no_email'));
  assert.equal((await call(web, 'PUT', '/api/settings/sign-in/google', { cookie: owner, body: { on: true } })).json.google.on, true);
  assert.equal((await providerSignIn('google', google('owner@example.test', false))).location, refused('no_email', 'google'));
  const first = await providerSignIn('google', google('Owner@Example.test'));
  assert.equal(first.location, refused('link_first', 'google'));
  assert.equal(first.session, '', 'not signed in yet');
  const waiting = cookieNamed(first.done, 'ar_signin_link');
  neverLogged.push(waiting.split('=')[1]);
  const linked = await call(web, 'POST', '/api/login', { cookie: waiting, body: { email: 'owner@example.test', password: ownerPassword } });
  assert.equal(linked.status, 200, linked.text);
  assert.match(cookieLine(linked, 'ar_signin_link'), /^ar_signin_link=; Path=\/api\/login; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/);
  const mainOwner = await providerSignIn('google', google('Owner@Example.test'));
  assert.equal(mainOwner.location, '/');
  assert.equal((await me(mainOwner.session)).main_owner, true);
  assert.match(cookieLine(mainOwner.done, 'subcrew_last_signin'), /^subcrew_last_signin=google;/);

  // Nobody new: people with accounts still get in.
  assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner, body: { mode: 'closed' } })).status, 200);
  assert.equal((await providerSignIn('google', google('late@example.com'))).location, refused('closed', 'google'));
  assert.equal((await providerSignIn('github', github('kim@example.com'))).location, '/');
  assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner, body: { mode: 'invite' } })).status, 200);
});

test('an invite accepted with GitHub or Google needs its own email, verified there, and gives the role of the invite', async () => {
  const sam = await invite('sam@example.com', 'owner');
  const token = tokenOf(sam.link);
  const wrong = await providerSignIn('github', github('other@example.com'), { query: `?invite=${token}` });
  assert.equal(wrong.location, refused('invite_mismatch', 'github', `/invite/${token}`));
  assert.equal((await call(web, 'GET', `/api/invites/${token}`)).status, 200, 'the invite still works');
  const accepted = await providerSignIn('github', github('sam@example.com'), { query: `?invite=${token}` });
  assert.equal(accepted.location, '/');
  const person = await me(accepted.session);
  assert.equal(person.role, 'owner');
  assert.equal(person.email, 'sam@example.com');
  assert.equal((await call(web, 'GET', `/api/invites/${token}`)).status, 404, 'used');
  assert.equal(withDb((db) => db.prepare('SELECT used_by FROM invites WHERE email = ?').get('sam@example.com').used_by), person.id);

  const lee = await invite('lee@example.com', 'member');
  const leeIn = await providerSignIn('google', google('lee@example.com'), { query: `?invite=${tokenOf(lee.link)}` });
  assert.equal((await me(leeIn.session)).role, 'member');

  const bad = 'x'.repeat(43);
  assert.equal((await call(web, 'GET', `/api/login/github?invite=${bad}`)).headers.location, refused('invite_used', 'github', `/invite/${bad}`));
});

test('email: the owner sets it up and sends a test email; it is used only once it is on', async () => {
  const saved = await call(web, 'PUT', '/api/settings/mail', {
    cookie: owner, body: { host: '127.0.0.1', port: String(smtp.port), user: 'mailer@example.com', password: 'abcd efgh ijkl mnop', from: 'subcrew@example.com' },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.doesNotMatch(saved.text, new RegExp(SMTP_PASSWORD));
  assert.deepEqual(saved.json.mail, {
    host: '127.0.0.1', port: smtp.port, user: 'mailer@example.com', password_saved: true, password_ends: 'mnop', from: 'subcrew@example.com', ready: true, on: false,
  });
  // The saved app password never goes to another mail server: changing the server, port or user name needs it again.
  for (const body of [{ host: 'smtp.evil.example.com' }, { port: '2525' }, { user: 'someone@example.com' }, { host: 'Smtp.Evil.Example.com', from: 'a@example.com' }]) {
    const moved = await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body });
    assert.equal(moved.status, 400, JSON.stringify(body));
    assert.equal(moved.json.error, 'Enter the app password again to change the mail server, port or user name.');
  }
  const same = await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { host: '127.0.0.1', port: String(smtp.port), user: 'mailer@example.com', from: 'subcrew@example.com' } });
  assert.equal(same.status, 200, 'the same values, without the password, are fine');
  assert.deepEqual(same.json.mail, saved.json.mail);
  const short = await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { password: 'short' } });
  assert.equal(short.status, 400);
  assert.equal(short.json.error, 'An app password has at least 8 characters. For Gmail it has 16 letters.');
  const check = await call(web, 'POST', '/api/settings/mail/test', { cookie: owner, body: { to: 'owner@example.test' } });
  assert.equal(check.status, 200, check.text);
  assert.match(check.json.message, /^Sent to owner@example\.test\./);
  const testMail = await smtp.waitFor(1);
  assert.equal(testMail.subject, 'Subcrew test email');
  assert.equal(testMail.from, 'subcrew@example.com');
  assert.deepEqual(testMail.to, ['owner@example.test']);
  assert.match(testMail.text, /This is a test email from Subcrew at agents\.example\.test\./);

  // Still off: invites are not emailed and the sign-in page offers no links.
  const quiet = await invite('quiet@example.com', 'member');
  assert.equal(quiet.emailed, undefined);
  assert.equal((await call(web, 'GET', '/api/login/options')).json.mail, false);

  assert.equal((await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { on: true } })).json.mail.on, true);
  assert.equal((await call(web, 'GET', '/api/login/options')).json.mail, true);
  const mia = await invite('mia@example.com', 'member');
  assert.equal(mia.emailed, true);
  const inviteMail = await smtp.waitFor(2);
  assert.deepEqual(inviteMail.to, ['mia@example.com']);
  assert.match(inviteMail.subject, /invited you to Subcrew$/);
  assert.ok(inviteMail.text.includes(mia.link), 'the email holds the same link');
  assert.match(inviteMail.text, /as a Member\.[\s\S]*works for 7 days, once/);

  const kimId = withDb((db) => db.prepare('SELECT id FROM users WHERE email = ?').get('kim@example.com').id);
  const reset = await call(web, 'POST', `/api/people/${kimId}/reset-link`, { cookie: owner, body: {} });
  assert.equal(reset.json.emailed, true);
  neverLogged.push(tokenOf(reset.json.link));
  const resetMail = await smtp.waitFor(3);
  assert.deepEqual(resetMail.to, ['kim@example.com']);
  assert.ok(resetMail.text.includes(reset.json.link));
  assert.match(resetMail.text, /works for 24 hours, once/);

  // A wrong app password: the owner sees why, and still gets the link to copy. The mail server repeats the AUTH string
  // it was sent; that never reaches the owner or the log.
  const wrongAuth = Buffer.from('\0mailer@example.com\0zzzzzzzzzzzzzzzz').toString('base64');
  neverLogged.push(wrongAuth, 'zzzzzzzzzzzzzzzz');
  await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { password: 'zzzzzzzzzzzzzzzz' } });
  const failed = await call(web, 'POST', '/api/settings/mail/test', { cookie: owner, body: { to: 'owner@example.test' } });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.error, 'The mail server did not accept the user name and password (535 5.7.8 Username and Password not accepted for AUTH PLAIN [hidden]).');
  const problem = (await settings()).mail.last_problem;
  assert.deepEqual(problem, { ok: false, at: problem.at, reason: 'The mail server refused the user name or app password.' });
  assert.ok(Number.isFinite(Date.parse(problem.at)));
  assert.deepEqual(withDb((db) => JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'mail_last_attempt'").get().value)), problem);
  assert.doesNotMatch(JSON.stringify(problem), /@|https?:\/\/|zzzzzzzzzzzzzzzz/);
  const unsent = await invite('noah@example.com', 'member');
  assert.equal(unsent.emailed, false);
  assert.match(unsent.email_error, /did not accept the user name and password/);
  assert.ok(!unsent.email_error.includes(wrongAuth));
  assert.match(unsent.link, /^https:\/\/agents\.example\.test\/invite\/[A-Za-z0-9_-]{43}$/);
  assert.equal((await settings()).mail.last_problem.reason, problem.reason);
  await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { password: SMTP_PASSWORD } });
  assert.ok((await settings()).mail.last_problem, 'saving settings does not change the last result');
  assert.equal((await call(web, 'POST', '/api/settings/mail/test', { cookie: owner, body: { to: 'owner@example.test' } })).status, 200);
  assert.equal((await settings()).mail.last_problem, undefined);
  assert.equal(withDb((db) => JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'mail_last_attempt'").get().value)).ok, true);
});

test('"Forgot password?" and "Email me a sign-in link": 15 minutes, once, 45 seconds apart, and the same answer for every email', async () => {
  const before = smtp.messages.length;
  const asked = await call(web, 'POST', '/api/login/email-link', { body: { email: 'Kim@Example.com', purpose: 'reset' } });
  assert.equal(asked.status, 200, asked.text);
  assert.deepEqual(asked.json, { ok: true, wait: 45, minutes: 15 });
  const resetMail = await smtp.waitFor(before + 1);
  assert.deepEqual(resetMail.to, ['kim@example.com']);
  assert.match(resetMail.text, /The link works for 15 minutes, once:/);
  const resetLink = resetMail.text.match(/https:\/\/agents\.example\.test\/reset\/([A-Za-z0-9_-]{43})/);
  assert.ok(resetLink, resetMail.text);
  neverLogged.push(resetLink[1]);
  const expires = withDb((db) => db.prepare('SELECT expires_at, created_by FROM reset_links WHERE token_hash IS NOT NULL ORDER BY id DESC LIMIT 1').get());
  assert.equal(expires.created_by, null);
  assert.ok(Math.abs(Date.parse(expires.expires_at) - Date.now() - 15 * 60_000) < 60_000);
  const owners = await call(web, 'GET', `/api/reset/${resetLink[1]}`);
  assert.equal(owners.json.email, 'kim@example.com');
  const changed = await call(web, 'POST', `/api/reset/${resetLink[1]}`, { body: { password: 'kim new password 2' } });
  assert.equal(changed.status, 200);
  await signIn(web, { email: 'kim@example.com', password: 'kim new password 2' });

  const again = await call(web, 'POST', '/api/login/email-link', { body: { email: 'kim@example.com', purpose: 'signin' } });
  assert.equal(again.status, 429);
  assert.ok(again.json.wait >= 1 && again.json.wait <= 45);
  assert.match(again.json.error, /^You can send another link in \d+ seconds\.$/);

  // An email with no account gets the same answer, and nothing is sent.
  const nobody = await call(web, 'POST', '/api/login/email-link', { body: { email: 'nobody@example.com', purpose: 'reset' } });
  assert.deepEqual(nobody.json, asked.json);
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'x', purpose: 'reset' } })).status, 400);
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'a@example.com', purpose: 'other' } })).status, 400);

  // A sign-in link opens a page; only its button signs in, once.
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'fresh@example.com', purpose: 'signin' } })).status, 200);
  const linkMail = await smtp.waitFor(before + 2);
  assert.deepEqual(linkMail.to, ['fresh@example.com']);
  assert.equal(linkMail.subject, 'Your Subcrew sign-in link');
  const signInLink = linkMail.text.match(/https:\/\/agents\.example\.test\/login\/link\/([A-Za-z0-9_-]{43})/);
  assert.ok(signInLink, linkMail.text);
  neverLogged.push(signInLink[1]);
  assert.equal(smtp.messages.length, before + 2, 'nothing went to nobody@example.com');
  const page = await call(web, 'GET', `/login/link/${signInLink[1]}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /<title>Sign in · Subcrew<\/title>/);
  assert.deepEqual((await call(web, 'GET', `/api/login/link/${signInLink[1]}`)).json, { email: 'fresh@example.com' }, 'no password asked');
  assert.equal((await call(web, 'GET', `/api/login/link/${signInLink[1]}`)).status, 200, 'opening it does not use it up');
  const used = await call(web, 'POST', `/api/login/link/${signInLink[1]}`, { body: {} });
  assert.equal(used.status, 200);
  assert.equal((await me(cookieNamed(used, 'ar_session'))).email, 'fresh@example.com');
  assert.equal((await call(web, 'POST', `/api/login/link/${signInLink[1]}`, { body: {} })).status, 404);

  // Past its 15 minutes, a link no longer works.
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'sam@example.com', purpose: 'signin' } })).status, 200);
  const late = (await smtp.waitFor(before + 3)).text.match(/\/login\/link\/([A-Za-z0-9_-]{43})/)[1];
  neverLogged.push(late);
  withDb((db) => db.prepare('UPDATE sign_in_links SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString()));
  assert.equal((await call(web, 'GET', `/api/login/link/${late}`)).status, 404);

  // With email off again, nothing is sent and the sign-in page offers no links.
  assert.equal((await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { on: false } })).json.mail.on, false);
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'mia@example.com', purpose: 'reset' } })).status, 409);
});

test("an account someone made with another person's email is not handed to them: its password once, an emailed link or a signed-in browser proves the email", async () => {
  // While anyone with the address may join, anyone can type anyone's email.
  assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner, body: { mode: 'open' } })).status, 200);
  const typed = await call(web, 'POST', '/api/signup', { body: { name: 'Not Rae', email: 'rae@example.com', password: 'typed by someone 1' } });
  assert.equal(typed.status, 200, typed.text);
  const typedSession = cookieNamed(typed, 'ar_session');
  assert.equal((await call(web, 'PUT', '/api/signup', { cookie: owner, body: { mode: 'invite' } })).status, 200);
  const raeId = withDb((db) => db.prepare('SELECT id, email_proven_at FROM users WHERE email = ?').get('rae@example.com')).id;
  const proven = () => withDb((db) => db.prepare('SELECT email_proven_at FROM users WHERE id = ?').get(raeId).email_proven_at);
  assert.equal(proven(), null, 'a typed email is not proven');

  // GitHub has verified rae@example.com for Rae: she is not signed in to that account. Its password is asked for once.
  const first = await providerSignIn('github', github('rae@example.com'));
  assert.equal(first.location, refused('link_first'));
  assert.equal(first.session, '', 'not signed in');
  const waiting = cookieLine(first.done, 'ar_signin_link');
  for (const part of ['HttpOnly', 'SameSite=Lax', 'Path=/api/login', 'Max-Age=600', 'Secure']) assert.ok(waiting.includes(part), part);
  const link = waiting.split(';')[0];
  neverLogged.push(link.split('=')[1]);
  // A wrong password links nothing, and neither does signing in to another account in that browser.
  assert.equal((await call(web, 'POST', '/api/login', { cookie: link, body: { email: 'rae@example.com', password: 'a guess at it' } })).status, 401);
  const other = await call(web, 'POST', '/api/login', { cookie: link, body: { email: 'kim@example.com', password: 'kim new password 2' } });
  assert.equal(other.status, 200, other.text);
  assert.equal(cookieLine(other, 'ar_signin_link'), '', 'still waiting');
  assert.equal(proven(), null);
  assert.equal((await providerSignIn('github', github('rae@example.com'))).location, refused('link_first'));

  // Rae doesn't know that password. "Forgot password?" emails a reset link to her alone: it proves her email, and the
  // password someone else typed stops working, with every browser signed in to the account.
  assert.equal((await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { on: true } })).json.mail.on, true);
  let sent = smtp.messages.length;
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'rae@example.com', purpose: 'reset' } })).status, 200);
  const reset = (await smtp.waitFor(sent + 1)).text.match(/\/reset\/([A-Za-z0-9_-]{43})/)[1];
  neverLogged.push(reset);
  assert.equal((await call(web, 'POST', `/api/reset/${reset}`, { body: { password: 'rae own password 3' } })).status, 200);
  assert.ok(proven());
  assert.equal((await call(web, 'GET', '/api/me', { cookie: typedSession })).status, 401);
  assert.equal((await call(web, 'POST', '/api/login', { body: { email: 'rae@example.com', password: 'typed by someone 1' } })).status, 401);
  const rae = await providerSignIn('github', github('rae@example.com'));
  assert.equal(rae.location, '/');
  assert.equal((await me(rae.session)).email, 'rae@example.com');

  // A new email is not proven: GitHub asks for the password once more, and the right one links it.
  const changed = await call(web, 'PATCH', '/api/me', { cookie: rae.session, body: { email: 'rae.new@example.com', current_password: 'rae own password 3' } });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(proven(), null);
  const second = await providerSignIn('github', github('rae.new@example.com'));
  assert.equal(second.location, refused('link_first'));
  const relink = cookieNamed(second.done, 'ar_signin_link');
  neverLogged.push(relink.split('=')[1]);
  const right = await call(web, 'POST', '/api/login', { cookie: relink, body: { email: 'rae.new@example.com', password: 'rae own password 3' } });
  assert.equal(right.status, 200, right.text);
  assert.match(cookieLine(right, 'ar_signin_link'), /Max-Age=0/);
  assert.ok(proven());
  assert.equal((await providerSignIn('github', github('rae.new@example.com'))).location, '/');

  // A browser already signed in to the account proves it too.
  assert.equal((await call(web, 'PATCH', '/api/me', { cookie: rae.session, body: { email: 'rae@example.com', current_password: 'rae own password 3' } })).status, 200);
  assert.equal(proven(), null);
  const signedIn = await providerSignIn('github', github('rae@example.com'), { also: rae.session });
  assert.equal(signedIn.location, '/');
  assert.ok(proven());

  // And so does an emailed sign-in link. A Member's browser and the demo login's can ask for one and use it.
  assert.equal((await call(web, 'PATCH', '/api/me', { cookie: rae.session, body: { email: 'rae.link@example.com', current_password: 'rae own password 3' } })).status, 200);
  const kimNow = await signIn(web, { email: 'kim@example.com', password: 'kim new password 2' });
  const demo = await call(web, 'POST', '/api/guest-login', { cookie: owner, body: {} });
  const guest = await signIn(web, { password: demo.json.password });
  sent = smtp.messages.length;
  const asked = await call(web, 'POST', '/api/login/email-link', { cookie: kimNow, body: { email: 'rae.link@example.com', purpose: 'signin' } });
  assert.equal(asked.status, 200, asked.text);
  const token = (await smtp.waitFor(sent + 1)).text.match(/\/login\/link\/([A-Za-z0-9_-]{43})/)[1];
  neverLogged.push(token);
  assert.equal((await call(web, 'POST', '/api/login/email-link', { cookie: guest, body: { email: 'nobody.else@example.com', purpose: 'signin' } })).status, 200);
  const used = await call(web, 'POST', `/api/login/link/${token}`, { cookie: kimNow, body: {} });
  assert.equal(used.status, 200, used.text);
  assert.equal((await me(cookieNamed(used, 'ar_session'))).email, 'rae.link@example.com');
  assert.ok(proven());
  assert.equal((await providerSignIn('github', github('rae.link@example.com'))).location, '/');

  await call(web, 'DELETE', '/api/guest-login', { cookie: owner, body: {} });
  assert.equal((await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { on: false } })).json.mail.on, false);
});

test('links by email: one IPv6 network (/64) counts as one address, and a failed email names nobody in the log', async () => {
  assert.equal((await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { on: true } })).json.mail.on, true);
  const ask = (email, ip) => call(web, 'POST', '/api/login/email-link', { body: { email, purpose: 'reset' }, headers: { 'X-Forwarded-For': ip } });
  for (let i = 1; i <= 10; i += 1) assert.equal((await ask(`net${i}@example.com`, `2001:db8:a:b::${i.toString(16)}`)).status, 200, i);
  const busy = await ask('net11@example.com', '2001:db8:a:b:ffff:ffff:ffff:fffe');
  assert.equal(busy.status, 429);
  assert.equal(busy.json.error, 'Too many emails from this address. Try again later.');
  assert.equal((await ask('net12@example.com', '2001:0db8:000a:000b::77')).status, 429, 'written out in full');
  assert.equal((await ask('net13@example.com', '2001:db8:a:c::1')).status, 200, 'another network');

  // The mail server refuses an address and repeats it: the owner reads "the recipient", and so does the log.
  const gone = await invite('gone@example.com', 'member');
  assert.equal(gone.emailed, false);
  assert.equal(gone.email_error, 'Giving the recipient failed: the mail server answered 550 5.1.1 <the recipient>: Recipient address rejected: User unknown.');
  await waitForLog(/Could not send the invite email: Giving the recipient failed/);
  const accepted = await call(web, 'POST', `/api/invites/${tokenOf(gone.link)}/accept`, { body: { name: 'Gone', password: 'gone password 1' } });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'gone@example.com', purpose: 'signin' } })).status, 200);
  await waitForLog(/Could not send the sign-in link email: Giving the recipient failed: the mail server answered 550 5\.1\.1 <the recipient>/);
  assert.ok(!web.output().toLowerCase().includes('gone@example.com'), 'the log names nobody');
});

test('the main owner is emailed no link until their own email is proven: their test sign-in link proves it, in their own browser only', async () => {
  const mainId = withDb((db) => db.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get().id);
  const links = () => withDb((db) => db.prepare(`SELECT (SELECT COUNT(*) FROM reset_links WHERE user_id = ?)
    + (SELECT COUNT(*) FROM sign_in_links WHERE user_id = ?) AS n`).get(mainId, mainId).n);
  const moveTo = async (email) => {
    const moved = await call(web, 'PATCH', '/api/me', { cookie: owner, body: { email, current_password: ownerPassword } });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(moved.json.email_proven, false, 'an email that was only typed is not proven');
  };
  const nobody = (await call(web, 'POST', '/api/login/email-link', { body: { email: 'nobody.at.all@example.com', purpose: 'reset' } })).json;
  const before = links();
  const sent = smtp.messages.length;

  // Nothing goes to an email the main owner only typed, whoever asks, and the answer is the one every email gets.
  await moveTo('chief@example.test');
  assert.deepEqual((await call(web, 'POST', '/api/login/email-link', { body: { email: 'chief@example.test', purpose: 'reset' } })).json, nobody);
  await moveTo('chief.two@example.test');
  const own = await call(web, 'POST', '/api/login/email-link', { cookie: owner, body: { email: 'chief.two@example.test', purpose: 'signin' } });
  assert.deepEqual(own.json, nobody, 'not even from their own browser');
  // Lee's link is made after both were handled: they made none.
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'lee@example.com', purpose: 'reset' } })).status, 200);
  const leeMail = await smtp.waitFor(sent + 1);
  assert.deepEqual(leeMail.to, ['lee@example.com']);
  neverLogged.push(leeMail.text.match(/\/reset\/([A-Za-z0-9_-]{43})/)[1]);
  assert.equal(links(), before);
  assert.ok(smtp.messages.every(({ to }) => !to.some((address) => address.startsWith('chief'))));

  // A reset link emailed earlier (or to an email changed since) stops working as well.
  const old = 'o'.repeat(43);
  withDb((db) => db.prepare('INSERT INTO reset_links(token_hash, user_id, created_by, created_at, expires_at, emailed) VALUES (?, ?, NULL, ?, ?, 1)')
    .run(crypto.createHash('sha256').update(old).digest('hex'), mainId, new Date().toISOString(), new Date(Date.now() + 600_000).toISOString()));
  assert.equal((await call(web, 'GET', `/api/reset/${old}`)).status, 404);
  assert.equal((await call(web, 'POST', `/api/reset/${old}`, { body: { password: 'taken over 12345' } })).status, 404);
  // The main owner's password stays as it was.
  await signIn(web, { email: 'chief.two@example.test', password: ownerPassword });

  // Settings → Sign-in and email → "Send me a sign-in link": owners only, 45 seconds apart.
  await moveTo('boss@example.test');
  assert.equal((await me(owner)).email_proven, false);
  const kimNow = await signIn(web, { email: 'kim@example.com', password: 'kim new password 2' });
  assert.equal((await call(web, 'POST', '/api/settings/mail/test-link', { cookie: kimNow, body: {} })).status, 403);
  // Sending it needs the owner's password: a signed-in browser alone sends nothing. Wrong tries come from an address the
  // other calls don't use (they count with the wrong passwords at sign-in).
  const tries = { 'X-Forwarded-For': '192.0.2.57' };
  for (const body of [{}, { current_password: 'not the password' }]) {
    const unsent = await call(web, 'POST', '/api/settings/mail/test-link', { cookie: owner, body, headers: tries });
    assert.equal(unsent.status, 400, unsent.text);
    assert.equal(unsent.json.error, 'The current password is not right.');
  }
  assert.equal(smtp.messages.length, sent + 1, 'nothing was sent');
  const testLink = await call(web, 'POST', '/api/settings/mail/test-link', { cookie: owner, body: { current_password: ownerPassword } });
  assert.equal(testLink.status, 200, testLink.text);
  assert.equal(testLink.json.message, 'Sent to boss@example.test. Open the link in this browser within 15 minutes.');
  assert.ok(testLink.json.wait > 0 && testLink.json.wait <= 45);
  assert.ok(Math.abs(Date.parse(testLink.json.expires_at) - Date.now() - 15 * 60_000) < 60_000);
  const linkMail = await smtp.waitFor(sent + 2);
  assert.deepEqual(linkMail.to, ['boss@example.test']);
  assert.equal(linkMail.subject, 'Your Subcrew sign-in link');
  const token = linkMail.text.match(/\/login\/link\/([A-Za-z0-9_-]{43})/)[1];
  neverLogged.push(token);
  const again = await call(web, 'POST', '/api/settings/mail/test-link', { cookie: owner, body: { current_password: ownerPassword } });
  assert.equal(again.status, 429);
  assert.match(again.json.error, /^You can send another link in \d+ seconds\.$/);

  // Whoever else reads that mailbox gets nowhere: not signed in, or signed in as someone else, even with the password.
  // The link stays.
  assert.deepEqual((await call(web, 'GET', `/api/login/link/${token}`, { cookie: owner })).json, { email: 'boss@example.test', needs_password: true });
  for (const cookie of [undefined, kimNow]) {
    const opened = await call(web, 'GET', `/api/login/link/${token}`, { cookie });
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.json, { needs_password: true, open_elsewhere: true });
    assert.equal(cookieNamed(opened, 'ar_session'), '');
    const refused = await call(web, 'POST', `/api/login/link/${token}`, { cookie, body: { current_password: ownerPassword } });
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.json.error, 'This link proves your email. Open it in the browser where you are already signed in to Subcrew.');
    assert.equal(cookieNamed(refused, 'ar_session'), '');
  }
  // The main owner's own browser alone is not enough either: it takes their password.
  for (const body of [{}, { current_password: 'not the password' }]) {
    const refused = await call(web, 'POST', `/api/login/link/${token}`, { cookie: owner, body, headers: tries });
    assert.equal(refused.status, 400, refused.text);
    assert.equal(refused.json.error, 'That password is not right.');
    assert.equal(cookieNamed(refused, 'ar_session'), '');
  }
  assert.equal((await me(owner)).email_proven, false);
  // In the main owner's own browser, with their password, it proves the email.
  const proved = await call(web, 'POST', `/api/login/link/${token}`, { cookie: owner, body: { current_password: ownerPassword } });
  assert.equal(proved.status, 200, proved.text);
  assert.equal((await me(cookieNamed(proved, 'ar_session'))).email_proven, true);
  assert.equal((await me(owner)).email_proven, true);
  assert.equal((await call(web, 'GET', `/api/login/link/${token}`, { cookie: owner })).status, 404);

  // From then on "Forgot password?" reaches the main owner like anyone else.
  assert.equal((await call(web, 'POST', '/api/login/email-link', { body: { email: 'boss@example.test', purpose: 'reset' } })).status, 200);
  const resetMail = await smtp.waitFor(sent + 3);
  assert.deepEqual(resetMail.to, ['boss@example.test']);
  neverLogged.push(resetMail.text.match(/\/reset\/([A-Za-z0-9_-]{43})/)[1]);
  assert.equal((await call(web, 'PUT', '/api/settings/mail', { cookie: owner, body: { on: false } })).json.mail.on, false);
});

test('the voice assistant neither shows nor changes the sign-in and email settings', async () => {
  const keys = ['github_client_id', 'github_client_secret', 'github_signin', 'google_client_id', 'google_client_secret', 'google_signin',
    'smtp_host', 'smtp_port', 'smtp_user', 'smtp_password', 'smtp_from', 'mail_on', 'mail_last_attempt'];
  const voice = (name, args = {}) => call(web, 'POST', '/api/voice/tool', { cookie: owner, body: { name, arguments: args, session_id: 'signin-settings' } });
  const read = await voice('get_settings');
  assert.equal(read.status, 200, read.text);
  for (const key of keys) assert.ok(!(key in read.json.result.settings), key);
  assert.doesNotMatch(read.text, /fakegithubclient|googleusercontent|mailer@example\.com|smtp_|ShouldNeverLeak/);
  for (const [key, value] of [['smtp_host', 'smtp.evil.example.com'], ['smtp_user', 'eve@example.com'], ['github_signin', false], ['mail_on', true]]) {
    const proposed = await voice('propose_change', { changes: [{ type: 'settings', values: { [key]: value } }] });
    assert.equal(proposed.status, 400, key);
    assert.match(proposed.json.error, /is private or reserved and cannot be changed by voice/, key);
  }
});

test('no secret, code, token or link is in the logs, the backup or the database; removing a provider deletes its secret', async () => {
  const backup = await call(web, 'GET', '/api/backup', { cookie: owner });
  assert.equal(backup.status, 200);
  const zip = await yauzl.fromBufferPromise(backup.buffer, { lazyEntries: true });
  const entries = new Map();
  for await (const entry of zip.eachEntry()) {
    const chunks = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
    entries.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
  }
  for (const [name, text] of entries) {
    for (const secret of neverLogged) assert.ok(!text.includes(secret), `${name} holds a secret`);
    assert.doesNotMatch(text, /fakegithubclient|googleusercontent|mailer@example\.com/, name);
  }
  const backedUp = JSON.parse(entries.get('settings.json'));
  for (const key of ['github_client_id', 'github_client_secret', 'github_signin', 'google_client_secret', 'smtp_host', 'smtp_password', 'mail_on']) {
    assert.ok(!(key in backedUp), key);
  }
  const leftOut = JSON.parse(entries.get('manifest.json')).left_out.secrets.map(({ name }) => name);
  for (const name of ['github_client_secret', 'google_client_secret', 'smtp_password', 'sign_in_links']) assert.ok(leftOut.includes(name), name);

  const data = path.join(web.dir, 'data');
  assert.equal(fs.readFileSync(path.join(data, 'github-client-secret.key'), 'utf8'), GITHUB.secret);
  assert.equal(fs.readFileSync(path.join(data, 'smtp-password.key'), 'utf8'), SMTP_PASSWORD);
  for (const file of fs.readdirSync(data).filter((name) => /^app\.db/.test(name))) {
    const bytes = fs.readFileSync(path.join(data, file)).toString('latin1');
    for (const secret of [GITHUB.secret, GOOGLE.secret, SMTP_PASSWORD]) assert.ok(!bytes.includes(secret), `${file} holds a secret`);
  }

  const log = web.output();
  for (const secret of neverLogged) assert.ok(!log.includes(secret), 'the log holds a secret, code, token or link');
  assert.doesNotMatch(log, /fake-access-/);

  const removed = await call(web, 'DELETE', '/api/settings/sign-in/github', { cookie: owner, body: {} });
  assert.deepEqual({ ...removed.json.github, callback: undefined }, { client_id: '', secret_saved: false, secret_ends: '', ready: false, on: false, callback: undefined });
  assert.equal(fs.existsSync(path.join(data, 'github-client-secret.key')), false);
  assert.equal((await call(web, 'GET', '/api/login/options')).json.github, false);
  assert.equal((await call(web, 'GET', '/api/login/github')).headers.location, refused('off'));
  const failedMail = await call(web, 'POST', '/api/settings/mail/test', { cookie: owner, body: { to: 'gone@example.com' } });
  assert.equal(failedMail.status, 502);
  assert.equal((await settings()).mail.last_problem?.ok, false);
  const mailRemoved = await call(web, 'DELETE', '/api/settings/mail', { cookie: owner, body: {} });
  assert.deepEqual(mailRemoved.json.mail, { host: 'smtp.gmail.com', port: 587, user: '', password_saved: false, password_ends: '', from: '', ready: false, on: false });
  assert.equal(fs.existsSync(path.join(data, 'smtp-password.key')), false);
  assert.equal((await settings()).mail.last_problem, undefined);
  assert.equal(withDb((db) => db.prepare("SELECT value FROM settings WHERE key = 'mail_last_attempt'").get().value), '');
});
