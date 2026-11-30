// Only inspect provider diagnostics. Agent messages and tool output can quote an old limit.
function diagnosticFields(value, depth = 0) {
  if (typeof value === 'string') return { text: [value], times: [] };
  if (!value || typeof value !== 'object' || depth > 3) return { text: [], times: [] };
  const nested = [value.error, value.data, value.details].map((item) => diagnosticFields(item, depth + 1));
  return {
    text: [value.message, value.code, value.type, value.kind, ...nested.flatMap((item) => item.text)].filter((field) => typeof field === 'string'),
    times: [value.resets_at, value.reset_at, value.reset_time, ...nested.flatMap((item) => item.times)].filter((field) => field != null),
  };
}

function resetTime(value) {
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

export function kimiUsageLimit(value, now) {
  return quota(value, /\b(?:exceeded_current_quota_error|quota_exhausted)\b|\b(?:you['’]ve|you have) reached your (?:(?:5-hour|weekly(?: \(7-day\))?|monthly) )?usage limit\b/i, undefined, now);
}
