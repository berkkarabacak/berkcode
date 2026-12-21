// The supervisor owns the lock across restarts. Only the child loads the driver.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

delete process.env.SUBCREW_LINK;
const data = path.resolve(process.env.SUBCREW_HELPER_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'SubcrewFlowHelper'));
const lock = path.join(data, 'helper.lock');
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
function acquire() {
  // Publish a fully written PID atomically, even when two shortcuts open together.
  const temp = lock + '.' + process.pid;
  fs.writeFileSync(temp, String(process.pid));
  try {
    try { fs.linkSync(temp, lock); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(lock));
      try { process.kill(pid, 0); return false; }
      catch (e) { if (e.code !== 'ESRCH') return false; }
      fs.unlinkSync(lock);
      fs.linkSync(temp, lock);
    }
    return true;
  } finally { fs.rmSync(temp, { force: true }); }
}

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

if (!acquire()) {
  console.log('Subcrew Flow helper is already running.');
} else {
  let stopping = false, worker;
  const keepAwake = awake();
  const stop = () => { stopping = true; worker?.send?.('stop', () => {}); };
  process.on('SIGINT', stop);
  process.on('message', message => { if (message === 'stop') stop(); });
  process.channel?.unref();
  process.on('SIGTERM', stop);
  try {
    do {
      const current = path.join(data, 'current.txt');
      const version = fs.existsSync(current) ? fs.readFileSync(current, 'utf8').trim() : null;
      if (version && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid installed version.');
      const dir = version ? path.join(data, 'app', version) : path.dirname(fileURLToPath(import.meta.url));
      worker = fork(path.join(dir, 'worker.mjs'), [], { env: { ...process.env, SUBCREW_HELPER_DIR: data } });
      const [code] = await once(worker, 'exit');
      if (code !== 75) { process.exitCode = stopping ? 0 : code ?? 1; break; }
    } while (!stopping);
  } finally {
    keepAwake?.stdin.end();
    fs.rmSync(lock, { force: true });
  }
}
