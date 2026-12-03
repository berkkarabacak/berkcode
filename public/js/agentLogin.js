import { $, api, esc } from './util.js';
import { commandBox } from './settingsUi.js';

const active = new Set(['starting', 'waiting_for_user', 'needs_code']);

export const loginButton = (account) => `<button type="button" class="small${account.signed_in ? '' : ' primary'}"
  data-account-login="${account.id}" aria-expanded="false">${account.signed_in ? 'Sign in again' : 'Sign in'}</button>`;

export const loginDetails = (account) => `<div data-login-slot></div>${account.login_command ? `
  <details><summary>Use a terminal instead</summary>${commandBox(account.login_command)}</details>` : ''}`;

export function createLoginPanels(root, agent, onDone) {
  const entries = new Map();

  function render(entry) {
    const { state, link, code, identity, error, output } = entry.result;
    const antigravity = agent === 'antigravity';
    const steps = link || code ? `<ol>
      ${link ? `<li><a href="${esc(link)}" target="_blank" rel="noopener noreferrer">Open this link</a></li>` : ''}
      ${code ? `<li>Enter this code <span class="agent-login-code"><code>${esc(code)}</code>
        <button type="button" class="small" data-copy="${esc(code)}">Copy</button></span></li>` : ''}
      ${state === 'needs_code' ? `<li>${antigravity ? 'Paste the code Google shows you or the full callback URL' : 'Paste the code Google shows you'}
        <form class="setting-actions" data-login-code>
          <input name="code" aria-label="${antigravity ? 'Google authorization code or callback URL' : 'Google authorization code'}" type="password" maxlength="${antigravity ? 8192 : 2048}"
            autocomplete="off" spellcheck="false" required>
          <button type="submit" class="primary small">Done</button>
        </form></li>` : ''}
    </ol>` : '';
    const status = {
      starting: 'Starting sign-in…',
      waiting_for_user: 'Waiting for you to finish signing in…',
      done: identity ? `Signed in as ${identity}` : 'Signed in.',
      cancelled: 'Sign-in cancelled.',
      failed: error,
    }[state];
    entry.panel.innerHTML = `${steps}
      ${status ? `<div class="agent-login-status field-msg ${state === 'done' ? 'ok' : state === 'failed' ? 'bad' : ''}" role="status">
        ${active.has(state) ? '<span class="spinner" aria-hidden="true"></span>' : ''}${esc(status)}</div>` : ''}
      ${output?.length ? `<details><summary>Sign-in details</summary><pre>${esc(output.join('\n'))}</pre></details>` : ''}
      <div class="field-msg bad" role="status" data-login-error></div>
      ${active.has(state) ? '<button type="button" class="small" data-cancel-login>Cancel</button>' :
        state === 'done' ? '' : '<button type="button" class="small" data-retry-login>Try again</button>'}`;
    const form = $('[data-login-code]', entry.panel);
    if (form) form.onsubmit = (event) => {
      event.preventDefault();
      const code = form.elements.code.value;
      form.reset();
      send(entry, 'POST', '/code', { code });
    };
    const cancel = $('[data-cancel-login]', entry.panel);
    if (cancel) cancel.onclick = () => {
      if (entry.request?.method === 'POST') entry.cancelRequested = true;
      else send(entry, 'DELETE');
    };
    const retry = $('[data-retry-login]', entry.panel);
    if (retry) retry.onclick = () => start(entry);
  }

  async function send(entry, method, suffix = '', body) {
    if (!root.isConnected || (entry.request && (entry.request.method !== 'GET' || method === 'GET'))) return;
    clearTimeout(entry.timer);
    const request = { method };
    entry.request = request;
    try {
      const result = await api(method, entry.url + suffix, body);
      if (!root.isConnected || entry.request !== request) return;
      if (JSON.stringify(entry.result) !== JSON.stringify(result)) {
        entry.result = result;
        render(entry);
        if (result.state === 'done') onDone();
      }
      $('[data-login-error]', entry.panel).textContent = '';
    } catch (error) {
      if (!root.isConnected || entry.request !== request) return;
      if ((method === 'POST' && !suffix) || (method === 'GET' && error.status === 404)) {
        entry.result = { state: 'failed', error: error.message };
        render(entry);
      } else {
        $('[data-login-error]', entry.panel).textContent = error.message;
      }
    } finally {
      if (entry.request === request) {
        entry.request = null;
        const cancel = entry.cancelRequested;
        entry.cancelRequested = false;
        if (root.isConnected && active.has(entry.result.state)) {
          if (cancel) send(entry, 'DELETE');
          else entry.timer = setTimeout(() => send(entry, 'GET'), 1000);
        }
      }
    }
  }

  function start(entry) {
    if (entry.request) return;
    entry.result = { state: 'starting' };
    render(entry);
    send(entry, 'POST');
  }

  return function bind(button, account, location) {
    const slot = $('[data-login-slot]', button.closest('.setting-row'));
    function show(entry) {
      entry.button?.setAttribute('aria-expanded', 'false');
      entry.location = location;
      entry.button = button;
      slot.append(entry.panel);
      button.setAttribute('aria-expanded', 'true');
    }
    const current = entries.get(account.id);
    if (current?.location === location) show(current);
    button.onclick = () => {
      let entry = entries.get(account.id);
      if (!entry) {
        const panel = document.createElement('div');
        panel.className = 'agent-login-panel';
        entry = { panel, url: `/api/agents/${agent}/accounts/${account.id}/login` };
        entries.set(account.id, entry);
      }
      show(entry);
      if (!active.has(entry.result?.state)) start(entry);
    };
  };
}
