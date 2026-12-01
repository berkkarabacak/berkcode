import { $, $$, api, esc, icon } from './util.js';

function searchSnippetHtml(message) {
  let html = '';
  let at = 0;
  for (const range of message.marks ?? []) {
    const [start, length] = Array.isArray(range) ? range : [];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length < 1 || start < at || start + length > message.snippet.length) continue;
    html += `${esc(message.snippet.slice(at, start))}<mark>${esc(message.snippet.slice(start, start + length))}</mark>`;
    at = start + length;
  }
  return html + esc(message.snippet.slice(at));
}

function searchResultHref(kind, item) {
  const project = `#/project/${item.project_id ?? item.id}`;
  if (kind === 'projects') return project;
  const chat = `${project}/chat/${item.id}`;
  return kind === 'messages' ? `${chat}/run/${item.run_id}/message/${item.seq}` : chat;
}

function searchResultHtml(kind, item, index) {
  const title = kind === 'projects' ? item.name : item.title;
  return `<a class="search-result ${kind}" id="search-result-${index}" role="option" aria-selected="false" tabindex="-1" href="${searchResultHref(kind, item)}">
    ${icon(kind === 'projects' ? 'folder' : 'chat', 15)}
    <span class="search-result-text"><span class="search-result-title">${esc(title)}</span>
      ${kind === 'projects' ? '' : `<span class="search-result-project">${esc(item.project_name)}</span>`}
      ${kind === 'messages' ? `<span class="search-snippet">${searchSnippetHtml(item)}</span>` : ''}</span>
  </a>`;
}

export function searchResultsHtml(results) {
  const groups = [
    ['Projects', results.projects, 'projects'],
    ['Chats', results.chats, 'chats'],
    ['Messages', results.messages, 'messages'],
  ];
  let index = 0;
  return groups.map(([label, items, kind]) => {
    if (!items.length) return '';
    const heading = `search-heading-${kind}`;
    return `<section class="search-group" role="group" aria-labelledby="${heading}"><h2 id="${heading}">${label}</h2>
      ${items.map((item) => searchResultHtml(kind, item, index++)).join('')}</section>`;
  }).join('');
}

export function searchDialog(dialog, { beforeOpen = () => {}, restoreFocus } = {}) {
  const input = $('#search-query', dialog);
  const results = $('#search-results', dialog);
  const status = $('#search-status', dialog);
  let timer;
  let request = 0;
  let selected = -1;
  let previousFocus;

  function showResults(html, message = '') {
    results.innerHTML = html;
    results.hidden = !html;
    status.textContent = message;
    input.setAttribute('aria-expanded', String(Boolean(html)));
    input.removeAttribute('aria-activedescendant');
    selected = -1;
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const id = ++request;
    const query = input.value.trim();
    showResults('', query ? 'Searching…' : '');
    if (!query) return;
    timer = setTimeout(async () => {
      try {
        const response = await api('GET', `/api/search?q=${encodeURIComponent(query)}`);
        if (!dialog.open || request !== id) return;
        const html = searchResultsHtml(response);
        showResults(html, html ? '' : 'No matches');
      } catch {
        if (dialog.open && request === id) showResults('', 'Search failed. Try again.');
      }
    }, 200);
  });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    const options = $$('.search-result', results);
    if (!options.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      options[selected]?.setAttribute('aria-selected', 'false');
      const step = event.key === 'ArrowDown' ? 1 : -1;
      selected = selected < 0 && step < 0 ? options.length - 1 : (selected + step + options.length) % options.length;
      const option = options[selected];
      option.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      options[Math.max(0, selected)].click();
    }
  });

  $('#search-close', dialog).addEventListener('click', () => dialog.close());
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      dialog.close();
    }
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
    if (event.target.closest('.search-result') && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) dialog.close();
  });
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    request++;
    input.value = '';
    showResults('');
    restoreFocus?.(previousFocus);
  });
  showResults('');

  return {
    open() {
      if (!dialog.open) {
        previousFocus = beforeOpen() ?? document.activeElement;
        dialog.showModal();
      }
      input.focus();
      input.select();
    },
    close() {
      if (dialog.open) dialog.close();
    },
    isOpen: () => dialog.open,
  };
}
