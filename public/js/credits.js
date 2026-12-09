// feat/agent-credits: the words for how much an agent has left (its "fuel"), shared by the server (status, the
// suggestions' reasons) and the pages (the line on each agent's Settings page and in the Settings list).
// A credit: { kind: 'subscription' | 'paid', left_percent, left_usd, resets_at, confidence: 'exact' | 'reported' |
// 'estimate' | 'unknown', source, updated_at, available_again_at? } (src/credits.js).
import { localWhen } from './availability.js';

const toMs = (value) => {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** "today 12:24", "tomorrow 09:00", "Thu 12:24" (within a week) or "Fri 1 Jan", in the time zone `tz`. */
export function refillText(value, tz, now = Date.now()) {
  const ms = toMs(value);
  if (ms == null) return null;
  const when = localWhen(ms, tz, now);
  if (when.day === 'today') return `today ${when.time}`;
  if (when.day === 'tomorrow') return `tomorrow ${when.time}`;
  return when.days > 0 && when.days < 7 ? `${when.weekday} ${when.time}` : `${when.weekday} ${when.date}`;
}

const money = (usd) => `$${(Math.round(Number(usd) * 100) / 100).toFixed(2)}`;
const roundTo = (n, step) => Math.round(n / step) * step;

/** "About 40% left", "64% left", "$12.40 left", or null when how much is left is not known. */
export function leftWords(credit) {
  if (!credit) return null;
  if (credit.held) return 'None left now';
  if (credit.kind === 'paid') {
    if (credit.left_usd == null) return null;
    const percent = credit.left_percent == null ? '' : ` (${Math.round(credit.left_percent)}%)`;
    return credit.cap_usd != null ? `${money(credit.left_usd)} of ${money(credit.cap_usd)} left${percent}` : `${money(credit.left_usd)} left`;
  }
  if (credit.left_percent == null) return null;
  return credit.confidence === 'estimate' ? `About ${roundTo(credit.left_percent, 5)}% left` : `${Math.round(credit.left_percent)}% left`;
}

/** "reported 12 min ago", "reported 3 h ago" or "reported 2 days ago". */
export function ageWords(updatedAt, now = Date.now()) {
  const ms = toMs(updatedAt);
  if (ms == null) return null;
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  if (minutes < 60) return `reported ${minutes} min ago`;
  if (minutes < 48 * 60) return `reported ${Math.round(minutes / 60)} h ago`;
  return `reported ${Math.round(minutes / 1440)} days ago`;
}

/**
 * The fuel gauge line: "About 40% left · refills Thu 12:24 · estimate", "64% left · refills today 17:00 · reported 5 min
 * ago", "$12.40 of $50.00 left (25%) · refills Fri 1 Jan · exact", "None left now · back Thu 12:24", or "How much is
 * left is not known yet · learning from its limits".
 */
export function fuelLine(credit, { tz, now = Date.now() } = {}) {
  if (!credit) return '';
  if (credit.held) {
    const back = refillText(credit.available_again_at, tz, now);
    return [leftWords(credit), back && `${credit.until_known === false ? 'tries again' : 'back'} ${back}`].filter(Boolean).join(' · ');
  }
  const left = leftWords(credit);
  if (!left) {
    if (credit.kind === 'paid') return credit.spent_usd != null ? `No monthly cap · ${money(credit.spent_usd)} spent this month` : 'No monthly cap';
    return `How much is left is not known yet · ${credit.learning ? 'learning from its limits' : 'no reading yet'}`;
  }
  const refill = refillText(credit.resets_at, tz, now);
  const how = credit.confidence === 'reported' ? ageWords(credit.updated_at, now) ?? 'reported' : credit.confidence;
  return [left, refill && `refills ${refill}`, how].filter(Boolean).join(' · ');
}

/** The short form for the Settings list, where the full line would wrap: "About 40% left", "$12.40 left", "Not known yet". */
export function fuelShort(credit) {
  if (!credit) return '';
  if (credit.held) return 'None left now';
  if (credit.kind === 'paid') return credit.left_usd == null ? 'No monthly cap' : `${money(credit.left_usd)} left`;
  return leftWords(credit) ?? 'Not known yet';
}

// ---------- The pages (owner only: /api/credits refuses a demo guest and a Member) ----------

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** The fuel gauge line under an agent's Availability row (hidden while nothing is known: a guest, a Member). */
export function fuelHtml(agent, credits) {
  const credit = credits?.[agent];
  const line = fuelLine(credit);
  return `<p class="settings-note fuel-line" data-fuel="${escHtml(agent)}" title="${escHtml(credit?.source ?? '')}"${line ? '' : ' hidden'}>${escHtml(line)}</p>`;
}

/** Shows the latest credits on an open Settings page. */
export function updateFuel(root, credits) {
  for (const element of root.querySelectorAll('[data-fuel]')) {
    const credit = credits?.[element.dataset.fuel];
    const line = fuelLine(credit);
    if (element.textContent !== line) element.textContent = line;
    element.title = credit?.source ?? '';
    element.hidden = !line;
  }
}
