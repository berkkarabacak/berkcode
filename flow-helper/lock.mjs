import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

function isNode(pid) {
  try {
    if (process.platform === 'linux') return /\/(node|nodejs)$/.test(fs.readlinkSync('/proc/' + pid + '/exe'));
    if (process.platform === 'win32') {
      return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-Process -Id ' + pid + ' -ErrorAction Stop).ProcessName'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim().toLowerCase() === 'node';
    }
    const name = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }).trim();
    return /(^|\/)node$/.test(name);
  } catch { return true; } // Leave a live process alone if we cannot inspect it.
}

export function running(text, check = isNode) {
  const pid = Number(text);
  if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false;
  try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
  return check(pid);
}

export function acquire(lock) {
  // Publish a fully written PID atomically, even when two shortcuts open together.
  const temp = lock + '.' + process.pid;
  fs.writeFileSync(temp, String(process.pid));
  try {
    try { fs.linkSync(temp, lock); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const owner = fs.readFileSync(lock, 'utf8');
      if (running(owner)) return false;
      // Serialize stale-lock removal. Otherwise two starters can both read the
      // stale PID and the second can unlink the first one's newly published PID.
      // The short-lived guard is itself recoverable after a crash.
      const guard = lock + '.reclaim';
      if (!acquire(guard)) return false;
      try {
        if (fs.readFileSync(lock, 'utf8') !== owner) return false;
        fs.unlinkSync(lock);
        fs.linkSync(temp, lock);
      } finally { fs.rmSync(guard, { force: true }); }
    }
    return true;
  } catch (err) {
    // Another starter can remove the stale lock or publish its PID first.
    if (err.code === 'ENOENT' || err.code === 'EEXIST') return false;
    throw err;
  } finally { fs.rmSync(temp, { force: true }); }
}
