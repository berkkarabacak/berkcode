import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS } from '../public/js/agents.js';
import { SETTINGS_GROUPS, SETTINGS_PAGES, searchSettings, settingsAvailable } from '../public/js/settingsCatalog.js';
import { agentReadiness } from '../public/js/settingsNav.js';
import { settingsPageHtml, wireSettingsPage } from '../public/js/settingsPages.js';
import { bindInstantSetting } from '../public/js/settingsUi.js';
import { showAccountSettings } from '../public/js/accounts.js';

const desktop = { settings: {}, trayAvailable: true, canRestart: true, port: 4280, modelOptions: '<option>Default</option>' };
const web = { ...desktop, serverMode: true, publicUrl: 'https://runner.example' };

function ids(html) {
  return [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
}

test('every settings menu item renders a titled page in the shared order', () => {
  const pages = SETTINGS_GROUPS.flatMap((group) => group.pages);
  assert.deepEqual(pages, [
    'general', 'limits', 'chatgpt', 'kimi', 'gemini', 'claude', 'openrouter', 'github', 'claude-code',
    'password', 'share', 'backup', 'move', 'help',
  ]);
  assert.deepEqual(pages.filter((page) => SETTINGS_PAGES[page].agent), AGENTS.map(({ page }) => page));
  for (const page of pages) {
    const html = settingsPageHtml(page, page === 'password' ? web : desktop);
    assert.ok(html.includes(`data-settings-page="${page}"`));
    assert.ok(html.includes(`<h1 tabindex="-1">${SETTINGS_PAGES[page].title}</h1>`));
    assert.equal(new Set(ids(html)).size, ids(html).length, page);
    assert.doesNotMatch(html, /Save settings/);
  }
  assert.equal(settingsAvailable(SETTINGS_PAGES.password, desktop), false);
  assert.equal(settingsAvailable(SETTINGS_PAGES.move, web), false);
  assert.equal(settingsAvailable(SETTINGS_PAGES.password, web), true);
  assert.equal(settingsAvailable(SETTINGS_PAGES.move, desktop), true);
});

test('existing controls and check targets are on the page that uses them', () => {
  const oldIds = {
    general: ['settings-form', 'account-switch-warning'],
    chatgpt: ['codex-check', 'codex-info', 'codex-actions', 'codex-accounts'],
    kimi: ['kimi-check', 'kimi-info', 'kimi-actions', 'kimi-accounts'],
    gemini: ['gemini-settings'],
    claude: ['test-key', 'key-msg'],
    openrouter: ['openrouter-settings', 'openrouter-key', 'openrouter-run-budget', 'openrouter-monthly-cap'],
    github: ['github-settings', 'github-token', 'github-remove', 'github-check', 'github-msg'],
    'claude-code': ['claude-code', 'token-name', 'token-make', 'token-result', 'token-list'],
    password: ['password-form', 'password-msg'],
    share: ['share-key', 'share-cap', 'share-make', 'share-result'],
    backup: ['backup', 'backup-files', 'backup-download', 'backup-msg', 'restore-folder', 'restore-browse', 'restore-file', 'restore-start', 'restore-report'],
    move: ['app-folder', 'open-app', 'outside-projects'],
    help: ['diag', 'open-logs', 'open-data', 'restart', 'shutdown'],
  };
  for (const [page, expected] of Object.entries(oldIds)) {
    const rendered = ids(settingsPageHtml(page, ['claude-code', 'password'].includes(page) ? web : desktop));
    for (const id of expected) assert.ok(rendered.includes(id), `${page} renders #${id}`);
  }
  for (const target of ['check', 'info', 'sign-in', 'accounts']) assert.match(settingsPageHtml('gemini', desktop), new RegExp(`data-gemini-${target}`));
  assert.doesNotMatch(settingsPageHtml('general', web), /name="(?:start_with_windows|tray_icon|port)"/);
  assert.doesNotMatch(settingsPageHtml('general', { ...desktop, trayAvailable: false }), /name="tray_icon"/);
  assert.doesNotMatch(settingsPageHtml('backup', web), /id="restore-folder"/);
  assert.doesNotMatch(settingsPageHtml('help', web), /id="(?:open-logs|open-data|shutdown)"/);
});

test('account and ZIP controls keep their IDs when the server returns data', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([options.method, url]);
    return Response.json(url === '/api/share-copy' ? { file: 'App copy.zip', bytes: 2048 } : []);
  });
  const children = {
    '.agent-account-list': { querySelectorAll: () => [] },
    '.agent-account-add': { addEventListener() {} },
  };
  const accounts = { isConnected: true, querySelector: (selector) => children[selector] };
  for (const agent of AGENTS.filter(({ subscription }) => subscription)) {
    await showAccountSettings(accounts, agent.id, () => {});
    assert.ok(ids(accounts.innerHTML).includes(`${agent.id}-account-name`));
  }
  const show = {};
  const zip = {
    '#share-make': {},
    '#share-result': { querySelector: (selector) => selector === '#share-show' ? show : null },
    '#share-key': { checked: false },
    '#share-cap': { value: '20' },
  };
  const share = { querySelector: (selector) => zip[selector], querySelectorAll: () => [], addEventListener() {} };
  wireSettingsPage(share, 'share', desktop);
  await zip['#share-make'].onclick();
  assert.ok(ids(zip['#share-result'].innerHTML).includes('share-show'));
  assert.deepEqual(requests, [
    ['GET', '/api/agents/codex/accounts'], ['GET', '/api/agents/kimi/accounts'],
    ['GET', '/api/agents/gemini/accounts'], ['POST', '/api/share-copy'],
  ]);
});

test('search finds row names, descriptions and keywords and skips unavailable controls', () => {
  assert.deepEqual(searchSettings('Step LIMIT', desktop)[0], { page: 'limits', row: 'step-limit', title: 'Step limit' });
  assert.ok(searchSettings('startup', desktop).some(({ row }) => row === 'catch-up'));
  assert.ok(searchSettings('backup size limit', desktop).some(({ row }) => row === 'restore-size'));
  for (const agent of ['claude', 'openrouter']) {
    assert.ok(searchSettings('monthly cap', desktop).some(({ page, row }) => page === agent && row === 'monthly-cap'));
  }
  assert.ok(searchSettings('github token', web).some(({ row }) => row === 'github-token'));
  assert.ok(searchSettings('access token', web).some(({ row }) => row === 'make-token'));
  assert.ok(!searchSettings('app address', desktop).some(({ row }) => row === 'app-address'));
  assert.deepEqual(searchSettings('port', web), []);
  assert.deepEqual(searchSettings('sign-in password', desktop), []);
  assert.deepEqual(searchSettings('unknown_setting_xyz', web), []);
});

test('agent dots use cached CLI results and saved-key flags', () => {
  const cached = { gemini: { installed: true, loggedIn: true }, codex: { installed: true, loggedIn: false }, kimi: { installed: false } };
  const settings = { has_api_key: true, openrouter_key_masked: '' };
  assert.equal(agentReadiness('gemini', settings, cached)[0], 'ready');
  assert.equal(agentReadiness('codex', settings, cached)[0], 'needed');
  assert.equal(agentReadiness('kimi', settings, cached)[0], 'missing');
  assert.equal(agentReadiness('claude', settings, cached)[0], 'ready');
  assert.equal(agentReadiness('openrouter', settings, cached)[0], 'needed');
});

function control(name, type, value) {
  const listeners = new Map();
  return {
    name, type, value, checked: Boolean(value), ownerDocument: {}, validity: {},
    addEventListener(event, callback) { listeners.set(event, callback); },
    setAttribute() {},
    removeAttribute() {},
    blur() { return listeners.get('blur')?.(); },
    fire(event, payload) { return listeners.get(event)(payload); },
  };
}

test('instant toggle and dropdown saves send only the changed key and show Saved', async () => {
  const calls = [];
  const options = {
    async request(...args) {
      calls.push(args);
      return args[2];
    },
    onSaved(key, value) { calls.push([key, value]); },
  };
  const toggle = control('catch_up_missed', 'checkbox', true);
  const model = control('default_model', 'select-one', 'sonnet');
  for (const input of [toggle, model]) {
    const status = {};
    bindInstantSetting(input, status, options);
    if (input === toggle) toggle.checked = false;
    else model.value = 'opus';
    await input.fire('change');
    assert.equal(status.textContent, 'Saved');
  }
  assert.deepEqual(calls, [
    ['PUT', '/api/settings', { catch_up_missed: false }], ['catch_up_missed', false],
    ['PUT', '/api/settings', { default_model: 'opus' }], ['default_model', 'opus'],
  ]);
});

test('numbers save on blur or Enter, preserve zero, and revert on validation or request errors', async () => {
  const calls = [];
  const input = control('default_turn_limit', 'number', '50');
  const status = {};
  bindInstantSetting(input, status, { async request(...args) {
    calls.push(args);
    if (args[2].default_turn_limit === 49) throw new Error('Try again.');
    return args[2];
  } });
  input.value = '0';
  await input.fire('blur');
  assert.equal(status.textContent, 'Saved');
  input.value = '501';
  await input.fire('blur');
  assert.equal(input.value, '0');
  assert.match(status.textContent, /0 to 500/);
  assert.equal(calls.length, 1);
  input.value = '49';
  await input.fire('blur');
  assert.equal(input.value, '0');
  assert.equal(status.textContent, 'Try again.');
  input.value = '88';
  let entered = false;
  input.fire('keydown', { key: 'Enter', preventDefault() { entered = true; } });
  await Promise.resolve();
  assert.equal(entered, true);
  assert.deepEqual(calls, [
    ['PUT', '/api/settings', { default_turn_limit: 0 }],
    ['PUT', '/api/settings', { default_turn_limit: 49 }],
    ['PUT', '/api/settings', { default_turn_limit: 88 }],
  ]);
});
