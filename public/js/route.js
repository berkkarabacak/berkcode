import { MOVED_SETTINGS, SETTINGS_PAGES } from './settingsCatalog.js';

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

export const PROJECT_TABS = [
  ['memory', 'Memory', 'book'],
  ['runs', 'Runs', 'list'],
  ['files', 'Files', 'folder'],
  ['setup', 'Setup', 'wrench'],
];

export const isProjectTab = (name) => PROJECT_TABS.some(([tab]) => tab === name);
const memorySection = (section) => MEMORY_SECTIONS.some(([key]) => key === section) ? section : 'brief';

/** Turns an address such as "#/project/7/memory/notes" into what the router shows: { name, id, tab, ... }. */
export function parseRoute(hash) {
  const parts = String(hash ?? '').replace(/^#\/?/, '').split('/').filter(Boolean);
  if (!parts.length) return { name: 'home' };
  if (parts[0] === 'settings') {
    // A link from before a row moved to another page (MOVED_SETTINGS) opens the page it is on now.
    const old = parts.slice(1).join('/');
    const [page, row] = parts.length <= 3 && Object.hasOwn(MOVED_SETTINGS, old) ? MOVED_SETTINGS[old] : parts.slice(1);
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
      if (route.run) {
        route.panel = 'runs';
        if (parts[6] === 'message') route.log = Number(parts[7]);
      } else if (route.chat && isProjectTab(parts[4])) {
        route.panel = parts[4];
        if (route.panel === 'memory') route.sub = memorySection(parts[5]);
        if (route.panel === 'runs' && parts[5]) route.run = Number(parts[5]);
      }
      return route;
    }
    // Links from earlier versions of the app.
    if (tab === 'live') return { name: 'project', id, tab: 'chat', chat: null };
    if (tab === 'runs' && parts[3]) return { name: 'project', id, tab: 'run-link', run: Number(parts[3]) };
    if (tab === 'schedule') return { name: 'schedules' };
    // The Memory tab opens the section the address names; the brief when it names none (or one that does not exist).
    if (tab === 'memory') {
      const sub = memorySection(parts[3]);
      return { name: 'project', id, tab, chat: null, sub };
    }
    return { name: 'project', id, tab: isProjectTab(tab) ? tab : 'chat', chat: null };
  }
  return { name: 'home' };
}

/** Bare project links use the chat already on screen, then the project's current chat. */
export function projectRoute(route, project, previous, rememberedTab = null) {
  const currentChat = project.conversation_id != null ? String(project.conversation_id) : null;
  const previousChat = previous?.id === route.id && previous.tab === 'chat' ? previous.chat : null;
  if (route.tab === 'chat') {
    const chat = route.chat ?? currentChat ?? 'new';
    const panel = route.panel ?? (previousChat !== chat && isProjectTab(rememberedTab) ? rememberedTab : null);
    return { ...route, chat, ...(panel && { panel }) };
  }
  const panel = route.tab === 'run-link' ? 'runs' : route.tab;
  const chat = previousChat ?? currentChat ?? (project.sidebar_conversation_id != null ? String(project.sidebar_conversation_id) : null);
  return chat ? { ...route, tab: 'chat', chat, panel } : { ...route, tab: panel };
}

export function projectTabHref({ id, chat }, tab, detail) {
  const project = `#/project/${id}`;
  const base = chat ? `${project}/chat/${chat}` : project;
  return `${base}/${tab}${detail ? `/${detail}` : ''}`;
}
