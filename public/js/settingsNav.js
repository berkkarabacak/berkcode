import { $, esc } from './util.js';
import { agentIcon } from './agentIcons.js';
import { settingsIcon } from './icons.js';
import { searchSettings, settingsAvailable, SETTINGS_GROUPS, SETTINGS_PAGES } from './settingsCatalog.js';
// feat/agent-stand-in: the dot rests while the agent is out of usage, credit or its monthly cap.
import { restingLabel } from './availability.js';
// feat/agent-credits: what the agent has left, under its name (the owner only gets credits).
import { fuelLine, fuelShort } from './credits.js';

/**
 * The dot next to an agent's Settings page: [style, words]. feat/agent-stand-in: 'resting' while it takes no new work
 * ("Out of usage until Wed 10 Dec, 09:00", "Monthly cap reached until 1 Jan", "Out of credit"); `availability` is
 * /api/state agents_availability by agent.
 */
export function agentReadiness(agent, settings, agents, availability) {
  const status = agents?.[agent];
  const resting = availability ? restingLabel(availability[agent])
    : status?.paused_by_cap ? 'Monthly cap reached' : status?.outOfUsage ? 'Out of usage' : null;
  if (agent === 'claude' || agent === 'openrouter' || agent === 'openai') {
    const masked = agent === 'claude' ? settings?.has_api_key : agent === 'openai' ? settings?.openai_key_masked : settings?.openrouter_key_masked;
    if (!masked) return ['needed', 'API key needed'];
    return resting ? ['resting', resting] : ['ready', 'Ready'];
  }
  if (!status) return resting ? ['resting', resting] : ['unknown', 'Status not checked'];
  if (!status.installed) return ['missing', 'Not installed'];
  if (!status.loggedIn) return ['needed', 'Sign-in needed'];
  return resting ? ['resting', resting] : ['ready', 'Ready'];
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
      const [color, status] = entry.agent ? agentReadiness(entry.agent, settings, agents, flags?.agentsAvailability) : [];
      const icon = entry.agent ? agentIcon(entry.agent, { size: 18, label: false }) : settingsIcon(entry.icon);
      const credit = entry.agent && !row ? flags?.credits?.[entry.agent] : null;
      const fuel = fuelShort(credit);
      return `<a class="settings-link${active ? ' active' : ''}" href="#/settings/${page}${row ? `/${row}` : ''}"${active ? ' aria-current="page"' : ''}>
        ${icon}<span class="settings-link-label">${esc(title || entry.title)}${row ? `<small>${esc(entry.title)}</small>` : ''}${fuel ? `<small class="fuel-line" title="${esc(fuelLine(credit))}">${esc(fuel)}</small>` : ''}</span>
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
      // A group with nothing to show here (a Member sees only Your account) is left out, heading and all.
      markup = SETTINGS_GROUPS.map((group) => [group, group.pages.filter((page) => settingsAvailable(SETTINGS_PAGES[page], flags))])
        .filter(([, pages]) => pages.length)
        .map(([group, pages]) => `<div class="settings-group"><h3>${esc(group.title)}</h3>
        ${pages.map((page) => item(page)).join('')}</div>`).join('');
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
