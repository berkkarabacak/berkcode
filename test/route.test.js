// Every kind of address in the browser app opens the page it names (public/js/route.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, projectRoute, projectTabHref, MEMORY_SECTIONS } from '../public/js/route.js';

test('the pages of the app', () => {
  for (const hash of ['', '#', '#/', '#/nonsense']) assert.deepEqual(parseRoute(hash), { name: 'home' }, hash);
  assert.deepEqual(parseRoute('#/schedules'), { name: 'schedules' });
  assert.deepEqual(parseRoute('#/usage'), { name: 'usage' });
  assert.deepEqual(parseRoute('#/new'), { name: 'new' });
});

test('Settings has an index, a route for every page and row links for search', () => {
  const pages = ['general', 'limits', 'task-levels', 'chatgpt', 'kimi', 'antigravity', 'openai', 'claude', 'openrouter', 'github', 'claude-code', 'people', 'account', 'web-address', 'share', 'backup', 'move', 'help'];
  assert.deepEqual(parseRoute('#/settings'), { name: 'settings', page: 'general', index: true });
  for (const page of pages) assert.deepEqual(parseRoute(`#/settings/${page}`), { name: 'settings', page, index: false });
  assert.deepEqual(parseRoute('#/settings/unknown'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/gemini'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/constructor'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/claude/monthly-cap'), { name: 'settings', page: 'claude', index: false, row: 'monthly-cap' });
  assert.deepEqual(parseRoute('#/settings/claude/no-row'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/general/appearance'), { name: 'settings', page: 'general', index: false, row: 'appearance' });
});

test('links to the old Access page open where its rows are now', () => {
  assert.deepEqual(parseRoute('#/settings/password'), { name: 'settings', page: 'account', index: false, row: 'password' });
  assert.deepEqual(parseRoute('#/settings/password/password'), { name: 'settings', page: 'account', index: false, row: 'password' });
  assert.deepEqual(parseRoute('#/settings/password/guest-login'), { name: 'settings', page: 'people', index: false, row: 'guest-login' });
  assert.deepEqual(parseRoute('#/settings/password/web-address'), { name: 'settings', page: 'web-address', index: false, row: 'web-address' });
  assert.deepEqual(parseRoute('#/settings/password/nonsense'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/password/password/extra'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/toString'), { name: 'settings', page: 'general', index: false });
});

test('sign-in settings links keep their target rows and the old test link goes to Send emails', () => {
  for (const row of ['github-signin', 'google-signin', 'mail', 'test-mail']) {
    assert.deepEqual(parseRoute(`#/settings/sign-in/${row}`), {
      name: 'settings', page: 'sign-in', index: false, row: row === 'test-mail' ? 'mail' : row,
    });
  }
});

test("a project's chat, its conversations and its sessions", () => {
  const chat = (extra) => ({ name: 'project', id: 7, tab: 'chat', chat: null, run: null, ...extra });
  assert.deepEqual(parseRoute('#/project/7'), chat());
  assert.deepEqual(parseRoute('#/project/7/chat'), chat());
  assert.deepEqual(parseRoute('#/project/7/chat/new'), chat({ chat: 'new' }));
  assert.deepEqual(parseRoute('#/project/7/chat/12'), chat({ chat: '12' }));
  assert.deepEqual(parseRoute('#/project/7/chat/12/run/30'), chat({ chat: '12', panel: 'runs', run: 30 }));
  assert.deepEqual(parseRoute('#/project/7/chat/12/run/30/message/4'), chat({ chat: '12', panel: 'runs', run: 30, log: 4 }));
  assert.deepEqual(parseRoute('#/project/7/runs'), { name: 'project', id: 7, tab: 'runs', chat: null });
  assert.deepEqual(parseRoute('#/project/7/setup'), { name: 'project', id: 7, tab: 'setup', chat: null });
  assert.deepEqual(parseRoute('#/project/7/nonsense'), { name: 'project', id: 7, tab: 'chat', chat: null }, 'an unknown tab opens the chat');
});

test('project view links keep an open chat, including a new-chat draft', () => {
  const project = { conversation_id: 12 };
  for (const [tab, detail] of [['memory', 'notes'], ['setup'], ['files'], ['runs']]) {
    const bare = parseRoute(projectTabHref({ id: 7 }, tab, detail));
    assert.deepEqual(projectRoute(bare, project, { id: 7, tab: 'chat', chat: 'new' }), {
      ...bare, chat: 'new', tab: 'chat', panel: tab,
    });
    assert.equal(projectRoute(bare, project).chat, '12');
    assert.deepEqual(projectRoute(bare, {}), bare);
    const combined = parseRoute(projectTabHref({ id: 7, chat: '9' }, tab, detail));
    assert.equal(combined.chat, '9');
    assert.equal(combined.panel, tab);
    assert.equal(combined.sub, detail);
  }
  const previous = { id: 7, tab: 'chat', chat: '9' };
  const run = parseRoute(projectTabHref(previous, 'runs', 30));
  assert.equal(run.chat, '9');
  assert.equal(run.panel, 'runs');
  assert.equal(run.run, 30);
  const legacy = parseRoute('#/project/7/runs/30');
  assert.equal(projectRoute(legacy, project, previous).chat, '9');
  assert.equal(projectRoute(legacy, {}, previous).panel, 'runs');
  assert.equal(projectRoute(legacy, {}).tab, 'runs');
});

test('a remembered panel opens for a chat, and a bare link to the same chat closes it', () => {
  const plain = parseRoute('#/project/7/chat/12');
  assert.equal(projectRoute(plain, {}, null, 'files').panel, 'files');
  assert.equal(projectRoute(plain, {}, { ...plain, chat: '20' }, 'setup').panel, 'setup');
  assert.equal(projectRoute(plain, {}, { ...plain, panel: 'files' }, 'files').panel, undefined);
  assert.equal(projectRoute(plain, {}, null, 'bogus').panel, undefined);
  const files = parseRoute('#/project/7/files');
  assert.equal(projectRoute(files, { sidebar_conversation_id: 11 }).chat, '11');
  assert.equal(projectRoute(files, {}, { id: 8, tab: 'chat', chat: '19' }).tab, 'files');
});

test('links from earlier versions of the app still lead somewhere', () => {
  assert.deepEqual(parseRoute('#/project/7/live'), { name: 'project', id: 7, tab: 'chat', chat: null });
  assert.deepEqual(parseRoute('#/project/7/runs/30'), { name: 'project', id: 7, tab: 'run-link', run: 30 });
  assert.deepEqual(parseRoute('#/project/7/schedule'), { name: 'schedules' });
});

test('the Memory tab opens the section its address names, and the brief when it names none', () => {
  assert.deepEqual(MEMORY_SECTIONS.map(([key]) => key), ['brief', 'plan', 'progress', 'notes', 'search', 'session']);
  for (const [key] of MEMORY_SECTIONS) {
    assert.deepEqual(parseRoute(`#/project/7/memory/${key}`), { name: 'project', id: 7, tab: 'memory', chat: null, sub: key }, key);
  }
  assert.equal(parseRoute('#/project/7/memory').sub, 'brief');
  assert.equal(parseRoute('#/project/7/memory/nonsense').sub, 'brief');
});
