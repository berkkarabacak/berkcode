import { $, $$, esc, toast } from './util.js';
import { SETTINGS_PAGES } from './settingsCatalog.js';
import { SETTINGS_RANGES } from './settingsRanges.js';

export function settingRow({ id, name, description = '', labelFor, control = '', detail = '', status = '' }) {
  const title = labelFor ? `<label class="setting-name" for="${esc(labelFor)}">${esc(name)}</label>` : `<div class="setting-name">${esc(name)}</div>`;
  return `<div class="setting-row"${id ? ` id="setting-${esc(id)}" tabindex="-1"` : ''}>
    <div class="setting-text">${title}${description ? `<div class="setting-description"${id ? ` id="setting-${esc(id)}-description"` : ''}>${esc(description)}</div>` : ''}</div>
    ${control ? `<div class="setting-control">${control}</div>` : ''}
    ${detail ? `<div class="setting-detail">${detail}</div>` : ''}
    ${status}
  </div>`;
}

export const pageRow = (page, id, fields) => settingRow({ ...SETTINGS_PAGES[page].rows.find((row) => row.id === id), ...fields });

/** The colour scheme choice. It is kept in this browser only (globalThis.appTheme, see theme.js). */
export function appearanceControl() {
  const choice = globalThis.appTheme?.get() ?? 'system';
  const options = ['System', 'Light', 'Dark'].map((label) => {
    const value = label.toLowerCase();
    return `<option value="${value}"${choice === value ? ' selected' : ''}>${label}</option>`;
  }).join('');
  return `<select id="appearance" aria-describedby="setting-appearance-description">${options}</select>`;
}

export function settingsSection(title, body, intro = '') {
  return `<section class="settings-section"><h2>${esc(title)}</h2>${intro ? `<p class="settings-note">${intro}</p>` : ''}${body}</section>`;
}

export function switchControl(attributes, checked) {
  return `<label class="switch"><input type="checkbox" role="switch" ${attributes}${checked ? ' checked' : ''}><span class="slider" aria-hidden="true"></span></label>`;
}

export const numberControl = (attributes, value, unit) =>
  `<div class="setting-number"><input type="number" step="any" ${attributes} value="${esc(value)}">${unit ? `<span aria-hidden="true">${esc(unit)}</span>` : ''}</div>`;

export function instantRow(page, id, key, value, { unit, options, text, detail, describedBy, inputId = key } = {}) {
  const descriptionId = `setting-${id}-description`;
  const statusId = `setting-${id}-status`;
  const attrs = `name="${key}" id="${inputId}" data-instant-setting aria-describedby="${descriptionId} ${statusId}${describedBy ? ` ${describedBy}` : ''}"`;
  const range = SETTINGS_RANGES[key];
  const control = range
    ? numberControl(`${attrs} min="${range[0]}" max="${range[1]}"`, value, unit)
    : text ? `<input type="text" ${attrs} maxlength="100" value="${esc(value)}">`
    : options != null ? `<select ${attrs}>${options}</select>` : switchControl(attrs, value);
  return pageRow(page, id, { labelFor: inputId, control, detail,
    status: `<div class="field-msg setting-save" id="${statusId}" data-save-status role="status"></div>` });
}

export function bindInstantSetting(input, status, { request, onSaved }) {
  const { name: key, type } = input;
  const read = () => type === 'checkbox' ? input.checked : input.value;
  const write = (value) => {
    if (type === 'checkbox') input.checked = value;
    else input.value = String(value);
  };
  let saved = read();
  let pending = false;
  let showingNumberError = false;
  let timer;
  const message = (text, style = '') => {
    clearTimeout(timer);
    status.className = `field-msg setting-save ${style}`.trim();
    status.textContent = text;
  };
  const numberError = (raw) => {
    if (type !== 'number') return '';
    const [min, max] = SETTINGS_RANGES[key];
    const value = Number(raw);
    if (input.validity?.badInput || raw === '' || !Number.isFinite(value) || value < min || value > max) {
      return `Enter a number from ${min} to ${max}.`;
    }
    return (key === 'port' || key.startsWith('picture_')) && !Number.isInteger(value) ? `Enter a whole number from ${min} to ${max}.` : '';
  };
  const showNumberError = (error) => {
    if (error || showingNumberError) message(error, error ? 'bad' : '');
    showingNumberError = Boolean(error);
  };

  const commit = async () => {
    if (pending) return;
    const raw = read();
    if (raw === saved && !input.validity?.badInput) {
      showNumberError(numberError(raw));
      return;
    }
    const invalid = numberError(raw);
    if (invalid) {
      write(saved);
      showingNumberError = false;
      message('');
      return;
    }
    const value = type === 'number' ? Number(raw) : raw;
    showingNumberError = false;
    if (type === 'number' && value === Number(saved)) {
      write(saved);
      message('');
      return;
    }
    pending = true;
    input.setAttribute('aria-busy', 'true');
    message('Saving…');
    try {
      const updated = await request('PUT', '/api/settings', { [key]: value });
      const typedAgain = read() !== raw;
      const committed = updated[key];
      if (!typedAgain) write(committed);
      saved = type === 'checkbox' ? committed : String(committed);
      if (!typedAgain) saved = read();
      onSaved?.(key, committed);
      const draftError = typedAgain && numberError(read());
      if (draftError) showNumberError(draftError);
      else {
        message('Saved', 'ok');
        timer = setTimeout(() => message(''), 2500);
        timer.unref?.();
      }
    } catch (error) {
      write(saved);
      showingNumberError = false;
      message(error.message, 'bad');
    } finally {
      pending = false;
      input.removeAttribute('aria-busy');
    }
    // A second change finished while the previous request was in flight.
    if (read() !== saved && (type !== 'number' || input !== input.ownerDocument.activeElement)) return commit();
  };
  input.addEventListener('change', commit);
  if (type === 'number') {
    input.addEventListener('input', () => showNumberError(numberError(read())));
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      commit();
      input.blur();
    });
  }
}

export function wireInstantSettings(root, options) {
  for (const input of $$('[data-instant-setting]', root)) bindInstantSetting(input, $('[data-save-status]', input.closest('.setting-row')), options);
}

export const commandBox = (command) =>
  `<div class="command-box"><code>${esc(command)}</code><button type="button" class="small" data-copy="${esc(command)}">Copy</button></div>`;

export function wireCopyButtons(root) {
  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy]');
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = 'Copy'; }, 2000);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(button.previousElementSibling);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      toast('Press Ctrl+C to copy the selected text.');
    }
  });
}
