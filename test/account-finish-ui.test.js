import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  accountPromptNeeded, takeFinishAccountPrompt, accountFinishBannerHtml, finishAccountHtml, finishAccount, showFinishAccount,
} from '../public/js/account.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const login = readFileSync(new URL('../public/js/login.js', import.meta.url), 'utf8');

test('only a web account that needs an email is prompted, never desktop mode or a guest', () => {
  assert.equal(accountPromptNeeded({ serverMode: true, guest: false, me: { needs_email: true } }), true);
  assert.equal(accountPromptNeeded({ serverMode: false, guest: false, me: { needs_email: true } }), false);
  assert.equal(accountPromptNeeded({ serverMode: true, guest: true, me: { needs_email: true } }), false);
  assert.equal(accountPromptNeeded({ serverMode: true, guest: false, me: { needs_email: false } }), false);
  assert.equal(accountPromptNeeded({ serverMode: true, guest: false, me: null }), false);
});

test('a page load without the post-login mark shows only the banner, and the mark is consumed once', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    removeItem: (key) => values.delete(key),
  };
  const state = { serverMode: true, guest: false, me: { needs_email: true } };
  let opened = false;
  if (accountPromptNeeded(state) && takeFinishAccountPrompt(storage)) opened = true;
  assert.equal(opened, false);
  assert.match(accountFinishBannerHtml(), /Finish your account/);

  values.set('subcrew-finish-account', '1');
  assert.equal(accountPromptNeeded(state) && takeFinishAccountPrompt(storage), true);
  assert.equal(values.has('subcrew-finish-account'), false, 'opening consumes the mark');
  assert.equal(takeFinishAccountPrompt(storage), false, 'Later does not reopen on the next refresh');
  assert.equal(takeFinishAccountPrompt({ getItem() { throw new Error('blocked'); } }), false);
});

test('only a needs_email login sets the mark before leaving the sign-in page', () => {
  assert.match(login, /route\.page === 'login' && data\.needs_email === true/);
  assert.match(login, /sessionStorage\.setItem\('subcrew-finish-account', '1'\)/);
  const mark = login.indexOf("sessionStorage.setItem('subcrew-finish-account', '1')");
  const redirect = login.indexOf('location.replace(destination(data))');
  assert.ok(mark >= 0 && mark < redirect, 'the mark is set before navigation');
});

test('the small account dialog labels both fields and Later leaves a quiet banner', () => {
  const html = finishAccountHtml({ name: 'Owner <One>', email: 'owner@example.com' });
  assert.match(html, /Finish your account/);
  assert.match(html, /<label for="finish-name">Your name<\/label>/);
  assert.match(html, /<label for="finish-email">Email<\/label>/);
  assert.match(html, /value="Owner &lt;One&gt;"/);
  assert.match(html, /id="finish-account-error" role="alert"/);
  assert.match(html, /data-close id="finish-account-later" type="button">Later/);
  const banner = accountFinishBannerHtml();
  assert.match(banner, /class="banner account-finish-banner"/);
  assert.match(banner, /id="finish-account-open"/);
  assert.match(banner, /Finish your account/);
});

test('saving uses PATCH /api/me with a clean name and email and no password field', async () => {
  const calls = [];
  const request = async (...args) => {
    calls.push(args);
    return { id: 1, name: 'Alex Morgan', email: 'alex@example.com', needs_email: false };
  };
  const result = await finishAccount({ name: '  Alex   Morgan  ', email: '  alex@example.com  ' }, request);
  assert.deepEqual(calls, [['PATCH', '/api/me', { name: 'Alex Morgan', email: 'alex@example.com' }]]);
  assert.equal(result.needs_email, false);
  assert.equal(JSON.stringify(calls).includes('password'), false);
});

function accountDialog({ request, onSaved, me = { name: 'Owner' } }) {
  const listeners = {};
  const submit = { disabled: false };
  const name = { value: '  Alex   Morgan ', focus() { this.focused = true; } };
  const email = { value: ' alex@example.com ' };
  const password = { value: '' };
  const error = { textContent: '' };
  const attributes = {};
  const form = {
    addEventListener(type, listener) { listeners[type] = listener; },
    querySelector(selector) {
      if (selector === '[name="current_password"]') return password;
      return selector === 'button[type="submit"]' ? submit : selector === '[name="name"]' ? name : email;
    },
  };
  const element = {
    classList: { add(...names) { attributes.classes = names; } },
    setAttribute(name, value) { attributes[name] = value; },
    querySelector(selector) {
      return selector === '#finish-account-form' ? form : selector === '#finish-account-error' ? error : name;
    },
  };
  let closed = 0;
  showFinishAccount(me, {
    request, onSaved,
    dialog(html, mount) {
      attributes.html = html;
      mount(element, () => { closed++; });
      return () => { closed++; };
    },
  });
  return { listeners, submit, name, email, password, error, attributes, closed: () => closed };
}

test('the account dialog saves, closes and refreshes state with a stubbed API', async () => {
  const calls = [];
  const saved = [];
  const dialog = accountDialog({
    request: async (...args) => { calls.push(args); return { ok: true }; },
    onSaved: async (value) => { saved.push(value); },
  });
  assert.equal(dialog.attributes.role, 'dialog');
  assert.equal(dialog.attributes['aria-modal'], 'true');
  assert.equal(dialog.name.focused, true);
  await dialog.listeners.submit({ preventDefault() {} });
  assert.deepEqual(calls, [['PATCH', '/api/me', { name: 'Alex Morgan', email: 'alex@example.com' }]]);
  assert.equal(dialog.closed(), 1);
  assert.deepEqual(saved, [{ ok: true }]);
});

test('the main owner types their password with the first email; nobody else is asked for it', async () => {
  const html = finishAccountHtml({ name: 'Owner', main_owner: true });
  assert.match(html, /<label for="finish-password">Your password <span class="hint">needed to add your email<\/span><\/label>/);
  assert.match(html, /<input id="finish-password" name="current_password" type="password" autocomplete="current-password" required \/>/);
  assert.doesNotMatch(finishAccountHtml({ name: 'Owner' }), /password/);
  const calls = [];
  await finishAccount({ name: ' Main  Owner ', email: ' owner@example.com ', current_password: 'owner secret' }, async (...args) => {
    calls.push(args);
    return {};
  });
  assert.deepEqual(calls, [['PATCH', '/api/me', { name: 'Main Owner', email: 'owner@example.com', current_password: 'owner secret' }]]);

  const sent = [];
  const dialog = accountDialog({ me: { name: 'Owner', main_owner: true }, request: async (...args) => { sent.push(args); return { ok: true }; } });
  dialog.password.value = 'owner secret';
  await dialog.listeners.submit({ preventDefault() {} });
  assert.deepEqual(sent, [['PATCH', '/api/me', { name: 'Alex Morgan', email: 'alex@example.com', current_password: 'owner secret' }]]);
  assert.equal(dialog.closed(), 1);
});

test('an API refusal stays in the dialog’s role=alert and allows another try', async () => {
  const dialog = accountDialog({ request: async () => { throw new Error('That email already has an account.'); } });
  await dialog.listeners.submit({ preventDefault() {} });
  assert.equal(dialog.closed(), 0);
  assert.equal(dialog.error.textContent, 'That email already has an account.');
  assert.equal(dialog.submit.disabled, false);
});

test('the app loads me from state, opens only for a consumed post-login mark and keeps the banner action wired', () => {
  assert.match(app, /state\.me = s\.me \?\? null/);
  assert.match(app, /accountPromptNeeded\(state\) && !accountPromptShown && takeFinishAccountPrompt\(\)/);
  assert.match(app, /if \(accountPromptNeeded\(state\)\) parts\.push\(accountFinishBannerHtml\(\)\)/);
  assert.match(app, /#finish-account-open.*addEventListener\('click', openFinishAccount\)/);
  assert.match(app, /showFinishAccount\(state\.me \?\? \{\}/);
});
