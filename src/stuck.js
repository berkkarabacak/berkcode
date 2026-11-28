// Stops a stuck agent by itself, also when a session has no step or time limit: an agent that shows no sign of work
// for a long time (a command, a server or the model hanging), or one that keeps doing the same thing with the same
// result (a loop). Both checks are in Settings; 0 turns one off.
import { getSetting } from './settings.js';

/** How long a session may go without any sign of work, in milliseconds (0: no check). RUNNER_STUCK_MS is for tests. */
export function quietLimitMs() {
  const forTests = Number(process.env.RUNNER_STUCK_MS);
  if (forTests > 0) return forTests;
  return getSetting('stuck_minutes') * 60_000;
}

/** How many times in a row the same step may come back with the same result (0: no check); never fewer than 3. */
export function repeatLimit() {
  const n = getSetting('loop_repeats');
  return n > 0 ? Math.max(3, Math.round(n)) : 0;
}

export const durationText = (ms) => {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  const minutes = Math.round(ms / 60_000);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
};

// The log entries that make up the agent's steps: a tool call (or a use of its memory) and the result.
const STEP_TYPES = new Set(['tool', 'memory', 'tool_result', 'tool_error']);
const CALL_TYPES = new Set(['tool', 'memory']);
/** The longest pattern looked for, in log entries: four steps with their results. */
const MAX_PERIOD = 8;

/**
 * Watches the log of one session for a loop: the same few entries (the same steps with the same results) over and
 * over. see() returns null, or { steps, last } once a pattern has come `repeats` times in a row: `steps` is how many
 * steps the pattern has, `last` its last step as the log shows it.
 */
export function loopWatcher(repeats) {
  const recent = [];
  return {
    see(type, content) {
      if (!repeats || !STEP_TYPES.has(type)) return null;
      recent.push({ type, text: `${type}\n${content}`, content: String(content ?? '') });
      if (recent.length > MAX_PERIOD * repeats) recent.shift();
      const n = recent.length;
      for (let p = 1; p <= MAX_PERIOD && p * repeats <= n; p++) {
        let same = true;
        for (let i = n - p * repeats; i < n - p && same; i++) same = recent[i].text === recent[i + p].text;
        if (!same) continue;
        const calls = recent.slice(n - p).filter((e) => CALL_TYPES.has(e.type));
        if (!calls.length) continue; // only results: not steps of the agent
        return { steps: calls.length, last: calls.at(-1).content };
      }
      return null;
    },
  };
}

/** A log entry clipped to its first line, for a message. */
const firstLine = (text) => {
  const line = String(text ?? '').split('\n')[0].trim();
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
};

/** What the agent did, after a loop (`found` from loopWatcher). */
function loopReason(found, repeats) {
  return found.steps === 1
    ? `The agent did the same step ${repeats} times in a row with the same result ("${firstLine(found.last)}")`
    : `The agent repeated the same ${found.steps} steps ${repeats} times in a row with the same results (the last one: "${firstLine(found.last)}")`;
}

/** The warning in the log when the loop is found, and the session's error once it has stopped. */
export const loopWarning = (found, repeats) => `${loopReason(found, repeats)}. It seems stuck in a loop, so the session is being stopped.`;
export const loopError = (found, repeats) => `${loopReason(found, repeats)}, so it seemed stuck in a loop and the session was stopped.`;

/** The same two for an agent that shows no sign of work. */
export const quietWarning = (ms) => `No sign of work from the agent for ${durationText(ms)}. It seems stuck, so the session is being stopped.`;
export const quietError = (ms) => `The agent showed no sign of work for ${durationText(ms)}, so it seemed stuck and the session was stopped.`;

/**
 * The agent's result, or null once ctx.abandon() is called: the app lets go of a session that has not ended even a
 * while after its agent was killed, so that one session can never keep its project blocked.
 */
export function unlessAbandoned(work, ctx) {
  return new Promise((resolve, reject) => {
    work.then(resolve, reject);
    ctx.abandon = () => resolve(null);
  });
}
