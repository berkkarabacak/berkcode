import { SETTINGS_PAGES } from './settingsCatalog.js';

// Which page an address (the part after #) asks for. Kept apart from app.js, so the tests can check every kind of
// address (test/route.test.js).

/** The sections of a project's Memory tab, in the order of its menu: [the word in the address, the menu label]. */
export const MEMORY_SECTIONS = [
  ['brief', 'Brief'],
  ['plan', 'Plan'],
  ['progress', 'Progress'],
  ['notes', 'Decisions & notes'],
  ['search', 'Search'],
  ['session', 'Session & export'],
];

/** Turns an address such as "#/project/7/memory/notes" into what the router shows: { name, id, tab, ... }. */
export function parseRoute(hash) {
  const parts = String(hash ?? '').replace(/^#\/?/, '').split('/').filter(Boolean);
  if (!parts.length) return { name: 'home' };
  if (parts[0] === 'settings') {
    const [, page, row] = parts;
    const knownPage = Object.hasOwn(SETTINGS_PAGES, page);
    const knownRow = !row || (knownPage && SETTINGS_PAGES[page].rows.some(({ id }) => id === row));
    const known = parts.length <= 3 && knownPage && knownRow;
    const route = { name: 'settings', page: known ? page : 'general', index: parts.length === 1 };
    if (known && row) route.row = row;
    return route;
  }
  if (parts[0] === 'schedules') return { name: 'schedules' };
  if (parts[0] === 'usage') return { name: 'usage' };
  if (parts[0] === 'new') return { name: 'new' };
  if (parts[0] === 'project') {
    const id = Number(parts[1]);
    const tab = parts[2] || 'chat';
    if (tab === 'chat') {
      const route = { name: 'project', id, tab, chat: parts[3] ?? null, run: parts[4] === 'run' ? Number(parts[5]) : null };
      if (route.run && parts[6] === 'message') route.log = Number(parts[7]);
      return route;
    }
    // Links from earlier versions of the app.
    if (tab === 'live') return { name: 'project', id, tab: 'chat', chat: null };
    if (tab === 'runs' && parts[3]) return { name: 'project', id, tab: 'run-link', run: Number(parts[3]) };
    if (tab === 'schedule') return { name: 'schedules' };
    // The Memory tab opens the section the address names; the brief when it names none (or one that does not exist).
    if (tab === 'memory') {
      const sub = MEMORY_SECTIONS.some(([key]) => key === parts[3]) ? parts[3] : 'brief';
      return { name: 'project', id, tab, chat: null, sub };
    }
    return { name: 'project', id, tab: ['runs', 'setup'].includes(tab) ? tab : 'chat', chat: null };
  }
  return { name: 'home' };
}
