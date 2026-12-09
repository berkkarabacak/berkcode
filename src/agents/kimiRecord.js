// Reads Kimi Code CLI's own record of a session (its "wire" file), because ACP does not say why a turn ended, nor
// show the turns Kimi works on without a prompt waiting for them.
// Kimi Code CLI 2.8 answers a turn that failed, for example because the account is out of usage, as a normal end
// (stopReason "end_turn") with no message and nothing on stdout or stderr. Only its record says what happened:
//   <Kimi home>/sessions/wd_<folder>/<session id>/agents/main/wire.jsonl
// with one JSON object per line, among them
//   {"type":"turn.prompt","turnId":0,"trigger":"normal","origin":{"kind":"user"},...}
//   {"type":"context.append_loop_event","event":{"type":"content.part","turnId":"0","step":1,"part":{"type":"text","text":"..."}}}
//   {"type":"context.append_loop_event","event":{"type":"tool.call","turnId":"0","step":"1","name":"Bash","args":{...}}}
//   {"type":"turn.ended","turnId":0,"reason":"failed","error":{"code":"provider.api_error","name":"APIProviderQuotaExhaustedError",
//    "message":"You've reached your monthly usage limit for this billing cycle. ...","details":{"statusCode":429}},...}
// Kimi also starts turns by itself (a background task finished: trigger "notify"). A prompt that comes meanwhile is
// kept and answered at once, as a normal end with no word; Kimi works on it after that turn, and ACP shows nothing of
// that work (it only sends a turn's updates to the prompt that started the turn). Its record has it.
// Reading is best effort: a record that cannot be found or read is no record.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { kimiUsageLimit } from './usageLimit.js';

/** Kimi's home folder, as Kimi Code CLI chooses it: the account's own home, KIMI_CODE_HOME, or ~/.kimi-code. */
export function kimiHomeDir(home) {
  return home || process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}

const SAFE_ID = /^[\w.-]+$/;

/** The record file of session `sessionId`, or null. Kimi keeps each session in the folder of its working directory. */
export function findKimiRecord(home, sessionId) {
  if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId) || /^\.+$/.test(sessionId)) return null;
  const root = path.join(kimiHomeDir(home), 'sessions');
  let folders;
  try {
    folders = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const file = path.join(root, folder.name, sessionId, 'agents', 'main', 'wire.jsonl');
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** A turn Kimi started by itself: a "notify" trigger, or an origin other than the user (the app). */
const ownTurn = (entry) => entry.trigger === 'notify' || (entry.origin?.kind != null && entry.origin.kind !== 'user');
const mainAgent = (entry) => entry && typeof entry === 'object' && (!entry.agentId || entry.agentId === 'main');
const sameTurn = (a, b) => String(a.turnId) === String(b.turnId);
const TURN_LINE = Buffer.from('"turn.');
const WORK_LINES = [Buffer.from('"content.part"'), Buffer.from('"tool.call"')];

/**
 * Calls `each(line, start, end)` for the complete lines in `bytes` that contain one of `marks` (offsets within
 * `bytes`), without decoding the others: a long record costs little. Returns where the last complete line ends.
 */
function eachLineWith(bytes, marks, each) {
  const hits = marks.map((mark) => ({ mark, at: bytes.indexOf(mark) }));
  let start = 0;
  for (let nl = bytes.indexOf(0x0a); nl !== -1; start = nl + 1, nl = bytes.indexOf(0x0a, start)) {
    let found = false;
    for (const hit of hits) {
      if (hit.at !== -1 && hit.at < start) hit.at = bytes.indexOf(hit.mark, start);
      if (hit.at !== -1 && hit.at < nl) found = true;
    }
    if (found) each(bytes.toString('utf8', start, nl), start, nl + 1);
  }
  return start;
}

/**
 * Follows the record of one session from the first mark() on. mark() before each prompt; read() returns the turn
 * entries (turn.prompt, turn.ended) Kimi recorded since the last mark; busy() says whether Kimi is in a turn it started
 * by itself; promptTurn() finds the turn of the last prompt; turnWork() reads what Kimi did in a turn. fresh: the session
 * is new, so a record that appears only after the first prompt is all new.
 */
export function kimiRecord(home, sessionId, { fresh = false } = {}) {
  let file = null;
  // How far the record has been read (bytes, complete lines only); null: not known, so it is not read.
  let pos;
  // Where the part since the last mark() starts.
  let from = null;
  // The turn entries read so far, in order: { entry, at, end } (where their line starts and ends).
  const turns = [];
  const locate = () => {
    file ??= findKimiRecord(home, sessionId);
    return file;
  };
  const size = () => {
    try {
      return fs.statSync(file).size;
    } catch {
      return null;
    }
  };
  const bytesOf = (start, end) => {
    let fd = null;
    try {
      const buffer = Buffer.alloc(end - start);
      fd = fs.openSync(file, 'r');
      return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, start));
    } catch {
      return null;
    } finally {
      if (fd != null) fs.closeSync(fd);
    }
  };
  const scan = () => {
    if (pos == null || !locate()) return;
    const end = size();
    if (end == null || end <= pos) return;
    const bytes = bytesOf(pos, end);
    if (!bytes) return;
    const base = pos;
    pos += eachLineWith(bytes, [TURN_LINE], (line, start, stop) => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      if (mainAgent(entry) && (entry.type === 'turn.prompt' || entry.type === 'turn.ended')) turns.push({ entry, at: base + start, end: base + stop });
    });
  };
  const since = () => (from == null ? [] : turns.filter((t) => t.at >= from));

  return {
    mark() {
      if (pos === undefined) {
        // The first mark: following starts here. A new session's record is all new, also when it cannot be measured
        // now or appears only later. In a continued session, a record that cannot be found or measured now could not be
        // told apart from its history later.
        pos = (locate() ? size() : null) ?? (fresh ? 0 : null);
      }
      scan();
      from = pos;
    },
    read() {
      scan();
      return since().map((t) => t.entry);
    },
    /** The size of the record (bytes), or null: it grows while Kimi works. */
    size() {
      return locate() ? size() : null;
    },
    /** Whether Kimi is in a turn it started by itself: the last turn it began has not ended. */
    busy() {
      scan();
      let open = null;
      for (const { entry } of turns) {
        if (entry.type === 'turn.prompt') open = entry;
        else if (open && sameTurn(entry, open)) open = null;
      }
      return Boolean(open && ownTurn(open));
    },
    /**
     * The turn of the last prompt, once Kimi has started it: the first turn since the mark that Kimi did not start by
     * itself. { prompt, ended (null while it works), span } or null.
     */
    promptTurn() {
      scan();
      let found = null;
      for (const t of since()) {
        if (!found) {
          if (t.entry.type === 'turn.prompt' && !ownTurn(t.entry)) found = { prompt: t, ended: null };
        } else if (t.entry.type === 'turn.ended' && sameTurn(t.entry, found.prompt.entry)) {
          found.ended = t;
          break;
        }
      }
      return found && { prompt: found.prompt.entry, ended: found.ended?.entry ?? null, span: [found.prompt.end, found.ended?.at ?? null] };
    },
    /**
     * What Kimi did in a turn that ended (from promptTurn): its words and steps, in order, as
     * [{ text } | { tool: { name, args } }].
     */
    turnWork(turn) {
      const [start, end] = turn?.span ?? [];
      if (!turn?.ended || start == null || end == null || end <= start || !locate()) return [];
      const bytes = bytesOf(start, end);
      if (!bytes) return [];
      const work = [];
      eachLineWith(bytes, WORK_LINES, (line) => {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          return;
        }
        const event = entry?.event;
        if (!mainAgent(entry) || !event || (event.turnId != null && !sameTurn(event, turn.prompt))) return;
        if (event.type === 'content.part' && event.part?.type === 'text' && typeof event.part.text === 'string') work.push({ text: event.part.text, step: event.step });
        else if (event.type === 'tool.call') work.push({ tool: { name: String(event.name ?? 'a tool'), args: event.args ?? null }, step: event.step });
      });
      return work;
    },
  };
}

/**
 * What went wrong in the turns of a record, if anything: { usageLimit } when a turn failed because the account is out
 * of usage (a turn Kimi started by itself counts too: the account is out either way), { error } when the last turn
 * started by the app's own prompt failed for another reason, otherwise null.
 */
export function kimiTurnTrouble(records, now = Date.now()) {
  const turns = new Map();
  const failed = [];
  for (const entry of records) {
    if (!mainAgent(entry)) continue;
    const id = String(entry.turnId);
    if (entry.type === 'turn.prompt') {
      turns.set(id, { ours: !ownTurn(entry), ended: null });
    } else if (entry.type === 'turn.ended') {
      // A turn that started before the prompt was sent (its start is not in these records) is not the prompt's own.
      const turn = turns.get(id) ?? { ours: false, ended: null };
      turn.ended = entry;
      turns.set(id, turn);
      if (entry.reason === 'failed') failed.push(entry);
    }
  }
  for (const entry of failed) {
    const usageLimit = kimiUsageLimit(entry.error ?? entry, now);
    if (usageLimit) return { usageLimit };
  }
  const last = [...turns.values()].filter((turn) => turn.ours && turn.ended).at(-1)?.ended;
  if (last?.reason !== 'failed') return null;
  const error = last.error && typeof last.error === 'object' ? last.error : { message: String(last.error ?? 'the turn failed') };
  return { error: { ...error, message: String(error.message ?? error.name ?? error.code ?? 'the turn failed') } };
}
