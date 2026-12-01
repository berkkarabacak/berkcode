import { $, $$, api, attempt, confirmModal, esc } from './util.js';
import { pageRow, settingRow } from './settingsUi.js';
import { loginButton, loginDetails } from './agentLogin.js';
import { AGENTS } from './agents.js';

const clock = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function stateText(account) {
  if (account.state === 'ready') return 'Ready';
  if (account.state === 'signed_out') return 'Not signed in';
  return account.reset_at ? `Resting until ${clock.format(new Date(account.reset_at))}` : 'Resting (reset time unknown)';
}

export async function showAccountSettings(box, agent, refreshAgents, { bindLogin, onRows, isInstalled = () => true } = {}) {
  const { page } = AGENTS.find(({ id }) => id === agent);
  const url = `/api/agents/${agent}/accounts`;
  box.innerHTML = '<p class="settings-note">Checking accounts…</p>';
  let rows = await attempt(() => api('GET', url));
  if (!box.isConnected) return;
  if (!rows) {
    box.innerHTML = '<p class="settings-note field-msg bad">Could not load accounts.</p>';
    return;
  }
  box.innerHTML = `
    <div class="agent-account-list"></div>
    <form class="agent-account-add">
      ${pageRow(page, 'add-account', { labelFor: `${agent}-account-name`, control: `<div class="setting-actions">
        <input id="${agent}-account-name" name="label" maxlength="60" placeholder="Account name" required>
        <button type="submit">Add account</button></div>` })}
    </form>`;
  const list = $('.agent-account-list', box);
  const form = $('.agent-account-add', box);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    change(async () => {
      await api('POST', url, { label: form.elements.label.value });
      form.reset();
    });
  });

  function renderRows() {
    const installed = isInstalled();
    list.innerHTML = rows.map((row, i) => settingRow({
      name: row.label,
      description: stateText(row),
      control: `<div class="setting-actions">
            ${installed ? loginButton(row) : ''}
            <button type="button" class="small" data-check="${row.id}" aria-label="Check ${esc(row.label)} again">Check again</button>
            <button type="button" class="small" data-move="${i}" data-offset="-1" aria-label="Move ${esc(row.label)} up" ${i === 0 ? 'disabled' : ''}>Up</button>
            <button type="button" class="small" data-move="${i}" data-offset="1" aria-label="Move ${esc(row.label)} down" ${i + 1 === rows.length ? 'disabled' : ''}>Down</button>
            ${row.main ? '' : `<button type="button" class="small danger" data-remove="${row.id}" aria-label="Remove ${esc(row.label)}">Remove</button>`}
          </div>`,
      detail: installed ? loginDetails(row) : '',
    })).join('');
    for (const [index, button] of $$('[data-account-login]', list).entries()) {
      button.closest('.setting-row').dataset.accountState = rows[index].state;
      bindLogin?.(button, rows[index], 'accounts');
    }
    for (const button of $$('[data-check]', list)) button.onclick = () => change(async () => {
      const account = await api('POST', `${url}/${button.dataset.check}/check`);
      rows = rows.map((row) => row.id === account.id ? account : row);
    }, false);
    for (const button of $$('[data-move]', list)) button.onclick = () => {
      const ids = rows.map((row) => row.id);
      const from = Number(button.dataset.move);
      const to = from + Number(button.dataset.offset);
      [ids[from], ids[to]] = [ids[to], ids[from]];
      change(() => api('PUT', `${url}/order`, { ids }));
    };
    for (const button of $$('[data-remove]', list)) button.onclick = async () => {
      const row = rows.find((item) => item.id === Number(button.dataset.remove));
      if (await confirmModal('Remove this account?', `${esc(row.label)} will be removed from this list. Its login folder will stay on disk.`, 'Remove', true) && box.isConnected) {
        change(() => api('DELETE', `${url}/${row.id}`));
      }
    };
    onRows?.(rows);
  }

  let version = 0;
  async function refreshRows() {
    const request = ++version;
    const updated = await api('GET', url);
    if (!box.isConnected || version !== request) return;
    rows = updated;
    renderRows();
  }

  async function change(action, reload = true) {
    const buttons = $$('button:not(:disabled)', box);
    buttons.forEach((button) => { button.disabled = true; });
    await attempt(async () => {
      await action();
      if (reload) await refreshRows();
      if (box.isConnected) {
        if (!reload) renderRows();
        refreshAgents();
      }
    });
    buttons.forEach((button) => { button.disabled = false; });
  }

  renderRows();
  return refreshRows;
}
