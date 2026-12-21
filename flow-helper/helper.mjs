// The supervisor owns the lock across restarts. Only the child loads the driver.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquire } from './lock.mjs';
import { configure } from './connection.mjs';
import { currentVersion, recordExit, restartDelay, sendPending } from './recovery.mjs';
import { fileURLToPath } from 'node:url';

delete process.env.SUBCREW_LINK;
const data = path.resolve(process.env.SUBCREW_HELPER_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'SubcrewFlowHelper'));
const lock = path.join(data, 'helper.lock');
fs.mkdirSync(data, { recursive: true, mode: 0o700 });

function awake() {
  if (process.platform !== 'win32' || process.env.SUBCREW_HELPER_FAKE === '1') return;
  const command = `Add-Type -Namespace Subcrew -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
    [void][Subcrew.Power]::SetThreadExecutionState(2147483649)
    [void][Console]::ReadLine()`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  child.on('error', () => console.log('Could not prevent sleep.'));
  return child;
}

// A broken first installation may never reach the worker's first poll.
async function reportCrash(version, shutdown) {
  await sendPending(data, async (level, message) => {
    console.log(message);
    try {
      const { worker, request } = configure(data, version, shutdown);
      const send = () => request('/' + worker.worker_id + '/reports', { json: { level, message }, timeout: 5000 });
      try { await send(); }
      catch (err) {
        if (err.status !== 404) throw err;
        await request('/poll', { json: { ...worker, state: 'needs_owner', note: message }, timeout: 5000 });
        await send();
      }
      return true;
    } catch { return false; }
  });
}

if (!acquire(lock)) {
  console.log('Subcrew Flow helper is already running.');
} else {
  const stopSignal = new AbortController();
  let worker, delay = 0;
  const keepAwake = awake();
  const stop = () => {
    stopSignal.abort();
    if (worker?.connected) worker.send('stop', () => {});
  };
  process.on('SIGINT', stop);
  process.on('message', message => { if (message === 'stop') stop(); });
  process.channel?.unref();
  process.on('SIGTERM', stop);
  try {
    while (!stopSignal.signal.aborted) {
      const version = currentVersion(data);
      const started = performance.now();
      const dir = version ? path.join(data, 'app', version) : path.dirname(fileURLToPath(import.meta.url));
      let code, readyAt;
      try {
        worker = fork(path.join(dir, 'worker.mjs'), [], { env: { ...process.env, SUBCREW_HELPER_DIR: data } });
        worker.on('message', message => {
          if (message === 'ready') readyAt ??= performance.now();
        });
        [code] = await once(worker, 'exit');
      } catch {
        console.log('The helper worker could not start.');
      }
      const ready = readyAt !== undefined;
      const planned = stopSignal.signal.aborted || (code === 75 && ready);
      const rollback = recordExit(data, version, performance.now() - started, planned, ready);
      if (rollback) console.log(rollback);
      if (stopSignal.signal.aborted) break;
      if (rollback) {
        delay = 0;
        continue;
      }
      if (!planned) await reportCrash(version, stopSignal);
      // Requested restarts also back off, even after a successful poll.
      const healthy = ready ? performance.now() - readyAt : 0;
      delay = restartDelay(delay, healthy, planned);
      console.log((planned ? 'Restart requested. ' : 'Worker exited unexpectedly. ') + 'Restarting in ' + delay / 1000 + (delay === 1000 ? ' second.' : ' seconds.'));
      await sleep(delay, null, { signal: stopSignal.signal }).catch(() => {});
    }
  } finally {
    keepAwake?.stdin.end();
    fs.rmSync(lock, { force: true });
  }
}
