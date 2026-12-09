// A test deletes its own folders at its end. On Windows a process that has only just ended (the app, a fake agent) or
// a virus scan can still hold a file there for a moment, and there fs.rmSync does not wait between its own retries
// (Node 24: with maxRetries and retryDelay it still fails after 0 ms). So this waits between tries itself.
import fs from 'node:fs';

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Errors that pass once the file is let go.
const PASSING = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

/**
 * Deletes the folder and everything in it, trying again for about 4.5 seconds (`tries` times in all). A folder still
 * held after that is left behind with a warning: cleaning up never fails a test that passed. True when it is gone.
 */
export function removeFolder(folder, { tries = 10 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
      return true;
    } catch (err) {
      if (attempt >= tries || !PASSING.has(err.code)) {
        console.warn(`The test folder ${folder} could not be deleted and is left behind: ${err.message}`);
        return false;
      }
      pause(100 * attempt);
    }
  }
}
