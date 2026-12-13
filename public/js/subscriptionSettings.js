import { $, api, attempt, esc, modal } from './util.js';
import { SETTINGS_PAGES } from './settingsCatalog.js';
import { pageRow, settingRow, settingsSection } from './settingsUi.js';
import { showAccountSettings } from './accounts.js';
import { createLoginPanels, loginButton, loginDetails } from './agentLogin.js';
// feat/agent-stand-in: the agent's Availability row and "Turn back on now".
import { availabilityBoxHtml } from './availabilityUi.js';

const cli = {
  chatgpt: {
    name: 'Codex CLI', install: 'Install Codex CLI',
    reasoning: ' with High reasoning',
  },
  kimi: {
    name: 'Kimi Code CLI', install: 'Install Kimi Code CLI',
    reasoning: ' with Max thinking',
  },
  antigravity: { name: 'Antigravity CLI' },
};

const notes = {
  antigravity: 'Use it for your own work only: Google does not allow sharing one plan with other people.',
};

export function subscriptionSettingsHtml(page, context = {}) {
  const { agent } = SETTINGS_PAGES[page];
  return {
    actions: `<button type="button" id="${agent}-check">Check again</button>`,
    content: `<div>
      ${notes[page] ? `<p class="settings-note">${esc(notes[page])}</p>` : ''}
      ${settingsSection('Status', `<div id="${agent}-info" aria-live="polite"><p class="settings-note">Checking…</p></div>${availabilityBoxHtml(page, agent, context)}<div id="${agent}-actions"></div><div id="setting-agent-setup" tabindex="-1" data-main-sign-in></div>`)}
      ${settingsSection('Accounts', `<div id="setting-accounts" tabindex="-1"><div id="${agent}-accounts"></div></div>`)}
    </div>`,
  };
}

export function setupRows(page, info, serverMode) {
  if (serverMode || info.installed) return '';
  if (page === 'antigravity') return pageRow(page, 'agent-setup', {
    name: 'Installation', control: '<a href="https://antigravity.google/docs/cli/tutorial/" target="_blank" rel="noopener noreferrer">Install Antigravity CLI</a>',
  });
  const { install } = cli[page];
  return pageRow(page, 'agent-setup', {
    id: undefined,
    name: 'Installation',
    control: `<button type="button" data-install-agent>${install}</button>`,
  });
}

export function statusRows(page, info) {
  const { name, reasoning = '' } = cli[page];
  if (!info) return `<p class="settings-note field-msg bad">Could not check ${name}.</p>`;
  const version = pageRow(page, 'installed-version', {
    description: page === 'antigravity' ? info.path || '' : '',
    control: info.installed ? esc(info.version || 'Unknown') : 'Not installed',
  });
  if (!info.installed) return version;
  const plan = info.plan ? ` (${info.plan.charAt(0).toUpperCase()}${info.plan.slice(1)})` : '';
  const models = info.models || [];
  const model = models.find(({ id }) => id === info.preferredModel)?.name || info.preferredModel || `${name} default`;
  return version + [
    pageRow(page, 'sign-in', {
      description: !info.loggedIn ? info.message : '',
      control: info.loggedIn ? `<span class="field-msg ok">Signed in${esc(plan)}</span>` : 'Not signed in',
    }),
    pageRow(page, 'default-model', {
      control: info.loggedIn ? esc(model + reasoning) : '—',
      detail: `<p class="settings-note muted">Always the newest model. Subcrew updates the ${esc(name)} soon after a new release.</p>` +
        (info.loggedIn && models.length ? `<details><summary>Available models</summary><p>${esc(models.map(({ name }) => name).join(', '))}</p></details>` : ''),
      ...(page === 'kimi' && info.loggedIn && !info.hasK31 ? { description: 'K3.1 Pro is missing from your model list. Sign in again to refresh it.' } : {}),
    }),
  ].join('');
}

export function mainAccountHtml(main, installed) {
  return !main || !installed ? '' : settingRow({ name: 'Main account', control: loginButton(main), detail: loginDetails(main) });
}

export function wireSubscriptionSettings(root, page, { serverMode, loadAgent, onStatus, onRows }) {
  const { agent } = SETTINGS_PAGES[page];
  const selector = (part) => `#${agent}-${part}`;
  const info = $(selector('info'), root);
  const actions = $(selector('actions'), root);
  const mainSignIn = $('[data-main-sign-in]', root);
  const accounts = $(selector('accounts'), root);
  const button = $(selector('check'), root);
  let request = 0;
  let reloadAccounts;
  let loadingAccounts;
  let agentInfo;
  const bindLogin = createLoginPanels(root, agent, () => show(true));

  async function show(refresh) {
    const current = ++request;
    button.disabled = true;
    const result = await loadAgent(agent, refresh);
    if (!root.isConnected || request !== current) return;
    button.disabled = false;
    agentInfo = result;
    info.innerHTML = statusRows(page, result);
    actions.innerHTML = result ? setupRows(page, result, serverMode) : '';
    const setup = $('[data-install-agent]', actions);
    if (setup) setup.onclick = async () => {
      const result = await attempt(() => api('POST', `/api/agents/${agent}/setup`, { action: 'install' }));
      if (result === undefined || !root.isConnected) return;
      modal(`<h2>${esc(setup.textContent)}</h2>
        <p>Finish installing in the PowerShell window, then press <b>Check again</b> and <b>Sign in</b> here.</p>
        <button class="primary" data-close>OK</button>`);
    };
    onStatus();
    onRows();
    await loadAccounts();
  }

  function showMain(rows) {
    const main = rows.find((row) => row.main);
    mainSignIn.innerHTML = mainAccountHtml(main, Boolean(agentInfo?.installed));
    const login = $('[data-account-login]', mainSignIn);
    if (login) bindLogin(login, main, 'status');
    onRows();
  }

  function loadAccounts() {
    if (reloadAccounts) return attempt(reloadAccounts);
    loadingAccounts ??= showAccountSettings(accounts, agent, () => show(false), { bindLogin, onRows: showMain, isInstalled: () => Boolean(agentInfo?.installed) })
      .then((reload) => { reloadAccounts = reload; })
      .finally(() => { loadingAccounts = null; });
    return loadingAccounts;
  }

  button.onclick = () => show(true);
  show(false);
  // feat/agent-stand-in: after "Turn back on now", check again, so the accounts no longer show as resting.
  return () => show(true);
}
