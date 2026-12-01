import { $, $$, api, attempt, confirmModal, esc } from './util.js';

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function stateText(account) {
  if (account.state === 'ready') return 'Ready';
  if (account.state === 'signed_out') return 'Not signed in';
  return account.reset_at ? `Resting until ${clock.format(new Date(account.reset_at))}` : 'Resting (reset time unknown)';
}

export async function showAccountSettings(box, agent, refreshAgents, { showMainLogin = true } = {}) {
  const url = `/api/agents/${agent}/accounts`;
  box.innerHTML = '<p class="muted small">Checking accounts…</p>';
  let rows = await attempt(() => api('GET', url));
  if (!box.isConnected) return;
  if (!rows) {
    box.textContent = 'Could not load accounts.';
    return;
  }
  box.innerHTML = `
    <h3>Accounts</h3>
    <div class="agent-account-list"></div>
    <form class="row agent-account-add">
      <label for="${agent}-account-name">Account name</label>
      <input id="${agent}-account-name" name="label" maxlength="60" required>
      <button type="submit">Add account</button>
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
    list.innerHTML = rows.map((row, i) => `
      <div class="agent-account">
        <div class="spread">
          <div><b>${esc(row.label)}</b> · <span class="muted small">${esc(stateText(row))}</span></div>
          <div class="row">
            <button type="button" class="small" data-check="${row.id}" aria-label="Check ${esc(row.label)} again">Check again</button>
            <button type="button" class="small" data-move="${i}" data-offset="-1" aria-label="Move ${esc(row.label)} up" ${i === 0 ? 'disabled' : ''}>Up</button>
            <button type="button" class="small" data-move="${i}" data-offset="1" aria-label="Move ${esc(row.label)} down" ${i + 1 === rows.length ? 'disabled' : ''}>Down</button>
            ${row.main ? '' : `<button type="button" class="small" data-remove="${row.id}" aria-label="Remove ${esc(row.label)}">Remove</button>`}
          </div>
        </div>
        ${row.login_command && (!row.main || showMainLogin) ? `<details ${row.state === 'signed_out' ? 'open' : ''}>
          <summary class="muted small">Sign-in command</summary>
          <code>${esc(row.login_command)}</code>
        </details>` : ''}
      </div>`).join('');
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
      if (await confirmModal('Remove this account?', `${esc(row.label)} will be removed from this list. Its login folder will stay on disk.`, 'Remove', true)) {
        change(() => api('DELETE', `${url}/${row.id}`));
      }
    };
  }

  async function change(action, reload = true) {
    const buttons = $$('button:not(:disabled)', box);
    buttons.forEach((button) => { button.disabled = true; });
    await attempt(async () => {
      await action();
      if (reload) rows = await api('GET', url);
      if (box.isConnected) {
        renderRows();
        refreshAgents();
      }
    });
    buttons.forEach((button) => { button.disabled = false; });
  }

  renderRows();
}
