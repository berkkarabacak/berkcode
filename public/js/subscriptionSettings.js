import { $, api, attempt, esc, modal } from './util.js';
import { SETTINGS_PAGES } from './settingsCatalog.js';
import { pageRow, settingRow, settingsSection } from './settingsUi.js';
import { showAccountSettings } from './accounts.js';
import { geminiSetupRows } from './geminiSettings.js';
import { createLoginPanels, loginButton, loginDetails } from './agentLogin.js';

const cli = {
  chatgpt: {
    name: 'Codex CLI', install: 'Install Codex CLI',
    reasoning: ' with High reasoning',
  },
  kimi: {
    name: 'Kimi Code CLI', install: 'Install Kimi Code CLI',
    reasoning: ' with Max thinking',
  },
  gemini: { name: 'Gemini CLI' },
  antigravity: { name: 'Antigravity CLI' },
};

const notes = {
  gemini: 'Personal Google accounts (free, Google AI Pro and Ultra) can no longer use Gemini CLI. Use Antigravity instead. Gemini CLI still works with Gemini Code Assist Standard and Enterprise.',
  antigravity: "Uses your Google AI plan through Google's Antigravity CLI. Use it for your own work only: Google does not allow sharing one plan with other people.",
};

export function subscriptionSettingsHtml(page) {
  const { agent } = SETTINGS_PAGES[page];
  const gemini = agent === 'gemini';
  const check = gemini ? 'data-gemini-check' : `id="${agent}-check"`;
  const info = gemini ? 'data-gemini-info' : `id="${agent}-info"`;
  const actions = gemini ? 'data-gemini-sign-in' : `id="${agent}-actions"`;
  const accounts = gemini ? 'data-gemini-accounts' : `id="${agent}-accounts"`;
  return {
    actions: `<button type="button" ${check}>Check again</button>`,
    content: `<div${gemini ? ' id="gemini-settings"' : ''}>
      ${notes[page] ? `<p class="settings-note">${esc(notes[page])}</p>` : ''}
      ${settingsSection('Status', `<div ${info} aria-live="polite"><p class="settings-note">Checking…</p></div><div ${actions}></div><div id="setting-agent-setup" tabindex="-1" data-main-sign-in></div>`)}
      ${settingsSection('Accounts', `<div id="setting-accounts" tabindex="-1"><div ${accounts}></div></div>`)}
    </div>`,
  };
}

export function setupRows(page, info, serverMode) {
  if (page === 'gemini') return geminiSetupRows(info, serverMode);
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
    description: ['gemini', 'antigravity'].includes(page) ? info.path || '' : '',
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
      detail: info.loggedIn && models.length ? `<details><summary>Available models</summary><p>${esc(models.map(({ name }) => name).join(', '))}</p></details>` : '',
      ...(page === 'kimi' && info.loggedIn && !info.hasK31 ? { description: 'K3.1 Pro is missing from your model list. Sign in again to refresh it.' } : {}),
    }),
  ].join('');
}

export function mainAccountHtml(main, installed) {
  return !main || !installed ? '' : settingRow({ name: 'Main account', control: loginButton(main), detail: loginDetails(main) });
}

export function wireSubscriptionSettings(root, page, { serverMode, loadAgent, onStatus, onRows }) {
  const { agent } = SETTINGS_PAGES[page];
  const selector = (part, geminiPart) => agent === 'gemini' ? `[data-gemini-${geminiPart ?? part}]` : `#${agent}-${part}`;
  const info = $(selector('info'), root);
  const actions = $(selector('actions', 'sign-in'), root);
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
}
