import { $, $$, api, attempt, esc, modal } from './util.js';
import { SETTINGS_PAGES } from './settingsCatalog.js';
import { commandBox, pageRow, settingsSection } from './settingsUi.js';
import { showAccountSettings } from './accounts.js';
import { geminiSetupRows } from './geminiSettings.js';

const cli = {
  chatgpt: {
    name: 'Codex CLI', install: 'Install Codex CLI', login: 'Log in with ChatGPT', again: 'Log in again',
    reasoning: ' with High reasoning',
    instructions: 'Open your browser from the PowerShell window and sign in with your ChatGPT account.',
  },
  kimi: {
    name: 'Kimi Code CLI', install: 'Install Kimi Code CLI', login: 'Log in to Kimi', again: 'Log in to Kimi again',
    reasoning: ' with Max thinking',
    instructions: 'Open the link from the PowerShell window, sign in with your Kimi account and confirm the code.',
  },
  gemini: { name: 'Gemini CLI' },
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
      ${settingsSection('Status', `<div ${info} aria-live="polite"><p class="settings-note">Checking…</p></div><div ${actions}></div>`)}
      ${settingsSection('Accounts', `<div id="setting-accounts" tabindex="-1" ${accounts}></div>`)}
    </div>`,
  };
}

function setupRows(page, info, serverMode) {
  if (page === 'gemini') return geminiSetupRows(info, serverMode);
  if (serverMode) return pageRow(page, 'agent-setup', {
    name: 'Sign-in command',
    description: 'The server administrator runs this command for the Main account.',
    detail: info.login_command ? commandBox(info.login_command) : '',
  });
  const { name, install, login, again } = cli[page];
  const action = info.installed ? 'login' : 'install';
  if (page === 'kimi' && info.loggedIn && info.hasK31) {
    return pageRow(page, 'agent-setup', { name: 'Kimi Code CLI setup', control: 'Complete' });
  }
  const label = action === 'install' ? install : info.loggedIn ? again : login;
  const description = action === 'install'
    ? `Opens a window to install ${name} and sign in.`
    : 'Opens a window to sign in to your account.';
  return pageRow(page, 'agent-setup', {
    name: action === 'install' ? 'Installation' : 'Sign in',
    description,
    control: `<button type="button"${info.loggedIn ? '' : ' class="primary"'} data-${SETTINGS_PAGES[page].agent}-setup="${action}">${label}</button>`,
  });
}

function statusRows(page, info) {
  const { name, reasoning = '' } = cli[page];
  if (!info) return `<p class="settings-note field-msg bad">Could not check ${name}.</p>`;
  const plan = info.plan ? ` (${info.plan.charAt(0).toUpperCase()}${info.plan.slice(1)})` : '';
  const models = info.models || [];
  const model = models.find(({ id }) => id === info.preferredModel)?.name || info.preferredModel || `${name} default`;
  return [
    pageRow(page, 'installed-version', {
      description: page === 'kimi' ? '' : info.path || '',
      control: info.installed ? esc(info.version || 'Unknown') : 'Not installed',
    }),
    pageRow(page, 'sign-in', {
      description: info.installed && !info.loggedIn ? info.message : '',
      control: info.loggedIn ? `<span class="field-msg ok">Signed in${esc(plan)}</span>` : 'Not signed in',
    }),
    pageRow(page, 'default-model', {
      control: info.loggedIn ? esc(model + reasoning) : '—',
      detail: info.loggedIn && models.length ? `<details><summary>Available models</summary><p>${esc(models.map(({ name }) => name).join(', '))}</p></details>` : '',
      ...(page === 'kimi' && info.loggedIn && !info.hasK31 ? { description: 'K3.1 Pro is missing from your model list. Sign in again to refresh it.' } : {}),
    }),
  ].join('');
}

export function wireSubscriptionSettings(root, page, { serverMode, loadAgent, onStatus, onRows }) {
  const { agent } = SETTINGS_PAGES[page];
  const selector = (part, geminiPart) => agent === 'gemini' ? `[data-gemini-${geminiPart ?? part}]` : `#${agent}-${part}`;
  const info = $(selector('info'), root);
  const actions = $(selector('actions', 'sign-in'), root);
  const accounts = $(selector('accounts'), root);
  const button = $(selector('check'), root);
  let request = 0;

  async function show(refresh) {
    const current = ++request;
    button.disabled = true;
    const result = await loadAgent(agent, refresh);
    if (!root.isConnected || request !== current) return;
    button.disabled = false;
    info.innerHTML = statusRows(page, result);
    actions.innerHTML = result ? setupRows(page, result, serverMode) : '';
    for (const setup of $$(`[data-${agent}-setup]`, actions)) setup.onclick = async () => {
      const action = setup.getAttribute(`data-${agent}-setup`);
      const result = await attempt(() => api('POST', `/api/agents/${agent}/setup`, { action }));
      if (result === undefined || !root.isConnected) return;
      modal(`<h2>${esc(setup.textContent)}</h2>
        <p>A PowerShell window opened. ${cli[page].instructions}</p>
        <p>When the window says <b>Finished</b>, close it and press <b>Check again</b>.</p>
        <button class="primary" data-close>OK</button>`);
    };
    onStatus();
    onRows();
  }

  const showAccounts = () => showAccountSettings(accounts, agent, () => show(false), {
    showMainLogin: false,
  }).then(onRows);
  button.onclick = async () => {
    await show(true);
    if (root.isConnected) showAccounts();
  };
  show(false).then(() => { if (root.isConnected) showAccounts(); });
}
