// Shared helpers for the browser UI: DOM, API calls, formatting, dialogs and icons.

import { agentIcon } from './agentIcons.js';
import { AGENTS } from './agents.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

if (globalThis.window?.marked) {
  window.marked.use({ renderer: { html: (token) => esc(token.text ?? token.raw ?? '') } });
}
export const md = (s) => (window.marked ? tidyLinks(window.marked.parse(String(s ?? ''))) : `<pre>${esc(s)}</pre>`);

/**
 * Text written by the agent may contain links and images. Only web and mail links stay clickable, and they open in
 * a new tab, so the app's page never navigates away (to a project file such as "css/site.css", or to script code).
 * Images that are not on the web are shown as their description.
 */
function tidyLinks(html) {
  const t = document.createElement('template');
  t.innerHTML = html;
  for (const a of t.content.querySelectorAll('a')) {
    if (/^(https?:|mailto:)/i.test((a.getAttribute('href') ?? '').trim())) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    } else {
      a.removeAttribute('href');
    }
  }
  for (const img of t.content.querySelectorAll('img')) {
    if (!/^https?:/i.test((img.getAttribute('src') ?? '').trim())) img.replaceWith(img.getAttribute('alt') ?? '');
  }
  return t.innerHTML;
}

/** Shared UI state. */
export const state = {
  settings: null,
  budgetPaused: false,
  monthCost: 0,
  route: null,
  project: null,
  projects: [],
  models: null,
  memory: null,
  memorySection: 'brief',
  editing: false,
  drafts: {},
};

/** Calls the app's API. `body`: sent as JSON, or as it is when it is a file (a Blob). */
export async function api(method, url, body) {
  const file = body instanceof Blob;
  const res = await fetch(url, {
    method,
    headers: file ? { 'Content-Type': 'application/octet-stream' } : body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: file ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.sign_in) {
    // Web version: the session ended (for example the password was changed). Sign in again, then come back here.
    location.href = `/login${location.hash}`;
    throw new Error('Please sign in again.');
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

export function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  if (kind === 'success') el.insertAdjacentHTML('afterbegin', icon('check-circle', 17));
  $('#toast-root').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

export async function attempt(fn, success) {
  try {
    const r = await fn();
    if (success) toast(success);
    return r;
  } catch (err) {
    toast(err.message, 'error');
    return undefined;
  }
}

// ---------- Formatting ----------

export const fmtTime = (iso, tz) => {
  if (!iso) return '—';
  const opts = { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' };
  if (tz) opts.timeZone = tz;
  try {
    return new Date(iso).toLocaleString(undefined, opts);
  } catch {
    return new Date(iso).toLocaleString();
  }
};
export const fmtClock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const fmtCost = (v) => (v == null ? '—' : `$${Number(v).toFixed(v > 0 && v < 0.001 ? 6 : v < 1 ? 3 : 2)}`);
export const fmtDuration = (ms) => {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};
export const timeAgo = (iso) => {
  if (!iso) return '';
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  return `${Math.round(diff / 86400)} days ago`;
};
const AGENT_LABELS = Object.fromEntries(AGENTS.map(({ id, label }) => [id, label]));
const agentClass = (agent) => agent === 'gemini' ? 'retired' : Object.hasOwn(AGENT_LABELS, agent) ? agent : 'claude';
export const agentLabel = (agent) => AGENT_LABELS[agentClass(agent)] ?? 'Retired agent';
export const agentBadge = (agent) => `<span class="agent-badge ${agentClass(agent)}">${agentIcon(agent, { size: 14 })}</span>`;
/** These agents use account quotas. */
export const isSubscription = (agent) => AGENTS.some(({ id, subscription }) => id === agent && subscription);
/** Subscription runs show no dollar cost. */
export const runCost = (agent, value) => (agent === 'antigravity' ? 'Google AI plan quota' : isSubscription(agent) ? 'Subscription' : agent === 'openai' ? `about ${fmtCost(value)}` : fmtCost(value));
export const statusChip = (s) => `<span class="status ${esc(s)}">${esc(String(s).replace('_', ' '))}</span>`;

// ---------- Dialogs ----------

export function modal(html, onMount) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop"><div class="modal">${html}</div></div>`;
  const close = () => (root.innerHTML = '');
  $('.modal-backdrop', root).addEventListener('click', (e) => {
    if (e.target.classList.contains('modal-backdrop')) close();
  });
  $$('[data-close]', root).forEach((b) => b.addEventListener('click', close));
  onMount?.($('.modal', root), close);
  return close;
}

export function confirmModal(title, message, confirmLabel = 'Confirm', danger = true, cancelLabel = 'Cancel') {
  return new Promise((resolve) => {
    modal(
      `<h2>${esc(title)}</h2><p>${message}</p>
       <div class="row" style="justify-content:flex-end"><button data-close>${esc(cancelLabel)}</button>
       <button class="${danger ? 'danger' : 'primary'}" id="confirm-yes">${esc(confirmLabel)}</button></div>`,
      (el, close) => {
        $('[data-close]', el).addEventListener('click', () => resolve(false));
        $('.modal-backdrop')?.addEventListener('click', (e) => e.target.classList.contains('modal-backdrop') && resolve(false));
        $('#confirm-yes', el).addEventListener('click', () => {
          close();
          resolve(true);
        });
      }
    );
  });
}

// ---------- Icons (simple line icons, 24px grid) ----------

const PATHS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9"/><path d="M10 21v-6h4v6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  settings: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  'folder-plus': '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="M12 11v6M9 14h6"/>',
  'folder-minus': '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="M9 14h6"/>',
  dots: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  send: '<path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/>',
  chevron: '<path d="M9 18l6-6-6-6"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  'check-circle': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  alert: '<path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h16.9a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  x: '<path d="M18 6L6 18M6 6l12 12"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  pin: '<path d="M12 17v5M9 3h6l1 8 3 4H5l3-4z"/>',
  undo: '<path d="M3 7v6h6"/><path d="M3.5 13a9 9 0 1 0 2.6-6.4L3 9.5"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>',
  terminal: '<path d="M4 17l6-6-6-6M12 19h8"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  spark: '<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/>',
  mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  chart: '<path d="M5 19v-5m7 5V5m7 14V9"/>',
  chevrons: '<path d="m8 9 4-4 4 4m-8 6 4 4 4-4"/>',
  'pull-request': '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="19" r="2"/><path d="M6 7v10M11 5h3a4 4 0 0 1 4 4v8m-4-15-3 3 3 3"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4 2c-1 .7-1.5 1-1.5 2m0 3h.01"/>',
  'sign-out': '<path d="M10 4H5v16h5m5-12 4 4-4 4m4-4H9"/>',
};

export const icon = (name, size = 16) =>
  `<svg class="ic ic-${name}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name] ?? ''}</svg>`;

/** The round mark shown next to the agent's messages. */
export const agentAvatar = (agent, size = 16) => {
  const key = agentClass(agent);
  return `<span class="avatar ${key}">${agentIcon(key, { size, label: false })}</span>`;
};
