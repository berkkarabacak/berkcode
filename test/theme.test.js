import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { settingsPageHtml, wireSettingsPage } from '../public/js/settingsPages.js';

const script = readFileSync(new URL('../public/js/theme.js', import.meta.url), 'utf8');

function bootTheme(storage) {
  const root = { dataset: {} };
  const listeners = {};
  const browser = {
    document: { documentElement: root },
    window: { addEventListener: (type, listener) => { listeners[type] = listener; } },
    get localStorage() { return storage(); },
  };
  runInNewContext(script, browser);
  return { root, theme: browser.appTheme, listeners };
}

test('theme startup applies saved values and follows storage changes across tabs', () => {
  const values = new Map([['runner.appearance', 'dark']]);
  const storage = () => ({ getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) });
  const { root, theme, listeners } = bootTheme(storage);
  assert.equal(root.dataset.appearance, 'dark');
  theme.set('light');
  assert.equal(root.dataset.appearance, 'light');
  assert.equal(values.get('runner.appearance'), 'light');
  assert.equal(bootTheme(storage).theme.get(), 'light');
  listeners.storage({ key: 'other', newValue: 'dark' });
  assert.equal(theme.get(), 'light');
  listeners.storage({ key: 'runner.appearance', newValue: 'dark' });
  assert.equal(root.dataset.appearance, 'dark');
  listeners.storage({ key: null, newValue: null });
  assert.equal(root.dataset.appearance, 'system');
});

test('invalid themes and blocked storage fall back to System, and new choices still apply', () => {
  assert.equal(bootTheme(() => ({ getItem: () => 'other' })).theme.get(), 'system');
  const { root, theme } = bootTheme(() => { throw new Error('Storage disabled'); });
  assert.equal(theme.get(), 'system');
  theme.set('dark');
  assert.equal(root.dataset.appearance, 'dark');
  theme.set('other');
  assert.equal(theme.get(), 'system');
});

test('General offers System, Light and Dark and saves through the browser theme', (t) => {
  const { theme } = bootTheme(() => ({ getItem: () => 'dark' }));
  globalThis.appTheme = theme;
  t.after(() => { delete globalThis.appTheme; });
  const html = settingsPageHtml('general', { settings: {}, serverMode: true });
  assert.match(html, /for="appearance">Appearance<\/label>/);
  assert.match(html, /<option value="system">System<\/option><option value="light">Light<\/option><option value="dark" selected>Dark<\/option>/);
  let change;
  const select = { addEventListener: (_, listener) => { change = listener; } };
  const root = {
    addEventListener() {},
    querySelector: (selector) => selector === '#appearance' ? select : null,
    querySelectorAll: () => [],
  };
  wireSettingsPage(root, 'general', { settings: {}, serverMode: true });
  change({ currentTarget: { value: 'light' } });
  assert.equal(theme.get(), 'light');
});

test('the app, sign-in and consent load the theme before their stylesheet', () => {
  for (const entry of ['../public/index.html', '../public/login.html', '../public/about.html', '../public/privacy.html', '../src/oauth.js']) {
    const html = readFileSync(new URL(entry, import.meta.url), 'utf8');
    assert.match(html, /<script src="\/js\/theme\.js"><\/script>[\s\S]*<link rel="stylesheet" href="\/style\.css"/);
  }
});
