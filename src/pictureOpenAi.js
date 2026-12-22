import { db, now } from './db.js';
import { currentMonthKey, openAiMonthCost } from './projects.js';
import { getSetting, pausedSince } from './settings.js';
import { fail, markDone, prepare, settle } from './pictureFrames.js';
import { inspectImage, outputPath, readFile, today, TYPES, writeFile } from './pictureStore.js';

// GPT-Image-2.6 Sunburst and Flare. Exact ratios, multiples of 16. The output
// token estimates are from the calculator in OpenAI's image generation guide.
// https://developers.openai.com/api/docs/guides/image-generation#calculating-costs
const formats = {
  '1:1': ['1024x1024', 824, 1449, 1756],
  '2:3': ['1024x1536', 664, 1132, 1372],
  '3:4': ['960x1280', 651, 1152, 1395],
  '9:16': ['864x1536', 504, 924, 1078],
};
function format(ratio = '1:1') {
  const [w,h] = (ratio || '1:1').split(':').map(Number);
  const sizes = formats[w > h ? h + ':' + w : w + ':' + h];
  const quality = getSetting('picture_api_quality');
  return { quality, size: w > h ? sizes[0].split('x').reverse().join('x') : sizes[0],
    output: sizes[{ low: 1, medium: 2, high: 3 }[quality]] };
}
const price = (text, images, output) => (5 * text + 8 * images + 30 * output) / 1e6;
function actualCost(usage) {
  const { text_tokens, image_tokens } = usage?.input_tokens_details ?? {};
  const output = usage?.output_tokens;
  if (![text_tokens, image_tokens, output].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return price(text_tokens, image_tokens, output);
}

export function apiInfo(ratio, reserve) {
  const model = getSetting('picture_api_model');
  const { size, quality, output } = format(ratio);
  const estimate = price(0, 0, output);
  const daily = getSetting('picture_api_daily_usd') - (db.prepare('SELECT cost_usd FROM picture_spend WHERE day=?').get(today())?.cost_usd ?? 0);
  const month = getSetting('openai_monthly_cap_usd') - openAiMonthCost();
  // A coding-specific refusal does not block images. A credit shortage does.
  const hold = db.prepare(`SELECT reason,until_ms FROM picture_api_hold WHERE until_ms>?
    UNION ALL SELECT 'insufficient_quota',until FROM agent_holds WHERE agent='openai' AND reason='credit' AND until>?
    ORDER BY until_ms DESC LIMIT 1`).get(Date.now(), Date.now());
  const needed = reserve ?? (estimate + price(129, 0, 0));
  const reason = !getSetting('picture_jobs') || !getSetting('picture_api') ? 'switched_off'
    : pausedSince() ? 'app_paused' : !getSetting('openai_key') ? 'no_key'
    : hold?.reason ?? (month + 1e-9 < needed ? 'monthly_budget' : daily + 1e-9 < needed ? 'daily_budget' : null);
  const date = new Date();
  const reset = reason === 'daily_budget' ? Date.parse(today()) + 86400_000
    : reason === 'monthly_budget' ? new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime() : hold?.until_ms;
  return { id: 'openai_api', via: 'openai_api', metered: true, model, size, quality, available: !reason,
    unavailable_reason: reason, available_again_at: reset ? new Date(reset).toISOString() : null,
    budget_left_today_usd: Math.max(0, daily), budget_left_month_usd: Math.max(0, month),
    estimated_price_usd: estimate, reference_images: true, max_references_per_frame: 5,
    aspect_ratio: 'exact', output_types: ['image/png'] };
}

// Charge the reservation in the same IMMEDIATE transaction as the claim. The
// ledgers survive DELETE, retention and process death. Reconcile on the original
// day/month even if the request crosses midnight.
function charge({ day, month, job_id, frame_id }, delta) {
  db.prepare('INSERT INTO picture_spend VALUES (?,?) ON CONFLICT(day) DO UPDATE SET cost_usd=round(cost_usd+excluded.cost_usd,6)').run(day, delta);
  db.prepare('INSERT INTO openai_spending(month,cost_usd) VALUES (?,?) ON CONFLICT(month) DO UPDATE SET cost_usd=round(cost_usd+excluded.cost_usd,10)').run(month, delta);
  db.prepare('UPDATE picture_frames SET cost_usd=round(cost_usd+?,6) WHERE job_id=? AND frame_id=?').run(delta, job_id, frame_id);
}

export function claimApi(job, room) {
  const batch = [];
  const { size, quality, output } = format(job.aspect_ratio);
  for (const f of prepare(job, room, true)) {
    // Conservative input allowance: one token per UTF-8 byte plus overhead
    // and 8192 tokens per reference. Only actual usage is kept on success.
    const reserved = price(Buffer.byteLength(f.prompt) + 128, f.paths.length * 8192, output);
    const info = apiInfo(job.aspect_ratio, reserved);
    if (!info.available) {
      if (!batch.length) return { unavailable: info };
      break;
    }
    const frame = { ...f, size, quality, model: info.model, day: today(), month: currentMonthKey(), reserved };
    charge(frame, reserved);
    db.prepare(`UPDATE picture_frames SET status='running',attempts=attempts+1,route='openai_api',model=?,cost_estimated=1
      WHERE job_id=? AND frame_id=?`).run(info.model, f.job_id, f.frame_id);
    batch.push(frame);
  }
  if (batch.length) db.prepare("UPDATE picture_jobs SET status='running',started_at=coalesce(started_at,?),provider='chatgpt',via='openai_api' WHERE job_id=?")
    .run(now(), job.job_id);
  else settle(job);
  return { batch };
}

function requestBody(f) {
  const fields = { model: f.model, quality: f.quality, size: f.size, output_format: 'png', prompt: f.prompt };
  if (!f.paths.length) return { endpoint: 'generations', body: JSON.stringify(fields), headers: { 'Content-Type': 'application/json' } };
  // GPT-Image-2.6 edits do not accept input_fidelity. Send original bytes in order.
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  for (const [i, file] of f.paths.entries()) {
    const bytes = readFile(file);
    const info = inspectImage(bytes);
    if (!info) throw new Error('Missing reference');
    body.append('image[]', new Blob([bytes], { type: info.media_type }), i + '.' + TYPES[info.media_type]);
  }
  return { endpoint: 'edits', body };
}
function retryAfter(value) {
  const ms = value && (/^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now());
  return ms > 0 && Number.isFinite(ms) ? Math.min(ms, 365 * 86400_000) : 60_000;
}
// OpenAI names an empty balance or a reached spending limit in the code; the type can still be insufficient_quota.
const noCredit = error => [error?.code, error?.type].some(v =>
  /^(insufficient_quota|credit_balance_exhausted|billing_hard_limit_reached|\w+_(spend|usage)_limit_exceeded)$/.test(v));
export async function makeImage(frame, signal) {
  let request;
  try { request = requestBody(frame); } catch { return { error: 'reference_missing', cost: 0 }; }
  const key = getSetting('openai_key');
  if (!key || !getSetting('picture_api')) return { fallback: true, cost: 0 };
  const base = (process.env.RUNNER_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (!/^https:\/\/api\.openai\.com\/v1$|^http:\/\/127\.0\.0\.1:\d+(?:\/v1)?$/.test(base)) return { fallback: true, cost: 0 };
  try {
    const res = await fetch(base + '/images/' + request.endpoint, {
      method: 'POST', redirect: 'error', body: request.body,
      headers: { ...request.headers, Authorization: 'Bearer ' + key },
      signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
    });
    const data = await res.json().catch(() => null);
    const code = data?.error?.code ?? data?.error?.type;
    const cost = actualCost(data?.usage);
    if (/^(moderation_blocked|content_policy_violation|safety_violations?|image_generation_user_error)$/.test(code))
      return { error: 'refused', cost: cost ?? 0 };
    if (!res.ok) {
      if (noCredit(data?.error)) return { fallback: true, hold: 'insufficient_quota', ms: 21600000, cost: cost ?? 0 };
      if (res.status === 429) return { fallback: true, hold: 'rate_limit', ms: retryAfter(res.headers.get('retry-after')), cost: cost ?? 0 };
      if ([408, 504].includes(res.status)) return { error: 'billing_unknown', cost };
      if ([401,403,404].includes(res.status) || res.status >= 500) return { fallback: true,
        hold: res.status === 401 ? 'invalid_key' : 'outage', ms: retryAfter(res.headers.get('retry-after')), cost: cost ?? 0 };
      return { error: 'generation_failed', cost: cost ?? 0 };
    }
    if (data?.data?.length !== 1 || typeof data.data[0]?.b64_json !== 'string') return { error: 'invalid_output', cost };
    const bytes = Buffer.from(data.data[0].b64_json, 'base64');
    const info = bytes.length <= 32 * 1024 * 1024 && inspectImage(bytes);
    return info ? { bytes, info, cost } : { error: 'invalid_output', cost };
  } catch (err) {
    if (['ENOTFOUND','ECONNREFUSED','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT'].includes(err.cause?.code))
      return { fallback: true, hold: 'outage', ms: 60000, cost: 0 };
    // A disconnected POST may already have been billed. Never replay it.
    return { error: 'billing_unknown', cost: null };
  }
}
export function recordImage(frame, result) {
  if (result.cost != null) {
    charge(frame, result.cost - frame.reserved);
    db.prepare('UPDATE picture_frames SET cost_estimated=? WHERE job_id=? AND frame_id=?')
      .run(frame.cost_estimated, frame.job_id, frame.frame_id);
  }
  if (result.hold) db.prepare(`INSERT INTO picture_api_hold VALUES (1,?,?) ON CONFLICT(id)
    DO UPDATE SET reason=excluded.reason,until_ms=excluded.until_ms WHERE excluded.until_ms>until_ms`)
    .run(result.hold, Date.now() + result.ms);
  if (result.fallback) {
    db.prepare("UPDATE picture_frames SET status='queued',attempts=attempts-1,api_skipped=1 WHERE job_id=? AND frame_id=?").run(frame.job_id, frame.frame_id);
  } else if (result.error) fail(frame, result.error);
  else {
    try { writeFile(outputPath(frame, TYPES[result.info.media_type]), result.bytes); }
    catch { return fail(frame, 'invalid_output'); }
    markDone(frame, result.info, true);
  }
}
