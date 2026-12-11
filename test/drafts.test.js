// Unsent messages kept in the browser (public/js/drafts.js) are only for the person signed in: signing out removes
// them, and so does someone else signing in on the same browser. The Privacy page (public/privacy.html) says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clearDrafts, DRAFT_PREFIX, DRAFTS_OF, keepDraftsFor } from '../public/js/drafts.js';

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

test('signing out removes every unsent message and whose they were, and keeps the look and the layout', () => {
  const storage = fakeStorage({
    'draft:3:abc': 'half a message', 'draft:7:new': 'another one', [DRAFTS_OF]: 'person:2',
    theme: 'dark', 'runner.projectPanel.tab': 'files', 'subcrew-people-note-closed': '1',
  });
  clearDrafts(storage);
  assert.deepEqual([...storage.map.keys()].sort(), ['runner.projectPanel.tab', 'subcrew-people-note-closed', 'theme']);
});

test('the unsent messages kept are only for the person signed in', () => {
  const storage = fakeStorage({ 'draft:3:abc': 'kept from before' });
  // Ones kept before the mark existed stay for whoever signs in first.
  assert.equal(keepDraftsFor('person:1', storage), false);
  assert.equal(storage.getItem('draft:3:abc'), 'kept from before');
  assert.equal(storage.getItem(DRAFTS_OF), 'person:1');
  // The same person again (a reload, or signing in again after the sign-in ended): nothing goes.
  assert.equal(keepDraftsFor('person:1', storage), false);
  assert.equal(storage.getItem('draft:3:abc'), 'kept from before');
  // Someone else signs in on this browser: the first person's unsent messages go before the page shows any.
  storage.setItem('draft:9:new', 'also the first person’s');
  assert.equal(keepDraftsFor('person:2', storage), true);
  assert.equal(storage.getItem('draft:3:abc'), null);
  assert.equal(storage.getItem('draft:9:new'), null);
  assert.equal(storage.getItem(DRAFTS_OF), 'person:2');
  // The view-only demo login is someone else too.
  storage.setItem('draft:9:new', 'the second person’s');
  assert.equal(keepDraftsFor('guest', storage), true);
  assert.equal(storage.getItem('draft:9:new'), null);
  // After signing out nothing is left, not even whose they were.
  storage.setItem('draft:1:x', 'x');
  clearDrafts(storage);
  assert.equal(storage.length, 0);
  assert.equal(keepDraftsFor('person:1', storage), false);
  assert.equal(storage.getItem(DRAFTS_OF), 'person:1');
});

test('blocked or missing storage changes nothing and throws nothing', () => {
  const refuse = () => { throw new Error('blocked'); };
  const blocked = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.doesNotThrow(() => clearDrafts(blocked));
  assert.equal(keepDraftsFor('person:1', blocked), false);
  assert.doesNotThrow(() => clearDrafts(null));
  assert.equal(keepDraftsFor('person:1', null), false);
  // Node has no localStorage of its own.
  assert.doesNotThrow(() => clearDrafts());
  assert.doesNotThrow(() => keepDraftsFor('person:1'));
});

test('the Privacy page says what signing out and removing a person do', () => {
  const privacy = read('public/privacy.html');
  assert.match(privacy, /The unsent messages are only for you: signing out removes them, and so does someone else signing in on that browser\./);
  assert.match(privacy, /That deletes your account, your sign-ins, the invite you joined with and any sign-in or password links made for you\./);
  assert.doesNotMatch(privacy, /does not remove those unsent messages|stays on record/);
});

test('the message box, the sidebar’s Sign out and the page start use them', () => {
  const chat = read('public/js/chat.js');
  const app = read('public/app.js');
  assert.equal(DRAFT_PREFIX, 'draft:');
  assert.match(chat, /import \{ DRAFT_PREFIX \} from '\.\/drafts\.js';/);
  assert.doesNotMatch(chat, /const DRAFT_PREFIX/);
  // The sidebar's account menu removes them before it leaves for the sign-in page (Your account → Sign out: people-ui).
  const menuSignOut = app.slice(app.indexOf("label: 'Sign out'"), app.indexOf("location.href = '/login'", app.indexOf("label: 'Sign out'")));
  assert.match(menuSignOut, /clearDrafts\(\);/);
  // Each time the page learns who is signed in, before the first chat is drawn (init awaits refreshState).
  const start = app.indexOf('async function refreshState()');
  const refresh = app.slice(start, app.indexOf('\n}\n', start));
  assert.match(refresh, /if \(state\.serverMode && keepDraftsFor\(state\.guest \? 'guest' : `person:\$\{state\.me\?\.id \?\? 'owner'\}`\)\) state\.drafts = \{\};/);
  assert.match(app, /\(async function init\(\) \{\n {2}syncSidebar\(\);\n {2}await refreshState\(\)/);
});
