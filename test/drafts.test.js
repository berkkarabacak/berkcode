// Unsent messages kept in the browser (public/js/drafts.js) are only for the person signed in: signing out removes
// them, and so does someone else opening Subcrew on the same browser. The Privacy page (public/privacy.html) says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  clearDrafts, DRAFT_PREFIX, DRAFTS_OF, draftsChecked, draftsOwner, keepDraftsFor, SIGNED_OUT, watchDraftsOwner,
} from '../public/js/drafts.js';

// Windows checkouts may have CRLF line ends.
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** A stand-in for the browser's localStorage. */
function fakeStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    get length() { return map.size; },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

test('signing out removes every unsent message and keeps the look and the layout', () => {
  // A page shows no kept text before it has checked whose it is (chat.js asks this).
  assert.equal(draftsChecked(), false);
  const storage = fakeStorage({
    'draft:3:abc': 'half a message', 'draft:7:new': 'another one', [DRAFTS_OF]: 'person:2',
    theme: 'dark', 'runner.projectPanel.tab': 'files', 'subcrew-people-note-closed': '1',
  });
  clearDrafts(storage);
  assert.deepEqual(Object.fromEntries(storage.map), {
    theme: 'dark', 'runner.projectPanel.tab': 'files', 'subcrew-people-note-closed': '1', [DRAFTS_OF]: SIGNED_OUT,
  });
});

test('the unsent messages kept are only for the person signed in', () => {
  const storage = fakeStorage({ 'draft:3:abc': 'kept from before' });
  // Ones kept before the mark existed stay for whoever opens Subcrew first.
  assert.equal(keepDraftsFor('person:1', storage), false);
  assert.equal(draftsChecked(), true);
  assert.equal(storage.getItem('draft:3:abc'), 'kept from before');
  assert.equal(storage.getItem(DRAFTS_OF), 'person:1');
  // The same person again (a reload, or signing in again after the sign-in ended): nothing goes.
  assert.equal(keepDraftsFor('person:1', storage), false);
  assert.equal(storage.getItem('draft:3:abc'), 'kept from before');
  // Someone else opens Subcrew on this browser: the first person's unsent messages go before the page shows any.
  storage.setItem('draft:9:new', 'also the first person’s');
  assert.equal(keepDraftsFor('person:2', storage), true);
  assert.equal(storage.getItem('draft:3:abc'), null);
  assert.equal(storage.getItem('draft:9:new'), null);
  assert.equal(storage.getItem(DRAFTS_OF), 'person:2');
  // The view-only demo login is someone else too.
  storage.setItem('draft:9:new', 'the second person’s');
  assert.equal(keepDraftsFor('guest', storage), true);
  assert.equal(storage.getItem('draft:9:new'), null);
});

test('text a still-open tab saves after a sign-out goes when anyone opens Subcrew again', () => {
  const storage = fakeStorage({ [DRAFTS_OF]: 'person:1', 'draft:1:new': 'mine' });
  clearDrafts(storage);
  // Another tab of the same browser was still open and saved its message box after the sign-out.
  storage.setItem('draft:1:new', 'typed in the other tab');
  assert.equal(keepDraftsFor('person:3', storage), true);
  assert.equal(storage.getItem('draft:1:new'), null);
  assert.equal(storage.getItem(DRAFTS_OF), 'person:3');
  // The same person signing in again does not get it back either: it was saved after they signed out.
  clearDrafts(storage);
  storage.setItem('draft:1:new', 'typed in the other tab');
  assert.equal(keepDraftsFor('person:1', storage), true);
  assert.equal(storage.getItem('draft:1:new'), null);
});

test('whose page it is: a person, the main owner (also with a sign-in from before accounts) or the demo login', () => {
  assert.equal(draftsOwner({ me: { id: 7, main_owner: false } }), 'person:7');
  assert.equal(draftsOwner({ me: { id: 1, main_owner: true } }), 'main-owner');
  assert.equal(draftsOwner({ me: null }), 'main-owner');
  assert.equal(draftsOwner({ guest: true, me: null }), 'guest');
});

test('another tab’s sign-out or someone else opening Subcrew starts this page again', () => {
  let listener;
  const target = { addEventListener: (type, fn) => { assert.equal(type, 'storage'); listener = fn; } };
  let restarts = 0;
  watchDraftsOwner('person:1', () => { restarts++; }, target);
  listener({ key: DRAFTS_OF, newValue: 'person:1' });
  listener({ key: 'draft:1:new', newValue: 'typing in another tab' });
  listener({ key: 'theme', newValue: 'light' });
  assert.equal(restarts, 0);
  listener({ key: DRAFTS_OF, newValue: SIGNED_OUT });
  listener({ key: DRAFTS_OF, newValue: 'person:2' });
  listener({ key: null, newValue: null });
  assert.equal(restarts, 3);
});

test('blocked or missing storage changes nothing and throws nothing', () => {
  const refuse = () => { throw new Error('blocked'); };
  const blocked = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.doesNotThrow(() => clearDrafts(blocked));
  assert.equal(keepDraftsFor('person:1', blocked), false);
  assert.doesNotThrow(() => clearDrafts(null));
  assert.equal(keepDraftsFor('person:1', null), false);
  // Node has no localStorage or storage events of its own.
  assert.doesNotThrow(() => clearDrafts());
  assert.doesNotThrow(() => keepDraftsFor('person:1'));
  assert.doesNotThrow(() => watchDraftsOwner('person:1', () => {}, {}));
});

test('the Privacy page says what signing out and removing a person do', () => {
  const privacy = read('public/privacy.html');
  assert.match(privacy, /The unsent messages are only for you: signing out removes them, and so does someone else opening Subcrew on that browser\./);
  assert.match(privacy, /That deletes your account, your sign-ins, the invites sent to your email address and any sign-in or password links made for you\./);
  assert.doesNotMatch(privacy, /does not remove those unsent messages|stays on record/);
});

test('the message box, the sidebar’s Sign out and the page start use them', () => {
  const chat = read('public/js/chat.js');
  const app = read('public/app.js');
  assert.equal(DRAFT_PREFIX, 'draft:');
  assert.match(chat, /import \{[^}]*\bDRAFT_PREFIX\b[^}]*\} from '\.\/drafts\.js';/);
  assert.doesNotMatch(chat, /const DRAFT_PREFIX/);
  assert.match(chat, /!draftsChecked\(\)/);
  // The sidebar's account menu ends the sign-in, then removes them, then leaves for the sign-in page (Your account →
  // Sign out: test/people-ui.test.js).
  const menu = app.slice(app.indexOf("label: 'Sign out'"));
  assert.ok(menu.indexOf("'/api/logout'") < menu.indexOf('clearDrafts()'));
  assert.ok(menu.indexOf('clearDrafts()') < menu.indexOf("location.href = '/login'"));
  // Each time the page learns who is signed in, before the first chat is drawn (init awaits refreshState first).
  const start = app.indexOf('async function refreshState()');
  const refresh = app.slice(start, app.indexOf('\n}\n', start));
  assert.match(refresh, /keepDraftsFor\(owner\)/);
  assert.match(refresh, /draftsOwner\(state\)/);
  assert.match(refresh, /watchDraftsOwner\(/);
  const init = app.slice(app.indexOf('async function init()'));
  assert.ok(init.indexOf('await refreshState()') >= 0 && init.indexOf('await refreshState()') < init.indexOf('router()'));
});
