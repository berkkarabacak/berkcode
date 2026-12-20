// Only inspect provider diagnostics. Agent messages and tool output can quote an old limit.
function diagnosticFields(value, depth = 0) {
  if (typeof value === 'string') return { text: [value], times: [] };
  if (!value || typeof value !== 'object' || depth > 3) return { text: [], times: [] };
  const nested = [value.error, value.data, value.details].map((item) => diagnosticFields(item, depth + 1));
  return {
    text: [value.message, value.code, value.type, value.kind, value.name, ...nested.flatMap((item) => item.text)].filter((field) => typeof field === 'string'),
    times: [value.resets_at, value.reset_at, value.reset_time, ...nested.flatMap((item) => item.times)].filter((field) => field != null),
  };
}

export function resetTime(value) {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
    const time = Number(value);
    return new Date(time < 1e12 ? time * 1000 : time).getTime();
  }
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Codex displays a clock time in the CLI's local time zone, with a date for a different day. */
function codexResetText(message, now) {
  const match = /\btry again at (?:(\w{3}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) (?:at )?)?(\d{1,2}):(\d{2})(?:\s*([ap]m))?\b/i.exec(message);
  if (!match) return NaN;
  const [, month, day, year, hour, minute, meridiem] = match;
  const h = Number(hour);
  const m = Number(minute);
  if (m > 59 || (meridiem ? h < 1 || h > 12 : h > 23)) return NaN;
  const reset = new Date(now);
  if (month) {
    const index = MONTHS.findIndex((value) => value.toLowerCase() === month.toLowerCase());
    if (index < 0) return NaN;
    reset.setFullYear(Number(year), index, Number(day));
    if (reset.getMonth() !== index || reset.getDate() !== Number(day)) return NaN;
  }
  reset.setHours(meridiem ? (h % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0) : h, m, 0, 0);
  return reset.getTime();
}

function quota(value, pattern, fallback = () => NaN, now = Date.now()) {
  const { text, times } = diagnosticFields(value);
  if (!text.some((field) => pattern.test(field))) return null;
  const future = (time) => Number.isFinite(time) && time > now;
  const resetAt = times.map(resetTime).find(future) ?? text.map((field) => fallback(field, now)).find(future) ?? null;
  return { kind: 'usage_limit', resetAt };
}

export function codexUsageLimit(value, now) {
  return quota(value, /\busage_limit_reached\b|\byou['’]ve hit your usage limit\b/i, codexResetText, now);
}

const DURATION_UNITS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const DURATION_PART = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;

/**
 * A reset time written in a provider's message: "resets at 2026-12-09T03:00:00Z", "try again in 2h 30m", "available
 * again in 45 minutes". Kimi's monthly limit gives none ("Your quota will reset in the next cycle.").
 */
export function writtenResetTime(text, now = Date.now()) {
  if (typeof text !== 'string') return NaN;
  const at = /\b(?:resets?|try again|available again)\b[^.\n]{0,30}?\b(?:at|on|after)\s+(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:Z|UTC|[+-]\d{2}:?\d{2}))/i.exec(text)?.[1];
  if (at) {
    // "2026-12-09 05:30 +03:00", "2026-12-09T03:00:00 UTC": only the space between the date and the time becomes a T.
    const time = Date.parse(at.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T').replace(/\s*(?:UTC|Z)$/i, 'Z').replace(/\s*([+-]\d{2}):?(\d{2})$/, '$1:$2'));
    if (Number.isFinite(time)) return time;
  }
  const delay = /\b(?:resets?|try again|available again)\b[^.\n]{0,30}?\bin\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text)?.[1];
  if (!delay) return NaN;
  return now + [...delay.matchAll(DURATION_PART)].reduce((ms, [, amount, unit]) => ms + Number(amount) * DURATION_UNITS[unit[0].toLowerCase()], 0);
}

export function kimiUsageLimit(value, now = Date.now()) {
  // Kimi Code CLI 2.8 records the error by name (APIProviderQuotaExhaustedError); its own log calls it quota_exhausted.
  return quota(value, /\b(?:exceeded_current_quota_error|quota_exhausted|APIProviderQuotaExhaustedError)\b|\b(?:you['’]ve|you have) reached your (?:(?:5-hour|weekly(?: \(7-day\))?|monthly) )?usage limit\b/i, writtenResetTime, now);
}

function quotaDelay(value) {
  if (typeof value !== 'string') return NaN;
  const units = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
  const parts = [...value.matchAll(/([\d.]+)\s*(ms|[hms])/gi)];
  return parts.length ? parts.reduce((ms, [, amount, unit]) => ms + Number(amount) * units[unit.toLowerCase()], 0) : NaN;
}

export function antigravityUsageLimit(value, now = Date.now()) {
  const details = (v, depth = 0) => {
    if (!v || typeof v !== 'object' || depth > 5) return [];
    if (Array.isArray(v)) return v.flatMap((item) => details(item, depth + 1));
    return [v, ...[v.error, v.details, v.data, v.metadata].flatMap((item) => details(item, depth + 1))];
  };
  const objects = details(value);
  const diagnostic = diagnosticFields(value);
  const text = [...diagnostic.text, ...objects.flatMap((item) => [item.message, item.status, item.reason, item['@type'],
    item.code, item.statusCode])]
    .filter((field) => typeof field === 'string' || typeof field === 'number').join('\n');
  const explicitQuota = /\b(?:QUOTA_EXHAUSTED|RATE_LIMIT_EXCEEDED|INSUFFICIENT_G1_CREDITS_BALANCE|googleapis\.com\/google\.rpc\.QuotaFailure)\b|\b(?:quota (?:has been )?(?:exceeded|exhausted)|(?:exceeded|exhausted) (?:your |the |current )?(?:daily )?quota|daily (?:usage |request )?(?:limit|quota)|quota (?:will )?resets? (?:at|after|in))\b/i.test(text);
  const unavailable = /MODEL_CAPACITY_(?:EXHAUSTED|EXCEEDED)|\b(?:overloaded|high demand|capacity (?:exceeded|exhausted)|no capacity|server is busy)\b/i.test(text);
  const exhausted = /\bRESOURCE_EXHAUSTED\b/i.test(text) || /\b429\b/.test(text);
  if (unavailable || /\b503\b/.test(text)) return null;
  if (!explicitQuota && !exhausted) return null;

  const reset = /\b(?:reset(?:s)? at|try again at)\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d\d:\d\d))/i.exec(text)?.[1];
  const delay = /\b(?:resets? (?:after|in)|retry (?:after|in))[ \t]+((?:\d+(?:\.\d+)?[ \t]*(?:ms|[hms])[ \t]*)+)/i.exec(text)?.[1];
  const absolute = [...diagnostic.times, ...objects.flatMap((item) => [item.resetAt, item.reset_at, item.quotaResetTime]), reset].map(resetTime);
  const relative = [delay, ...objects.map((item) => item.retryDelay)].map((item) => now + quotaDelay(item));
  return { kind: 'usage_limit', resetAt: [...absolute, ...relative].find((time) => Number.isFinite(time) && time > now) ?? null };
}

/**
 * Antigravity can also end a turn normally with its quota notice as the reply ("⚠ Individual quota reached. Please
 * upgrade your subscription to increase your limits. Resets in 128h44m51s."). Only a reply that is that notice counts:
 * the agent's own words about quotas do not.
 */
export function antigravityQuotaNotice(text, now = Date.now()) {
  if (typeof text !== 'string') return null;
  const reply = text.trim();
  if (reply.length > 400) return null;
  const notice = /^\W{0,3}(?:[\w-]+\s+){0,2}quota (?:reached|exhausted|exceeded)\b/i.test(reply) ||
    /^\W{0,3}(?:you have|you['’]ve) (?:reached|exhausted|used up) (?:your |the )?(?:[\w-]+\s+){0,2}quota\b/i.test(reply) ||
    /\bplease upgrade your (?:subscription|plan) to increase your limits\b/i.test(reply);
  if (!notice) return null;
  const delay = /\b(?:resets?|try again)[ \t]+(?:in|after)[ \t]+((?:\d+(?:\.\d+)?[ \t]*(?:ms|[hms])[ \t]*)+)/i.exec(reply)?.[1];
  const absolute = /\b(?:resets?|try again) at\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d\d:\d\d))/i.exec(reply)?.[1];
  const resetAt = [resetTime(absolute), now + quotaDelay(delay)].find((time) => Number.isFinite(time) && time > now) ?? null;
  return { kind: 'usage_limit', resetAt };
}
