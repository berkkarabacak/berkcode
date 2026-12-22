import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { imageSize } from 'image-size';
import { db, now, transaction } from './db.js';
import { PICTURE_DIR, canonicalPath, isInside } from './paths.js';
import { redact } from './redact.js';
import { getSetting } from './settings.js';

export const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const MAX_REFERENCE = 10 * 1024 * 1024;
const MAX_OUTPUT = 32 * 1024 * 1024;
const DAY = 86400_000;
export const digest = data => createHash('sha256').update(data).digest('hex');
const identifier = prefix => prefix + randomUUID().replaceAll('-', '');
export const folderOf = id => path.join(PICTURE_DIR, id);
const referencePath = r => path.join(PICTURE_DIR, 'references', r.reference_id + '.' + TYPES[r.media_type]);
export const outputPath = (frame, extension = TYPES[frame.media_type]) =>
  path.join(folderOf(frame.job_id), 'out', String(frame.position).padStart(4, '0') + '.' + extension);
// Completed jobs from before indexed storage can still be downloaded or
// referenced until expiry. Both readers verify the recorded hash before use.
export function storedOutputPath(frame) {
  const indexed = outputPath(frame);
  if (fs.existsSync(indexed)) return indexed;
  return path.join(folderOf(frame.job_id), 'out', frame.frame_id + '.' + TYPES[frame.media_type]);
}
export const changes = new EventEmitter().setMaxListeners(0);

export function problem(status, error, message, details = {}) {
  throw Object.assign(new Error(message), { status, error, details });
}
export const invalid = field => problem(400, 'invalid_request', `Check ${field}.`, { field });
export function requireOn() {
  if (!getSetting('picture_jobs')) problem(503, 'picture_jobs_off', 'Picture jobs are off.');
}

export const today = () => now().slice(0, 10);
export const framesToday = () => db.prepare('SELECT frames FROM picture_usage WHERE day = ?').get(today())?.frames ?? 0;
export const subscriptionRunning = () => db.prepare("SELECT count(*) n FROM picture_frames WHERE status='running' AND route IS NOT 'openai_api'").get().n;
export function pictureStatus() {
  return {
    on: getSetting('picture_jobs'),
    queued_jobs: db.prepare("SELECT count(*) n FROM picture_jobs WHERE status='queued'").get().n,
    running_frames: db.prepare("SELECT count(*) n FROM picture_frames WHERE status='running'").get().n,
    frames_today: framesToday(),
  };
}

export function inspectImage(data) {
  try {
    // Do not feed unrelated document types (such as SVG) to the size reader.
    if (!Buffer.isBuffer(data) || data.length < 12 ||
        !(data.readUInt16BE() === 0xffd8 || data.toString('hex', 0, 8) === '89504e470d0a1a0a' ||
          (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'))) return null;
    const { type, width, height } = imageSize(data);
    const media_type = type === 'jpg' ? 'image/jpeg' : 'image/' + type;
    if (!TYPES[media_type] || !width || !height) return null;
    if (type === 'png' && (data.length < 45 ||
        data.toString('ascii', 12, 16) !== 'IHDR' || data.toString('ascii', data.length - 8, data.length - 4) !== 'IEND')) return null;
    if (type === 'jpg' && data.lastIndexOf(Buffer.from([0xff, 0xd9])) < 2) return null;
    if (type === 'webp' && data.readUInt32LE(4) + 8 > data.length) return null;
    return { media_type, width, height, bytes: data.length, sha256: digest(data) };
  } catch { return null; }
}

// Never follow a link, trust a suffix or load an unbounded file.
export function readFile(file, limit = MAX_OUTPUT, root = PICTURE_DIR) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !isInside(file, root)) return null;
    return fs.readFileSync(file);
  } catch { return null; }
}
// Compare resolved and intended directories before deleting or replacing worker files.
export function checkDirectory(dir) {
  const relative = path.relative(PICTURE_DIR, dir);
  if (!isInside(dir, PICTURE_DIR) || canonicalPath(dir) !== path.join(canonicalPath(PICTURE_DIR), relative)) {
    throw new Error('Invalid picture path.');
  }
}
export function writeFile(file, bytes) {
  checkDirectory(path.dirname(file));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
}

const expires = days => new Date(Date.now() + days * DAY).toISOString();
const missing = () => problem(404, 'reference_not_found', 'A reference could not be found.');
const inUse = id => db.prepare(`SELECT 1 FROM picture_jobs j JOIN picture_frames f USING(job_id), json_each(f.refs) r
  WHERE j.status IN ('queued','running') AND r.value=? LIMIT 1`).get(id);
export function reference(id) {
  const r = db.prepare('SELECT * FROM picture_references WHERE reference_id=?').get(id);
  if (!r || (r.expires_at <= now() && !inUse(id))) missing();
  return r;
}
export function checkDimensions({ width, height }) {
  if (width > 8192 || height > 8192 || width * height > 40_000_000) {
    problem(400, 'too_large_dimensions', 'Use at most 8192 pixels per side and 40 megapixels.');
  }
}
export function upload(data, type) {
  if (!Object.hasOwn(TYPES, type)) problem(415, 'unsupported_type', 'Send a PNG, JPEG or WebP image.');
  if (data?.length > MAX_REFERENCE) problem(413, 'too_large', 'Use an image of at most 10 MB.');
  const info = inspectImage(data);
  if (info?.media_type !== type) problem(400, 'not_an_image', 'The bytes must match the image type.');
  checkDimensions(info);
  const old = db.prepare('SELECT * FROM picture_references WHERE sha256=?').get(info.sha256);
  const r = { reference_id: old?.reference_id ?? identifier('ref_'), ...info, expires_at: expires(7) };
  writeFile(referencePath(r), data);
  db.prepare(`INSERT INTO picture_references(reference_id,sha256,media_type,width,height,bytes,expires_at)
    VALUES ($reference_id,$sha256,$media_type,$width,$height,$bytes,$expires_at)
    ON CONFLICT(sha256) DO UPDATE SET expires_at=excluded.expires_at`).run(r);
  return { status: old ? 200 : 201, body: r };
}
function removeReference(r) {
  fs.rmSync(referencePath(r), { force: true });
  db.prepare('DELETE FROM picture_references WHERE reference_id=?').run(r.reference_id);
}
export function deleteReference(id) {
  if (inUse(id)) problem(409, 'in_use', 'A queued or running job needs this reference.');
  removeReference(reference(id));
}

export function jobById(id) {
  return db.prepare('SELECT * FROM picture_jobs WHERE job_id=? AND (expires_at IS NULL OR expires_at>?)').get(id, now());
}
export function requireJob(id) {
  return jobById(id) ?? problem(404, 'job_not_found', 'No such picture job.');
}
export const byClient = client => db.prepare('SELECT * FROM picture_jobs WHERE client_job_id=?').get(client);
export const framesOf = id => db.prepare('SELECT * FROM picture_frames WHERE job_id=? ORDER BY position').all(id);
export const frameOf = (id, frame) => db.prepare('SELECT * FROM picture_frames WHERE job_id=? AND frame_id=?').get(id, frame);
const errorMessages = {
  billing_unknown: 'OpenAI may have billed this request. Check usage before manually retrying.',
  refused: 'The provider refused this picture.',
  generation_failed: 'The provider could not make this picture.',
  invalid_output: 'The provider did not return exactly one valid picture.',
  allowance_exhausted: 'The picture allowance is used up.',
  dependency_failed: 'A referenced frame failed.',
  reference_missing: 'A reference is missing.',
};
export const providerText = text => typeof text === 'string' ? redact(text).trim().slice(0, 300) : '';
export function jobView({ job_id, body_hash, queued_at, via, requested, allow_browser, ...job }) {
  const frames = framesOf(job_id).map(({ frame_id, position, prompt, refs, job_id, api_skipped, cost_estimated, ...frame }) => ({
    frame_id, index: position, ...frame, cost_estimated: Boolean(cost_estimated),
    message: frame.error ? [errorMessages[frame.error], providerText(frame.message)].filter(Boolean).join(' ') : null,
    image_url: frame.status === 'done' ? `/api/v1/images/jobs/${job_id}/frames/${frame_id}` : null,
  }));
  return { job_id, ...job, ...(via && { via }), requested_provider: requested ?? job.provider, allow_browser: Boolean(allow_browser),
    metered_usage: frames.some(f => f.cost_usd > 0), cost_usd: Number(frames.reduce((sum, f) => sum + f.cost_usd, 0).toFixed(6)), frames_total: frames.length,
    frames_done: frames.filter(f => f.status === 'done').length,
    frames_failed: frames.filter(f => f.status === 'failed').length, frames };
}
export function recentJobs() {
  return db.prepare(`SELECT j.job_id,j.status,j.provider,j.created_at,count(*) frames_total,sum(f.status='done') frames_done
    FROM picture_jobs j JOIN picture_frames f USING(job_id) WHERE j.expires_at IS NULL OR j.expires_at>?
    GROUP BY j.job_id ORDER BY j.rowid DESC LIMIT 10`).all(now()).map(j => ({ ...j,
    frames: db.prepare('SELECT frame_id,route,model,cost_usd,cost_estimated FROM picture_frames WHERE job_id=? ORDER BY position').all(j.job_id),
  }));
}

const external = /^job:(img_[A-Za-z0-9_-]+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
export function normalize(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('body');
  const { client_job_id, provider = 'auto', allow_browser = true, aspect_ratio, frames } = body;
  if (typeof client_job_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(client_job_id)) invalid('client_job_id');
  if (typeof allow_browser !== 'boolean') invalid('allow_browser');
  if (!['auto','chatgpt','google','openai_api'].includes(provider)) invalid('provider');
  if (aspect_ratio !== undefined && !['1:1','2:3','3:2','3:4','4:3','9:16','16:9'].includes(aspect_ratio)) invalid('aspect_ratio');
  if (!Array.isArray(frames) || !frames.length) invalid('frames');
  if (frames.length > 120) problem(413, 'too_many_frames', 'Send at most 120 frames.');
  const seen = new Set();
  const normalized = frames.map((frame, i) => {
    const { frame_id, prompt, references = [] } = frame ?? {};
    const field = key => invalid(`frames[${i}].${key}`);
    if (typeof frame_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(frame_id) || seen.has(frame_id)) field('frame_id');
    if (typeof prompt !== 'string' || !prompt.trim() || [...prompt].length > 4000) field('prompt');
    if (!Array.isArray(references) || references.length > 5) field('references');
    for (const ref of references) {
      if (typeof ref !== 'string' || !(external.test(ref) || /^ref_[A-Za-z0-9_-]+$/.test(ref) ||
          (ref.startsWith('frame:') && seen.has(ref.slice(6))))) field('references');
    }
    seen.add(frame_id);
    return { frame_id, prompt, references };
  });
  const request = { client_job_id, provider, aspect_ratio, frames: normalized, ...(!allow_browser && { allow_browser }) };
  return { ...request, body_hash: digest(JSON.stringify(request)) };
}
export function existing(request) {
  const old = byClient(request.client_job_id);
  if (old?.expires_at && old.expires_at <= now()) return removeJob(old.job_id);
  if (old && old.body_hash !== request.body_hash) problem(409, 'client_job_id_conflict',
    'This client job id already has a different request.', { job_id: old.job_id });
  return old;
}

const touch = id => db.prepare('UPDATE picture_references SET expires_at=? WHERE reference_id=?').run(expires(7), id);
export function createJob(request, provider, via = null) {
  const job_id = identifier('img_');
  const { client_job_id, body_hash, aspect_ratio, frames } = request;
  const created_at = now();
  transaction(() => {
    db.prepare(`INSERT INTO picture_jobs(job_id,client_job_id,body_hash,provider,via,aspect_ratio,created_at,queued_at,requested,allow_browser)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(job_id, client_job_id, body_hash, provider === 'openai_api' ? 'chatgpt' : provider, via, aspect_ratio ?? null, created_at, created_at, request.provider, Number(request.allow_browser !== false));
    const insert = db.prepare('INSERT INTO picture_frames(job_id,frame_id,position,prompt,refs) VALUES (?,?,?,?,?)');
    for (const [i, f] of frames.entries()) {
      for (const ref of f.references) {
        if (ref.startsWith('ref_')) {
          reference(ref);
          touch(ref);
        } else if (ref.startsWith('job:')) {
          const [, id, frame] = external.exec(ref);
          if (!jobById(id) || frameOf(id, frame)?.status !== 'done') missing();
        }
      }
      insert.run(job_id, f.frame_id, i, f.prompt, JSON.stringify(f.references));
    }
  });
  return { job_id, client_job_id, status: 'queued', provider: provider === 'openai_api' ? 'chatgpt' : provider, via, frames_total: frames.length, created_at, poll_after_seconds: 10 };
}

export function referencePaths(frame, copies) {
  const paths = [];
  for (const ref of JSON.parse(frame.refs)) {
    const local = ref.startsWith('frame:');
    let file, info;
    if (ref.startsWith('ref_')) {
      info = db.prepare('SELECT * FROM picture_references WHERE reference_id=?').get(ref);
      if (info) file = referencePath(info);
      touch(ref);
    } else {
      const [, id, key] = local ? [null, frame.job_id, ref.slice(6)] : external.exec(ref);
      info = jobById(id) && frameOf(id, key);
      if (local && ['queued','running'].includes(info?.status)) return { wait: true };
      if (['failed','not_run'].includes(info?.status)) return { error: 'dependency_failed' };
      if (info?.status === 'done') file = storedOutputPath(info);
    }
    if (!local && file && copies.has(info.sha256)) {
      paths.push(copies.get(info.sha256));
      continue;
    }
    const data = file && readFile(file);
    if (!data || digest(data) !== info.sha256) return { error: 'reference_missing' };
    if (!local) {
      file = path.join(folderOf(frame.job_id), 'in', info.sha256 + '.' + TYPES[info.media_type]);
      writeFile(file, data);
      copies.set(info.sha256, file);
    }
    paths.push(file);
  }
  return { paths };
}
// Only touch originals reported by picture turns. The same Codex home may
// contain images made in unrelated coding sessions. Keep failed unlinks for the sweep.
export function originalRoot(home, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  const root = path.join(home, 'generated_images');
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !isInside(file, root)) return null;
  if (canonicalPath(file) !== path.join(canonicalPath(home), 'generated_images', relative)) return null;
  return root;
}
export function trackOriginal(jobId, home, file, threadDir = false) {
  if (originalRoot(home, file)) {
    db.prepare('INSERT OR IGNORE INTO picture_originals VALUES (?,?,?,?)').run(file, home, jobId, Number(threadDir));
  }
}
// Record the fresh thread before generation. A crash may prevent item.completed
// from arriving even though Codex saved an image in its thread directory.
function threadFolder(home, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const dir = path.join(home, 'generated_images', id);
  return originalRoot(home, dir) ? dir : null;
}
export function trackPictureThread(jobId, home, id) {
  const dir = threadFolder(home, id);
  if (dir) trackOriginal(jobId, home, dir, true);
}

const imageFilename = /\.(png|jpe?g|webp)$/i;
// The thread id comes from thread.started. Never follow a saved path from a
// message or pick an image from a sibling thread, even for older event shapes.
export function readThreadImage(home, id) {
  const dir = threadFolder(home, id);
  if (!dir) return null;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return null;
    const files = fs.readdirSync(dir).filter(name => imageFilename.test(name)).map(name => path.join(dir, name))
      .filter(file => originalRoot(home, file) && fs.lstatSync(file).isFile());
    return files.length === 1 ? readFile(files[0], undefined, dir) : null;
  } catch { return null; }
}
function unlinkOriginal(home, file) {
  if (originalRoot(home, file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
}
export function cleanOriginals(jobId) {
  for (const { home, file, thread_dir } of db.prepare('SELECT * FROM picture_originals WHERE job_id=?').all(jobId)) {
    try {
      if (!thread_dir) unlinkOriginal(home, file);
      else if (originalRoot(home, file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of fs.readdirSync(file)) {
          if (imageFilename.test(name)) unlinkOriginal(home, path.join(file, name));
        }
        if (!fs.readdirSync(file).length) fs.rmdirSync(file);
      }
      db.prepare('DELETE FROM picture_originals WHERE file=?').run(file);
    } catch (error) {
      console.warn('Could not remove a generated picture.', error.code);
    }
  }
}

export function removeJob(id) {
  cleanOriginals(id);
  fs.rmSync(folderOf(id), { recursive: true, force: true });
  db.prepare('DELETE FROM picture_jobs WHERE job_id=?').run(id);
  changes.emit(id);
}
export function sweepPictures(at = now()) {
  // Also discard impossible legacy holds (including dates supplied by a model) at startup.
  const atMs = Date.parse(at);
  db.prepare('DELETE FROM flow_usage WHERE made_ms<=?').run(atMs - DAY);
  db.prepare('DELETE FROM flow_reports WHERE created_at<=?').run(new Date(atMs - 7 * DAY).toISOString());
  db.prepare('DELETE FROM picture_holds WHERE until_ms<=? OR until_ms>?').run(atMs, atMs + DAY);
  for (const { job_id } of db.prepare(`SELECT DISTINCT job_id FROM picture_originals
    WHERE job_id NOT IN (SELECT job_id FROM picture_jobs WHERE status='running')`).all()) cleanOriginals(job_id);
  for (const { job_id } of db.prepare('SELECT job_id FROM picture_jobs WHERE expires_at<=?').all(at)) removeJob(job_id);
  for (const r of db.prepare('SELECT * FROM picture_references WHERE expires_at<=?').all(at)) {
    if (!inUse(r.reference_id)) removeReference(r);
  }
}
