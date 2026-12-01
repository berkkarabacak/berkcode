import { $, $$, api, esc } from './util.js';
import { pageRow } from './settingsUi.js';

export function credentialHtml(page, config) {
  const { formId, inputId, inputName, masked, placeholder, checkId, checkLabel, removeId, statusId, source } = config;
  const addLabel = page === 'github' ? 'Add token' : 'Add key';
  const onlyWhenSaved = masked ? '' : ' hidden';
  return `<form id="${formId}" data-credential>
    ${pageRow(page, page === 'github' ? 'github-token' : 'api-key', {
      control: `<div class="setting-actions">
        <span class="${masked ? 'mono' : 'muted'}" data-credential-mask>${esc(masked || 'Not set')}</span>
        ${checkId ? `<button type="button" ${checkId} data-credential-check${onlyWhenSaved}>${checkLabel}</button>` : ''}
        <button type="button" data-credential-edit data-add-label="${addLabel}" aria-controls="${inputId}-editor" aria-expanded="false">${masked ? 'Replace' : addLabel}</button>
        ${removeId ? `<button type="button" class="danger" ${removeId} data-credential-remove${onlyWhenSaved}>Remove</button>` : ''}
      </div>`,
      detail: `<div id="${inputId}-editor" data-credential-editor hidden>
        <label for="${inputId}">New ${page === 'github' ? 'token' : 'API key'}</label>
        <div class="setting-actions">
          <input id="${inputId}" type="password" name="${inputName}" autocomplete="off" placeholder="${esc(placeholder)}" required>
          <button type="submit" class="primary">Save</button>
          <button type="button" data-credential-cancel>Cancel</button>
        </div>
      </div>
      <div class="field-msg" ${statusId ? `id="${statusId}"` : ''} role="status"></div>
      ${source ? `<p class="settings-note" data-credential-source>${source}</p>` : ''}`,
    })}
  </form>`;
}

export function wireCredential(form, { run, onChange, masked }) {
  const input = $('input', form);
  const editor = $('[data-credential-editor]', form);
  const edit = $('[data-credential-edit]', form);
  const check = $('[data-credential-check]', form);
  const status = $('[role=status]', form);
  const remove = $('[data-credential-remove]', form);
  const mask = $('[data-credential-mask]', form);
  const buttons = $$('button', form);

  const showMask = () => {
    mask.textContent = masked || 'Not set';
    mask.className = masked ? 'mono' : 'muted';
    edit.textContent = masked ? 'Replace' : edit.dataset.addLabel;
    if (check) check.hidden = !masked;
    if (remove) remove.hidden = !masked;
  };
  const showEditor = (open, focus = true) => {
    editor.hidden = !open;
    input.disabled = !open;
    edit.setAttribute('aria-expanded', String(open));
    if (!open) input.value = '';
    if (focus) (open ? input : edit).focus();
  };
  const request = async (method, value) => {
    buttons.forEach((button) => { button.disabled = true; });
    input.readOnly = true;
    status.className = 'field-msg';
    status.textContent = { GET: 'Checking…', PUT: 'Saving…', DELETE: 'Removing…' }[method];
    let focusEdit = false;
    try {
      const result = await run(method, value);
      if (result.masked !== undefined) masked = result.masked;
      if (result.changed) {
        focusEdit = !editor.hidden || method === 'DELETE';
        showEditor(false, false);
        $('[data-credential-source]', form)?.remove();
        onChange?.(result);
      }
      status.className = `field-msg ${result.error ? 'bad' : 'ok'}`;
      status.textContent = result.error || result.message || '';
    } catch (error) {
      status.className = 'field-msg bad';
      status.textContent = error.message;
    } finally {
      input.readOnly = false;
      buttons.forEach((button) => { button.disabled = false; });
      showMask();
      if (focusEdit && form.isConnected) edit.focus();
    }
  };

  showMask();
  showEditor(false, false);
  edit.onclick = () => showEditor(true);
  $('[data-credential-cancel]', form).onclick = () => showEditor(false);
  if (check) check.onclick = () => request('GET');
  if (remove) remove.onclick = () => request('DELETE');
  form.onsubmit = (event) => {
    event.preventDefault();
    if (input.value.trim()) return request('PUT', input.value.trim());
    else if (!input.disabled) input.focus();
  };
  if (masked) request('GET');
}

export function claudeKeyHtml(settings) {
  const file = settings.api_key_source?.startsWith('file:') ? settings.api_key_source.slice(5) : '';
  return credentialHtml('claude', {
    formId: 'claude-key-settings', inputId: 'claude-api-key', inputName: 'api_key',
    masked: settings.api_key_masked, placeholder: 'Paste your Claude API key', checkId: 'id="test-key"', checkLabel: 'Test',
    statusId: 'key-msg', source: file ? `The saved key came from <b>${esc(file)}</b> next to start.bat.` : '',
  });
}

export function wireClaudeKey(root, { masked, onChange }) {
  wireCredential($('#claude-key-settings', root), { masked, onChange, async run(method, value) {
    if (method === 'PUT') {
      const settings = await api('PUT', '/api/settings', { api_key: value });
      return { masked: settings.api_key_masked, message: 'Key saved.', changed: true };
    }
    const result = await api('POST', '/api/settings/test-key', { api_key: '' });
    return result.ok ? { message: result.message } : { error: result.message };
  } });
}

export function githubTokenHtml(settings) {
  return credentialHtml('github', {
    formId: 'github-settings', inputId: 'github-token', inputName: 'token', masked: settings.github_token_masked,
    placeholder: 'Paste your GitHub token', checkId: 'id="github-check"', checkLabel: 'Check again',
    removeId: 'id="github-remove"', statusId: 'github-msg',
  });
}

export function wireGitHubToken(root, { masked, onChange }) {
  wireCredential($('#github-settings', root), { masked, onChange, async run(method, token) {
    const result = await api(method, '/api/settings/github', method === 'PUT' ? { token } : undefined);
    const message = result.login ? `Connected as ${result.login}.` : method === 'DELETE' ? 'Token removed.' : 'No GitHub token is saved.';
    return { ...result, message, changed: method !== 'GET' };
  } });
}
