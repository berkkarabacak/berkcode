// Every kind of address in the browser app opens the page it names (public/js/route.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, MEMORY_SECTIONS } from '../public/js/route.js';

test('the pages of the app', () => {
  for (const hash of ['', '#', '#/', '#/nonsense']) assert.deepEqual(parseRoute(hash), { name: 'home' }, hash);
  assert.deepEqual(parseRoute('#/schedules'), { name: 'schedules' });
  assert.deepEqual(parseRoute('#/usage'), { name: 'usage' });
  assert.deepEqual(parseRoute('#/new'), { name: 'new' });
});

test('Settings has an index, a route for every page and row links for search', () => {
  const pages = ['general', 'limits', 'chatgpt', 'kimi', 'gemini', 'claude', 'openrouter', 'github', 'claude-code', 'password', 'share', 'backup', 'move', 'help'];
  assert.deepEqual(parseRoute('#/settings'), { name: 'settings', page: 'general', index: true });
  for (const page of pages) assert.deepEqual(parseRoute(`#/settings/${page}`), { name: 'settings', page, index: false });
  assert.deepEqual(parseRoute('#/settings/unknown'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/constructor'), { name: 'settings', page: 'general', index: false });
  assert.deepEqual(parseRoute('#/settings/claude/monthly-cap'), { name: 'settings', page: 'claude', index: false, row: 'monthly-cap' });
  assert.deepEqual(parseRoute('#/settings/claude/no-row'), { name: 'settings', page: 'general', index: false });
});

test("a project's chat, its conversations and its sessions", () => {
  const chat = (extra) => ({ name: 'project', id: 7, tab: 'chat', chat: null, run: null, ...extra });
  assert.deepEqual(parseRoute('#/project/7'), chat());
  assert.deepEqual(parseRoute('#/project/7/chat'), chat());
  assert.deepEqual(parseRoute('#/project/7/chat/new'), chat({ chat: 'new' }));
  assert.deepEqual(parseRoute('#/project/7/chat/12'), chat({ chat: '12' }));
  assert.deepEqual(parseRoute('#/project/7/chat/12/run/30'), chat({ chat: '12', run: 30 }));
  assert.deepEqual(parseRoute('#/project/7/chat/12/run/30/message/4'), chat({ chat: '12', run: 30, log: 4 }));
  assert.deepEqual(parseRoute('#/project/7/runs'), { name: 'project', id: 7, tab: 'runs', chat: null });
  assert.deepEqual(parseRoute('#/project/7/setup'), { name: 'project', id: 7, tab: 'setup', chat: null });
  assert.deepEqual(parseRoute('#/project/7/nonsense'), { name: 'project', id: 7, tab: 'chat', chat: null }, 'an unknown tab opens the chat');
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
