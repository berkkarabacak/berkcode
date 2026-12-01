import { $, esc } from './util.js';
import { agentIcon } from './agentIcons.js';
import { settingsIcon } from './icons.js';
import { searchSettings, settingsAvailable, SETTINGS_GROUPS, SETTINGS_PAGES } from './settingsCatalog.js';

export function agentReadiness(agent, settings, agents) {
  if (agent === 'claude') return settings?.has_api_key ? ['ready', 'Ready'] : ['needed', 'API key needed'];
  if (agent === 'openrouter') return settings?.openrouter_key_masked ? ['ready', 'Ready'] : ['needed', 'API key needed'];
  const status = agents?.[agent];
  if (!status) return ['unknown', 'Status not checked'];
  if (!status.installed) return ['missing', 'Not installed'];
  return status.loggedIn ? ['ready', 'Ready'] : ['needed', 'Sign-in needed'];
}

export function settingsNavigation(sidebar, { back, getContext, onCurrentRow }) {
  const list = () => $('#settings-links', sidebar);
  const input = () => $('#settings-search', sidebar);
  let lastMarkup;
  function draw() {
    if (!list() || sidebar.hidden) return;
    const { route, flags, agents, settings } = getContext();
    const item = (page, row, title) => {
      const entry = SETTINGS_PAGES[page];
      const active = page === route.page && !row;
      const [color, status] = entry.agent ? agentReadiness(entry.agent, settings, agents) : [];
      const icon = entry.agent ? agentIcon(entry.agent, { size: 18, label: false }) : settingsIcon(entry.icon);
      return `<a class="settings-link${active ? ' active' : ''}" href="#/settings/${page}${row ? `/${row}` : ''}"${active ? ' aria-current="page"' : ''}>
        ${icon}<span class="settings-link-label">${esc(title || entry.title)}${row ? `<small>${esc(entry.title)}</small>` : ''}</span>
        ${status && !row ? `<span class="settings-dot ${color}" role="img" aria-label="${esc(status)}" title="${esc(status)}"></span>` : ''}
      </a>`;
    };

    const query = input().value.trim();
    let markup;
    if (query) {
      const results = searchSettings(query, flags);
      markup = results.length ? results.map((result) => item(result.page, result.row, result.title)).join('')
        : '<p class="settings-no-match" role="status">No settings match</p>';
    } else {
      markup = SETTINGS_GROUPS.map((group) => `<div class="settings-group"><h3>${esc(group.title)}</h3>
        ${group.pages.filter((page) => settingsAvailable(SETTINGS_PAGES[page], flags)).map((page) => item(page)).join('')}</div>`).join('');
    }
    if (lastMarkup !== markup) {
      const links = list();
      const focused = links.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
      links.innerHTML = markup;
      lastMarkup = markup;
      if (focused && !matchMedia('(max-width: 760px)').matches) $(`a[href="${focused}"]`, links)?.focus({ preventScroll: true });
    }
  }

  return {
    mount() {
      if (!list()) {
        sidebar.innerHTML = `<a class="settings-back btn ghost" href="${esc(back)}">${settingsIcon('back')} Back</a>
          <h2 id="settings-heading" tabindex="-1">Settings</h2>
          <div class="side-search settings-search">${settingsIcon('search')}
            <input id="settings-search" type="search" aria-label="Search settings" placeholder="Search settings" autocomplete="off" spellcheck="false">
          </div>
          <nav id="settings-links" aria-label="Settings pages"></nav>`;
        input().addEventListener('input', draw);
        list().addEventListener('click', (event) => {
          const link = event.target.closest('a');
          const hash = link?.getAttribute('href');
          const row = hash?.split('/')[3];
          if (hash === location.hash && row && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
            event.preventDefault();
            onCurrentRow(row);
          }
        });
        input().addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && input().value.trim()) {
            event.preventDefault();
            $('a', list())?.click();
          } else if (event.key === 'Escape' && input().value) {
            input().value = '';
            draw();
          }
        });
      }
      draw();
    },
    draw,
    unmount() { sidebar.replaceChildren(); },
  };
}

export function revealSetting(root, id) {
  const row = $(`#setting-${id}`, root);
  if (!row) return false;
  row.classList.add('setting-highlight');
  row.scrollIntoView({ block: 'center', behavior: 'instant' });
  row.focus({ preventScroll: true });
  setTimeout(() => row.classList.remove('setting-highlight'), 2200);
  return true;
}
