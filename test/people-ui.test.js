// Settings → People and Your account (sign-in and accounts, part 3): who sees which page, what each person's menu
// offers, links shown once, and the requests the pages send (public/js/people.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { firstSettingsPage, searchSettings, SETTINGS_GROUPS, SETTINGS_PAGES, settingsAvailable } from '../public/js/settingsCatalog.js';
import { settingsNavigation } from '../public/js/settingsNav.js';
import { settingsPageHtml, wireSettingsPage } from '../public/js/settingsPages.js';
import {
  accountPage, inviteResultHtml, isMember, peopleNoteHtml, personMenuItems, personRowHtml, profileHtml, resetLinkHtml,
  signupChoicesHtml, wireAccount, wirePassword, wirePeople,
} from '../public/js/people.js';

const people = readFileSync(new URL('../public/js/people.js', import.meta.url), 'utf8');
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

const alex = { id: 1, name: 'Alex Morgan', email: 'alex@example.com', role: 'owner', needs_email: false, main_owner: true };
const sam = { id: 2, name: 'Sam Lee', email: 'sam@example.com', role: 'member', needs_email: false, main_owner: false };
const web = { serverMode: true, settings: {}, publicUrl: 'https://subcrew.example' };
const owner = { ...web, me: alex };
const member = { ...web, me: sam };
const guest = { ...web, guest: true, me: null };
const desktop = { serverMode: false, settings: {}, me: null };
const visiblePages = (flags) => SETTINGS_GROUPS.flatMap(({ pages }) => pages).filter((page) => settingsAvailable(SETTINGS_PAGES[page], flags));

/** A stand-in for a page element: children are made on first use, so a wiring can be driven without a browser. */
function fakeElement(name = 'root', all = {}) {
  const children = new Map();
  const listeners = {};
  const element = {
    name, hidden: false, disabled: false, textContent: '', innerHTML: '', className: '', value: '', checked: false,
    dataset: {}, attributes: {}, isConnected: true, listeners,
    setAttribute(key, value) { element.attributes[key] = value; },
    focus() { element.focused = true; },
    reset() { element.resets = (element.resets ?? 0) + 1; },
    remove() { element.removed = true; },
    querySelector(selector) {
      if (!children.has(selector)) children.set(selector, fakeElement(selector));
      return children.get(selector);
    },
    querySelectorAll: (selector) => all[selector] ?? [],
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    elements: new Proxy({}, { get: (target, key) => (target[key] ??= fakeElement(String(key))) }),
  };
  return element;
}

function withToasts(t) {
  globalThis.document = { createElement: () => ({ remove() {} }), querySelector: () => ({ append() {} }) };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { delete globalThis.document; });
}

test('an owner sees People and Your account, a Member only Your account, a guest and the desktop app neither', () => {
  assert.ok(visiblePages(owner).includes('people'));
  assert.ok(visiblePages(owner).includes('account'));
  assert.ok(visiblePages(owner).includes('general'));
  assert.deepEqual(visiblePages(member), ['account']);
  assert.ok(!visiblePages(guest).includes('people'));
  assert.ok(!visiblePages(guest).includes('account'));
  assert.ok(visiblePages(guest).includes('general'), 'the demo login still sees the other pages, view only');
  assert.ok(!visiblePages(desktop).some((page) => ['people', 'account', 'sign-in', 'web-address'].includes(page)));
  assert.ok(visiblePages(owner).includes('sign-in'));
  assert.ok(!visiblePages(member).includes('sign-in') && !visiblePages(guest).includes('sign-in'));
  assert.equal(firstSettingsPage(member), 'account');
  assert.equal(firstSettingsPage(owner), 'general');
  assert.equal(firstSettingsPage(desktop), 'general');
  assert.equal(isMember(member), true);
  assert.equal(isMember(owner), false);
  assert.equal(isMember({ serverMode: false, me: { role: 'member' } }), false);
});

test('the Settings list leaves out groups with nothing to show, so a Member sees one group', (t) => {
  globalThis.document = { activeElement: null };
  t.after(() => { delete globalThis.document; });
  const links = { innerHTML: '', contains: () => false, addEventListener() {} };
  const search = { value: '', addEventListener() {} };
  const sidebar = { hidden: false, querySelector: (selector) => ({ '#settings-links': links, '#settings-search': search })[selector] ?? null };
  const draw = (flags) => {
    settingsNavigation(sidebar, { back: '#/', getContext: () => ({ route: { page: 'account' }, flags, settings: {}, agents: {} }), onCurrentRow() {} }).draw();
    return links.innerHTML;
  };
  const forMember = draw(member);
  assert.equal(forMember.match(/<h3>/g).length, 1);
  assert.match(forMember, /<h3>Access<\/h3>/);
  assert.match(forMember, /href="#\/settings\/account"/);
  assert.doesNotMatch(forMember, /#\/settings\/(people|general|help)"/);
  const forOwner = draw(owner);
  assert.match(forOwner, /href="#\/settings\/people"/);
  assert.match(forOwner, /<h3>App<\/h3>/);
});

test('a Member chooses the colour scheme on Your account; owners keep it on General only', () => {
  assert.match(accountPage({ me: sam }), /<h2>Display<\/h2>[\s\S]*<select id="appearance"/);
  assert.doesNotMatch(accountPage({ me: alex }), /id="appearance"/);
  assert.deepEqual(searchSettings('appearance', member), [{ page: 'account', row: 'appearance', title: 'Appearance' }]);
  assert.deepEqual(searchSettings('appearance', owner), [{ page: 'general', row: 'appearance', title: 'Appearance' }]);
  assert.deepEqual(searchSettings('appearance', desktop), [{ page: 'general', row: 'appearance', title: 'Appearance' }]);
  const chosen = [];
  globalThis.appTheme = { get: () => 'dark', set: (value) => chosen.push(value) };
  try {
    assert.match(accountPage({ me: sam }), /<option value="dark" selected>Dark<\/option>/);
    const root = fakeElement('account');
    wireSettingsPage(root, 'account', { ...member, refresh() {} });
    root.querySelector('#appearance').listeners.change[0]({ currentTarget: { value: 'light' } });
    assert.deepEqual(chosen, ['light']);
  } finally {
    delete globalThis.appTheme;
  }
});

test('a person’s menu never removes or demotes the main owner, and nobody removes themselves', () => {
  const labels = (person, me) => personMenuItems(person, me).map(({ label }) => label);
  assert.deepEqual(labels(alex, 1), [], 'the main owner looking at their own row');
  assert.deepEqual(labels(alex, 3), [], 'another owner looking at the main owner: no reset link, no take-over');
  assert.deepEqual(labels(sam, 1), ['Make owner', 'Make a reset link', 'Remove']);
  const second = { ...sam, id: 3, role: 'owner' };
  assert.deepEqual(labels(second, 1), ['Make member', 'Make a reset link', 'Remove']);
  assert.deepEqual(labels(second, 3), ['Make member'], 'an owner looking at their own row');
  assert.equal(personMenuItems(sam, 1).find(({ action }) => action === 'remove').danger, true);
});

test('a person’s row shows name, email, role, last sign-in and the signed-in dot, all escaped', () => {
  const row = personRowHtml({ ...sam, name: '<img src=x onerror=alert(1)>', last_sign_in_at: null, signed_in: 0 }, 1);
  assert.doesNotMatch(row, /<img/);
  assert.match(row, /&lt;img src=x/);
  assert.match(row, /sam@example\.com · Has not signed in yet/);
  assert.match(row, /class="person-role member">Member</);
  assert.doesNotMatch(row, /Active in the last 2 hours/);
  assert.match(row, /data-person-menu="2"/);
  const mine = personRowHtml({ ...alex, email: null, signed_in: 2, last_sign_in_at: new Date().toISOString() }, 1);
  assert.match(mine, /Alex Morgan \(you\)/);
  assert.match(mine, /No email yet · Main owner · Last sign-in just now/);
  assert.match(mine, /aria-label="Active in the last 2 hours"/);
  assert.match(mine, /class="person-role owner">Owner</);
  assert.doesNotMatch(mine, /data-person-menu/, 'no menu when it would be empty');
});

test('invite and reset links are shown once with how long they work, and never logged', () => {
  const invite = inviteResultHtml({ email: 'new<b>@example.com', link: 'https://subcrew.example/invite/abc' });
  assert.match(invite, /new&lt;b&gt;@example\.com/);
  assert.match(invite, /data-copy="https:\/\/subcrew\.example\/invite\/abc"/);
  assert.match(invite, /Works for 7 days, once\./);
  const reset = resetLinkHtml(sam, { link: 'https://subcrew.example/reset/xyz' });
  assert.match(reset, /Reset link for Sam Lee/);
  assert.match(reset, /Works for 24 hours, once\./);
  assert.match(reset, /data-close/);
  assert.doesNotMatch(people, /console\./);
});

test('Who may join offers the three choices; Nobody new explains invite links stop too', () => {
  const html = signupChoicesHtml('invite');
  assert.deepEqual([...html.matchAll(/value="(\w+)"/g)].map((match) => match[1]), ['invite', 'open', 'closed']);
  assert.match(html, /value="invite" checked/);
  assert.match(html, /Invite only[\s\S]*Anyone with the address[\s\S]*Nobody new/);
  assert.match(html, /invite links stop working until you change this/);
  assert.equal((signupChoicesHtml(null).match(/disabled/g) ?? []).length, 3, 'disabled until the mode is known');
});

test('the shared-password note is for the main owner only and stays closed once closed', () => {
  const store = (value) => ({ getItem: () => value });
  assert.match(peopleNoteHtml(alex, store(null)), /Today everyone who has the shared password signs in as you\. Invite each person, then/);
  assert.match(peopleNoteHtml(alex, store(null)), /href="#\/settings\/account\/password"/);
  assert.equal(peopleNoteHtml(alex, store('1')), '');
  assert.equal(peopleNoteHtml({ ...alex, main_owner: false }, store(null)), '');
  assert.equal(peopleNoteHtml(alex, { getItem() { throw new Error('blocked'); } }) !== '', true);
});

test('the People page has the demo login, and Your account warns only the main owner about tokens', () => {
  const page = settingsPageHtml('people', owner);
  for (const part of ['People', 'Invites', 'Joining and guests']) assert.match(page, new RegExp(`<h2>${part}</h2>`));
  for (const row of ['Invite someone', 'Who may join', 'Guest demo login']) assert.match(page, new RegExp(`class="setting-name"[^>]*>${row}<`));
  assert.match(page, /id="guest-make"/);
  assert.match(page, /<option value="member" selected>Member<\/option>/);
  const mainOwner = accountPage({ me: alex });
  assert.match(mainOwner, /removes all access tokens and app connections/);
  assert.doesNotMatch(accountPage({ me: sam }), /access tokens/);
  assert.match(accountPage({ me: sam }), /Changing it signs you out on every other browser\./);
  assert.match(accountPage({ me: sam }), /id="account-sign-out"/);
  assert.match(accountPage({ me: null }), /Sign in with your own account/);
});

test('changing an email that is set asks for the current password; adding the first one does not, but for the main owner', () => {
  const withEmail = profileHtml(alex);
  assert.match(withEmail, /id="account-email-password" name="current_password"/);
  assert.match(withEmail, /id="account-email-edit"[^>]*>Edit</);
  assert.match(profileHtml({ ...alex, email: null }), /id="account-email-password" name="current_password"/);
  const without = profileHtml({ ...alex, id: 2, email: null, main_owner: false });
  assert.doesNotMatch(without, /current_password/);
  assert.match(without, /id="account-email-edit"[^>]*>Add</);
  assert.match(without, /No email yet/);
  assert.match(profileHtml({ ...sam, name: '<script>' }), /value="&lt;script&gt;"/);
});

function peopleRoot(radios = []) {
  const root = fakeElement('root', { 'input[name="signup_mode"]': radios });
  return root;
}
const peopleData = () => ({
  people: [{ ...alex, signed_in: 1, last_sign_in_at: null }, { ...sam, signed_in: 0, last_sign_in_at: null }],
  invites: [{ id: 9, email: 'kim@example.com', role: 'member', created_at: '', expires_at: '2026-12-16T00:00:00.000Z', created_by_name: 'Alex Morgan' }],
  signup_mode: 'invite',
  me: 1,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('People loads the list, makes an invite link shown once, and refreshes the open invites', async (t) => {
  withToasts(t);
  const calls = [];
  const request = async (method, url, body) => {
    if (url === '/api/guest-login') return { on: false };
    calls.push([method, url, body]);
    if (method === 'GET') return peopleData();
    if (url === '/api/invites') return { id: 10, email: body.email, role: body.role, expires_at: '', link: 'https://subcrew.example/invite/tok' };
    throw new Error('unexpected');
  };
  const radios = ['invite', 'open', 'closed'].map((value) => ({ value, checked: false, disabled: true }));
  const root = peopleRoot(radios);
  wirePeople(root, { request, storage: null });
  await flush();
  assert.match(root.querySelector('#people-list').innerHTML, /Alex Morgan \(you\)[\s\S]*Sam Lee/);
  assert.match(root.querySelector('#invite-list').innerHTML, /kim@example\.com/);
  assert.deepEqual(radios.map(({ checked, disabled }) => [checked, disabled]), [[true, false], [false, false], [false, false]]);
  assert.match(root.querySelector('#guest-result').innerHTML, /Off\. Nobody can sign in as a guest\./);

  const form = root.querySelector('#invite-form');
  form.elements.email.value = '  new@example.com ';
  form.elements.role.value = 'member';
  await form.listeners.submit[0]({ preventDefault() {} });
  assert.deepEqual(calls[1], ['POST', '/api/invites', { email: 'new@example.com', role: 'member' }]);
  assert.match(root.querySelector('#invite-result').innerHTML, /invite\/tok[\s\S]*Works for 7 days, once\./);
  assert.equal(form.resets, 1);
  await flush();
  assert.deepEqual(calls.map(([method, url]) => `${method} ${url}`), ['GET /api/people', 'POST /api/invites', 'GET /api/people']);

  form.elements.email.value = '';
  await form.listeners.submit[0]({ preventDefault() {} });
  assert.match(root.querySelector('#invite-result').innerHTML, /role="alert">Enter the email address/);
  assert.equal(calls.length, 3, 'an empty email is not sent');
});

test('a refused invite shows the server’s words and no link', async (t) => {
  withToasts(t);
  const request = async (method) => {
    if (method === 'GET') return peopleData();
    throw new Error('alex@example.com already has an account.');
  };
  const root = peopleRoot();
  wirePeople(root, { request, storage: null });
  await flush();
  const form = root.querySelector('#invite-form');
  form.elements.email.value = 'alex@example.com';
  form.elements.role.value = 'owner';
  await form.listeners.submit[0]({ preventDefault() {} });
  assert.match(root.querySelector('#invite-result').innerHTML, /role="alert">alex@example\.com already has an account\./);
  assert.doesNotMatch(root.querySelector('#invite-result').innerHTML, /data-copy/);
});

test('Who may join saves at once, goes back on a refusal, and Nobody new stops the invite button', async (t) => {
  withToasts(t);
  let fail = false;
  const calls = [];
  const request = async (method, url, body) => {
    calls.push([method, url, body]);
    if (method === 'GET') return peopleData();
    if (fail) throw new Error('Only the owner of this Subcrew can change this.');
    return { signup_mode: body.mode };
  };
  const radios = ['invite', 'open', 'closed'].map((value) => ({ value, name: 'signup_mode', checked: false, disabled: true }));
  const root = peopleRoot(radios);
  wirePeople(root, { request, storage: null });
  await flush();
  const change = root.listeners.change[0];
  await change({ target: radios[2] });
  assert.deepEqual(calls.at(-1), ['PUT', '/api/signup', { mode: 'closed' }]);
  assert.equal(root.querySelector('#signup-msg').textContent, 'Saved');
  assert.equal(radios[2].checked, true);
  assert.equal(root.querySelector('#invite-make').disabled, true);
  assert.equal(root.querySelector('#invite-closed').hidden, false);
  fail = true;
  await change({ target: radios[1] });
  assert.equal(root.querySelector('#signup-msg').textContent, 'Only the owner of this Subcrew can change this.');
  assert.deepEqual(radios.map(({ checked }) => checked), [false, false, true], 'the saved choice stays chosen');
});

test('the row menu removes after the confirmation, makes a reset link in a dialog, and changes roles', async (t) => {
  withToasts(t);
  const calls = [];
  const request = async (method, url, body) => {
    calls.push([method, url, body]);
    if (method === 'GET') return { ...peopleData(), people: [...peopleData().people, { ...sam, id: 3, name: 'Kim', role: 'owner' }] };
    if (url.endsWith('/reset-link')) return { link: 'https://subcrew.example/reset/r1', expires_at: '' };
    return { ok: true };
  };
  const confirms = [];
  let answer = true;
  const confirm = async (title, message, label, danger) => {
    confirms.push([title, message, label, danger]);
    return answer;
  };
  let menuItems;
  const dialogs = [];
  let selfChanged = 0;
  const root = peopleRoot();
  wirePeople(root, {
    request, confirm, storage: null,
    menu: (anchor, items) => { menuItems = items; },
    dialog: (html, mount) => { dialogs.push(html); mount(fakeElement('dialog')); },
    onSelfChanged: () => { selfChanged++; },
  });
  await flush();
  const click = (id) => root.listeners.click[0]({ target: { closest: (selector) => selector === '[data-person-menu]' ? { dataset: { personMenu: String(id) } } : null } });
  const choose = async (label) => menuItems.find((item) => item.label === label).run();

  await click(2);
  assert.deepEqual(menuItems.map(({ label }) => label), ['Make owner', 'Make a reset link', 'Remove']);
  answer = false;
  await choose('Remove');
  assert.deepEqual(confirms[0], ['Remove Sam Lee?', 'They are signed out at once, and the access tokens and app connections that Settings → Claude Code lists as theirs stop working. Their projects stay.', 'Remove', true]);
  assert.ok(!calls.some(([method]) => method === 'DELETE'), 'nothing removed without a yes');
  answer = true;
  await choose('Remove');
  assert.deepEqual(calls.find(([method]) => method === 'DELETE'), ['DELETE', '/api/people/2', undefined]);

  await choose('Make a reset link');
  assert.match(dialogs[0], /reset\/r1[\s\S]*Works for 24 hours, once\./);

  await choose('Make owner');
  assert.deepEqual(calls.find(([method]) => method === 'PATCH'), ['PATCH', '/api/people/2', { role: 'owner' }]);

  await click(3);
  await choose('Make member');
  assert.deepEqual(calls.filter(([method]) => method === 'PATCH').at(-1), ['PATCH', '/api/people/3', { role: 'member' }]);
  assert.equal(selfChanged, 0);
});

test('an owner who makes themselves a Member confirms first, then leaves the owner pages', async (t) => {
  withToasts(t);
  const calls = [];
  const data = { ...peopleData(), me: 3, people: [{ ...alex }, { ...sam, id: 3, name: 'Kim', role: 'owner' }] };
  const request = async (method, url, body) => {
    calls.push([method, url, body]);
    return method === 'GET' ? data : { ok: true };
  };
  const confirms = [];
  const texts = [];
  let menuItems;
  let selfChanged = 0;
  const root = peopleRoot();
  wirePeople(root, {
    request, storage: null, confirm: async (title, text) => { confirms.push(title); texts.push(text); return true; },
    menu: (anchor, items) => { menuItems = items; }, onSelfChanged: () => { selfChanged++; },
  });
  await flush();
  await root.listeners.click[0]({ target: { closest: (selector) => selector === '[data-person-menu]' ? { dataset: { personMenu: '3' } } : null } });
  assert.deepEqual(menuItems.map(({ label }) => label), ['Make member']);
  await menuItems[0].run();
  assert.deepEqual(confirms, ['Make yourself a Member?']);
  // A Member's tokens and app connections do nothing (src/oauthStore.js makerMayUse), so the question says so.
  assert.match(texts[0], /The access tokens and app connections listed as yours stop working while you are a Member, and apps may have to connect again\./);
  assert.deepEqual(calls.at(-1), ['PATCH', '/api/people/3', { role: 'member' }]);
  assert.equal(selfChanged, 1);
});

test('removing an open invite asks first and names the email', async (t) => {
  withToasts(t);
  const calls = [];
  const request = async (method, url) => {
    if (url === '/api/guest-login') return { on: false };
    calls.push([method, url]);
    return method === 'GET' ? peopleData() : { ok: true };
  };
  const messages = [];
  const root = peopleRoot();
  wirePeople(root, { request, storage: null, confirm: async (title, message) => { messages.push([title, message]); return true; } });
  await flush();
  await root.listeners.click[0]({ target: { closest: (selector) => selector === '[data-remove-invite]' ? { dataset: { removeInvite: '9' } } : null } });
  assert.deepEqual(messages, [['Remove this invite?', 'The link for <b>kim@example.com</b> stops working.']]);
  assert.deepEqual(calls.slice(1, 2), [['DELETE', '/api/invites/9']]);
});

test('Your account saves the name and email, sends the current password for a set email, and signs out', async () => {
  const calls = [];
  const request = async (method, url, body) => {
    calls.push([method, url, body]);
    if (url === '/api/me') return { ...alex, ...body };
    return { ok: true };
  };
  const root = fakeElement('account');
  let signedOut = 0;
  const saved = [];
  wireAccount(root, {
    me: alex, request, onSaved: (me) => saved.push(me), signOut: () => { signedOut++; },
    endSignIn: async (logout) => {
      calls.push(['forget unsent messages']);
      await logout();
      calls.push(['mark this browser signed out']);
    },
  });
  const box = root.querySelector('#account-profile');

  box.querySelector('#account-name-edit').onclick();
  assert.equal(box.querySelector('#account-name-form').hidden, false);
  const nameForm = box.querySelector('#account-name-form');
  nameForm.elements.name.value = '  Alex   M. ';
  await nameForm.onsubmit({ preventDefault() {} });
  assert.deepEqual(calls[0], ['PATCH', '/api/me', { name: 'Alex M.' }]);
  assert.equal(box.querySelector('#account-name-msg').textContent, 'Name saved.');
  assert.match(box.innerHTML, /Alex M\./);
  assert.equal(saved.length, 1);

  const emailForm = box.querySelector('#account-email-form');
  emailForm.elements.email.value = 'new@example.com';
  emailForm.elements.current_password.value = 'current secret';
  await emailForm.onsubmit({ preventDefault() {} });
  assert.deepEqual(calls[1], ['PATCH', '/api/me', { email: 'new@example.com', current_password: 'current secret' }]);

  // Signing out removes the unsent messages this browser keeps around ending the sign-in (public/js/drafts.js), then
  // leaves for the sign-in page.
  await root.querySelector('#account-sign-out').onclick();
  assert.deepEqual(calls.slice(2), [['forget unsent messages'], ['POST', '/api/logout', undefined], ['mark this browser signed out']]);
  assert.equal(signedOut, 1);
});

test('the main owner adds a first email with their current password; another owner without one needs none', async () => {
  const first = { ...alex, email: null, needs_email: true };
  assert.match(profileHtml(first), /<label for="account-email-password">Current password <span class="hint">needed to add your email<\/span><\/label>/);
  assert.match(profileHtml(alex), /needed to change your email/);
  assert.doesNotMatch(profileHtml({ ...first, id: 2, main_owner: false }), /account-email-password/);
  const calls = [];
  const request = async (method, url, body) => {
    calls.push([method, url, body]);
    return { ...first, email: body.email, needs_email: false };
  };
  const root = fakeElement('account');
  wireAccount(root, { me: first, request, signOut() {} });
  const form = root.querySelector('#account-profile').querySelector('#account-email-form');
  form.elements.email.value = 'alex@example.com';
  form.elements.current_password.value = 'current secret';
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(calls, [['PATCH', '/api/me', { email: 'alex@example.com', current_password: 'current secret' }]]);
});

test('a refused account change shows the reason and keeps the form open', async () => {
  const request = async () => { throw new Error('The current password is not right.'); };
  const root = fakeElement('account');
  wireAccount(root, { me: alex, request, signOut() {} });
  const box = root.querySelector('#account-profile');
  box.querySelector('#account-email-edit').onclick();
  const form = box.querySelector('#account-email-form');
  form.elements.email.value = 'new@example.com';
  form.elements.current_password.value = 'wrong';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(box.querySelector('#account-email-msg').textContent, 'The current password is not right.');
  assert.equal(box.querySelector('#account-email-msg').className, 'field-msg bad');
  assert.equal(form.hidden, false);
});

test('the password form checks both new passwords match and changes the person’s own password', async () => {
  const calls = [];
  const root = fakeElement('password');
  wirePassword(root, { request: async (...args) => { calls.push(args); return { ok: true }; } });
  const form = root.querySelector('#password-form');
  form.elements.current.value = 'old password';
  form.elements.password.value = 'new password 1';
  form.elements.again.value = 'new password 2';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(root.querySelector('#password-msg').textContent, 'The two new passwords are different.');
  assert.equal(calls.length, 0);
  form.elements.again.value = 'new password 1';
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(calls, [['POST', '/api/me/password', { current: 'old password', password: 'new password 1' }]]);
  assert.match(root.querySelector('#password-msg').textContent, /Password changed/);
});

test('a Member gets no owner-only buttons outside Settings', () => {
  assert.match(app, /if \(isMember\(state\)\) hideOwnerActions\(b\);/);
  assert.match(app, /id="resume-budget" data-owner-only/);
  assert.match(app, /id="db-recovered-ok" data-owner-only/);
  assert.match(app, /Only an owner of this Subcrew can delete a project someone else made\./);
  assert.match(app, /settingsAvailable\(SETTINGS_PAGES\.help, state\)/);
  assert.match(app, /page: firstSettingsPage\(state\), index: Boolean\(state\.route\.index\)/, 'a Member on a phone keeps the Settings list and its way back');
});
