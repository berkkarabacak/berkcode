import { cleanup, fail, finish, markDone, prepare, settle } from './pictureFrames.js';
import { apiInfo, claimApi, makeImage, recordImage } from './pictureOpenAi.js';
import { maintainFlow } from './flowQueue.js';
import fs from 'node:fs';
import path from 'node:path';
import { db, now, transaction } from './db.js';
import { getSetting, pausedSince } from './settings.js';
import { endRestBackOff, restAccount } from './accounts.js';
import { pictureReport } from './agents/pictureEvents.js';
import { redact } from './redact.js';
import {
  changes, cleanOriginals, folderOf, framesOf, framesToday, inspectImage, jobById, readThreadImage,
  outputPath, subscriptionRunning, problem, readFile, removeJob, requireJob, sweepPictures, TYPES, writeFile,
} from './pictureStore.js';
import { endActivity, holdPictures, inspectProvider, nextDay, pictureHold, flowInfo, routes, runPicture, sessionContext } from './pictureProviders.js';

const active = new Map();
const pending = () => db.prepare("SELECT * FROM picture_jobs WHERE status IN ('queued','running') ORDER BY queued_at,rowid").all();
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

function canUseFlow(job) {
  return job.allow_browser && routes[job.requested ?? job.provider].includes('google') &&
    framesToday() < getSetting('picture_daily') && flowInfo().available;
}
function toFlow(job) {
  db.prepare("UPDATE picture_jobs SET via='flow_helper',provider='google',status='queued' WHERE job_id=?").run(job.job_id);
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

  db.prepare('UPDATE picture_frames SET model=? WHERE job_id=? AND frame_id=?')
    .run(result.model ?? 'Codex default', frame.job_id, frame.frame_id);
  if (info) markDone(frame, info);
  else if (report?.status === 'refused') fail(frame, 'refused', diagnostic);
  else if (!stopReason && (again || result.fatal || result.outcomes?.[0] === 'error') && canUseFlow(job)) {
    ctx.flow = true;
  }
  else if (again) {
    fail(frame, 'allowance_exhausted', diagnostic);
    db.prepare('UPDATE picture_frames SET attempts=attempts-1 WHERE job_id=? AND frame_id=?').run(frame.job_id, frame.frame_id);
  }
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
  else if ((again || fatal) && canUseFlow(job) && framesOf(job.job_id).some(f => f.status === 'queued')) toFlow(job);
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
      if (again || ctx.stopReason || result.fatal || ctx.flow) break;
      changes.emit(job.job_id);
    }
    transaction(() => endBatch(job, ctx.stopReason, again, result.fatal || ctx.flow));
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

function claim(id, { account, login, info }) {
  const job = jobById(id);
  if (!job || !['queued','running'].includes(job.status) || active.has(id) || closing) return;
  if (!getSetting('picture_jobs')) return finish(job, 'stopped', 'picture_jobs_off');
  if (pausedSince() || info.unavailable_reason === 'app_paused') return;
  if (!info.available) {
    if (canUseFlow(job)) return toFlow(job);
    const limited = ['reserve','out_of_usage'].includes(info.unavailable_reason);
    return finish(job, 'stopped', limited ? 'allowance_exhausted' : 'no_image_provider', info.available_again_at);
  }
  const remaining = getSetting('picture_daily') - framesToday();
  if (remaining <= 0) return finish(job, 'stopped', 'daily_cap', nextDay());
  // Reserve space for every frame already in flight, across both providers.
  const room = remaining - subscriptionRunning();
  if (room <= 0) return;
  const batch = prepare(job, Math.min(room, apiInfo(job.aspect_ratio).available ? 1 : getSetting('picture_batch')));
  if (!batch.length) {
    cleanup(job);
    return settle(job);
  }
  fs.mkdirSync(path.join(folderOf(id), 'out'), { recursive: true, mode: 0o700 });
  db.prepare("UPDATE picture_jobs SET status='running',started_at=coalesce(started_at,?) WHERE job_id=?").run(now(), id);
  const start = db.prepare("UPDATE picture_frames SET status='running',route='chatgpt',model='Codex default',attempts=attempts+1 WHERE job_id=? AND frame_id=?");
  for (const f of batch) start.run(id, f.frame_id);
  return sessionContext(job, batch, account, login);
}

let checking = false, rescan = false, closing = false, timer, hourly;
function startPaid(job, batch) {
  const abort = new AbortController();
  const ctx = { job, batch, paid: true, requestStop(reason) { this.stopReason = reason; abort.abort(); } };
  active.set(job.job_id, ctx);
  ctx.finished = Promise.allSettled(batch.map(async frame => {
    const result = await makeImage(frame, abort.signal);
    transaction(() => recordImage(frame, result), 'IMMEDIATE');
    changes.emit(job.job_id);
  })).then(() => {
    transaction(() => {
      // A failure while saving the response must never replay a paid call.
      for (const f of framesOf(job.job_id)) if (f.status === 'running') fail(f, 'billing_unknown');
      endBatch(job, ctx.stopReason);
    });
  }).finally(() => {
    active.delete(job.job_id);
    cleanup(job);
    changes.emit(job.job_id);
    wakePictures();
  });
}

function tryPaid(job) {
  if (!job.requested || !routes[job.requested].includes('openai_api')) return false;
  const first = framesOf(job.job_id).find(f => f.status === 'queued');
  let unavailable = apiInfo(job.aspect_ratio);
  if (!first?.api_skipped && unavailable.available) {
    const used = [...active.values()].reduce((n,c) => n + (c.paid ? c.batch.length : 0), 0);
    const room = getSetting('picture_api_parallel') - used;
    if (room <= 0) return true;
    const claim = transaction(() => claimApi(job, room), 'IMMEDIATE');
    if (!claim.unavailable) {
      if (claim.batch.length) startPaid(job, claim.batch);
      return true;
    }
    unavailable = claim.unavailable;
  }
  if (job.requested === 'openai_api') {
    const limit = ['daily_budget','monthly_budget','rate_limit','insufficient_quota'].includes(unavailable.unavailable_reason);
    finish(job, 'stopped', limit ? 'allowance_exhausted' : 'no_image_provider', unavailable.available_again_at);
    return true;
  }
  return false;
}

async function dispatch() {
  if (closing || pausedSince()) return;
  if (checking) { rescan = true; return; }
  checking = true;
  try {
    for (const row of pending()) {
      if (closing || pausedSince() || !getSetting('picture_jobs')) break;
      const id = row.job_id;
      const job = jobById(id);
      if (!job || job.finished_at || job.via === 'flow_helper' || active.has(id)) continue;
      try {
        if (job.provider === 'google' && job.requested !== 'auto') {
          finish(job, 'stopped', 'no_image_provider');
          continue;
        }
        if (tryPaid(job)) continue;
        if ([...active.values()].filter(c => !c.paid).length >= getSetting('picture_parallel')) continue;
        if (framesToday() < getSetting('picture_daily') && framesToday() + subscriptionRunning() >= getSetting('picture_daily')) continue;
        const choice = await inspectProvider('chatgpt');
        if (closing) break;
        // Serialize the last pause check and the running row with pause-new-work.
        const ctx = transaction(() => {
          if (!jobById(id) || jobById(id).finished_at) return;
          db.prepare("UPDATE picture_jobs SET via=NULL,provider='chatgpt' WHERE job_id=?").run(id);
          return claim(id, choice);
        }, 'IMMEDIATE');
        if (ctx) {
          active.set(id, ctx);
          ctx.finished = execute(ctx);
        }
      } catch {
        if (jobById(id)) transaction(() => finish(job, 'stopped', 'no_image_provider'));
        cleanup(job);
      } finally { changes.emit(id); }
    }
  } finally {
    checking = false;
    if (rescan) {
      rescan = false;
      queueMicrotask(wakePictures);
    }
  }
}
export function wakePictures() {
  if (closing || !getSetting('picture_jobs')) return;
  maintainFlow();
  return dispatch().catch(err => console.error('Picture queue:', redact(err.message)));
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
    const changed = db.prepare(`UPDATE picture_frames SET status='queued',attempts=0,api_skipped=0,error=NULL,message=NULL,finished_at=NULL
      WHERE job_id=? AND status IN ('failed','not_run')`).run(id);
    if (changed.changes) db.prepare(`UPDATE picture_jobs SET status='queued',via=CASE WHEN requested='google' THEN 'flow_helper' ELSE NULL END,stop_reason=NULL,available_again_at=NULL,queued_at=?,
      started_at=NULL,finished_at=NULL,expires_at=NULL WHERE job_id=?`).run(now(), id);
  });
  changes.emit(id);
  wakePictures();
}

export function pictureSettingsChanged() {
  if (!getSetting('picture_jobs')) {
    db.exec("DELETE FROM picture_holds WHERE provider<>'flow_helper'");
    for (const job of pending()) cancelJob(job.job_id, false, 'picture_jobs_off').catch(console.error);
  } else wakePictures();
}
export function recoverPictures() {
  for (const job of pending()) {
    if (job.via === 'flow_helper' || job.status !== 'running') continue;
    if (job.via === 'openai_api') {
      transaction(() => {
        for (const f of framesOf(job.job_id)) if (f.status === 'running') fail(f, 'billing_unknown');
        db.prepare("UPDATE picture_jobs SET status='queued' WHERE job_id=?").run(job.job_id);
        settle(job);
      });
      cleanup(job);
      continue;
    }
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
