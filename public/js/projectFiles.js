import { $, api, esc, icon } from './util.js';

const entryPath = (parent, name) => parent ? `${parent}/${name}` : name;

function directoryHtml({ entries, truncated }, parent = '') {
  const items = entries.map(({ name, directory }) => {
    const path = esc(entryPath(parent, name));
    const title = esc(name);
    return directory
      ? `<li><details data-folder="${path}"><summary>${icon('folder', 15)} <span>${title}</span></summary><div data-entries></div></details></li>`
      : `<li><button type="button" class="file-entry" data-file="${path}" aria-pressed="false">${icon('file', 15)} <span>${title}</span></button></li>`;
  }).join('');
  return items
    ? `<ul class="file-tree">${items}</ul>${truncated ? '<p class="muted small">Only the first 2,000 entries are shown.</p>' : ''}`
    : '<p class="muted small">This folder is empty.</p>';
}

export async function renderFiles(el, projectId, stale) {
  const load = (path) => api('GET', `/api/projects/${projectId}/files?path=${encodeURIComponent(path)}`);
  const root = await load('');
  if (stale()) return;
  el.innerHTML = `
    <div class="project-files">
      <div class="spread"><h2>Files</h2><a class="btn small" href="/api/projects/${projectId}/download">Download ZIP</a></div>
      <div class="file-browser">
        <div class="file-browser-tree" aria-label="Project folder">${directoryHtml(root)}</div>
        <div class="file-preview"><p class="muted small">Select a file to preview it.</p></div>
      </div>
    </div>`;
  const tree = $('.file-browser-tree', el);
  const preview = $('.file-preview', el);
  let selected;
  let previewRequest = 0;
  tree.addEventListener('toggle', async ({ target }) => {
    const path = target.dataset.folder;
    if (!path || !target.open || target.dataset.loaded) return;
    const box = $('[data-entries]', target);
    target.dataset.loaded = 'true';
    box.innerHTML = '<p class="muted small">Loading…</p>';
    try {
      const folder = await load(path);
      if (!stale()) box.innerHTML = directoryHtml(folder, path);
    } catch (error) {
      delete target.dataset.loaded;
      box.innerHTML = `<p class="field-msg bad">${esc(error.message)}</p>`;
    }
  }, true);
  tree.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-file]');
    if (!button) return;
    const request = ++previewRequest;
    selected?.setAttribute('aria-pressed', 'false');
    selected = button;
    button.setAttribute('aria-pressed', 'true');
    const path = button.dataset.file;
    const heading = `<h3>${esc(path)}</h3>`;
    preview.innerHTML = heading + '<p class="muted small">Loading…</p>';
    try {
      const file = await load(path);
      if (stale() || request !== previewRequest) return;
      preview.innerHTML = heading + (file.binary
        ? '<p class="muted small">This file has no text preview.</p>'
        : `<pre tabindex="0">${esc(file.text || '(Empty file)')}</pre>${file.truncated ? '<p class="muted small">Preview shows the first 256 KiB.</p>' : ''}`);
    } catch (error) {
      if (!stale() && request === previewRequest) preview.innerHTML = heading + `<p class="field-msg bad">${esc(error.message)}</p>`;
    }
  });
}
