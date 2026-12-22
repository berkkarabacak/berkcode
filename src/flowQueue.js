import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { db, now, transaction } from './db.js';
import { getSetting, pausedSince } from './settings.js';
import { cleanup, fail, finish, markDone, prepare, settle } from './pictureFrames.js';
import { flowInfo, holdPictures, nextDay } from './pictureProviders.js';
import {
  changes, checkDimensions, digest, folderOf, frameOf, framesOf, framesToday, inspectImage, jobById, outputPath,
  subscriptionRunning, problem, readFile, TYPES, writeFile,
} from './pictureStore.js';

export const leaseSeconds = 180;
const deadline = () => Date.now() + leaseSeconds * 1000;
const gone = () => problem(410, 'task_gone', 'This task has ended.');
function ownedTask({ id, hash }, replay = false) {
  const task = db.prepare('SELECT * FROM flow_tasks WHERE task_id=? AND lease_hash=?').get(id, hash);
  if (!task || (!replay && task.expires_ms <= Date.now())) gone();
  return task;
}
const waiting = () => db.prepare("SELECT * FROM picture_jobs WHERE via='flow_helper' AND status='queued' ORDER BY queued_at,rowid").all();

function release(task, kind, message, retry) {
  const job = jobById(task.job_id);
  const frame = frameOf(job.job_id, task.frame_id);
  db.prepare('DELETE FROM flow_tasks WHERE task_id=?').run(task.task_id);
  const giveBack = kind === 'limit' || kind === 'needs_owner';
  if (kind === 'refused') fail(frame, 'refused', message);
  else if (!giveBack && frame.attempts >= 2) fail(frame, 'generation_failed', message);
  else db.prepare("UPDATE picture_frames SET status='queued', attempts=attempts-? WHERE job_id=? AND frame_id=?")
    .run(Number(giveBack), job.job_id, frame.frame_id);

  if (kind === 'needs_owner') {
    db.prepare("UPDATE flow_workers SET state='needs_owner',note=? WHERE worker_id=?").run(message, task.worker_id);
  }
  if (kind === 'limit') {
    const until = holdPictures('flow_helper', Date.now() + Math.min(retry ?? 21600, 86400) * 1000);
    finish(job, 'stopped', 'allowance_exhausted', until);
  } else advance(job);
  changes.emit(job.job_id);
}

function advance(job) {
  cleanup(job);
  // Finish dependent frames immediately, including chains, without another hand-out.
  const failed = new Set();
  for (const frame of framesOf(job.job_id)) {
    if (frame.status === 'failed') failed.add(frame.frame_id);
    if (frame.status !== 'queued') continue;
    if (!JSON.parse(frame.refs).some(ref => ref.startsWith('frame:') && failed.has(ref.slice(6)))) continue;
    fail(frame, 'dependency_failed');
    failed.add(frame.frame_id);
  }
  // After handing back an automatic job, start selection again for the next
  // frame. Keep an owner's blocked frame here until the helper is ready.
  const next = job.requested === 'auto' && framesOf(job.job_id).find(f => f.status === 'queued');
  db.prepare("UPDATE picture_jobs SET status='queued',via=? WHERE job_id=?")
    .run(next && next.route !== 'flow_helper' ? null : 'flow_helper', job.job_id);
  settle(job);
}

export function maintainFlow() {
  if (!db.prepare("SELECT 1 FROM picture_jobs WHERE via='flow_helper' AND status IN ('queued','running') LIMIT 1").get()) return;
  transaction(() => {
    const info = flowInfo();
    if (info.unavailable_reason === 'switched_off') {
      for (const job of db.prepare("SELECT * FROM picture_jobs WHERE via='flow_helper' AND status IN ('queued','running')").all()) {
        finish(job, 'stopped', getSetting('picture_jobs') ? 'picture_flow_off' : 'picture_jobs_off');
        changes.emit(job.job_id);
      }
      return;
    }
    for (const task of db.prepare('SELECT * FROM flow_tasks WHERE expires_ms<=?').all(Date.now())) {
      release(task, 'error', 'The helper lease expired.');
    }
    const globalCap = framesToday() >= getSetting('picture_daily');
    const limited = info.unavailable_reason === 'out_of_usage';
    if (globalCap || limited || !info.frames_left_today) {
      for (const job of waiting()) {
        finish(job, 'stopped', limited ? 'allowance_exhausted' : 'daily_cap', globalCap ? nextDay() : info.available_again_at);
        changes.emit(job.job_id);
      }
    }
  }, 'IMMEDIATE');
}

export function pollFlow(workerId, connected = () => true) {
  maintainFlow();
  return transaction(() => {
    const worker = db.prepare('SELECT * FROM flow_workers WHERE worker_id=?').get(workerId);
    if (!worker || !connected()) return null;
    if (worker.command) {
      db.prepare('UPDATE flow_workers SET command=NULL WHERE worker_id=?').run(workerId);
      return { command: worker.command, reason: 'idle' };
    }
    const info = flowInfo();
    if (!getSetting('picture_jobs') || !getSetting('picture_flow') || pausedSince()) return { reason: 'provider_off' };
    if (info.unavailable_reason === 'out_of_usage') return { reason: 'hold' };
    const leased = db.prepare('SELECT count(*) n FROM flow_tasks WHERE expires_ms IS NOT NULL').get().n;
    if (info.frames_left_today <= leased || framesToday() + subscriptionRunning() >= getSetting('picture_daily')) {
      return { reason: 'daily_cap' };
    }
    if (worker?.state !== 'ready' || !info.available ||
        db.prepare('SELECT 1 FROM flow_tasks WHERE worker_id=? AND expires_ms IS NOT NULL').get(workerId)) return { reason: 'idle' };
    const last = db.prepare('SELECT last_ms FROM flow_pacing WHERE id=1').get()?.last_ms;
    const remaining = (last ?? 0) + getSetting('picture_flow_gap') * 1000 - Date.now();
    for (const job of waiting()) {
      if (remaining > 0) return { reason: 'pacing', poll_after_seconds: Math.ceil(remaining / 1000) };
      const [frame] = prepare(job, 1);
      if (!frame) {
        advance(job);
        changes.emit(job.job_id);
        continue;
      }
      const task_id = 'wt_' + randomUUID();
      const { job_id, frame_id, prompt, attempts } = frame;
      const refs = frame.paths.map((file, index) => {
        const { media_type, bytes, sha256 } = inspectImage(readFile(file));
        return { index, media_type, bytes, sha256, file: path.relative(folderOf(job_id), file) };
      });
      if (!connected()) return null;
      const lease_token = randomBytes(32).toString('base64url');
      db.prepare('INSERT INTO flow_tasks(task_id,job_id,frame_id,worker_id,expires_ms,refs,lease_hash) VALUES (?,?,?,?,?,?,?)')
        .run(task_id, job_id, frame_id, workerId, deadline(), JSON.stringify(refs), digest(lease_token));
      db.prepare('INSERT OR REPLACE INTO flow_pacing VALUES(1,?)').run(Date.now());
      db.prepare("UPDATE picture_jobs SET status='running',started_at=coalesce(started_at,?) WHERE job_id=?").run(now(), job_id);
      db.prepare("UPDATE picture_frames SET status='running',attempts=?,route='flow_helper',model=? WHERE job_id=? AND frame_id=?").run(attempts, getSetting('picture_flow_model'), job_id, frame_id);
      changes.emit(job_id);
      const references = refs.map(({ file, ...ref }) => ({ ...ref, url: '/api/v1/images/workers/tasks/' + task_id + '/references/' + ref.index }));
      return { task: { task_id, lease_token, job_id, frame_id, attempt: attempts, prompt, aspect_ratio: job.aspect_ratio,
        model: getSetting('picture_flow_model'), accept_upload_rights: getSetting('picture_flow_rights'),
        references, lease_seconds: leaseSeconds } };
    }
    return { reason: 'idle' };
  }, 'IMMEDIATE');
}

function seen(task) {
  db.prepare('UPDATE flow_workers SET last_seen=? WHERE worker_id=?').run(now(), task.worker_id);
}

export function heartbeat(lease) {
  transaction(() => {
    const task = ownedTask(lease);
    db.prepare('UPDATE flow_tasks SET expires_ms=? WHERE task_id=?').run(deadline(), lease.id);
    seen(task);
  }, 'IMMEDIATE');
}
export function taskReference(lease, index) {
  const task = ownedTask(lease);
  const ref = /^\d+$/.test(index) && JSON.parse(task.refs)[Number(index)];
  const bytes = ref && readFile(path.join(folderOf(task.job_id), ref.file));
  if (!bytes || digest(bytes) !== ref.sha256) problem(404, 'reference_not_found', 'Missing reference.');
  return { bytes, type: ref.media_type };
}

export function result(lease, bytes, type) {
  transaction(() => {
    const task = ownedTask(lease, true);
    seen(task);
    if (task.result_sha && bytes && digest(bytes) === task.result_sha) return;
    if (task.expires_ms <= Date.now()) gone();
    if (!Object.hasOwn(TYPES, type)) problem(415, 'unsupported_type', 'Send a PNG, JPEG or WebP image.');
    const info = inspectImage(bytes);
    if (info?.media_type !== type) problem(400, 'invalid_output', 'Send a valid picture matching the content type.');
    checkDimensions(info);
    const frame = frameOf(task.job_id, task.frame_id);
    writeFile(outputPath(frame, TYPES[type]), bytes);
    markDone(frame, info);
    db.prepare('INSERT INTO flow_usage VALUES (?,?)').run(task.worker_id, Date.now());
    db.prepare('UPDATE flow_tasks SET result_sha=?,refs=NULL,expires_ms=NULL WHERE task_id=?').run(info.sha256, lease.id);
    advance(jobById(task.job_id));
    changes.emit(task.job_id);
  }, 'IMMEDIATE');
  maintainFlow();
}

export function failTask(lease, kind, message, retry) {
  transaction(() => {
    const task = ownedTask(lease);
    seen(task);
    release(task, kind, message, retry);
  }, 'IMMEDIATE');
  maintainFlow();
}
export function forgetWorker(id) {
  transaction(() => {
    const task = db.prepare('SELECT * FROM flow_tasks WHERE worker_id=? AND expires_ms IS NOT NULL').get(id);
    if (task) release(task, 'needs_owner', 'Helper removed.');
    db.prepare('DELETE FROM flow_workers WHERE worker_id=?').run(id);
  }, 'IMMEDIATE');
}
