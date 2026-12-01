// Conversations as the owner sees them in the chat: the runs of one agent session, scheduled ones and chat
// messages alike (see runs.conversation_id).
import { db, now, transaction } from './db.js';

export const MAX_CONVERSATION_TITLE = 80;

export class ConversationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** A name chosen by the owner: one line, trimmed, and never cut in the middle of a surrogate pair. */
export function cleanConversationTitle(title) {
  let clean = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_CONVERSATION_TITLE);
  if (/[\uD800-\uDBFF]$/.test(clean)) clean = clean.slice(0, -1);
  return clean.trim();
}

const plain = (s) => String(s ?? '').replace(/[#*_`>[\]]/g, '').replace(/\s+/g, ' ').trim();
const shorten = (s, max = 56) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** A short title from a summary: its first sentence, without filler such as "This session". */
function titleFromSummary(summary) {
  const line = plain(summary.split('\n').find((l) => plain(l)) ?? '');
  let title = line.split(/(?<=[.!?])\s/)[0].replace(/[.!?:;,]+$/, '').replace(/,\s*(including|with|and)$/i, '');
  title = title.replace(/^(in )?this session,?\s+/i, '').replace(/^i\s+/i, '');
  return title ? title[0].toUpperCase() + title.slice(1) : '';
}

/** The owner's title, or else the first message or the first line of the agent's first summary. */
export function conversationTitle(conversationId) {
  const named = db.prepare('SELECT title FROM conversation_meta WHERE conversation_id = ?').get(conversationId);
  if (named?.title) return named.title;
  const asked = db
    .prepare('SELECT user_message FROM runs WHERE conversation_id = ? AND user_message IS NOT NULL ORDER BY id LIMIT 1')
    .get(conversationId);
  if (asked) return shorten(plain(asked.user_message.split('\n').find((l) => l.trim()) ?? '') || 'Chat');
  const summed = db
    .prepare("SELECT summary FROM runs WHERE conversation_id = ? AND summary IS NOT NULL AND TRIM(summary) != '' ORDER BY id LIMIT 1")
    .get(conversationId);
  if (summed) {
    const title = titleFromSummary(summed.summary);
    if (title) return shorten(title);
  }
  return 'Scheduled session';
}

/**
 * All conversations of a project that are not deleted: pinned ones first. Within each group the owner's dragged order
 * applies; the ones never placed come first, newest first, so a new chat does too.
 */
export function listConversations(projectId, activeConversationId = null) {
  const rows = db
    .prepare(
      `SELECT r.conversation_id AS id, COUNT(*) AS runs, MIN(r.started_at) AS started_at,
              MAX(COALESCE(r.ended_at, r.started_at)) AS last_active, MAX(r.id) AS last_run,
              SUM(CASE WHEN r.user_message IS NOT NULL THEN 1 ELSE 0 END) AS messages, m.position AS position,
              m.pinned_at AS pinned_at
       FROM runs r LEFT JOIN conversation_meta m ON m.conversation_id = r.conversation_id AND m.project_id = r.project_id
       WHERE r.project_id = ? AND r.conversation_id IS NOT NULL AND m.deleted_at IS NULL
       GROUP BY r.conversation_id
       ORDER BY m.pinned_at IS NULL, m.position IS NOT NULL, m.position, MAX(r.id) DESC`
    )
    .all(Number(projectId));
  const statusOf = db.prepare('SELECT status FROM runs WHERE id = ?');
  return rows.map((c) => ({
    id: c.id,
    title: conversationTitle(c.id),
    runs: c.runs,
    started_at: c.started_at,
    last_active: c.last_active,
    last_run: c.last_run,
    last_status: statusOf.get(c.last_run)?.status ?? null,
    running: c.id === activeConversationId,
    has_messages: c.messages > 0,
    pinned: Boolean(c.pinned_at),
    pinned_at: c.pinned_at ?? null,
  }));
}

/** A conversation of this project, including one that is deleted; null for another project's or an unknown number. */
export function getConversation(projectId, conversationId) {
  const row = db
    .prepare(
      `SELECT r.conversation_id AS id, m.pinned_at, m.deleted_at
       FROM runs r LEFT JOIN conversation_meta m ON m.conversation_id = r.conversation_id AND m.project_id = r.project_id
       WHERE r.project_id = ? AND r.conversation_id = ? GROUP BY r.conversation_id`
    )
    .get(Number(projectId), Number(conversationId));
  if (!row) return null;
  return {
    id: row.id,
    title: conversationTitle(row.id),
    pinned: Boolean(row.pinned_at),
    pinned_at: row.pinned_at ?? null,
    deleted: Boolean(row.deleted_at),
    deleted_at: row.deleted_at ?? null,
  };
}

function requireConversation(projectId, conversationId) {
  const conversation = getConversation(projectId, conversationId);
  if (!conversation) throw new ConversationError('This conversation was not found.', 404);
  return conversation;
}

/** Writes only the given metadata fields; the dragged position and the other fields stay as they were. */
export function saveConversationFields(projectId, conversationId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  db.prepare(
    `INSERT INTO conversation_meta (conversation_id, project_id, ${keys.join(', ')})
     VALUES (?, ?, ${keys.map(() => '?').join(', ')})
     ON CONFLICT(conversation_id) DO UPDATE SET ${keys.map((key) => `${key} = excluded.${key}`).join(', ')}`
  ).run(Number(conversationId), Number(projectId), ...keys.map((key) => fields[key]));
}

/** Changes the owner's title and/or whether the chat is pinned. Empty or null title means the automatic one. */
export function updateConversation(projectId, conversationId, changes) {
  const current = requireConversation(projectId, conversationId);
  const fields = {};
  if ('title' in changes) {
    if (changes.title !== null && typeof changes.title !== 'string') throw new ConversationError('A chat title must be text or null.');
    fields.title = cleanConversationTitle(changes.title) || null;
  }
  if ('pinned' in changes) {
    if (typeof changes.pinned !== 'boolean') throw new ConversationError('Pinned must be true or false.');
    fields.pinned_at = changes.pinned ? current.pinned_at ?? now() : null;
  }
  saveConversationFields(projectId, conversationId, fields);
  return requireConversation(projectId, conversationId);
}

/** Hides a chat without touching its runs, or brings it back. A deleted current chat can become current again. */
export function setConversationDeleted(projectId, conversationId, deleted, previous = null) {
  const existing = requireConversation(projectId, conversationId);
  const pid = Number(projectId);
  const cid = Number(conversationId);
  const previousRestore = existing.deleted
    ? db.prepare('SELECT restore_state FROM conversation_meta WHERE conversation_id = ? AND project_id = ?').get(cid, pid)?.restore_state
    : null;
  transaction(() => {
    let restoreState = null;
    if (deleted && previous) {
      const lastRun = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM runs WHERE project_id = ?').get(pid).id;
      restoreState = JSON.stringify({ session_id: previous.session_id ?? null, fresh_pending: previous.fresh_pending, last_run: lastRun });
    }
    saveConversationFields(pid, cid, { deleted_at: deleted ? now() : null, restore_state: restoreState });
    if (deleted && previous) {
      db.prepare('UPDATE projects SET conversation_id = NULL, fresh_pending = 1 WHERE id = ?').run(pid);
    } else if (!deleted && previousRestore) {
      let saved;
      try {
        saved = JSON.parse(previousRestore);
      } catch {
        return;
      }
      const project = db.prepare('SELECT conversation_id, session_id FROM projects WHERE id = ?').get(pid);
      const lastRun = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM runs WHERE project_id = ?').get(pid).id;
      if (
        project?.conversation_id === null && (project.session_id ?? null) === (saved.session_id ?? null) &&
        lastRun === saved.last_run && [0, 1, 2].includes(saved.fresh_pending)
      ) {
        db.prepare('UPDATE projects SET conversation_id = ?, fresh_pending = ? WHERE id = ?').run(cid, saved.fresh_pending, pid);
      }
    }
  });
  return requireConversation(projectId, conversationId);
}

/** A project's most recently active conversations, newest first, whatever their order in the sidebar. */
export function recentConversations(projectId, limit) {
  return listConversations(projectId)
    .sort((a, b) => b.last_run - a.last_run)
    .slice(0, limit);
}

/**
 * The owner dragged a project's chats into this order: `ids` from the top. Numbers that are not conversations of
 * this project are left out; conversations missing from `ids` (started meanwhile) come first again, as new ones do.
 */
export function setConversationOrder(projectId, ids) {
  const pid = Number(projectId);
  const known = new Set(
    db.prepare('SELECT DISTINCT conversation_id AS id FROM runs WHERE project_id = ? AND conversation_id IS NOT NULL').all(pid).map((r) => r.id)
  );
  const order = [...new Set(ids.map(Number))].filter((id) => known.has(id));
  const place = db.prepare(
    `INSERT INTO conversation_meta (conversation_id, project_id, position) VALUES (?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET project_id = excluded.project_id, position = excluded.position`
  );
  transaction(() => {
    db.prepare('UPDATE conversation_meta SET position = NULL WHERE project_id = ?').run(pid);
    order.forEach((id, i) => place.run(id, pid, i));
  });
}

/** The runs of a conversation, oldest first; at most `limit`, ending before run `before` (for "load earlier"). */
export function conversationRuns(projectId, conversationId, { before = null, limit = 30 } = {}) {
  const params = [Number(projectId), Number(conversationId)];
  let sql = 'SELECT * FROM runs WHERE project_id = ? AND conversation_id = ?';
  if (before) {
    sql += ' AND id < ?';
    params.push(Number(before));
  }
  const runs = db.prepare(`${sql} ORDER BY id DESC LIMIT ?`).all(...params, limit).reverse();
  const earlier = runs.length
    ? db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND conversation_id = ? AND id < ?').get(Number(projectId), Number(conversationId), runs[0].id).n
    : 0;
  return { runs, earlier };
}
