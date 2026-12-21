import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { install, sha256 } from './update.mjs';
import { DriverError } from './errors.mjs';
import { generate, ownerPause, retrySeconds, diagnostics } from './generation.mjs';
import { skipRelease } from './recovery.mjs';

const dataDir = process.env.SUBCREW_HELPER_DIR;
const fake = process.env.SUBCREW_HELPER_FAKE === '1';
const driver = await import(fake ? './fakeDriver.mjs' : './flowDriver.mjs');
const { version } = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url)));
const logs = path.join(dataDir, 'logs');
const file = path.join(logs, 'helper.log');
fs.mkdirSync(logs, { recursive: true });
const shutdown = new AbortController();
const stop = () => {
  shutdown.abort();
  void close();
};
process.on('message', message => { if (message === 'stop') stop(); });
process.on('disconnect', stop);
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
const pause = ms => sleep(ms, null, { signal: shutdown.signal }).catch(() => {});
let secret;
function safe(text) {
  return String(text ?? '').replaceAll(secret || '\0', '[redacted]')
    .replace(/\/connect\/[^\s/?#]+|\bBearer\s+\S+|\b(?:arc_|aro_at_|aro_rt_)[\w-]+/gi, '[redacted]');
}
function log(text) {
  const line = new Date().toISOString() + ' ' + safe(text).replace(/[\r\n]/g, ' ').slice(0, 1000);
  console.log(line);
  try {
    if (fs.statSync(file, { throwIfNoEntry: false })?.size >= 1024 * 1024) fs.renameSync(file, file + '.old');
    fs.appendFileSync(file, line + '\n');
  } catch { /* A logging error must not lose a finished picture. */ }
}
const ctx = { log, dataDir };
let address, worker, chrome, page, paused;
function configure() {
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  const url = new URL(config.link);
  const match = url.pathname.match(/^(.*)\/connect\/([\w-]+)$/);
  if (!match || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw Error();
  secret = match[2];
  address = url.origin + match[1];
  worker = { worker_id: config.worker_id, name: config.name, version, provider: 'flow' };
  if (!/^[\w-]{8,64}$/.test(worker.worker_id)) throw Error();
}

function requestSignal(timeout) {
  const deadline = AbortSignal.timeout(timeout);
  return AbortSignal.any ? AbortSignal.any([shutdown.signal, deadline]) : deadline;
}

const base = '/api/v1/images/workers';
async function request(route, { json, bytes, type, binary, lease, timeout = 40000 } = {}) {
  const headers = { Authorization: 'Bearer ' + secret };
  if (lease) headers['X-Flow-Lease'] = lease;
  if (json || bytes) headers['Content-Type'] = type || 'application/json';
  const response = await fetch(address + base + route, {
    method: json || bytes ? 'POST' : 'GET', body: bytes ?? JSON.stringify(json), headers,
    redirect: 'error', signal: requestSignal(timeout),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(Error('Subcrew returned HTTP ' + response.status), { status: response.status });
  }
  return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
}

async function report(level, message, diagnose = true) {
  try {
    const d = diagnose && page ? await diagnostics(driver, page) : {};
    const screenshot = d.screenshot?.length <= 1024 * 1024 ? Buffer.from(d.screenshot).toString('base64') : undefined;
    await request('/' + worker.worker_id + '/reports', { json: {
      level, message: safe(message).slice(0, 500), url: safe(d.url).split(/[?#]/)[0].slice(0, 4096),
      text: safe([d.title, d.text].filter(Boolean).join('\n')).slice(0, 100000), screenshot_base64: screenshot,
    }, timeout: 12000 });
    return true;
  } catch { log('Could not send the diagnostic report.'); }
}

async function close() {
  page = undefined;
  await chrome?.close().catch(() => {});
}

async function work(task) {
  const dir = fs.mkdtempSync(path.join(dataDir, 'references-'));
  const route = '/tasks/' + task.task_id;
  const taskRequest = (suffix, options) => request(route + suffix, { ...options, lease: task.lease_token });
  let expires = Date.now() + task.lease_seconds * 1000;
  let lost = false, checking = false, finished = false;
  function abandon() {
    if (lost || finished) return;
    lost = true;
    log('Lease ended. Discarding this picture.');
    void close();
  }
  const beat = setInterval(async () => {
    if (lost || finished || checking) return;
    if (Date.now() >= expires) return abandon();
    checking = true;
    try {
      const reply = await taskRequest('/heartbeat', { json: {}, timeout: 10000 });
      expires = Date.now() + reply.lease_seconds * 1000;
    } catch (e) {
      if (e.status === 410) abandon();
      else log('Could not renew the lease. Retrying shortly.');
    } finally { checking = false; }
  }, 30000);
  async function deliver(action, body) {
    let delay = 1000;
    while (!lost && !shutdown.signal.aborted && Date.now() < expires) {
      try { await taskRequest(action, body); finished = true; return; }
      catch (err) {
        if (err.status === 410) return abandon();
        if (err.status < 500 && err.status !== 429) throw err;
        log('Connection lost. Retrying delivery.');
        await pause(delay);
        delay = Math.min(15000, delay * 2);
      }
    }
    abandon();
  }
  try {
    const references = [];
    for (const [i, ref] of task.references.entries()) {
      if (ref.url !== base + route + '/references/' + i) throw Error('Invalid reference address.');
      const bytes = await taskRequest('/references/' + i, { binary: true });
      if (bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256) throw Error('Reference checksum mismatch.');
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[ref.media_type];
      if (!ext) throw Error('Invalid reference type.');
      const file = path.join(dir, i + '.' + ext);
      fs.writeFileSync(file, bytes, { mode: 0o600 });
      references.push({ path: file, mediaType: ref.media_type });
    }
    if (lost || shutdown.signal.aborted) return;
    const result = await generate(driver, page, task, references, ctx);
    if (!Buffer.isBuffer(result.bytes) || !result.mediaType) throw Error('No picture returned.');
    await deliver('/result', { bytes: result.bytes, type: result.mediaType });
    if (finished) log('Picture delivered.');
  } catch (err) {
    if (err.status === 410) return abandon();
    if (lost || shutdown.signal.aborted) return;
    const kind = err instanceof DriverError && ['needs_owner','limit','refused'].includes(err.kind) ? err.kind : 'error';
    const message = safe(err.message || 'Picture generation failed.').slice(0, 500);
    if (kind === 'needs_owner') paused = ownerPause(message);
    log(message);
    await deliver('/fail', { json: { kind, message, retry_after_seconds: retrySeconds(err.retryAfterSeconds) } });
    await report('error', message);
    if (kind === 'needs_owner' && message.includes('timed out')) await close();
  } finally {
    finished = true;
    clearInterval(beat);
    fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
  }
}

async function loop() {
  let signIn = !fake && !fs.existsSync(path.join(dataDir, 'chrome-profile', 'Default'));
  if (!fake) chrome = (await import('./chrome.mjs')).chrome(ctx);
  log('Subcrew Flow helper ' + version + (fake ? ' (fake driver)' : '') + ' started.');
  let delay = 1000, previousState, failedUpdate, ready = false;
  while (!shutdown.signal.aborted) {
    try {
      // Keep polling for commands while a human decision is pending.
      let status = paused?.();
      if (!status && signIn) status = { state: 'needs_sign_in' };
      if (!status) {
        try {
          if (!page || page.isClosed?.()) {
            await close();
            page = fake ? {} : await chrome.open();
          }
          status = await driver.check(page, ctx);
        } catch (err) {
          status = { state: 'needs_owner', note: safe(err.message) };
          paused = ownerPause(status.note, 30000);
          await report('error', status.note);
          await close();
        }
      }
      const { state, note } = status;
      if (state !== previousState) {
        log(note || state.replaceAll('_', ' '));
        if (state === 'needs_owner' && page && !paused?.()) await report('info', note || 'Flow needs your attention.');
        previousState = state;
      }
      const reply = await request('/poll', { json: { ...worker, state, note: safe(note).slice(0, 500),
        wait_seconds: state === 'needs_sign_in' || fake ? 0 : 25 } });
      if (!ready) {
        ready = true;
        if (process.connected) process.send('ready', () => {});
      }
      const latest = reply.helper.latest_version;
      const blocked = await skipRelease(dataDir, latest, report);
      if (reply.task) await work(reply.task);
      if (reply.command === 'report') await report('info', 'Requested helper report.');
      if (reply.command === 'restart') return 75;
      if (!blocked && latest !== version) {
        log('Verifying an update.');
        try {
          await install(dataDir, request, latest, fake);
          return 75;
        } catch {
          if (failedUpdate !== latest) {
            failedUpdate = latest;
            const message = 'Update failed verification or installation. Keeping the current version.';
            log(message);
            await report('error', message);
          }
          await pause(60000);
          continue;
        }
      }
      if (reply.command === 'update') log(blocked ? 'Waiting for a different version.' : 'Already up to date.');
      if (state === 'needs_sign_in' && !fake) {
        try {
          await chrome.signIn();
          signIn = false;
          // Closing without signing in may lead straight back to another sign-in.
          await pause(5000);
        } catch (err) {
          const note = safe(err.message);
          signIn = true;
          paused = ownerPause(note, 30000);
          await report('error', note);
        }
      } else if (!reply.task) await pause(fake ? 200 : 1000 * Math.min(15, reply.poll_after_seconds));
      delay = 1000;
    } catch (err) {
      if (shutdown.signal.aborted) break;
      log(err.status === 401 ? 'Check the Agent link. Access was refused.' : 'Could not complete the request. Retrying shortly.');
      await pause(delay);
      delay = Math.min(delay * 2, 60000);
    }
  }
}

try {
  configure();
  // A hard shutdown may have interrupted the previous task's cleanup.
  for (const dir of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (dir.isDirectory() && /^references-[a-zA-Z0-9]{6}$/.test(dir.name)) {
      fs.rmSync(path.join(dataDir, dir.name), { recursive: true, force: true });
    }
  }
  process.exitCode = await loop() ?? 0;
} catch {
  log('Could not start. Check the installation and Agent link.');
  process.exitCode = 1;
} finally {
  await close();
  if (process.connected) process.disconnect();
}
