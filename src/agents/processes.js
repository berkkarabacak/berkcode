import { spawn } from 'node:child_process';

/**
 * Ends a child process and everything it started. On Windows taskkill ends the whole tree. `group`: on Linux and
 * macOS the child was started in a process group of its own (spawn's "detached"), so the whole group ends, also the
 * commands the agent started; otherwise only the child itself.
 */
export function killTree(child, { group = false } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  } else if (group) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  } else {
    child.kill('SIGKILL');
  }
}
