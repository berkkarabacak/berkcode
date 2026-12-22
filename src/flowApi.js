import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { db, now } from './db.js';
import { DEFAULTS, getSetting } from './settings.js';
import { APP_ROOT } from './paths.js';
import { redact } from './redact.js';
import { checkDimensions, digest, inspectImage, invalid, problem } from './pictureStore.js';
import { wakePictures } from './pictureQueue.js';
import { flowWindow } from './pictureProviders.js';
import { failTask, forgetWorker, heartbeat, leaseSeconds, maintainFlow, pollFlow, result, taskReference } from './flowQueue.js';

const flowKeys = Object.keys(DEFAULTS).filter(key => key === 'picture_flow' || key.startsWith('picture_flow_'));
const settingsVersion = () => digest(JSON.stringify(flowKeys.map(key => getSetting(key)))).slice(0, 12);
const root = path.join(APP_ROOT, 'flow-helper');
const metadata = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const missing = () => problem(404, 'not_found', 'No such helper, file or report.');
function files(dir = root) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) return [];
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(file);
    return entry.isFile() ? [path.relative(root, file).split(path.sep).join('/')] : [];
  });
}
function clean(value, field, max, optional = false) {
  if (optional && value == null) return null;
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) invalid(field);
  return redact(value).replace(/\bBearer\s+\S+|\b(?:arc_|aro_at_|aro_rt_)[\w-]+/gi, '[redacted]').slice(0, max);
}
const isWorker = id => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id);
function register(body) {
  const { worker_id, state, provider, name, version, note, wait_seconds = 0 } = body ?? {};
  if (!isWorker(worker_id)) invalid('worker_id');
  if (provider !== 'flow') invalid('provider');
  if (!['ready','needs_sign_in','needs_owner','busy'].includes(state)) invalid('state');
  if (!Number.isInteger(wait_seconds) || wait_seconds < 0 || wait_seconds > 25) invalid('wait_seconds');
  db.prepare(`INSERT INTO flow_workers(worker_id,name,version,state,note,last_seen) VALUES(?,?,?,?,?,?)
    ON CONFLICT(worker_id) DO UPDATE SET name=excluded.name,version=excluded.version,
    state=excluded.state,note=excluded.note,last_seen=excluded.last_seen`)
    .run(worker_id, clean(name,'name',100), clean(version,'version',64), state, clean(note,'note',500,true), now());
  return Date.now() + wait_seconds * 1000;
}
const cutoff = () => new Date(Date.now() - 7 * 86400_000).toISOString();
function workers(summary) {
  const reports = db.prepare(`SELECT id,level,message,url,${summary ? 'NULL AS text' : 'text'},created_at,screenshot IS NOT NULL AS has_screenshot
    FROM flow_reports WHERE worker_id=? AND created_at>? ORDER BY id DESC LIMIT 20`);
  return db.prepare(`SELECT worker_id,name,version,state,note,last_seen,
    (SELECT count(*) FROM flow_usage u WHERE u.worker_id=w.worker_id AND made_ms>?) AS frames_last_24h,
    EXISTS(SELECT 1 FROM flow_tasks t WHERE t.worker_id=w.worker_id AND expires_ms>?) AS busy
    FROM flow_workers w ORDER BY last_seen DESC`).all(flowWindow(), Date.now()).map(({ busy, ...worker }) => ({
    ...worker, state: busy ? 'busy' : Date.parse(worker.last_seen) <= Date.now() - 90_000 ? 'offline' : worker.state,
    reports: reports.all(worker.worker_id, cutoff()),
  }));
}
function report(id, body) {
  const { level, message, url, text, screenshot_base64: encoded } = body ?? {};
  if (!['info','error'].includes(level)) invalid('level');
  let screenshot = null;
  if (encoded != null) {
    if (typeof encoded !== 'string' || encoded.length > Math.ceil(1024 * 1024 / 3) * 4) invalid('screenshot_base64');
    screenshot = Buffer.from(encoded, 'base64');
    const info = inspectImage(screenshot);
    if (screenshot.length > 1024 * 1024 || screenshot.toString('base64') !== encoded || info?.media_type !== 'image/png') invalid('screenshot_base64');
    checkDimensions(info);
  }
  const row = db.prepare('INSERT INTO flow_reports(worker_id,created_at,level,message,url,text,screenshot) VALUES(?,?,?,?,?,?,?)')
    .run(id, now(), level, clean(message,'message',500), clean(url,'url',4096,true)?.split(/[?#]/)[0] ?? null,
      clean(text,'text',100000,true), screenshot);
  db.prepare(`DELETE FROM flow_reports WHERE worker_id=? AND (created_at<=? OR id NOT IN
    (SELECT id FROM flow_reports WHERE worker_id=? ORDER BY id DESC LIMIT 20))`).run(id, cutoff(), id);
  return row.lastInsertRowid;
}

export function mountWorkers(app, base, send) {
  const api = express.Router();
  const polls = new Map();
  app.use(base, api);
  api.get('/helper/manifest', (req, res) => {
    const { name, version } = metadata();
    send(res, { name, version, files: files().map(file => {
      const data = fs.readFileSync(path.join(root, file));
      return { path: file, bytes: data.length, sha256: digest(data) };
    }) });
  });
  api.get('/helper/files/*file', (req, res) => {
    const name = req.params.file.join('/');
    if (!files().includes(name)) missing();
    res.type('application/octet-stream').send(fs.readFileSync(path.join(root, name)));
  });
  api.use('/tasks/:id', (req, res, next) => {
    maintainFlow();
    req.lease = { id: req.params.id, hash: digest(req.get('X-Flow-Lease') ?? '') };
    next();
  });
  api.get('/tasks/:id/references/:index', (req, res) => {
    const ref = taskReference(req.lease, req.params.index);
    res.type(ref.type).send(ref.bytes);
  });
  api.post('/tasks/:id/heartbeat', (req, res) => {
    heartbeat(req.lease);
    send(res, { lease_seconds: leaseSeconds });
  });
  api.post('/tasks/:id/result', express.raw({ type: () => true, inflate: false, limit: '32mb' }), (req, res) => {
    result(req.lease, req.body, req.get('content-type')?.split(';')[0].trim().toLowerCase());
    send(res, { ok: true });
  });
  api.use(express.json({ limit: '5mb' }));
  api.post('/tasks/:id/fail', (req, res) => {
    const { kind, message, retry_after_seconds: retry } = req.body ?? {};
    if (!['error','limit','refused','needs_owner'].includes(kind)) invalid('kind');
    if (retry != null && (!Number.isInteger(retry) || retry < 1)) invalid('retry_after_seconds');
    failTask(req.lease, kind, clean(message,'message',500), retry);
    send(res, { ok: true });
  });
  api.post('/poll', async (req, res) => {
    const end = register(req.body);
    const initialVersion = req.body.settings_version ?? settingsVersion();
    const id = req.body.worker_id;
    const controller = new AbortController();
    const { signal } = controller;
    const connected = () => !signal.aborted && !res.destroyed && !res.writableEnded && !res.socket?.destroyed;
    const close = () => controller.abort();
    // Supersede an earlier poll from the same laptop, including after a restart.
    polls.get(id)?.abort();
    polls.set(id, controller);
    res.once('close', close);
    try {
      while (connected()) {
        // A previous lease can leave the next automatic frame awaiting
        // routing. Give the API and Codex first choice before handing it out.
        if (db.prepare("SELECT 1 FROM picture_jobs WHERE status='queued' AND requested='auto' AND via IS NULL AND provider='google' LIMIT 1").get())
          await wakePictures();
        if (!connected()) break;
        const answer = pollFlow(id, connected);
        if (!answer) break;
        const settings_version = settingsVersion();
        if (answer.task || answer.command || settings_version !== initialVersion || Date.now() >= end) {
          const helper = { latest_version: metadata().version };
          const idle = answer.task ? {} : { task: null, poll_after_seconds: 2 };
          return send(res, { ...idle, ...answer, helper, settings_version });
        }
        await sleep(Math.min(1000, end - Date.now()), null, { signal }).catch(err => {
          if (!signal.aborted) throw err;
        });
      }
      if (!res.destroyed && !res.writableEnded) problem(410, 'poll_ended', 'This poll has ended.');
    } finally {
      res.off('close', close);
      if (polls.get(id) === controller) polls.delete(id);
    }
  });
  api.get('/', (req, res) => send(res, { workers: workers(req.query.summary === '1') }));
  api.param('worker', (req, res, next, id) => {
    if (!isWorker(id) || !db.prepare('SELECT 1 FROM flow_workers WHERE worker_id=?').get(id)) missing();
    next();
  });
  api.post('/:worker/reports', (req, res) => send(res, { id: report(req.params.worker, req.body) }));
  api.get('/:worker/reports/:id/screenshot', (req, res) => {
    const row = db.prepare('SELECT screenshot FROM flow_reports WHERE worker_id=? AND id=? AND created_at>?')
      .get(req.params.worker, req.params.id, cutoff());
    if (!row?.screenshot) missing();
    res.type('image/png').send(Buffer.from(row.screenshot));
  });
  api.post('/:worker/command', (req, res) => {
    const command = req.body?.command;
    if (!['report','restart','update'].includes(command)) invalid('command');
    db.prepare('UPDATE flow_workers SET command=? WHERE worker_id=?').run(command, req.params.worker);
    send(res, { ok: true });
  });
  api.delete('/:worker', (req, res) => {
    forgetWorker(req.params.worker);
    polls.get(req.params.worker)?.abort();
    send(res, { ok: true });
  });
}
