import { $, esc } from './util.js';
import { showAccountSettings } from './accounts.js';
import { agentIcon } from './agentIcons.js';

export const geminiSettingsHtml = `
  <section class="panel" id="gemini-settings" style="margin-top:24px">
    <div class="spread"><h2 class="agent-heading" style="margin-top:0">${agentIcon('gemini', { size: 20, label: false })}<span>Gemini CLI</span></h2><button type="button" data-gemini-check>Check again</button></div>
    <p class="muted small">Gemini projects use the quota of your Google account.</p>
    <dl class="kv" data-gemini-info aria-live="polite"><dt>Checking…</dt><dd></dd></dl>
    <div data-gemini-sign-in></div>
    <div data-gemini-accounts></div>
  </section>`;

export function wireGeminiSettings(panel, { loadAgents, serverMode, onStatus }) {
  const info = $('[data-gemini-info]', panel);
  const button = $('[data-gemini-check]', panel);
  const accounts = () => showAccountSettings($('[data-gemini-accounts]', panel), 'gemini', () => show(true), { showMainLogin: false });
  async function show(refresh) {
    button.disabled = true;
    const gemini = (await loadAgents(refresh))?.gemini;
    if (!panel.isConnected) return;
    button.disabled = false;
    if (!gemini) {
      info.innerHTML = '<dt>Status</dt><dd>Could not check Gemini CLI.</dd>';
      return;
    }
    info.innerHTML = gemini.installed
      ? `<dt>Installed</dt><dd>Version ${esc(gemini.version ?? 'unknown')}</dd>
         <dt>Status</dt><dd>${gemini.loggedIn ? '✓ Ready. Signed in with Google.' : `<span class="field-msg bad">${esc(gemini.message)}</span>`}</dd>
         ${gemini.models.length ? `<dt>Models</dt><dd>${gemini.models.map((m) => esc(m.name)).join(', ')}</dd>` : ''}`
      : '<dt>Status</dt><dd>Gemini CLI is not installed.</dd>';
    $('[data-gemini-sign-in]', panel).innerHTML = `
      ${!gemini.installed && !serverMode ? `<p>Install Gemini CLI in a terminal.</p><p><code>${esc(gemini.install_command)}</code></p>` : ''}
      <p class="small">${serverMode ? 'The server administrator runs this command for the Main account.' : 'Run this command in a terminal for the Main account.'} If asked, choose <b>Sign in with Google</b>. Open the link Gemini shows, copy the authorization code into the terminal, then use <b>Check again</b>.</p>
      <p><code>${esc(gemini.login_command)}</code></p>`;
    onStatus();
  }
  button.addEventListener('click', async () => {
    await show(true);
    if (panel.isConnected) accounts();
  });
  show(false);
  accounts();
}
