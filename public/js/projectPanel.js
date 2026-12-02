import { isProjectTab } from './route.js';

const TAB = 'runner.projectPanel.tab';
const WIDTH = 'runner.projectPanel.width';
const DEFAULT_WIDTH = 460;
export const MIN_PANEL_WIDTH = 320;

export function readPanelTab(browser = globalThis) {
  try {
    const tab = browser.localStorage.getItem(TAB);
    return isProjectTab(tab) ? tab : null;
  } catch {
    return null;
  }
}

export function savePanelTab(tab, browser = globalThis) {
  try {
    if (isProjectTab(tab)) browser.localStorage.setItem(TAB, tab);
    else browser.localStorage.removeItem(TAB);
  } catch {
    // The panel works when storage is disabled.
  }
}

export function panelWidth(width, viewport) {
  return Math.min(Math.max(MIN_PANEL_WIDTH, width), Math.floor(viewport * .6));
}

export function wirePanelResize(panel, handle, phone) {
  let preferredWidth = DEFAULT_WIDTH;
  try {
    const stored = Number(localStorage.getItem(WIDTH));
    if (stored >= MIN_PANEL_WIDTH && Number.isFinite(stored)) preferredWidth = stored;
  } catch {
    // Keep the default width.
  }
  const viewport = () => document.documentElement.clientWidth;
  const paint = () => {
    handle.hidden = phone.matches;
    if (phone.matches) return;
    const width = panelWidth(preferredWidth, viewport());
    panel.style.setProperty('--panel-width', `${width}px`);
    handle.setAttribute('aria-valuemin', MIN_PANEL_WIDTH);
    handle.setAttribute('aria-valuemax', panelWidth(Infinity, viewport()));
    handle.setAttribute('aria-valuenow', width);
  };
  const save = () => {
    try { localStorage.setItem(WIDTH, String(preferredWidth)); } catch {}
  };
  const sizeTo = (width) => {
    preferredWidth = panelWidth(width, viewport());
    paint();
  };
  let drag;
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, x: event.clientX, width: panel.getBoundingClientRect().width };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', (event) => {
    if (drag?.id === event.pointerId) sizeTo(drag.width + drag.x - event.clientX);
  });
  handle.addEventListener('lostpointercapture', (event) => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    save();
  });
  handle.addEventListener('keydown', (event) => {
    const current = panelWidth(preferredWidth, viewport());
    const widths = { ArrowLeft: current + 24, ArrowRight: current - 24, Home: MIN_PANEL_WIDTH, End: Infinity };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    sizeTo(widths[event.key]);
    save();
  });
  window.addEventListener('resize', paint);
  paint();
}
