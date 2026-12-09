// The fake agents' state files. Two fakes can run at the same time (send_to_projects starts several sessions), so a
// write puts a whole new file in place (write a temporary file, then move it): a reader never sees a half-written one.
// Moving onto a file another process has open can fail for a moment on Windows, and so can reading it: both retry.
import { randomUUID } from 'node:crypto';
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

// A locked step takes milliseconds, so a lock this old was left behind: its fake was killed (maybe before it wrote its
// id), or the process id in it now belongs to another program (Windows reuses them).
const LEFT_BEHIND_MS = 5_000;

/**
 * Reads, changes and writes the file as one step: no other fake comes between (two fakes that read at the same moment
 * would each write over the other's change, as two Kimi sessions started together got one id). change(value) changes
 * the file's JSON (or empty()) in place; its answer is returned. A change that throws writes nothing.
 * The lock is a file that only one process can create (O_EXCL), on Windows as on Linux. It holds the fake's process id
 * and a random part, so that a fake only ever removes its own lock.
 */
export function changeJson(file, empty, change) {
  const lock = `${file}.lock`;
  const id = `${process.pid}-${randomUUID()}`;
  for (const end = Date.now() + 10_000; ;) {
    try {
      fs.writeFileSync(lock, id, { flag: 'wx' });
      break;
    } catch (err) {
      if (Date.now() > end) throw err;
      if (err.code !== 'EEXIST' || !takeOver(lock)) pause(5);
    }
  }
  try {
    const value = readJson(file, empty);
    const answer = change(value);
    writeJson(file, value);
    return answer;
  } finally {
    // Only its own: had this step taken seconds, its lock was taken over, and the one there now is another fake's.
    if (readLock(lock)?.id === id) retry(() => fs.rmSync(lock, { force: true }));
  }
}

/** The lock's id and time, read through one handle (so both are of the same lock), or null when there is none. */
function readLock(lock) {
  let fd;
  try {
    fd = fs.openSync(lock, 'r');
    return { id: fs.readFileSync(fd, 'utf8'), mtimeMs: fs.fstatSync(fd).mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Left behind: older than any locked step, or made by a fake that no longer runs. */
function leftBehind({ id, mtimeMs }) {
  if (Date.now() - mtimeMs > LEFT_BEHIND_MS) return true;
  const pid = Number.parseInt(id, 10);
  if (!pid) return false; // empty: its fake is writing its id at this moment
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

/**
 * Removes a lock that was left behind; true when it did. Of the fakes waiting for it, only one takes it over: the one
 * that makes the marker file named after this lock (only one can make it). Two that each removed "the old lock" could
 * otherwise remove the new one the other had just made, and both would write.
 */
function takeOver(lock) {
  const seen = readLock(lock);
  if (!seen || !leftBehind(seen)) return false;
  const marker = `${lock}.${seen.id.replace(/[^\w-]/g, '') || 'empty'}-${seen.mtimeMs}`;
  try {
    fs.writeFileSync(marker, '', { flag: 'wx' });
  } catch {
    return false; // another fake takes it over
  }
  try {
    // Still that lock, and not a new one made since by a fake that took it over before?
    const now = readLock(lock);
    if (now?.id !== seen.id || now.mtimeMs !== seen.mtimeMs) return false;
    fs.rmSync(lock, { force: true });
    return true;
  } catch {
    return false; // still held for a moment: the next try
  } finally {
    retry(() => fs.rmSync(marker, { force: true }));
  }
}
