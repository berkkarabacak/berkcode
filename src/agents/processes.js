import { spawn } from 'node:child_process';

/**
 * Ends a child process and everything it started. On Windows taskkill ends the whole tree. `group`: on Linux and
 * macOS the child was started in a process group of its own (spawn's "detached"), so the whole group ends, also the
 * commands the agent started; otherwise only the child itself.
 */
export function killTree(child, { group = false } = {}) {
  if (!child?.pid) return;
  if (group && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch { /* The process group may have already ended. */ }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  } else {
    child.kill('SIGKILL');
  }
}
