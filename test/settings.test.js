import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS } from '../public/js/agents.js';
import { SETTINGS_GROUPS, SETTINGS_PAGES, searchSettings, settingsAvailable } from '../public/js/settingsCatalog.js';
import { agentReadiness } from '../public/js/settingsNav.js';
import { madeByText, settingsPageHtml, wireSettingsPage } from '../public/js/settingsPages.js';
import { bindInstantSetting } from '../public/js/settingsUi.js';
import { showAccountSettings } from '../public/js/accounts.js';
import { mainAccountHtml, setupRows, statusRows } from '../public/js/subscriptionSettings.js';
import { wireCredential } from '../public/js/credentialSettings.js';
import { taskLevelsPage, wireTaskLevelSettings } from '../public/js/taskLevelSettings.js';
import { DEFAULT_TASK_LEVELS } from '../public/js/taskLevels.js';

const desktop = { settings: {}, trayAvailable: true, canRestart: true, port: 4280, modelOptions: '<option>Default</option>' };
const web = { ...desktop, serverMode: true, publicUrl: 'https://runner.example' };
const owner = { ...web, me: { id: 1, name: 'Alex Morgan', email: 'alex@example.com', role: 'owner', needs_email: false, main_owner: true } };
const member = { ...web, me: { id: 2, name: 'Sam Lee', email: 'sam@example.com', role: 'member', needs_email: false, main_owner: false } };
const WEB_PAGES = ['people', 'account', 'sign-in', 'web-address'];

function ids(html) {
  return [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
}

test('every settings menu item renders a titled page in the shared order', () => {
  const pages = SETTINGS_GROUPS.flatMap((group) => group.pages);
  assert.deepEqual(pages, [
    'general', 'limits', 'task-levels', 'chatgpt', 'kimi', 'antigravity', 'openai', 'claude', 'openrouter', 'github', 'claude-code', 'picture-jobs',
    'people', 'account', 'sign-in', 'web-address', 'share', 'backup', 'move', 'help',
  ]);
  assert.deepEqual(pages.filter((page) => SETTINGS_PAGES[page].agent), AGENTS.map(({ page }) => page));
  for (const page of pages) {
    const html = settingsPageHtml(page, WEB_PAGES.includes(page) ? owner : desktop);
    assert.ok(html.includes(`data-settings-page="${page}"`));
    assert.ok(html.includes(`<h1 tabindex="-1">${SETTINGS_PAGES[page].title}</h1>`));
    assert.equal(new Set(ids(html)).size, ids(html).length, page);
    assert.doesNotMatch(html, /Save settings/);
  }
  for (const context of [owner, desktop, member, web]) {
    assert.equal(settingsAvailable(SETTINGS_PAGES['picture-jobs'], context), context === owner || context === desktop);
  }
  assert.equal(settingsAvailable(SETTINGS_PAGES['web-address'], desktop), false);
  assert.equal(settingsAvailable(SETTINGS_PAGES.move, web), false);
  assert.equal(settingsAvailable(SETTINGS_PAGES['web-address'], web), true);
  assert.equal(settingsAvailable(SETTINGS_PAGES.move, desktop), true);
});

test('existing controls and check targets are on the page that uses them', () => {
  const oldIds = {
    general: ['settings-form', 'account-switch-warning'],
    chatgpt: ['codex-check', 'codex-info', 'codex-actions', 'codex-accounts'],
    kimi: ['kimi-check', 'kimi-info', 'kimi-actions', 'kimi-accounts'],
    antigravity: ['antigravity-check', 'antigravity-info', 'antigravity-actions', 'antigravity-accounts'],
    claude: ['test-key', 'key-msg'],
    openai: ['openai-settings', 'openai-key', 'openai-run-budget', 'openai-monthly-cap'],
    openrouter: ['openrouter-settings', 'openrouter-key', 'openrouter-run-budget', 'openrouter-monthly-cap'],
    github: ['github-settings', 'github-token', 'github-remove', 'github-check', 'github-msg'],
    'claude-code': ['claude-code', 'token-name', 'token-make', 'token-result', 'token-list', 'agent-link-name', 'agent-link-result'],
    account: ['password-form', 'password-msg', 'account-profile', 'account-sign-out'],
    people: ['people-list', 'invite-form', 'invite-email', 'invite-role', 'invite-make', 'invite-list', 'signup-msg', 'guest-make', 'guest-off', 'guest-result'],
    'sign-in': ['signin-settings', 'setting-github-signin', 'setting-google-signin', 'setting-mail', 'signin-email-card'],
    'web-address': ['web-address-form', 'web-address'],
    share: ['share-key', 'share-cap', 'share-make', 'share-result'],
    backup: ['backup', 'backup-files', 'backup-download', 'backup-msg', 'restore-folder', 'restore-browse', 'restore-file', 'restore-start', 'restore-report'],
    move: ['app-folder', 'open-app', 'outside-projects'],
    help: ['diag', 'open-logs', 'open-data', 'restart', 'shutdown'],
  };
  for (const [page, expected] of Object.entries(oldIds)) {
    const html = settingsPageHtml(page, ['claude-code', ...WEB_PAGES].includes(page) ? owner : desktop);
    assert.doesNotMatch(html, /<[^>]*\sid="[^"]+"[^>]*\sid="/, `${page} has one ID per element`);
    const rendered = ids(html);
    for (const id of expected) assert.ok(rendered.includes(id), `${page} renders #${id}`);
  }
  assert.match(settingsPageHtml('sign-in', owner), /id="setting-mail" tabindex="-1" role="group"\s+aria-labelledby="setting-mail-name" aria-describedby="setting-mail-description mail-state"/);
  const antigravity = settingsPageHtml('antigravity', web);
  assert.match(antigravity, /Use it for your own work only: Google does not allow sharing one plan with other people\./);
  assert.equal(antigravity.match(/Uses your Google AI plan through/g)?.length, 1);
  assert.doesNotMatch(settingsPageHtml('general', web), /name="(?:start_with_windows|tray_icon|port)"/);
  assert.doesNotMatch(settingsPageHtml('general', { ...desktop, trayAvailable: false }), /name="tray_icon"/);
  assert.doesNotMatch(settingsPageHtml('backup', web), /id="restore-folder"/);
  assert.doesNotMatch(settingsPageHtml('help', web), /id="(?:open-logs|open-data|shutdown)"/);
});

test('Access and Claude Code offer the browser origin when it differs from the web address', (t) => {
  const origin = 'https://app.example.test:8443';
  globalThis.location = { origin };
  t.after(() => { delete globalThis.location; });
  for (const page of ['web-address', 'claude-code']) {
    assert.match(settingsPageHtml(page, web), /data-web-address-suggestion>/);
    assert.match(settingsPageHtml(page, web), /You opened the app at https:\/\/app\.example\.test:8443\. Use it as the web address\?/);
  }
  assert.doesNotMatch(settingsPageHtml('claude-code', desktop), /data-use-web-address|id="web-address"/);
  assert.match(settingsPageHtml('web-address', web), /id="web-address"[^>]+value="" placeholder="https:\/\/runner\.example"/);
  assert.match(settingsPageHtml('claude-code', web), /agent-runner https:\/\/runner\.example\/api\/mcp/);
  const updated = { ...web, settings: { web_address: origin } };
  assert.match(settingsPageHtml('web-address', updated), /id="web-address"[^>]+value="https:\/\/app\.example\.test:8443"/);
  const claudeCode = settingsPageHtml('claude-code', updated);
  assert.match(claudeCode, /data-web-address-suggestion hidden/);
  assert.match(claudeCode, /agent-runner https:\/\/app\.example\.test:8443\/api\/mcp/);
  assert.match(claudeCode, /https:\/\/app\.example\.test:8443\/api\/v1/);
});

test('Claude Code’s lists say who made each access token and app connection, and when one does not work', () => {
  const owner = { id: 2, name: 'Ayşe', role: 'owner' };
  assert.equal(madeByText('Made', owner), ' by Ayşe');
  assert.equal(madeByText('Connected', { ...owner, role: 'member' }), ' by Ayşe · Not working while Ayşe is a Member');
  assert.equal(madeByText('Made', { id: 2, name: null, role: null }), ' by someone who was removed · Not working');
  // Made before Subcrew kept who made them (src/db.js created_by): an owner removes any they do not know.
  assert.equal(madeByText('Made', null), ' · Who made it is not known');
  assert.equal(madeByText('Connected', null), ' · Who connected it is not known');
});

test('Claude Code’s lists show who made each one in the web version only (the desktop version has no people)', async (t) => {
  const lists = {
    '/api/connected-apps': [{
      id: 'grant-1', name: 'Claude', scope: 'read write', created_at: '2026-12-01T10:00:00.000Z', last_used: null,
      made_by: { id: 2, name: 'Ayşe', role: 'member' },
    }],
    '/api/access-tokens': [
      { id: 1, name: 'Old script', created_at: '2026-11-01T10:00:00.000Z', last_used: null, sessions: 0, made_by: null },
      { id: 2, name: 'New script', created_at: '2026-12-01T10:00:00.000Z', last_used: null, sessions: 3, made_by: { id: 1, name: 'Alex Morgan', role: 'owner' } },
    ],
  };
  t.mock.method(globalThis, 'fetch', async (url) => Response.json(lists[url] ?? {}));
  const show = (context) => {
    const parts = {
      '#connected-app-list': { innerHTML: '', querySelectorAll: () => [] },
      '#token-list': { innerHTML: '', querySelectorAll: () => [] },
      '[data-token-create]': {}, '#token-name': {}, '#token-make': {}, '#token-result': {},
    };
    wireSettingsPage({ isConnected: true, querySelector: (selector) => parts[selector], querySelectorAll: () => [], addEventListener() {} }, 'claude-code', context);
    return parts;
  };
  const inWeb = show(owner);
  const onDesktop = show(desktop);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(inWeb['#connected-app-list'].innerHTML, /View and change · Connected [^<]+ by Ayşe · Not working while Ayşe is a Member · Not used yet/);
  assert.match(inWeb['#token-list'].innerHTML, /Old script[\s\S]*?Made [^<]+ · Who made it is not known · Not used yet · 0 sessions started/);
  assert.match(inWeb['#token-list'].innerHTML, /New script[\s\S]*?Made [^<]+ by Alex Morgan · Not used yet · 3 sessions started/);
  for (const list of ['#connected-app-list', '#token-list']) {
    assert.match(onDesktop[list].innerHTML, /Not used yet/);
    assert.doesNotMatch(onDesktop[list].innerHTML, / by |not kept|Not working/);
  }
});

test('Agent link form asks for one named link and provides a copy button', async t => {
  const calls = [];
  const link = 'https://app.example.test/connect/example';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method !== 'POST') return Response.json([]);
    calls.push([url, JSON.parse(options.body)]);
    return Response.json({ id: 17, link });
  });
  const button = {};
  const elements = {
    '#connected-app-list': { querySelectorAll: () => [] },
    '#token-list': { querySelectorAll: () => [] },
    '[data-token-create]': {}, '#token-name': {}, '#token-make': {}, '#token-result': {},
    '[data-agent-link]': { querySelector: () => button },
    '#agent-link-name': { value: '  Laptop ' }, '#agent-link-result': { dataset: {} },
  };
  wireSettingsPage({ isConnected: true, querySelector: key => elements[key], querySelectorAll: () => [], addEventListener() {} }, 'claude-code', owner);
  await elements['[data-agent-link]'].onsubmit({ preventDefault() {} });
  assert.deepEqual(calls, [['/api/access-tokens', { name: 'Laptop', agent_link: true }]]);
  assert.equal(button.disabled, false);
  assert.equal(elements['#agent-link-name'].value, '');
  assert.ok(elements['#agent-link-result'].innerHTML.includes(`data-copy="${link}"`));
  assert.ok(!elements['#token-list'].innerHTML.includes(link));
});

test('key and token rows offer just Add when empty and show their saved actions otherwise', () => {
  const credentials = [
    ['claude', 'api_key_masked', 'Add key', ['Test', 'Replace']],
    ['openai', 'openai_key_masked', 'Add key', ['Check', 'Replace', 'Remove']],
    ['openrouter', 'openrouter_key_masked', 'Add key', ['Check', 'Replace', 'Remove']],
    ['github', 'github_token_masked', 'Add token', ['Check again', 'Replace', 'Remove']],
  ];
  for (const [page, setting, add, saved] of credentials) {
    const actions = (masked) => {
      const { 1: row } = settingsPageHtml(page, { ...desktop, settings: { [setting]: masked } })
        .match(/<div class="setting-actions">([\s\S]*?)<\/div>/);
      return row;
    };
    const visibleButtons = (row) => [...row.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)]
      .filter(([, attrs]) => !/\bhidden\b/.test(attrs)).map(([, , label]) => label);
    const empty = actions('');
    assert.match(empty, /class="muted" data-credential-mask>Not set</);
    assert.deepEqual(visibleButtons(empty), [add]);
    const set = actions('••••');
    assert.match(set, /class="mono" data-credential-mask>••••</);
    assert.deepEqual(visibleButtons(set), saved);
  }
});

test('adding and removing a token updates the row in place', async () => {
  const input = { value: '', focus() {} };
  const editor = {};
  const add = { dataset: { addLabel: 'Add token' }, setAttribute() {}, focus() {} };
  const check = {};
  const remove = {};
  const mask = {};
  const cancel = {};
  const nodes = {
    input, '[data-credential-editor]': editor, '[data-credential-edit]': add, '[data-credential-check]': check,
    '[data-credential-mask]': mask, '[data-credential-remove]': remove, '[data-credential-cancel]': cancel, '[role=status]': {},
  };
  const form = {
    isConnected: true,
    querySelector: (selector) => nodes[selector],
    querySelectorAll: () => [add, check, remove, cancel],
  };
  const calls = [];
  wireCredential(form, {
    masked: '',
    async run(method, value) {
      calls.push([method, value]);
      return { masked: method === 'DELETE' ? '' : '••••', changed: true };
    },
  });
  assert.equal(add.textContent, 'Add token');
  assert.equal(check.hidden, true);
  assert.equal(remove.hidden, true);
  assert.deepEqual(calls, []);
  add.onclick();
  assert.equal(editor.hidden, false);
  input.value = 'example token';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(editor.hidden, true);
  assert.equal(add.textContent, 'Replace');
  assert.equal(mask.className, 'mono');
  assert.equal(check.hidden, false);
  assert.equal(remove.hidden, false);
  await remove.onclick();
  assert.equal(add.textContent, 'Add token');
  assert.equal(mask.textContent, 'Not set');
  assert.equal(mask.className, 'muted');
  assert.equal(check.hidden, true);
  assert.equal(remove.hidden, true);
  assert.deepEqual(calls, [['PUT', 'example token'], ['DELETE', undefined]]);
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
    ['GET', '/api/agents/antigravity/accounts'], ['POST', '/api/share-copy'],
  ]);
});

test('search finds row names, descriptions and keywords and skips unavailable controls', () => {
  assert.deepEqual(searchSettings('Step LIMIT', desktop)[0], { page: 'limits', row: 'step-limit', title: 'Step limit' });
  assert.ok(searchSettings('startup', desktop).some(({ row }) => row === 'catch-up'));
  assert.ok(searchSettings('backup size limit', desktop).some(({ row }) => row === 'restore-size'));
  for (const agent of ['claude', 'openrouter', 'openai']) {
    assert.ok(searchSettings('monthly cap', desktop).some(({ page, row }) => page === agent && row === 'monthly-cap'));
  }
  assert.ok(searchSettings('github token', web).some(({ row }) => row === 'github-token'));
  assert.ok(searchSettings('access token', web).some(({ row }) => row === 'make-token'));
  assert.ok(!searchSettings('app address', desktop).some(({ row }) => row === 'app-address'));
  assert.deepEqual(searchSettings('port', web), []);
  assert.deepEqual(searchSettings('sign-in password', desktop), []);
  assert.deepEqual(searchSettings('invite', desktop), []);
  assert.ok(searchSettings('invite', owner).some(({ page, row }) => page === 'people' && row === 'invite'));
  assert.ok(searchSettings('demo login', owner).some(({ page, row }) => page === 'people' && row === 'guest-login'));
  assert.deepEqual(searchSettings('sign-in password', owner)[0], { page: 'account', row: 'password', title: 'Sign-in password' });
  assert.deepEqual(searchSettings('test email', owner), [{ page: 'sign-in', row: 'mail', title: 'Send emails' }]);
  assert.deepEqual(searchSettings('client id secret callback', owner).map(({ row }) => row), ['github-signin', 'google-signin']);
  assert.ok(searchSettings('smtp app password', owner).some(({ row }) => row === 'mail'));
  for (const context of [member, { ...web, me: { role: 'guest' } }]) {
    assert.equal(settingsAvailable(SETTINGS_PAGES['sign-in'], context), false);
    assert.deepEqual(searchSettings('test email', context), []);
  }
  assert.deepEqual(searchSettings('unknown_setting_xyz', web), []);
  assert.deepEqual(searchSettings('Gemini', web), []);
});

test('Task levels has searchable rows and only offers other agents as backups', () => {
  for (const word of ['hard', 'medium', 'easy', 'level', 'backup', 'routing', 'which agent']) {
    assert.ok(searchSettings(word, web).some(({ page, row }) => page === 'task-levels' && row), word);
  }
  const html = settingsPageHtml('task-levels', desktop);
  assert.match(html, /setting-hard-description">New features, changes across many files, tricky bugs and design work/);
  const effortLabels = (level) => {
    const options = html.match(new RegExp(`id="task-${level}-effort"[^>]*>(.*?)</select>`))[1];
    return [...options.matchAll(/<option[^>]*>([^<]+)<\/option>/g)].map(([, label]) => label);
  };
  assert.deepEqual(effortLabels('hard'), ['Default: High', 'Low (fastest)', 'Medium', 'High (recommended)', 'Extra high', 'Max', 'Ultra (slowest)']);
  assert.deepEqual(effortLabels('easy'), ['Default: Max', 'Low (fastest)', 'High', 'Max (best results)']);
  const hardBackup = html.match(/id="task-hard-backup"[^>]*>(.*?)<\/select>/)[1];
  assert.match(hardBackup, /^<option value="">None<\/option>/);
  assert.doesNotMatch(hardBackup, /value="codex"/);
  const settings = { task_levels: JSON.stringify({ hard: { agent: 'openrouter' }, medium: { agent: 'openrouter' } }) };
  const routers = settingsPageHtml('task-levels', { ...desktop, settings });
  assert.match(routers, /id="task-hard-model-search"/);
  assert.match(routers, /id="task-medium-model-search"/);
  assert.equal(new Set(ids(routers)).size, ids(routers).length);
});

test('choosing the backup as the primary swaps both agents in one save and reverts both if saving fails', async () => {
  const levels = { ...DEFAULT_TASK_LEVELS, medium: { ...DEFAULT_TASK_LEVELS.medium, model: 'gpt-fixture' } };
  const calls = [];
  let respond;
  const backup = {};
  const status = {};
  const options = { querySelector: () => null };
  const readiness = {};
  const controls = { querySelector: (selector) => ({ '[data-task-options]': options, '[data-task-readiness]': readiness }[selector]) };
  const row = { querySelector: () => status };
  const input = {
    name: 'agent', value: 'kimi',
    closest: (selector) => selector === '[data-task-level]' ? { dataset: { taskLevel: 'medium' } } : row,
    matches: (selector) => selector === 'select',
  };
  const root = Object.assign(control(), {
    isConnected: true,
    querySelector: (selector) => selector === '#task-medium-backup' ? backup : controls,
    querySelectorAll: () => [input, backup],
  });
  wireTaskLevelSettings(root, {
    settings: { task_levels: JSON.stringify(levels) },
    loadTaskAgents: async () => ({}),
    saveSetting(...args) {
      calls.push(args);
      return new Promise((resolve, reject) => { respond = { resolve, reject }; });
    },
  });
  await Promise.resolve();

  const saving = root.fire('change', { target: input });
  const swapped = { ...levels, medium: { agent: 'kimi', model: '', effort: '', backup: 'codex' } };
  assert.deepEqual(calls, [['PUT', '/api/settings', { task_levels: swapped }]]);
  assert.match(backup.innerHTML, /<option value="codex" selected>ChatGPT<\/option>/);
  assert.doesNotMatch(backup.innerHTML, /value="kimi"/);
  respond.resolve({ task_levels: JSON.stringify(swapped) });
  await saving;
  assert.equal(status.textContent, 'Saved');
  assert.match(backup.innerHTML, /<option value="codex" selected>ChatGPT<\/option>/);

  input.value = 'codex';
  const retry = root.fire('change', { target: input });
  assert.match(backup.innerHTML, /<option value="kimi" selected>Kimi<\/option>/);
  respond.reject(new Error('Try again.'));
  await retry;
  assert.equal(input.value, 'kimi');
  assert.match(backup.innerHTML, /<option value="codex" selected>ChatGPT<\/option>/);
  assert.equal(status.textContent, 'Try again.');
});

test('agent dots use cached CLI results and saved-key flags', () => {
  const cached = { antigravity: { installed: true, loggedIn: true }, codex: { installed: true, loggedIn: false }, kimi: { installed: false } };
  const settings = { has_api_key: true, openrouter_key_masked: '' };
  assert.equal(agentReadiness('antigravity', settings, cached)[0], 'ready');
  assert.equal(agentReadiness('codex', settings, cached)[0], 'needed');
  assert.equal(agentReadiness('kimi', settings, cached)[0], 'missing');
  assert.equal(agentReadiness('claude', settings, cached)[0], 'ready');
  assert.equal(agentReadiness('openrouter', settings, cached)[0], 'needed');
});

test("ChatGPT's installed version does not include the program path", () => {
  const html = statusRows('chatgpt', {
    installed: true, loggedIn: true, version: '0.8.1', path: 'C:\\Tools\\codex.exe', models: [],
  });
  assert.match(html, /Installed version/);
  assert.match(html, /0\.8\.1/);
  assert.doesNotMatch(html, /C:\\Tools\\codex\.exe/);
});

test('subscription pages describe automatic upgrades within the recommended line', () => {
  for (const page of ['chatgpt', 'kimi', 'antigravity']) {
    const html = statusRows(page, { installed: true, loggedIn: true, preferredModel: 'latest-model' });
    assert.ok(html.includes('Automatic (now Latest Model)'));
    assert.ok(html.includes(`The program's recommended model, moved to its newer versions as they appear.`));
  }
});

test('task levels show friendly model names for automatic and explicit choices', () => {
  const settings = { default_model: 'claude-sonnet-5-5', claude_default_choice: 'newest-sonnet',
    task_levels: JSON.stringify({ hard: { agent: 'claude' }, medium: { agent: 'codex', model: 'gpt-6.3-astra' } }) };
  const html = taskLevelsPage({ settings });
  assert.ok(html.includes('Newest Sonnet (now Claude Sonnet 5.5)'));
  assert.ok(html.includes('>GPT-6.3 Astra</option>'));
  assert.doesNotMatch(html, /newest-sonnet|>gpt-6|claude-sonnet-/);
  settings.claude_default_choice = settings.default_model;
  assert.ok(taskLevelsPage({ settings }).includes('Default (Claude Sonnet 5.5)'));
});

test('uninstalled CLIs show installation without sign-in controls in status or account rows', async (t) => {
  for (const page of ['chatgpt', 'kimi', 'antigravity']) {
    const info = { installed: false, loggedIn: false, path: '/missing/cli', install_command: 'install the CLI' };
    const status = statusRows(page, info);
    assert.match(status, /Not installed/);
    assert.doesNotMatch(status, /Sign-in status|Default model|data-account-login/);
    const setup = setupRows(page, info, false);
    assert.match(setup, /Install/);
    assert.doesNotMatch(setup, /Sign in|data-account-login/);
  }
  const main = { id: 1, label: 'Main', main: true, state: 'signed_out', signed_in: false };
  assert.equal(mainAccountHtml(main, false), '');
  assert.match(mainAccountHtml(main, true), /data-account-login="1"/);

  t.mock.method(globalThis, 'fetch', async () => Response.json([main]));
  const list = { querySelectorAll: () => [] };
  const children = { '.agent-account-list': list, '.agent-account-add': { addEventListener() {} } };
  const accounts = { isConnected: true, querySelector: (selector) => children[selector] };
  await showAccountSettings(accounts, 'codex', () => {}, { isInstalled: () => false });
  assert.match(list.innerHTML, /Check again/);
  assert.doesNotMatch(list.innerHTML, /data-account-login|Sign in|Use a terminal instead/);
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
  input.value = '99999';
  input.fire('input');
  assert.match(status.textContent, /0 to 500/);
  assert.equal(status.className, 'field-msg setting-save bad');
  assert.equal(calls.length, 1);
  await input.fire('change');
  await input.fire('blur');
  assert.equal(input.value, '0');
  assert.equal(status.textContent, '', 'restoring a valid value clears the number error');
  assert.equal(calls.length, 1);
  input.value = '-1';
  input.fire('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(input.value, '0');
  assert.equal(status.textContent, '', 'restoring with Enter also clears the number error');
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


test('a number error clears as soon as the value is valid again', async () => {
  const input = control('default_turn_limit', 'number', '50');
  const status = {};
  bindInstantSetting(input, status, { async request(method, url, body) { return body; } });
  input.value = '99999';
  input.fire('input');
  assert.match(status.textContent, /0 to 500/);
  input.value = '51';
  input.fire('input');
  assert.equal(status.textContent, '');
  assert.equal(status.className, 'field-msg setting-save');
  input.value = '99999';
  input.fire('input');
  await input.fire('change');
  assert.equal(input.value, '50');
  assert.equal(status.textContent, '');
});

// ---------- feat/agent-stand-in: Availability rows, the resting dot and the Task levels order ----------

const inThreeHours = new Date(Date.now() + 3 * 3_600_000).toISOString();
const outAgents = {
  codex: { agent: 'codex', available: false, reason: 'usage', until: inThreeHours, until_known: true, takes_new_work_instead: 'kimi', projects: 2 },
  kimi: { agent: 'kimi', available: true, reason: null, until: null, projects: 1 },
  claude: { agent: 'claude', available: false, reason: 'cap', until: '2027-01-01T12:00:00.000Z', until_known: true, projects: 1 },
  openrouter: { agent: 'openrouter', available: false, reason: 'credit', until: inThreeHours, until_known: false, projects: 0 },
};

test('agent dots rest while an agent is out of usage, credit or its monthly cap', () => {
  const settings = { has_api_key: true, openrouter_key_masked: 'sk-…' };
  const signedIn = { codex: { installed: true, loggedIn: true }, kimi: { installed: true, loggedIn: true } };
  const [state, words] = agentReadiness('codex', settings, signedIn, outAgents);
  assert.equal(state, 'resting');
  assert.match(words, /^Out of usage until today \d\d:\d\d$|^Out of usage until tomorrow \d\d:\d\d$/);
  assert.deepEqual(agentReadiness('claude', settings, signedIn, outAgents), ['resting', 'Monthly cap reached until 1 Jan']);
  assert.deepEqual(agentReadiness('openrouter', settings, signedIn, outAgents), ['resting', 'Out of credit']);
  assert.deepEqual(agentReadiness('kimi', settings, signedIn, outAgents), ['ready', 'Ready']);
  // Setting the agent up comes first; an unchecked CLI still rests when the server says it is out.
  assert.equal(agentReadiness('codex', settings, { codex: { installed: true, loggedIn: false } }, outAgents)[0], 'needed');
  assert.equal(agentReadiness('openrouter', { openrouter_key_masked: '' }, {}, outAgents)[0], 'needed');
  assert.equal(agentReadiness('codex', settings, {}, outAgents)[0], 'resting');
  // Without the server's facts, the CLI's own flags still show it.
  assert.deepEqual(agentReadiness('codex', settings, { codex: { installed: true, loggedIn: true, outOfUsage: true } }), ['resting', 'Out of usage']);
});

test('every agent page has an Availability row with Turn back on now while it is out of usage or credit', () => {
  const context = { ...desktop, settings: { has_api_key: true, openrouter_key_masked: 'sk-…' }, agentsAvailability: outAgents };
  for (const { id: agent, page } of AGENTS) {
    const html = settingsPageHtml(page, context);
    assert.match(html, new RegExp(`<div data-availability="${agent}">`), page);
    assert.match(html, /id="setting-availability-description"/, page);
    assert.equal(new Set(ids(html)).size, ids(html).length, page);
    assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /stand-in/i, page);
  }
  const chatgpt = settingsPageHtml('chatgpt', context);
  assert.match(chatgpt, /ChatGPT is out of usage until .+\. Kimi takes its new work until then\./);
  assert.match(chatgpt, /<button type="button" class="small" data-turn-on="codex">Turn back on now<\/button>/);
  // The monthly cap is the owner's own limit: change the cap instead.
  const claude = settingsPageHtml('claude', context);
  assert.match(claude, /Claude reached its monthly cap until .+\. New messages for its projects wait until then\./);
  assert.match(claude, /href="#\/settings\/claude\/monthly-cap">Change cap</);
  assert.doesNotMatch(claude, /data-turn-on/);
  const openrouter = settingsPageHtml('openrouter', context);
  assert.match(openrouter, /OpenRouter is out of credit \(the app tries again .+\)\. New messages for its projects wait until it is back\./);
  assert.match(openrouter, /data-turn-on="openrouter"/);
  assert.match(settingsPageHtml('kimi', context), /It takes new work now\./);
  assert.match(settingsPageHtml('kimi', desktop), /Not checked yet\./);
  const off = settingsPageHtml('chatgpt', { ...context, settings: { auto_stand_in: false } });
  assert.match(off, /ChatGPT is out of usage until .+\. Its sessions cannot start until then\./);
  for (const word of ['availability', 'turn back on', 'out of usage']) {
    assert.ok(searchSettings(word, desktop).some(({ page, row }) => page === 'chatgpt' && row === 'availability'), word);
  }
});

test('Task levels lets another agent take over, in an order the owner chooses', () => {
  for (const word of ['out of usage', 'take over', 'in this order']) {
    assert.ok(searchSettings(word, desktop).some(({ page, row }) => page === 'task-levels' && ['auto-stand-in', 'stand-in-order'].includes(row)), word);
  }
  const html = settingsPageHtml('task-levels', desktop);
  assert.equal(new Set(ids(html)).size, ids(html).length);
  assert.match(html, /<input type="checkbox" role="switch" name="auto_stand_in" id="auto_stand_in" data-instant-setting[^>]* checked>/);
  const order = html.match(/<ol class="stand-in-order"[^>]*>(.*?)<\/ol>/s)[1];
  const rows = [...order.matchAll(/<li class="stand-in-agent( off)?" data-stand-in="(\w+)">/g)].map(([, off, agent]) => [agent, !off]);
  // Subscriptions come first, then OpenAI API. Claude and OpenRouter stay off until the owner adds them.
  assert.deepEqual(rows, [['codex', true], ['antigravity', true], ['kimi', true], ['openai', true], ['claude', false], ['openrouter', false]]);
  assert.equal(order.match(/costs money/g).length, 3);
  assert.match(order, /data-stand-in="codex">.*?aria-label="Move ChatGPT up" title="Move up" disabled/s);
  assert.match(order, /aria-label="Move OpenRouter down" title="Move down" disabled/);
  for (const level of ['hard', 'medium', 'easy']) assert.match(html, new RegExp(`data-task-now="${level}"`));
  // The words on the page never say "stand-in".
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /stand-in/i);

  const chosen = settingsPageHtml('task-levels', { ...desktop, settings: { auto_stand_in: false, stand_in_order: '["openrouter","kimi"]' } });
  assert.doesNotMatch(chosen, /id="auto_stand_in"[^>]* checked/);
  const chosenRows = [...chosen.matchAll(/<li class="stand-in-agent( off)?" data-stand-in="(\w+)">/g)].map(([, off, agent]) => [agent, !off]);
  assert.deepEqual(chosenRows, [['openrouter', true], ['kimi', true], ['codex', false], ['antigravity', false], ['openai', false], ['claude', false]]);
});

// feat/agent-stand-in: after "Turn back on now", the agent's page checks again, so its accounts no longer show as resting.
test('Turn back on now on a ChatGPT, Kimi or Antigravity page checks the agent and its accounts again', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([options.method, url]);
    return Response.json(url.endsWith('/turn-on') ? { agent: 'kimi', availability: { agent: 'kimi', available: true } } : []);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.document = { createElement: () => ({ remove() {} }), querySelector: () => ({ append() {} }) };
  t.after(() => { delete globalThis.document; });
  // A page of stand-in elements: each selector finds its own element, except the optional install and sign-in buttons.
  const absent = new Set(['[data-install-agent]', '[data-account-login]']);
  const element = () => {
    const found = {};
    return {
      isConnected: true, innerHTML: '', dataset: {}, disabled: false,
      querySelector: (selector) => (absent.has(selector) ? null : (found[selector] ??= element())),
      querySelectorAll: () => [],
      addEventListener() {},
    };
  };
  const clicks = [];
  const root = { ...element(), addEventListener: (type, listener) => { if (type === 'click') clicks.push(listener); } };
  const checks = [];
  const loadAgent = async (agent, refresh) => {
    checks.push([agent, refresh]);
    return { installed: true, loggedIn: true, version: '1.0.0', models: [] };
  };
  wireSettingsPage(root, 'kimi', { ...desktop, loadAgent, onStatus() {}, onRows() {}, refresh: async () => {} });
  // Wait until the accounts are shown.
  const accounts = root.querySelector('#kimi-accounts');
  for (let i = 0; i < 200 && !accounts.innerHTML.includes('agent-account-add'); i++) await new Promise(setImmediate);
  assert.deepEqual(checks, [['kimi', false]]);
  const button = { disabled: false, isConnected: true, dataset: { turnOn: 'kimi' } };
  const click = { target: { closest: (selector) => (selector === '[data-turn-on]' ? button : null) } };
  for (const listener of clicks) await listener(click);
  assert.deepEqual(checks, [['kimi', false], ['kimi', true]], 'checked again after Turn back on now');
  assert.deepEqual(requests.filter(([, url]) => url === '/api/agents/kimi/accounts').length, 2, 'the accounts are read again');
  assert.ok(requests.some(([method, url]) => method === 'POST' && url === '/api/agents/kimi/turn-on'));
});

// feat/idle-projects
test('Runs and limits has the keep going rows: four numbers and the paid switch, all searchable', () => {
  const settings = { keep_going_sessions_per_day: 8, keep_going_gap_minutes: 2, keep_going_max_failures: 2, keep_going_max_parallel: 3, keep_going_paid: false };
  const html = settingsPageHtml('limits', { ...desktop, settings });
  assert.match(html, /<h2>Keep going<\/h2>/);
  const rows = ['keep-going-sessions', 'keep-going-gap', 'keep-going-failures', 'keep-going-parallel', 'keep-going-paid'];
  for (const row of rows) assert.ok(ids(html).includes(`setting-${row}`), row);
  for (const [key, min, max] of [['keep_going_sessions_per_day', 1, 100], ['keep_going_gap_minutes', 0, 1440], ['keep_going_max_failures', 1, 10], ['keep_going_max_parallel', 1, 20]]) {
    assert.match(html, new RegExp(`type="number" step="any" name="${key}"[^>]* min="${min}" max="${max}" value="${settings[key]}"`), key);
  }
  assert.match(html, /type="checkbox" role="switch" name="keep_going_paid"/);
  assert.doesNotMatch(html, /name="keep_going_paid"[^>]* checked/);
  assert.match(settingsPageHtml('limits', { ...desktop, settings: { ...settings, keep_going_paid: true } }), /name="keep_going_paid"[^>]* checked/);
  const found = searchSettings('keep going', desktop).map(({ row }) => row);
  for (const row of rows) assert.ok(found.includes(row), row);
  assert.ok(searchSettings('continue plan', desktop).some(({ row }) => row === 'keep-going-sessions'));
});
