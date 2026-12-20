import fs from 'node:fs';
import path from 'node:path';
import { db, now, transaction } from './db.js';
import { getSetting, pausedSince } from './settings.js';
import { endRestBackOff, restAccount } from './accounts.js';
import { codexUsageLimit, writtenResetTime } from './agents/usageLimit.js';
import { redact } from './redact.js';
import { isInside } from './paths.js';
import {
  changes, checkDirectory, folderOf, framesOf, framesToday, inspectImage, jobById, outputPath, pictureStatus, problem, readFile,
  referencePaths, removeJob, requireJob, sweepPictures, today, TYPES, writeFile,
} from './pictureStore.js';
import { allowanceOf, endActivity, inspectProvider, nextDay, providerOrder, runPictures, sessionContext } from './pictureProviders.js';

const active = new Map();
const pending = () => db.prepare("SELECT * FROM picture_jobs WHERE status IN ('queued','running') ORDER BY queued_at,rowid").all();
function cleanup(job) {
  try {
    checkDirectory(folderOf(job.job_id));
    fs.rmSync(path.join(folderOf(job.job_id), 'in'), { force: true, recursive: true });
  } catch (err) {
    console.error('Picture reference cleanup:', redact(err.message));
  }
}

function finish(job, status, reason = null, again = null) {
  const end = now();
  const expires = new Date(Date.parse(end) + getSetting('picture_days') * 86400_000).toISOString();
  db.prepare(`UPDATE picture_frames SET status='not_run' WHERE job_id=? AND status IN ('queued','running')`).run(job.job_id);
  db.prepare(`UPDATE picture_jobs SET status=?,stop_reason=?,available_again_at=?,finished_at=?,expires_at=? WHERE job_id=?`)
    .run(status, reason, again, end, expires, job.job_id);
}
function settle(job) {
  const frames = framesOf(job.job_id);
  if (frames.some(f => f.status === 'queued')) return;
  const done = frames.filter(f => f.status === 'done').length;
  finish(job, done === frames.length ? 'done' : done ? 'partial' : 'failed');
}
function fail(f, error, message) {
  db.prepare("UPDATE picture_frames SET status='failed',error=?,message=?,finished_at=? WHERE job_id=? AND frame_id=?")
    .run(error, message, now(), f.job_id, f.frame_id);
}
function markDone(f, info) {
  db.prepare(`UPDATE picture_frames SET status='done',media_type=?,bytes=?,width=?,height=?,sha256=?,finished_at=?
    WHERE job_id=? AND frame_id=?`).run(info.media_type, info.bytes, info.width, info.height, info.sha256, now(), f.job_id, f.frame_id);
  db.prepare('INSERT INTO picture_usage VALUES (?,1) ON CONFLICT(day) DO UPDATE SET frames=frames+1').run(today());
}
const suffixes = [...Object.values(TYPES), 'refused.txt', 'limit.txt', 'error.txt'];
function clearOutput(f) {
  for (const suffix of suffixes) fs.rmSync(outputPath(f, suffix), { force: true });
}

function collect(f, reported, root) {
  const folder = folderOf(f.job_id);
  const marker = kind => readFile(outputPath(f, kind + '.txt'), 64 * 1024, folder)?.toString().trim();
  const limit = marker('limit');
  if (limit != null) return { limit };
  const refused = marker('refused');
  if (refused != null) return { refused };
  const error = marker('error');
  if (error != null) return { error };
  const candidates = Object.values(TYPES).map(ext => outputPath(f, ext));
  if (root && typeof reported === 'string' && path.isAbsolute(reported) && isInside(reported, root)) candidates.unshift(reported);
  let invalid = false;
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const bytes = readFile(file, undefined, file === reported && root ? root : folder);
    const info = bytes && inspectImage(bytes);
    if (!info) { invalid = true; continue; }
    const target = outputPath(f, TYPES[info.media_type]);
    if (file !== target) writeFile(target, bytes);
    return { info };
  }
  return { invalid };
}

// Collect in one transaction so a restart never counts a valid output twice.
function reconcile(ctx, result) {
  const { job, batch, account, stopReason } = ctx;
  const interrupted = stopReason === 'shutdown';
  const cancelled = stopReason === 'stopped' || stopReason === 'picture_jobs_off';
  const diagnostic = result.diagnostic || result.error || '';
  const limited = result.usageLimit || /\b(?:429|rate[_ ]limit|usage[_ ]limit|too many requests)/i.test(diagnostic);
  const outputs = batch.map((f, i) => collect(f, result.images?.[i], result.imageRoot));
  const marker = outputs.find(o => o.limit != null);
  const limit = marker || limited;
  let hit = false;
  for (const [i, f] of batch.entries()) {
    const out = outputs[i];
    if (out.info) markDone(f, out.info);
    else if (interrupted) {
      db.prepare("UPDATE picture_frames SET status='queued',attempts=attempts-1 WHERE job_id=? AND frame_id=?").run(job.job_id, f.frame_id);
    } else if (out.refused != null) fail(f, 'refused', out.refused);
    else if (out.limit != null || (!marker && limited && !hit)) {
      fail(f, 'allowance_exhausted', out.limit ?? (diagnostic || 'Usage limit reached.'));
      hit = true;
    } else if (cancelled || hit) {
      db.prepare("UPDATE picture_frames SET status='not_run',attempts=attempts-1 WHERE job_id=? AND frame_id=?").run(job.job_id, f.frame_id);
    } else if (out.error != null) {
      // The worker has already retried the tool once before writing this marker.
      db.prepare('UPDATE picture_frames SET attempts=2 WHERE job_id=? AND frame_id=?').run(job.job_id, f.frame_id);
      fail(f, 'generation_failed', out.error);
    } else if (f.attempts >= 2) {
      fail(f, out.invalid ? 'invalid_output' : 'generation_failed', diagnostic || (out.invalid ? 'Invalid picture.' : 'No picture was returned.'));
    } else {
      db.prepare("UPDATE picture_frames SET status='queued' WHERE job_id=? AND frame_id=?").run(job.job_id, f.frame_id);
    }
  }
  let again = null;
  if (limit && account) {
    const message = marker?.limit ?? diagnostic;
    const reset = [result.usageLimit?.resetAt, codexUsageLimit(message)?.resetAt, writtenResetTime(message),
      Date.parse(allowanceOf(account).resets_at)].find(t => t > Date.now());
    restAccount(account, reset);
    if (reset) again = new Date(reset).toISOString();
  } else if (account && result.outcomes?.[0] === 'success') endRestBackOff(account.id);

  if (interrupted) {
    db.prepare("UPDATE picture_jobs SET status='queued' WHERE job_id=?").run(job.job_id);
    settle(job);
  } else if (stopReason === 'stopped') finish(job, 'cancelled');
  else if (stopReason === 'picture_jobs_off') finish(job, 'stopped', stopReason);
  else if (limit) finish(job, 'stopped', 'allowance_exhausted', again);
  else if (result.fatal) finish(job, 'stopped', 'no_image_provider');
  else settle(job);
  return limit;
}

async function execute(ctx) {
  const { job, batch } = ctx;
  const timer = setTimeout(() => ctx.requestStop('timeout'), (2 + 3 * batch.length) * 60_000);
  let result = {}, limit;
  try {
    result = await runPictures(ctx);
    limit = transaction(() => reconcile(ctx, result));
  } catch (err) {
    console.error('Picture session failed:', redact(err.message));
    transaction(() => finish(job, 'stopped', 'no_image_provider'));
  } finally {
    clearTimeout(timer);
    active.delete(job.job_id);
    endActivity(ctx, result, limit);
    cleanup(job);
    changes.emit(job.job_id);
    wakePictures();
  }
}

function prepare(job, count) {
  checkDirectory(path.join(folderOf(job.job_id), 'out'));
  const copies = new Map();
  const batch = [];
  for (const f of framesOf(job.job_id)) {
    if (f.status !== 'queued') continue;
    const { paths, error, wait } = referencePaths(f, copies);
    // Allow a dependency to finish, including its second attempt, before starting its consumer.
    if (wait) break;
    if (error) {
      fail(f, error, error === 'dependency_failed' ? 'A referenced frame failed.' : 'A reference is missing.');
      continue;
    }
    clearOutput(f);
    batch.push({ ...f, paths, attempts: f.attempts + 1 });
    if (batch.length >= count) break;
  }
  return batch;
}

function claim(id, { account, login, info }) {
  const job = jobById(id);
  if (!job || !['queued','running'].includes(job.status) || active.has(id) || closing) return;
  if (!getSetting('picture_jobs')) return finish(job, 'stopped', 'picture_jobs_off');
  if (pausedSince() || info.unavailable_reason === 'app_paused') return;
  if (!info.available || (job.provider === 'google' && !getSetting('picture_google'))) {
    const limited = ['reserve','out_of_usage'].includes(info.unavailable_reason);
    return finish(job, 'stopped', limited ? 'allowance_exhausted' : 'no_image_provider', info.available_again_at);
  }
  const remaining = getSetting('picture_daily') - framesToday();
  if (remaining <= 0) return finish(job, 'stopped', 'daily_cap', nextDay());
  // Reserve space for every frame already in flight, across both providers.
  const room = remaining - pictureStatus().running_frames;
  if (room <= 0) return;
  const batch = prepare(job, Math.min(room, getSetting('picture_batch')));
  if (!batch.length) {
    cleanup(job);
    return settle(job);
  }
  fs.mkdirSync(path.join(folderOf(id), 'out'), { recursive: true, mode: 0o700 });
  db.prepare("UPDATE picture_jobs SET status='running',started_at=coalesce(started_at,?) WHERE job_id=?").run(now(), id);
  const start = db.prepare("UPDATE picture_frames SET status='running',attempts=attempts+1 WHERE job_id=? AND frame_id=?");
  for (const f of batch) start.run(id, f.frame_id);
  return sessionContext(job, batch, account, login);
}

const checking = new Set();
let closing = false, timer, hourly;
async function dispatch(provider) {
  if (checking.has(provider) || closing || pausedSince()) return;
  checking.add(provider);
  try {
    const count = () => [...active.values()].filter(c => c.job.provider === provider).length;
    for (const job of pending()) {
      if (closing || count() >= getSetting('picture_parallel')) break;
      const id = job.job_id;
      if (job.provider !== provider || active.has(id)) continue;
      if (framesToday() < getSetting('picture_daily') && framesToday() + pictureStatus().running_frames >= getSetting('picture_daily')) break;
      const choice = await inspectProvider(provider);
      if (closing) break;
      // Serialize the last pause check and the running row with pause-new-work.
      let ctx;
      try {
        ctx = transaction(() => claim(id, choice), 'IMMEDIATE');
      } catch (err) {
        console.error('Picture preparation failed:', redact(err.message));
        transaction(() => finish(job, 'stopped', 'no_image_provider'));
        cleanup(job);
      }
      if (ctx) {
        active.set(id, ctx);
        ctx.finished = execute(ctx);
      }
      changes.emit(id);
    }
  } finally { checking.delete(provider); }
}
export function wakePictures() {
  if (closing || !getSetting('picture_jobs')) return;
  for (const provider of providerOrder()) dispatch(provider).catch(err => console.error('Picture queue:', redact(err.message)));
}
export async function cancelJob(id, remove = false, reason = 'stopped') {
  const job = requireJob(id);
  const ctx = active.get(id);
  if (ctx) {
    ctx.requestStop(reason);
    await ctx.finished;
  } else if (['queued','running'].includes(job.status)) {
    transaction(() => finish(job, reason === 'stopped' ? 'cancelled' : 'stopped', reason === 'stopped' ? null : reason));
    changes.emit(id);
  }
  if (remove) removeJob(id);
}
export function retryJob(id) {
  const job = requireJob(id);
  if (['running','queued'].includes(job.status)) problem(409, 'job_running', 'This job is already active.');
  transaction(() => {
    const changed = db.prepare(`UPDATE picture_frames SET status='queued',attempts=0,error=NULL,message=NULL,finished_at=NULL
      WHERE job_id=? AND status IN ('failed','not_run')`).run(id);
    if (changed.changes) db.prepare(`UPDATE picture_jobs SET status='queued',stop_reason=NULL,available_again_at=NULL,queued_at=?,
      started_at=NULL,finished_at=NULL,expires_at=NULL WHERE job_id=?`).run(now(), id);
  });
  changes.emit(id);
  wakePictures();
}

export function pictureSettingsChanged() {
  if (!getSetting('picture_jobs')) {
    for (const job of pending()) cancelJob(job.job_id, false, 'picture_jobs_off').catch(console.error);
  } else wakePictures();
}
export function recoverPictures() {
  for (const job of pending()) {
    if (job.status !== 'running') continue;
    const batch = framesOf(job.job_id).filter(f => f.status === 'running');
    transaction(() => reconcile({ job, batch, stopReason: 'shutdown' }, {}));
    cleanup(job);
    changes.emit(job.job_id);
  }
}
export function startPictures() {
  recoverPictures();
  sweepPictures();
  pictureSettingsChanged();
  timer = setInterval(wakePictures, 2000).unref();
  hourly = setInterval(() => {
    try { sweepPictures(); } catch (err) { console.error('Picture cleanup:', redact(err.message)); }
  }, 3600_000).unref();
}
export async function shutdownPictures() {
  closing = true;
  clearInterval(timer);
  clearInterval(hourly);
  const sessions = [...active.values()];
  for (const ctx of sessions) ctx.requestStop('shutdown');
  await Promise.all(sessions.map(ctx => ctx.finished));
}
