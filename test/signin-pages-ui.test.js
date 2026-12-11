import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_LOGIN_OPTIONS, normalizeLoginOptions, pageRoute, getLoginOptions, signIn, getInvite, acceptInvite, getReset,
  resetPassword, createAccount, providerStartHtml, emailOnlyHtml, passwordStepHtml, sharedPasswordHtml, demoHtml,
  signupHtml, signupClosedHtml, inviteHtml, resetHtml, invalidLinkHtml, passwordHint, oauthHref, signInLinkHtml, useSignInLink, EMAIL_CONFIRMED_NOTICE,
} from '../public/js/signinPages.js';

const page = readFileSync(new URL('../public/login.html', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const options = (extra = {}) => ({ ...DEFAULT_LOGIN_OPTIONS, ...extra });
const error = (status, message) => Object.assign(new Error(message), { status });

function jsonResponse(body, status = 200) {
  return Response.json(body, { status });
}

test('the static shell is the approved Subcrew email-only page with the product picture and responsive layout', () => {
  assert.match(page, /<title>Sign in · Subcrew<\/title>/);
  assert.match(page, /Sign in to Subcrew/);
  assert.match(page, /Use the email and password you got from the owner of this Subcrew\./);
  assert.match(page, /<label for="email">Email<\/label>/);
  assert.match(page, /<label for="password">Password<\/label>/);
  assert.match(page, /aria-label="Show password"/);
  assert.match(page, /Hand off the work\. Keep control\./);
  assert.match(page, /Added the form and three tests\. Every test passes\./);
  for (const agent of ['claude', 'codex', 'kimi', 'antigravity', 'openrouter']) assert.match(page, new RegExp(`data-agent-icon="${agent}"`));
  assert.match(page, /id="signin-host"/);
  assert.doesNotMatch(page, /Enter the password you were given|Claude Agent Runner/);
  assert.match(styles, /@media \(max-width: 1023px\)[\s\S]*?\.signin-art \{ display: none; \}/);
  assert.match(styles, /@media \(max-width: 600px\)[\s\S]*?\.signin-btn, \.signin-back, \.signin-link, \.signin-edit, \.signin-shared-link \{ min-height: 44px; \}/);
  assert.match(styles, /--signin-art-glow: light-dark/);
});

test('S5 is email-only until the provider flags arrive, with optional demo, sign-up and shared-password choices', () => {
  const plain = emailOnlyHtml({ options: options() });
  assert.match(plain, /Use the email and password/);
  assert.match(plain, /No account yet\? Ask the owner for an invite\./);
  assert.doesNotMatch(plain, /GitHub|Google|Here for a demo\?|shared password/);
  const full = emailOnlyHtml({ options: options({ demo: true, signup: 'open', main_owner_needs_email: true }) });
  assert.match(full, /Here for a demo\?/);
  assert.match(full, /Open the view-only demo of Subcrew/);
  assert.match(full, /New to Subcrew\? <a href="\/signup">Create an account<\/a>/);
  assert.match(full, /id="shared-open" type="button">Sign in with the shared password/);
  assert.match(full, /Forgot password\?/);
  assert.match(full, /Ask the owner of this Subcrew for a reset link\./);
});

test('S1 and S2 show only enabled providers, then email, and preserve the OAuth continuation', () => {
  const continuation = '/oauth/authorize?client_id=one&state=two';
  const html = providerStartHtml({ options: options({ github: true, google: true, signup: 'open' }), continuation });
  assert.match(html, /Continue with GitHub/);
  assert.match(html, /Continue with Google/);
  assert.match(html, /class="signin-or"/);
  assert.match(html, /Continue with email/);
  assert.match(html, /Your AI coding agents, in one place\./);
  assert.ok(html.indexOf('Continue with GitHub') < html.indexOf('Continue with email'));
  assert.equal(oauthHref('github', continuation), '/api/login/github?continue=%2Foauth%2Fauthorize%3Fclient_id%3Done%26state%3Dtwo');
  const googleOnly = providerStartHtml({ options: options({ google: true }) });
  assert.doesNotMatch(googleOnly, /Continue with GitHub/);
  assert.match(googleOnly, /Continue with Google/);
});

test('S3 and S4 keep the email, mark the password red and put wrong-password and 429 text in an alert', () => {
  const wrong = passwordStepHtml({ options: options(), email: 'alex@example.com', error: error(401, 'That password is not right.') });
  assert.match(wrong, /Enter your password/);
  assert.match(wrong, /Welcome back\. One more step\./);
  assert.match(wrong, /value="alex@example\.com" readonly/);
  assert.match(wrong, /id="edit-email" type="button">Edit/);
  assert.match(wrong, /class="signin-alert" role="alert"/);
  assert.match(wrong, /<b>That password is not right\.<\/b> Try again\./);
  assert.doesNotMatch(wrong, /get a sign-in link/);
  assert.match(wrong, /class="signin-input bad"/);
  assert.match(wrong, /aria-invalid="true"/);
  assert.match(wrong, /After 8 wrong tries, this address waits 15 minutes\./);
  assert.equal((wrong.match(/autofocus/g) ?? []).length, 1, 'only the password gets focus');

  const mail = passwordStepHtml({ options: options({ mail: true }), email: 'alex@example.com', error: error(401, 'wrong') });
  assert.match(mail, /Try again, or get a sign-in link by email\./);
  const held = emailOnlyHtml({ options: options(), email: 'alex@example.com', error: error(429, 'Too many wrong passwords. Try again in 15 minutes.') });
  assert.match(held, /role="alert"[\s\S]*Too many wrong passwords\. Try again in 15 minutes\./);
  assert.doesNotMatch(held, /<b>That password is not right\./);
  assert.match(held, /class="signin-input bad"/);
});

test('the shared-password and S9 demo forms contain no email field and show their exact copy', () => {
  const shared = sharedPasswordHtml({});
  assert.match(shared, /<label for="password">Shared password<\/label>/);
  assert.doesNotMatch(shared, /name="email"/);
  const demo = demoHtml({});
  assert.match(demo, /Open the demo/);
  assert.match(demo, /View only/);
  assert.match(demo, /<label for="demo-password">Demo password<\/label>/);
  assert.match(demo, /See the real Subcrew with live projects\. Nothing you do is saved\./);
  assert.match(demo, /It is in the message with your demo link\./);
  assert.match(demo, /Look at every project, chat, plan and the spending page\./);
  assert.match(demo, /Ask the voice assistant anything\. It can preview changes; nothing is saved\./);
  assert.match(demo, /Downloads and keys are off\./);
  assert.doesNotMatch(demo, /name="email"/);
});

test('login requests use the Part 1 JSON shape: shared sign-in keeps continue and demo stays password-only', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    return jsonResponse({ ok: true, needs_email: false });
  };
  await signIn({ email: 'alex@example.com', password: 'fixture password', continuation: '/oauth/authorize?state=one' }, fetcher);
  await signIn({ password: 'shared fixture', continuation: '/oauth/authorize?state=one' }, fetcher);
  await signIn({ password: 'demo fixture' }, fetcher);
  assert.deepEqual(calls.map((call) => call.body), [
    { email: 'alex@example.com', password: 'fixture password', continue: '/oauth/authorize?state=one' },
    { password: 'shared fixture', continue: '/oauth/authorize?state=one' },
    { password: 'demo fixture' },
  ]);
  assert.ok(calls.every((call) => call.url === '/api/login' && call.init.method === 'POST'));
  const controller = readFileSync(new URL('../public/js/login.js', import.meta.url), 'utf8');
  assert.match(controller, /if \(form\.id === 'shared-form'\)[\s\S]*?signIn\(\{ password, continuation \}\)/);
  assert.match(controller, /if \(form\.id === 'demo-form'\)[\s\S]*?signIn\(\{ password \}\)/);
});

test('today’s server or a network failure falls back to S5 without demo or provider choices', async () => {
  for (const fetcher of [async () => jsonResponse({ error: 'Please sign in again.' }, 401), async () => { throw new Error('offline'); }]) {
    assert.deepEqual(await getLoginOptions(fetcher), { ...DEFAULT_LOGIN_OPTIONS });
  }
  assert.deepEqual(normalizeLoginOptions({ github: 1, google: true, demo: 'yes', signup: 'unexpected', mail: true }), options({ google: true, mail: true }));
});

test('S6 is the create-account form without provider buttons, with the live 8-character hint', async () => {
  const html = signupHtml({});
  assert.match(html, /Create your account/);
  assert.match(html, /Use your email and a password\./);
  assert.doesNotMatch(html, /GitHub|Google/);
  assert.match(signupHtml({ options: options({ github: true }) }), /Start with GitHub or Google, or use your email\./);
  assert.match(html, /<label for="name">Your name<\/label>/);
  assert.match(html, /<label for="email">Email<\/label>/);
  assert.match(html, /<label for="password">Password<\/label>/);
  assert.match(html, /autocomplete="new-password" minlength="8"/);
  assert.match(html, /At least 8 characters/);
  assert.match(passwordHint(true), /class="signin-hint password-hint good"/);
  assert.match(passwordHint(true), /At least 8 characters: good\./);
  assert.doesNotMatch(html, /Sign up with|\/api\/login\/github|\/api\/login\/google/);
  assert.match(html, /Already have an account\? <a href="\/login">Sign in<\/a>/);
  assert.match(signupClosedHtml(), /New accounts need an invite from the owner\./);

  let call;
  await createAccount({ name: 'Alex Morgan', email: 'alex@example.com', password: 'fixture password' }, async (url, init) => {
    call = { url, body: JSON.parse(init.body) };
    return jsonResponse({ ok: true });
  });
  assert.deepEqual(call, { url: '/api/signup', body: { name: 'Alex Morgan', email: 'alex@example.com', password: 'fixture password' } });
});

test('on the invite page, “Accept with email and a password” opens the name and password form', async (t) => {
  const listeners = {};
  const center = { innerHTML: '', addEventListener: (type, fn) => { listeners[type] = fn; }, querySelector: () => null };
  const element = () => ({ textContent: '', classList: { toggle() {} }, setAttribute() {} });
  const expires = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const asked = [];
  globalThis.document = { title: '', querySelector: (selector) => (selector === '#signin-center' ? center : element()), querySelectorAll: () => [] };
  globalThis.location = { pathname: '/invite/tok123', search: '', host: 'subcrew.example' };
  globalThis.fetch = async (url) => {
    asked.push(url);
    return jsonResponse({ email: 'kim@example.com', role: 'member', inviter: 'Alex', expires_at: expires });
  };
  const realFetch = globalThis.fetch;
  t.after(() => { delete globalThis.document; delete globalThis.location; globalThis.fetch = realFetch; });
  await import('../public/js/login.js?invite-form-test');
  for (let i = 0; i < 50 && !center.innerHTML.includes('invite-show-form'); i++) await new Promise((resolve) => setImmediate(resolve));
  // The invite page also asks which ways in are on, for “Accept with GitHub” and “Accept with Google” (part 4).
  assert.deepEqual(asked, ['/api/invites/tok123', '/api/login/options']);
  assert.match(center.innerHTML, /id="invite-show-form"/);
  assert.doesNotMatch(center.innerHTML, /<form id="invite-form"/);
  listeners.click({ target: { closest: (selector) => (selector === '#invite-show-form' ? {} : null) } });
  assert.match(center.innerHTML, /<form id="invite-form"/);
  assert.match(center.innerHTML, /<label for="name">Your name<\/label>/);
});

test('S7 escapes invite details, explains the role and accepts with only name and password', async () => {
  const expires = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const invite = { email: 'alex+test@example.com', role: 'member', inviter: 'Berk <Owner>', expires_at: expires };
  const summary = inviteHtml({ invite });
  assert.match(summary, /Berk &lt;Owner&gt; invited you to Subcrew/);
  assert.match(summary, /This invite is for alex\+test@example\.com and works for 7 days\./);
  assert.match(summary, /Member/);
  assert.match(summary, /start agents, chat with them and change projects/);
  assert.match(summary, /Accept with email and a password/);
  assert.doesNotMatch(summary, /Accept with GitHub|Accept with Google/);
  const form = inviteHtml({ invite, showForm: true });
  assert.match(form, /<label for="name">Your name<\/label>/);
  assert.match(form, /autocomplete="new-password" minlength="8"/);
  assert.match(form, /Accept invite/);
  assert.match(form, /Not you\? Just ignore this invite\./);
  const owner = inviteHtml({ invite: { ...invite, role: 'owner' } });
  assert.match(owner, /Owner/);
  assert.match(owner, /manage everything/);

  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
    return jsonResponse(url.endsWith('/accept') ? { ok: true } : invite);
  };
  await getInvite('fixture/token', fetcher);
  await acceptInvite('fixture/token', { name: 'Alex', password: 'fixture password' }, fetcher);
  assert.deepEqual(calls, [
    { url: '/api/invites/fixture%2Ftoken', body: undefined },
    { url: '/api/invites/fixture%2Ftoken/accept', body: { name: 'Alex', password: 'fixture password' } },
  ]);
  assert.match(invalidLinkHtml('invite', 'This invite has expired or was already used. Ask the owner for a new one.'), /role="alert"/);
});

test('the reset page shows its email and new-password rules and uses the token only in the API address', async () => {
  const html = resetHtml({ email: 'alex@example.com', passwordValid: true });
  assert.match(html, /Choose a new password/);
  assert.match(html, /value="alex@example\.com" readonly/);
  assert.match(html, /aria-label="Show password"/);
  assert.match(html, /At least 8 characters: good\./);
  const withoutEmail = resetHtml({ email: null });
  assert.doesNotMatch(withoutEmail, /name="email"|id="email"/);
  assert.match(withoutEmail, /<label for="password">Password<\/label>/);
  assert.equal((withoutEmail.match(/autofocus/g) ?? []).length, 1);
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
    return jsonResponse(url === '/api/reset/fixture-token' && init.method === 'POST' ? { ok: true } : { email: 'alex@example.com' });
  };
  await getReset('fixture-token', fetcher);
  await resetPassword('fixture-token', 'new fixture password', fetcher);
  assert.deepEqual(calls, [
    { url: '/api/reset/fixture-token', body: undefined },
    { url: '/api/reset/fixture-token', body: { password: 'new fixture password' } },
  ]);
  assert.match(invalidLinkHtml('reset', 'This link has expired or was already used.'), /This link has expired or was already used\./);
});

test('an emailed sign-in link shows the confirmation form only in the main owner’s signed-in browser', async () => {
  const plain = signInLinkHtml({ email: 'kim@example.com' });
  assert.match(plain, /Sign in as <b>kim@example\.com<\/b> on this browser\.<\/p>/);
  assert.doesNotMatch(plain, /type="password"/);
  const proving = signInLinkHtml({ email: 'owner@example.com', linkNeedsPassword: true, error: error(400, 'That password is not right.') });
  assert.match(proving, /<h1 class="signin-title">Confirm your email<\/h1>/);
  assert.match(proving, /Type your Subcrew password once more to confirm <b>owner@example\.com<\/b>\. We ask twice to keep your account safe\./);
  assert.match(proving, /<label for="password">Your Subcrew password<\/label>/);
  assert.match(proving, /Not a Gmail, Google or app password\./);
  assert.match(proving, />Confirm my email<\/button>/);
  assert.match(proving, /name="password" type="password" autocomplete="current-password"/);
  assert.match(proving, /aria-invalid="true"/);
  assert.match(proving, /That password is not right\./);
  assert.doesNotMatch(proving, /Not you\?|Back to sign in/);
  const elsewhere = signInLinkHtml({ email: 'owner@example.com', linkNeedsPassword: true, linkOpenElsewhere: true });
  assert.match(elsewhere, /Open this link on your computer/);
  assert.match(elsewhere, /This link works only in the browser where you use Subcrew\./);
  assert.match(elsewhere, /Nothing was changed\./);
  assert.doesNotMatch(elsewhere, /<form|<input|owner@example\.com/);

  const token = 't'.repeat(43);
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return jsonResponse({ ok: true });
  };
  await useSignInLink(token, '', fetcher);
  await useSignInLink(token, 'owner secret', fetcher);
  assert.deepEqual(calls.map((call) => call.body), [{}, { current_password: 'owner secret' }]);
  assert.ok(calls.every((call) => call.url === `/api/login/link/${token}` && call.method === 'POST'));
  const controller = readFileSync(new URL('../public/js/login.js', import.meta.url), 'utf8');
  assert.match(controller, /if \(form\.id === 'link-form'\) submit\(form, \(\) => useSignInLink\(route\.token, value\('password'\)\)/);
  assert.match(controller, /state\.linkNeedsPassword = link\.needs_password === true;/);
  assert.match(controller, /state\.linkOpenElsewhere = link\.open_elsewhere === true;/);
});

test('only a successful email confirmation opens Sign-in and email with a pending success toast', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
    delete globalThis.sessionStorage;
    globalThis.fetch = realFetch;
  });
  for (const needsPassword of [true, false]) {
    const listeners = {};
    const center = { innerHTML: '', addEventListener: (type, fn) => { listeners[type] = fn; }, querySelector: () => null };
    const element = () => ({ textContent: '', classList: { toggle() {} }, setAttribute() {} });
    const redirects = [];
    const stored = new Map();
    globalThis.document = { title: '', querySelector: (selector) => selector === '#signin-center' ? center : element(), querySelectorAll: () => [] };
    globalThis.location = { pathname: '/login/link/fixture-token', search: '', host: 'subcrew.example', protocol: 'https:',
      replace: (target) => redirects.push(target) };
    globalThis.sessionStorage = { setItem: (key, value) => stored.set(key, value) };
    let refuse = needsPassword;
    globalThis.fetch = async (url, init) => {
      assert.equal(url, '/api/login/link/fixture-token');
      if (init.method === 'GET') return jsonResponse({ email: 'alex@example.com', needs_password: needsPassword });
      if (refuse) return jsonResponse({ error: 'That password is not right.' }, 400);
      return jsonResponse({ ok: true });
    };
    await import(`../public/js/login.js?confirm-link-${needsPassword}`);
    const nextTask = () => new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 50 && !center.innerHTML.includes('link-form'); i++) await nextTask();
    assert.match(center.innerHTML, /id="link-form"/);
    const form = { id: 'link-form', querySelector: (selector) => selector.startsWith('[name=') ? { value: 'fixture password' } : {} };
    const submit = () => listeners.submit({ target: form, preventDefault() {} });
    if (needsPassword) {
      submit();
      await nextTask();
      assert.match(center.innerHTML, /That password is not right\./);
      assert.deepEqual(redirects, []);
      assert.equal(stored.size, 0);
      refuse = false;
    }
    submit();
    await nextTask();
    assert.deepEqual(redirects, [needsPassword ? '/#/settings/sign-in' : '/']);
    assert.equal(stored.get(EMAIL_CONFIRMED_NOTICE), needsPassword ? '1' : undefined);
  }
});

test('page parsing never puts a token in markup', () => {
  assert.deepEqual(pageRoute('/invite/abc.def_123'), { page: 'invite', token: 'abc.def_123' });
  assert.deepEqual(pageRoute('/reset/abc%2Fdef'), { page: 'reset', token: 'abc/def' });
  assert.deepEqual(pageRoute('/signup'), { page: 'signup', token: '' });
  assert.deepEqual(pageRoute('/login'), { page: 'login', token: '' });
  assert.equal(inviteHtml({ invite: { inviter: 'Berk', email: 'a@example.com', role: 'member' } }).includes('abc.def_123'), false);
});
