import fs from 'node:fs';
import path from 'node:path';
import { db, now } from './db.js';
import { getSetting } from './settings.js';
import { redact } from './redact.js';
import { checkDirectory, folderOf, framesOf, outputPath, providerText, referencePaths, today, TYPES } from './pictureStore.js';

export function cleanup(job) {
  try {
    checkDirectory(folderOf(job.job_id));
    fs.rmSync(path.join(folderOf(job.job_id), 'in'), { force: true, recursive: true });
  } catch (err) {
    console.error('Picture reference cleanup:', redact(err.message));
  }
}

export function finish(job, status, reason = null, again = null) {
  if (job.via === 'flow_helper') {
    db.prepare('DELETE FROM flow_tasks WHERE job_id=? AND expires_ms IS NOT NULL').run(job.job_id);
    db.prepare("UPDATE picture_frames SET attempts=max(0,attempts-1) WHERE job_id=? AND status='running'").run(job.job_id);
    cleanup(job);
  }
  const end = now();
  const expires = new Date(Date.parse(end) + getSetting('picture_days') * 86400_000).toISOString();
  db.prepare(`UPDATE picture_frames SET status='not_run' WHERE job_id=? AND status IN ('queued','running')`).run(job.job_id);
  db.prepare(`UPDATE picture_jobs SET status=?,stop_reason=?,available_again_at=?,finished_at=?,expires_at=? WHERE job_id=?`)
    .run(status, reason, again, end, expires, job.job_id);
}
export function settle(job) {
  const frames = framesOf(job.job_id);
  if (frames.some(f => f.status === 'queued' || f.status === 'running')) return;
  const done = frames.filter(f => f.status === 'done').length;
  finish(job, done === frames.length ? 'done' : done ? 'partial' : 'failed');
}
export function fail(f, error, message) {
  db.prepare("UPDATE picture_frames SET status='failed',error=?,message=?,finished_at=? WHERE job_id=? AND frame_id=?")
    .run(error, providerText(message) || null, now(), f.job_id, f.frame_id);
}
export function markDone(f, info, metered = false) {
  db.prepare(`UPDATE picture_frames SET status='done',media_type=?,bytes=?,width=?,height=?,sha256=?,finished_at=?
    WHERE job_id=? AND frame_id=?`).run(info.media_type, info.bytes, info.width, info.height, info.sha256, now(), f.job_id, f.frame_id);
  if (!metered) db.prepare('INSERT INTO picture_usage VALUES (?,1) ON CONFLICT(day) DO UPDATE SET frames=frames+1').run(today());
}
const suffixes = [...Object.values(TYPES), 'refused.txt', 'limit.txt', 'error.txt'];
function clearOutput(f) {
  for (const suffix of suffixes) fs.rmSync(outputPath(f, suffix), { force: true });
}

export function prepare(job, count, api = false) {
  checkDirectory(path.join(folderOf(job.job_id), 'out'));
  const copies = new Map();
  const batch = [];
  for (const f of framesOf(job.job_id)) {
    if (f.status !== 'queued') continue;
    const { paths, error, wait } = referencePaths(f, copies);
    // Allow a dependency to finish, including its second attempt, before starting its consumer.
    if (wait && api) continue;
    if (wait || (api && f.api_skipped)) break;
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
