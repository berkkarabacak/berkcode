// The fake agents' state files. Two fakes can run at the same time (send_to_projects starts several sessions), so a
// write puts a whole new file in place (write a temporary file, then move it): a reader never sees a half-written one.
// Moving onto a file another process has open can fail for a moment on Windows, and so can reading it: both retry.
import fs from 'node:fs';

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function retry(action) {
  for (let attempt = 0; ; attempt++) {
    try {
      return action();
    } catch (err) {
      if (attempt >= 50) throw err;
      pause(10);
    }
  }
}

/** The file's JSON, or empty() when there is no file yet. */
export const readJson = (file, empty) => retry(() => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : empty()));

/** Replaces the file with `value` as a whole. */
export function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  retry(() => fs.renameSync(temp, file));
}

/**
 * Reads, changes and writes the file as one step: no other fake comes between (two fakes that read at the same moment
 * would each write over the other's change, as two Kimi sessions started together got one id). change(value) changes
 * the file's JSON (or empty()) in place; its answer is returned. A change that throws writes nothing.
 * The lock is a file that only one process can create (O_EXCL), on Windows as on Linux.
 */
export function changeJson(file, empty, change) {
  const lock = `${file}.lock`;
  for (const end = Date.now() + 10_000; ;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if (Date.now() > end) throw err;
      if (err.code === 'EEXIST' && !lockHeld(lock)) retry(() => fs.rmSync(lock, { force: true }));
      else pause(5);
    }
  }
  try {
    const value = readJson(file, empty);
    const answer = change(value);
    writeJson(file, value);
    return answer;
  } finally {
    retry(() => fs.rmSync(lock, { force: true }));
  }
}

/** False only when the fake that made the lock no longer runs (it was killed while it held the lock). */
function lockHeld(lock) {
  let pid;
  try {
    pid = Number(fs.readFileSync(lock, 'utf8'));
  } catch {
    return true;
  }
  try {
    if (pid) process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}
