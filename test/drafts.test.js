// Unsent messages kept in the browser (public/js/drafts.js) are only for the person signed in: signing out removes
// them, and so does someone else opening Subcrew on the same browser. The Privacy page (public/privacy.html) says so.
// The tests run in order: the page's own state (mayKeepDrafts) changes as they go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  clearDrafts, DRAFT_PREFIX, DRAFTS_OF, draftsOwner, keepDraftsFor, mayKeepDrafts, removeDrafts, SIGNED_OUT,
  signOutClearingDrafts, watchDrafts,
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

/** A stand-in for the page's window: other tabs' storage changes arrive through `fire`. */
function fakeWindow() {
  const listeners = [];
  return {
    addEventListener: (type, listener) => { assert.equal(type, 'storage'); listeners.push(listener); },
    fire: (event) => listeners.forEach((listener) => listener(event)),
  };
}

test('signing out removes every unsent message and keeps the look and the layout', () => {
  // A page reads and saves no kept text before it has checked whose it is (chat.js asks this).
  assert.equal(mayKeepDrafts(), false);
  const storage = fakeStorage({
    'draft:3:abc': 'half a message', 'draft:7:new': 'another one', [DRAFTS_OF]: 'person:2',
    theme: 'dark', 'runner.projectPanel.tab': 'files', 'subcrew-people-note-closed': '1',
  });
  clearDrafts(storage);
  assert.deepEqual(Object.fromEntries(storage.map), {
    theme: 'dark', 'runner.projectPanel.tab': 'files', 'subcrew-people-note-closed': '1', [DRAFTS_OF]: SIGNED_OUT,
  });
  // Removing alone leaves whose they are.
  storage.setItem('draft:3:abc', 'again');
  removeDrafts(storage);
  assert.equal(storage.getItem('draft:3:abc'), null);
  assert.equal(storage.getItem(DRAFTS_OF), SIGNED_OUT);
});

test('both Sign out buttons remove them before and after the sign-in ends', async () => {
  const storage = fakeStorage({ [DRAFTS_OF]: 'person:1', 'draft:1:new': 'mine', theme: 'dark' });
  let endedSignIn = 0;
  await signOutClearingDrafts(async () => {
    // Already gone if the page closes now; the mark still names the person, so other tabs stay put until it has ended.
    assert.equal(storage.getItem('draft:1:new'), null);
    assert.equal(storage.getItem(DRAFTS_OF), 'person:1');
    // Meanwhile another tab still open saves its message box.
    storage.setItem('draft:1:other', 'typed in another tab');
    endedSignIn++;
  }, storage);
  assert.equal(endedSignIn, 1);
  assert.deepEqual(Object.fromEntries(storage.map), { theme: 'dark', [DRAFTS_OF]: SIGNED_OUT });
  // The sign-out request failing (offline) still clears this browser.
  storage.setItem('draft:2:new', 'typed offline');
  await signOutClearingDrafts(async () => { throw new Error('offline'); }, storage);
  assert.deepEqual(Object.fromEntries(storage.map), { theme: 'dark', [DRAFTS_OF]: SIGNED_OUT });
});

test('the unsent messages kept are only for the person signed in', () => {
  const storage = fakeStorage({ 'draft:3:abc': 'kept from before' });
  // Ones kept before the mark existed stay for whoever opens Subcrew first.
  assert.equal(keepDraftsFor('person:1', storage), false);
  assert.equal(mayKeepDrafts(), true);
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

test('blocked or missing storage changes nothing and throws nothing', async () => {
  const refuse = () => { throw new Error('blocked'); };
  const blocked = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.doesNotThrow(() => clearDrafts(blocked));
  assert.doesNotThrow(() => removeDrafts(blocked));
  assert.equal(keepDraftsFor('person:1', blocked), false);
  assert.doesNotThrow(() => clearDrafts(null));
  assert.equal(keepDraftsFor('person:1', null), false);
  let endedSignIn = 0;
  await signOutClearingDrafts(async () => { endedSignIn++; }, blocked);
  assert.equal(endedSignIn, 1);
  // Node has no localStorage or storage events of its own.
  assert.doesNotThrow(() => clearDrafts());
  assert.doesNotThrow(() => keepDraftsFor('person:1'));
  // Nothing to check, nothing to listen to: the page goes on, and later answers for the same person change nothing.
  let restarts = 0;
  const see = watchDrafts({ restart: () => { restarts++; }, storage: null, target: {} });
  assert.equal(see('person:1'), true);
  assert.equal(see('person:1'), true);
  assert.equal(restarts, 0);
});

test('the page makes the kept messages the person’s once; later answers only compare', () => {
  const storage = fakeStorage({ [DRAFTS_OF]: 'person:2', 'draft:2:new': 'the previous person’s', theme: 'dark' });
  const page = fakeWindow();
  let restarts = 0;
  let forgets = 0;
  const see = watchDrafts({ restart: () => { restarts++; }, forget: () => { forgets++; }, storage, target: page });
  // The first answer: the previous person's go, and the page forgets the ones it holds.
  assert.equal(see('person:1'), true);
  assert.deepEqual([restarts, forgets], [0, 1]);
  assert.deepEqual(Object.fromEntries(storage.map), { theme: 'dark', [DRAFTS_OF]: 'person:1' });
  // Another tab: the same person typing, or a change to something else, does not start this page again.
  page.fire({ key: DRAFTS_OF, newValue: 'person:1' });
  page.fire({ key: 'draft:1:new', newValue: 'typing in another tab' });
  page.fire({ key: 'theme', newValue: 'light' });
  assert.equal(restarts, 0);
  // Someone else has just signed in in another tab, before this page heard of it; a late answer for this page's person
  // arrives: it must not take the kept messages back from the new person.
  storage.setItem(DRAFTS_OF, 'person:3');
  storage.setItem('draft:3:new', 'the new person’s');
  assert.equal(see('person:1'), true);
  assert.equal(storage.getItem(DRAFTS_OF), 'person:3');
  assert.equal(storage.getItem('draft:3:new'), 'the new person’s');
  assert.equal(restarts, 0);
  assert.equal(mayKeepDrafts(), true);
});

test('a sign-out or someone else signing in starts the page again, and it keeps no more text', () => {
  const page = fakeWindow();
  let restarts = 0;
  let forgets = 0;
  const see = watchDrafts({
    restart: () => { restarts++; }, forget: () => { forgets++; }, storage: fakeStorage({ [DRAFTS_OF]: 'person:1' }), target: page,
  });
  assert.equal(see('person:1'), true);
  assert.deepEqual([restarts, forgets], [0, 0]);
  page.fire({ key: DRAFTS_OF, newValue: SIGNED_OUT });
  page.fire({ key: DRAFTS_OF, newValue: 'person:2' });
  page.fire({ key: null, newValue: null });
  assert.deepEqual([restarts, forgets], [3, 3]);
  // This page itself learns that someone else is signed in now.
  assert.equal(see('person:2'), false);
  assert.deepEqual([restarts, forgets], [4, 4]);
  // From then on it reads and saves no kept text, even if it stays open ("Leave site?" answered with Stay).
  assert.equal(mayKeepDrafts(), false);
});

test('the Privacy page says what signing out and removing a person do', () => {
  const privacy = read('public/privacy.html');
  assert.match(privacy, /The unsent messages are only for you: signing out removes them, and so does someone else opening Subcrew on that browser\./);
  assert.match(privacy, /That deletes your account, your sign-ins, the access tokens and app connections recorded as yours, the invites sent to your email address and any sign-in or password links made for you\./);
  assert.match(privacy, /who made each one, when, and when it was last used\. Older ones, made before Subcrew kept this, do not say who made them\./);
  assert.doesNotMatch(privacy, /does not remove those unsent messages|stays on record/);
});

test('the message box, the sidebar’s Sign out and the page start use them', () => {
  const chat = read('public/js/chat.js');
  const app = read('public/app.js');
  assert.equal(DRAFT_PREFIX, 'draft:');
  assert.match(chat, /import \{[^}]*\bDRAFT_PREFIX\b[^}]*\} from '\.\/drafts\.js';/);
  assert.doesNotMatch(chat, /const DRAFT_PREFIX/);
  // The message box reads and saves kept text only when the page may (loadDraft and saveDraft).
  assert.equal(chat.match(/state\.serverMode !== false && !mayKeepDrafts\(\)/g)?.length, 2);
  // The sidebar's account menu (Your account → Sign out: test/people-ui.test.js).
  const menu = app.slice(app.indexOf("label: 'Sign out'"));
  assert.match(menu, /^[^]*?await signOutClearingDrafts\(\(\) => fetch\('\/api\/logout', \{ method: 'POST' \}\)\);\n\s*location\.href = '\/login';/);
  // The page: restarting reloads it, and it forgets the text it holds; each time it learns who is signed in, before the
  // first chat is drawn (init awaits refreshState first).
  assert.match(app, /watchDrafts\(\{ restart: \(\) => location\.reload\(\), forget: \(\) => \{ state\.drafts = \{\}; \} \}\)/);
  const start = app.indexOf('async function refreshState()');
  const refresh = app.slice(start, app.indexOf('\n}\n', start));
  assert.match(refresh, /if \(state\.serverMode && !seeDraftsOwner\(draftsOwner\(state\)\)\) return;/);
  const init = app.slice(app.indexOf('async function init()'));
  assert.ok(init.indexOf('await refreshState()') >= 0 && init.indexOf('await refreshState()') < init.indexOf('router()'));
});
