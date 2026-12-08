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
