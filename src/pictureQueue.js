import fs from 'node:fs';
import path from 'node:path';
import { db, now, transaction } from './db.js';
import { getSetting, pausedSince } from './settings.js';
import { endRestBackOff, restAccount } from './accounts.js';
import { pictureReport } from './agents/pictureEvents.js';
import { redact } from './redact.js';
import {
  changes, checkDirectory, cleanOriginals, folderOf, framesOf, framesToday, inspectImage, jobById, readThreadImage,
  outputPath, pictureStatus, problem, providerText, readFile, referencePaths, removeJob, requireJob, sweepPictures, today, TYPES, writeFile,
} from './pictureStore.js';
import { endActivity, holdPictures, inspectProvider, nextDay, pictureHold, providerOrder, runPicture, sessionContext } from './pictureProviders.js';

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
    .run(error, providerText(message) || null, now(), f.job_id, f.frame_id);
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

function collect(frame, result) {
  if (result.invalidPaths) return null;
  let bytes;
  if (result.codexHome) {
    if (result.imageCalls !== 1) return null;
    bytes = readThreadImage(result.codexHome, result.sessionId);
  } else {
    if (result.images?.length !== 1) return null;
    const [file] = result.images;
    if (Buffer.isBuffer(file)) {
      if (file.length <= 32 * 1024 * 1024) bytes = file;
    } else if (typeof file === 'string') {
      bytes = readFile(file, undefined, path.join(folderOf(frame.job_id), 'out'));
    }
  }
  const info = bytes && inspectImage(bytes);
  if (!info) return null;
  writeFile(outputPath(frame, TYPES[info.media_type]), bytes);
  return info;
}

function reportOf(result) {
  const tool = result.pictureReport;
  if (tool && tool.status !== 'error') return tool;
  // Some CLI versions report only "failed" on the tool event. The worker's
  // structured reply can still distinguish a refusal or a picture limit.
  // A model reply can signal a picture limit, but cannot set its duration.
  try {
    const reply = pictureReport(JSON.parse(result.summary));
    if (reply) return { status: reply.status, message: reply.message };
  } catch { /* No structured worker reply. */ }
  return tool;
}

function reconcile(ctx, frame, result) {
  const { job, account, stopReason, agent } = ctx;
  const report = reportOf(result);
  const info = collect(frame, result);
  const diagnostic = report?.message ?? result.diagnostic;
  // Only the ordinary Codex adapter's session quota can put a coding account to rest.
  let again = null;
  if (agent === 'codex' && result.usageLimit && !stopReason) {
    const resting = restAccount(account, result.usageLimit.resetAt);
    again = new Date(resting.rest_until).toISOString();
  } else if (stopReason !== 'picture_jobs_off' && (report?.status === 'limit' || (agent === 'antigravity' && result.usageLimit))) {
    again = holdPictures(job.provider, report?.resetAt ?? result.usageLimit?.resetAt);
  } else if (result.outcomes?.[0] === 'success') endRestBackOff(account.id);

  if (info) markDone(frame, info);
  else if (again) fail(frame, 'allowance_exhausted', diagnostic);
  else if (!result.invalidPaths && report?.status === 'refused') fail(frame, 'refused', diagnostic);
  else if ((!stopReason && !result.fatal) || stopReason === 'timeout') {
    if (frame.attempts >= 2) {
      const failed = !result.invalidPaths && !result.imageCalls && !result.images?.length && (report?.status === 'error' || result.outcomes?.[0] === 'error');
      fail(frame, failed ? 'generation_failed' : 'invalid_output', diagnostic);
    } else {
      db.prepare("UPDATE picture_frames SET status='queued' WHERE job_id=? AND frame_id=?").run(job.job_id, frame.frame_id);
    }
  }
  return again;
}

// A batch reserves its daily slots together. Return any slots that did not get a turn.
function endBatch(job, reason, again, fatal) {
  db.prepare(`UPDATE picture_frames SET status='queued', attempts=max(0,attempts-1)
    WHERE job_id=? AND status='running'`).run(job.job_id);
  if (reason === 'stopped') finish(job, 'cancelled');
  else if (reason === 'picture_jobs_off') finish(job, 'stopped', reason);
  else if (again) finish(job, 'stopped', 'allowance_exhausted', again);
  else if (fatal) finish(job, 'stopped', 'no_image_provider');
  else {
    if (reason === 'shutdown') db.prepare("UPDATE picture_jobs SET status='queued' WHERE job_id=?").run(job.job_id);
    settle(job);
  }
}

async function execute(ctx) {
  const { job, batch } = ctx;
  const timer = setTimeout(() => ctx.requestStop('timeout'), (2 + 3 * batch.length) * 60_000);
  let result = {}, again, turns = 0;
  try {
    for (const frame of batch) {
      again = pictureHold(job.provider);
      if (again || ctx.stopReason) break;
      result = await runPicture(ctx, frame);
      turns += result.turns ?? 0;
      again = transaction(() => reconcile(ctx, frame, result));
      cleanOriginals(job.job_id);
      if (again || ctx.stopReason || result.fatal) break;
      changes.emit(job.job_id);
    }
    transaction(() => endBatch(job, ctx.stopReason, again, result.fatal));
  } catch (err) {
    console.error('Picture session failed:', redact(err.message));
    transaction(() => endBatch(job, ctx.stopReason, again, true));
  } finally {
    clearTimeout(timer);
    active.delete(job.job_id);
    endActivity(ctx, { ...result, turns }, again);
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
      fail(f, error);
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
    db.exec('DELETE FROM picture_holds');
    for (const job of pending()) cancelJob(job.job_id, false, 'picture_jobs_off').catch(console.error);
  } else wakePictures();
}
export function recoverPictures() {
  for (const job of pending()) {
    if (job.status !== 'running') continue;
    const batch = framesOf(job.job_id).filter(f => f.status === 'running');
    transaction(() => {
      let again;
      for (const frame of batch) {
        // Older workers could leave a marker before the server recorded the refusal.
        const marker = kind => {
          const suffix = kind + '.txt';
          const legacy = path.join(folderOf(job.job_id), 'out', frame.frame_id + '.' + suffix);
          return (readFile(outputPath(frame, suffix), 65536) ?? readFile(legacy, 65536))?.toString();
        };
        const refused = marker('refused');
        const limited = marker('limit');
        if (refused != null) fail(frame, 'refused', refused);
        else if (limited != null) {
          again = holdPictures(job.provider);
          fail(frame, 'allowance_exhausted', limited);
        } else {
          for (const ext of Object.values(TYPES)) {
            const info = inspectImage(readFile(outputPath(frame, ext)));
            if (info && TYPES[info.media_type] === ext) { markDone(frame, info); break; }
          }
        }
      }
      endBatch(job, 'shutdown', again);
    });
    cleanOriginals(job.job_id);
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
