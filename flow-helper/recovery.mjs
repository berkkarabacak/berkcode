import fs from 'node:fs';
import path from 'node:path';

const valid = version => typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version);
const pointer = data => path.join(data, 'current.txt');
const record = data => path.join(data, 'app', 'recovery.json');

function replace(data, target, text) {
  const temp = path.join(data, 'app', '.switch');
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, target);
}
function save(data, state) {
  replace(data, record(data), JSON.stringify(state));
}
export function recovery(data) {
  try {
    const state = JSON.parse(fs.readFileSync(record(data), 'utf8'));
    if (state && typeof state === 'object' && !Array.isArray(state)) {
      if (!Object.keys(state).length) return {};
      const { trial, previous, blocked, crashes, message } = state;
      const testing = valid(trial) && !blocked && (previous === null || valid(previous)) &&
        Number.isSafeInteger(crashes) && crashes >= 0;
      const rolledBack = valid(blocked) && !trial && valid(previous);
      if ((testing || rolledBack) && previous !== (trial || blocked) &&
          (message === undefined || typeof message === 'string')) return state;
    }
  } catch (err) {
    if (err.code === 'ENOENT') return {};
  }
  // Bad bookkeeping must never prevent launching the installed version.
  try { save(data, {}); } catch { /* Retry repair on the next read. */ }
  return {};
}

export function currentVersion(data) {
  if (!fs.existsSync(pointer(data))) return null;
  const version = fs.readFileSync(pointer(data), 'utf8').trim();
  if (!valid(version)) throw Error('Invalid installed version.');
  // Finish an interrupted rollback before launching another worker.
  const { blocked, previous } = recovery(data);
  if (version === blocked && valid(previous)) {
    replace(data, pointer(data), previous);
    return previous;
  }
  return version;
}

export function activate(data, version) {
  if (!valid(version)) throw Error('Invalid update version.');
  const current = currentVersion(data);
  if (version === current) return;
  const state = recovery(data);
  if (version === state.blocked) throw Error('This release was rolled back.');
  const previous = state.trial === current ? state.previous : current;
  if (version === previous) {
    replace(data, pointer(data), version);
    save(data, {});
    return;
  }
  save(data, { previous, trial: version, crashes: 0 });
  replace(data, pointer(data), version);
}

// A healthy worker can install another update before its supervisor sees an exit.
export function markHealthy(data, version) {
  const state = recovery(data);
  if (state.trial === version && !state.message) save(data, {});
}

// The supervisor calls this after a worker exits. Planned restarts never count
// as failures. A full minute and a successful poll are both needed to end the trial.
export function recordExit(data, version, elapsed, planned, ready) {
  const state = recovery(data);
  if (!version || state.trial !== version) return;
  if (ready && elapsed >= 60_000) {
    markHealthy(data, version);
    return;
  }
  state.crashes = planned ? 0 : state.crashes + 1;
  const previous = state.previous;
  if (state.crashes >= 3 && valid(previous) &&
      fs.existsSync(path.join(data, 'app', previous, 'worker.mjs'))) {
    const message = 'Rolled back Flow helper ' + version + ' to ' + previous + ' after three early crashes.';
    save(data, { blocked: version, previous, message });
    replace(data, pointer(data), previous);
    return message;
  }
  if (state.crashes === 3) {
    state.message = 'Flow helper ' + version + ' crashed three times. No healthy version is available. Retrying with backoff.';
  }
  save(data, state);
}

// Keep the report until the server acknowledges it, even across a reboot.
export async function sendPending(data, report) {
  const state = recovery(data);
  if (!state.message) return true;
  if (!await report('error', state.message, false)) return false;
  delete state.message;
  save(data, state);
  return true;
}

export async function skipRelease(data, offered, report) {
  if (!await sendPending(data, report)) return true;
  const state = recovery(data);
  if (!state.blocked) return false;
  if (state.blocked === offered) return true;
  save(data, {});
  return false;
}

export function restartDelay(lastDelay, elapsed, planned = false) {
  const minimum = planned ? 1000 : 5000;
  if (elapsed >= 600_000 || !lastDelay) return minimum;
  return Math.min(Math.max(minimum, lastDelay * 2), 300_000);
}
