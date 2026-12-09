// Reads Kimi Code CLI's own record of a session (its "wire" file), because ACP does not say why a turn ended.
// Kimi Code CLI 2.8 answers a turn that failed, for example because the account is out of usage, as a normal end
// (stopReason "end_turn") with no message and nothing on stdout or stderr. Only its record says what happened:
//   <Kimi home>/sessions/wd_<folder>/<session id>/agents/main/wire.jsonl
// with one JSON object per line, among them
//   {"type":"turn.prompt","turnId":0,"trigger":"normal","origin":{"kind":"user"},...}
//   {"type":"turn.ended","turnId":0,"reason":"failed","error":{"code":"provider.api_error","name":"APIProviderQuotaExhaustedError",
//    "message":"You've reached your monthly usage limit for this billing cycle. ...","details":{"statusCode":429}},...}
// Turns Kimi starts by itself (a background task finished: trigger "notify") are in the record too; ACP does not show them.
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

/**
 * Follows the record of one session: mark() before a prompt is sent, read() afterwards returns what Kimi recorded
 * since then (parsed lines; lines that are not JSON are skipped). fresh: the session is new, so a record that appears
 * only after the prompt is all new.
 */
export function kimiRecord(home, sessionId, { fresh = false } = {}) {
  let file = null;
  // Where the part since mark() starts; null: not known.
  let from = null;
  const size = () => {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  };
  const locate = () => {
    file ??= findKimiRecord(home, sessionId);
    return file;
  };
  return {
    mark() {
      // A new session may have no record yet: then all of it is new when it appears. In a continued session, a record
      // that cannot be found now could not be told apart from its history later.
      from = locate() ? size() : fresh ? 0 : null;
    },
    read() {
      if (from == null || !locate()) return [];
      let fd = null;
      try {
        const end = size();
        if (end <= from) return [];
        const buffer = Buffer.alloc(end - from);
        fd = fs.openSync(file, 'r');
        const got = fs.readSync(fd, buffer, 0, buffer.length, from);
        return buffer.subarray(0, got).toString('utf8').split('\n').flatMap((line) => {
          if (!line.trim()) return [];
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });
      } catch {
        return [];
      } finally {
        if (fd != null) fs.closeSync(fd);
      }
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
    if (!entry || typeof entry !== 'object' || (entry.agentId && entry.agentId !== 'main')) continue;
    const id = String(entry.turnId);
    if (entry.type === 'turn.prompt') {
      // A turn Kimi starts by itself: a "notify" trigger, or an origin other than the user (the app).
      const own = entry.trigger === 'notify' || (entry.origin?.kind != null && entry.origin.kind !== 'user');
      turns.set(id, { ours: !own, ended: null });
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
