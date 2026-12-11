import test from 'node:test';
import assert from 'node:assert/strict';
import { wireSignInSettings } from '../public/js/signinSettings.js';
import { setupBody, setupErrorStep, setupHtml } from '../public/js/signinSetup.js';
import { EMAIL_CONFIRMED_NOTICE } from '../public/js/signinPages.js';

const settingsUrl = '/api/settings/sign-in';
const confirmUrl = '/api/settings/mail/test-link';
const person = { id: 1, main_owner: true, email: 'alex@example.com', email_proven: false };
const origin = 'https://runner.example';
const provider = { client_id: '', secret_saved: false, ready: false, on: false };
const mail = { host: 'smtp.gmail.com', port: 587, user: 'mailer@example.com', password_saved: true, password_ends: 'mnop', from: '', ready: true, on: true };
const settings = {
  web_address: origin,
  github: { ...provider, callback: origin + '/api/login/github/callback' },
  google: { ...provider, callback: origin + '/api/login/google/callback' },
  mail,
};

function element(fields = {}) {
  const events = {};
  return {
    addEventListener(type, handler) { events[type] = handler; },
    fire(type, event = {}) { return events[type]({ preventDefault() {}, currentTarget: this, ...event }); },
    contains() { return false; },
    focus() {},
    setAttribute() {},
    removeAttribute() {},
    classList: { toggle() {} },
    isConnected: true,
    innerHTML: '',
    textContent: '',
    ...fields,
  };
}

function liveRegion() {
  const region = element({ announcements: [] });
  Object.defineProperty(region, 'textContent', {
    get: () => region.announcements.at(-1) ?? '',
    set: (text) => region.announcements.push(text),
  });
  return region;
}

function fixture({ me = person, data = settings, record, sendError, wait = 45, confirmationNotice = false } = {}) {
  const calls = [];
  const notices = [];
  const store = new Map(record ? [['subcrew-confirm-email-sent', JSON.stringify(record)]] : []);
  if (confirmationNotice) store.set(EMAIL_CONFIRMED_NOTICE, '1');
  const storage = {
    getItem: (key) => store.get(key),
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };
  const resendLabel = element();
  const resend = element({ querySelector: (selector) => selector === 'span' ? resendLabel : null });
  const live = liveRegion();
  const modalLive = liveRegion();
  const content = element();
  const card = element({ querySelector: (selector) => selector === '[data-signin-confirm]' ? resend : null });
  const button = element();
  const passwordError = element();
  const emailError = element();
  const form = element({
    elements: { email: { value: 'New@Example.com' }, current_password: element({ value: 'fixture password' }) },
    querySelector: (selector) => ({ 'button[type="submit"]': button, '#signin-password-error': passwordError, '#signin-email-error': emailError })[selector],
    reportValidity() { return Boolean(this.elements.current_password.value); },
  });
  const dialog = element({
    querySelector: (selector) => ({
      form, '[data-signin-eye]': element(), 'button[autofocus]': button,
      '[data-signin-confirm-status]': modalLive, '[data-signin-confirm-content]': content,
    })[selector],
    showModal() {},
    close() {},
    remove() { this.isConnected = modalLive.isConnected = false; },
  });
  const testButton = element();
  const row = () => element({ querySelector: () => element() });
  const rows = { github: row(), google: row(), mail: row() };
  const tip = element();
  const page = element({
    ownerDocument: { createElement: () => dialog },
    append() {},
    querySelector: (selector) => ({
      '#signin-email-card': card, '#signin-resend-status': live, '#signin-settings-message': element(),
      '#setting-github-signin': rows.github, '#setting-google-signin': rows.google, '#setting-mail': rows.mail,
      '#signin-setup-tip': tip, '[data-signin-test]': testButton,
    })[selector],
  });
  const root = element({ ownerDocument: { activeElement: null }, querySelector: () => page });
  async function request(method, url, body) {
    calls.push([method, url, body]);
    if (url === settingsUrl) return data;
    if (method === 'GET' && url === '/api/me') return me;
    if (method === 'PATCH' && url === '/api/me') return { ...me, email: body.email.toLowerCase() };
    if (url === confirmUrl && sendError) throw sendError;
    return { ok: true, message: 'Test sent.', wait };
  }
  const { load } = wireSignInSettings(root, { me, request, storage, notify: (...args) => notices.push(args) });
  const click = (match) => page.fire('click', { target: { closest: (selector) => selector === match ? testButton : null } });
  return { load, calls, notices, store, card, live, modalLive, content, resend, resendLabel, dialog, form, rows, tip, click, passwordError, setMe: (next) => { me = next; } };
}

test('the confirmation card appears only for the unconfirmed main owner once the mail settings are ready', async () => {
  for (const [me, ready, visible] of [
    [person, true, true], [{ ...person, email: null }, true, true],
    [person, false, false], [{ ...person, email_proven: true }, true, false], [{ ...person, main_owner: false }, true, false],
  ]) {
    const view = fixture({ me, data: { ...settings, mail: { ...mail, ready, on: false } } });
    await view.load();
    assert.equal(view.card.innerHTML.includes('Confirm my email'), visible);
  }
});

test('confirmation keeps the sent card and countdown through a reload, expires it, and clears it after confirmation', async () => {
  const view = fixture();
  await view.load();
  await view.click('[data-signin-confirm]');
  assert.match(view.dialog.innerHTML, /Your Subcrew password/);
  assert.match(view.dialog.innerHTML, /Not a Gmail or Google password, and not the app password\./);
  assert.doesNotMatch(view.dialog.innerHTML, /name="email"/);
  await view.form.fire('submit');
  assert.deepEqual(view.calls.filter(([method]) => method === 'POST' || method === 'PATCH'),
    [['POST', confirmUrl, { current_password: 'fixture password' }]]);
  assert.match(view.content.innerHTML, /Check your email/);
  assert.match(view.content.innerHTML, /not in the Gmail app, and tap the link within 15 minutes\./);
  assert.match(view.content.innerHTML, /<p class="signin-sent-note"><span class="signin-open-desktop">It won’t work from your phone or another browser\. <\/span>Nothing came\? Look in Spam, or send a new link in 45 seconds\.<\/p>/);
  assert.match(view.card.innerHTML, /Link sent to alex@example.com/);
  assert.match(view.resendLabel.textContent, /^Send a new link in \d+ s$/);
  assert.equal(view.resend.disabled, true);
  const record = JSON.parse([...view.store.values()][0]);
  assert.equal(record.email, person.email);
  assert.equal(record.expiresAt - record.at, 15 * 60_000);

  const reloaded = fixture({ record: { ...record, resendAt: Date.now() - 1 } });
  await reloaded.load();
  assert.match(reloaded.card.innerHTML, /Link sent to alex@example.com/);
  assert.equal(reloaded.resend.disabled, false);
  assert.equal(reloaded.resendLabel.textContent, 'Send a new link');
  reloaded.setMe({ ...person, email_proven: true });
  await reloaded.load();
  assert.equal(reloaded.card.innerHTML, '');
  assert.equal(reloaded.store.size, 0);
  assert.deepEqual(reloaded.notices, [['Your email is confirmed. “Forgot password?” now works for you.', 'success']]);

  const expired = fixture({ record: { ...record, expiresAt: Date.now() - 1 } });
  await expired.load();
  assert.match(expired.card.innerHTML, /Confirm my email/);
  assert.equal(expired.store.size, 0);
});

test('the tab that confirmed the address shows the success toast once on arrival', async () => {
  const view = fixture({ me: { ...person, email_proven: true }, confirmationNotice: true });
  await view.load();
  assert.equal(view.card.innerHTML, '');
  assert.deepEqual(view.notices, [['Your email is confirmed. “Forgot password?” now works for you.', 'success']]);
  assert.equal(view.store.has(EMAIL_CONFIRMED_NOTICE), false);
  await view.load();
  assert.equal(view.notices.length, 1);
});

test('the countdown changes visually and announces only when the link is sent and when resend is available', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const view = fixture();
  await view.load();
  await view.click('[data-signin-confirm]');
  await view.form.fire('submit');
  assert.match(view.dialog.innerHTML, /data-signin-confirm-status[^>]*aria-live="polite"/);
  assert.doesNotMatch(view.card.innerHTML, /aria-live|role="status"/);
  assert.match(view.card.innerHTML, /data-resend-width="Send a new link in 45 s"/);
  assert.equal(view.resendLabel.textContent, 'Send a new link in 45 s');
  assert.deepEqual(view.modalLive.announcements, ['Link sent to alex@example.com.']);
  t.mock.timers.tick(1000);
  assert.equal(view.resendLabel.textContent, 'Send a new link in 44 s');
  assert.deepEqual(view.modalLive.announcements, ['Link sent to alex@example.com.']);
  view.dialog.fire('cancel');
  t.mock.timers.tick(1000);
  assert.equal(view.resendLabel.textContent, 'Send a new link in 43 s');
  assert.deepEqual(view.live.announcements, []);
  t.mock.timers.tick(43_000);
  assert.equal(view.resendLabel.textContent, 'Send a new link');
  assert.equal(view.resend.disabled, false);
  await view.load();
  assert.deepEqual(view.live.announcements, ['You can send a new link now']);
});

test('a link that arrives after the wait still gets two distinct announcements', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const view = fixture({ wait: 0 });
  await view.load();
  await view.click('[data-signin-confirm]');
  await view.form.fire('submit');
  assert.equal(view.resend.disabled, false);
  assert.deepEqual(view.modalLive.announcements, ['Link sent to alex@example.com.']);
  t.mock.timers.tick(1000);
  assert.deepEqual(view.modalLive.announcements, ['Link sent to alex@example.com.', 'You can send a new link now']);
});

test('confirming without a Subcrew password sends no request', async () => {
  for (const email of [person.email, null]) {
    const view = fixture({ me: { ...person, email } });
    await view.load();
    const before = view.calls.length;
    await view.click('[data-signin-confirm]');
    assert.match(view.dialog.innerHTML, /name="current_password"[^>]+\brequired\b/);
    view.form.elements.current_password.value = '';
    await view.form.fire('submit');
    assert.equal(view.calls.length, before);
  }
});

test('confirmation saves a missing address with the Subcrew password before sending the link', async () => {
  const view = fixture({ me: { ...person, email: null } });
  await view.load();
  await view.click('[data-signin-confirm]');
  assert.ok(view.dialog.innerHTML.indexOf('Your email') < view.dialog.innerHTML.indexOf('Your Subcrew password'));
  await view.form.fire('submit');
  assert.deepEqual(view.calls.filter(([method]) => method === 'POST' || method === 'PATCH'), [
    ['PATCH', '/api/me', { email: 'New@Example.com', current_password: 'fixture password' }],
    ['POST', confirmUrl, { current_password: 'fixture password' }],
  ]);
  assert.match(view.content.innerHTML, /We sent a link to <b>new@example.com<\/b>/);
  assert.match(view.card.innerHTML, /Link sent to new@example.com/);
});

test('a confirmation refusal shows the server message at the password field', async () => {
  const view = fixture({ sendError: Object.assign(new Error('The current password is not right.'), { status: 400 }) });
  await view.load();
  await view.click('[data-signin-confirm]');
  await view.form.fire('submit');
  assert.equal(view.passwordError.textContent, 'The current password is not right.');
  assert.match(view.dialog.innerHTML, /aria-describedby="signin-password-hint signin-password-error"/);
  assert.match(view.card.innerHTML, /Confirm my email/);
  assert.equal(view.store.size, 0);
});

test('the settings rows show the right states, controls and descriptions', async () => {
  const missing = { ...mail, user: '', password_saved: false, ready: false, on: false };
  const fresh = fixture({ data: { ...settings, mail: missing } });
  await fresh.load();
  assert.equal(fresh.tip.hidden, false);
  for (const [key, hint] of [['github', /takes about 5 minutes/], ['google', /takes about 10 minutes/], ['mail', /easiest with Gmail/]]) {
    const html = fresh.rows[key].innerHTML;
    assert.match(html, /Not set up/);
    assert.match(html, hint);
    assert.match(html, />Set up<\/button>/);
    assert.doesNotMatch(html, /role="switch"|Change setup|Send me a test/);
  }

  const configured = fixture({ data: { ...settings, github: { ...provider, ready: true }, google: { ...provider, ready: true, on: true } } });
  await configured.load();
  assert.equal(configured.tip.hidden, true);
  assert.match(configured.rows.github.innerHTML, />Off<\/span>/);
  assert.match(configured.rows.github.innerHTML, /role="switch"[^>]+aria-label="Sign in with GitHub"[^>]+aria-describedby="setting-github-signin-description github-signin-state"/);
  assert.doesNotMatch(configured.rows.github.innerHTML, /checked/);
  assert.match(configured.rows.google.innerHTML, />Ready<\/span><span class="signin-state-action"><span class="signin-state-divider" aria-hidden="true">·<\/span><button[^>]*>Change setup<\/button>/);
  assert.match(configured.rows.google.innerHTML, /role="switch"[^>]+ checked/);
  assert.match(configured.rows.mail.innerHTML, /links go out from <b>mailer@example.com<\/b>\./);
  assert.match(configured.rows.mail.innerHTML, />Ready<\/span>.*Send me a test.*Change setup/s);
  assert.doesNotMatch(configured.rows.mail.innerHTML, /name="(?:user|password|host|port|from)"/);

  const problem = { ok: false, reason: 'The mail server could not be reached.' };
  const failed = fixture({ data: { ...settings, mail: { ...mail, from: 'sender@example.com', last_problem: problem } } });
  await failed.load();
  assert.match(failed.rows.mail.innerHTML, /from <b>sender@example.com<\/b>/);
  assert.match(failed.rows.mail.innerHTML, /signin-method-state failed/);
  assert.match(failed.rows.mail.innerHTML, /class="signin-failed-label"><i class="signin-state-dot"[^>]*><\/i><b>Last email failed:<\/b><\/span> The mail server could not be reached\./);
  assert.match(failed.rows.mail.innerHTML, /role="switch"[^>]+ checked/);
  const actions = [...failed.rows.mail.innerHTML.matchAll(/<span class="signin-state-action"><span class="signin-state-divider" aria-hidden="true">·<\/span><button[^>]*>([^<]+)<\/button><\/span>/g)];
  assert.deepEqual(actions.map(([, label]) => label), ['Send me a test', 'Change setup']);
  await failed.click('[data-signin-test]');
  assert.deepEqual(failed.calls.find(([method]) => method === 'POST'), ['POST', '/api/settings/mail/test', { to: person.email }]);

  for (const from of ['', 'sender@example.com']) {
    const off = fixture({ data: { ...settings, mail: { ...mail, from, on: false, last_problem: problem } } });
    await off.load();
    assert.ok(off.rows.mail.innerHTML.includes(`Turn it on to send invites and “Forgot password?” links from <b>${from || mail.user}</b>.`));
    assert.match(off.rows.mail.innerHTML, />Off<\/span>.*·.*Change setup/s);
    assert.doesNotMatch(off.rows.mail.innerHTML, /Last email failed|Send me a test|checked|Until you set this up/);
  }
});

test('Send me a test uses the owner address, or asks for one if the owner has none', async () => {
  const view = fixture();
  await view.load();
  await view.click('[data-signin-test]');
  assert.deepEqual(view.calls.filter(([method]) => method === 'POST'), [
    ['POST', '/api/settings/mail/test', { to: person.email }],
  ]);
  assert.deepEqual(view.notices, [['Test sent.']]);

  const noEmail = fixture({ me: { ...person, email: null } });
  await noEmail.load();
  await noEmail.click('[data-signin-test]');
  assert.match(noEmail.dialog.innerHTML, /Your email/);
  assert.ok(noEmail.calls.every(([method]) => method !== 'POST'));
  await noEmail.form.fire('submit');
  assert.deepEqual(noEmail.calls.filter(([method]) => method === 'POST'), [
    ['POST', '/api/settings/mail/test', { to: 'New@Example.com' }],
  ]);
});

test('setup dialogs target the approved pages, show only saved endings, and keep mail server fields in a closed disclosure', () => {
  const data = { ...settings, github: { ...settings.github, client_id: 'fixture-id', secret_saved: true, secret_ends: 'abcd' } };
  const github = setupHtml('github', data);
  assert.match(github, /https:\/\/github.com\/settings\/applications\/new/);
  assert.match(github, /Authorization callback URL/);
  assert.match(github, /<span>https:\/<\/span><wbr><span>\/<\/span><wbr><span>runner.example\/<\/span><wbr><span>api\/<\/span><wbr>/);
  assert.match(github, /data-copy="https:\/\/runner.example\/api\/login\/github\/callback"/);
  assert.match(github, /Saved · ends in abcd/);
  assert.match(github, /name="client_secret" value=""/);
  assert.match(github, /Remove GitHub sign-in/);
  const google = setupHtml('google', data);
  for (const path of ['overview', 'clients/create', 'audience']) {
    assert.ok(google.includes(`href="https://console.cloud.google.com/auth/${path}" target="_blank"`));
  }
  assert.match(google, /Who can use it:/);
  const email = setupHtml('mail', data);
  assert.match(email, /https:\/\/myaccount.google.com\/apppasswords/);
  assert.match(email, /<details class="signin-other-mail">\s*<summary><svg [^>]+ic-chevron[^>]+>.*?<\/svg>Not using Gmail\? Use another mail server/);
  assert.match(email, /name="host" value="smtp.gmail.com"/);
  assert.match(email, /name="port" value="587"/);
  assert.match(email, /name="from" value=""/);
  assert.equal(setupErrorStep('mail', 'Enter the app password again to change the mail server, port or user name.'), 'password');
  const elements = Object.fromEntries(Object.entries({ host: ' smtp.gmail.com ', port: '587', user: 'mailer@example.com', from: '', password: '' })
    .map(([name, value]) => [name, { value }]));
  assert.deepEqual(setupBody('mail', { elements }), { host: 'smtp.gmail.com', port: '587', user: 'mailer@example.com', from: '' });
});
