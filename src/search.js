// Search across the names and text the owner sees. Tool calls, tool output and app instructions are not messages.
import { db } from './db.js';
import { listProjects } from './projects.js';
import { conversationTitle, listConversations } from './conversations.js';

export const SEARCH_GROUP_LIMIT = 20;
export const SEARCH_QUERY_LIMIT = 200;

const emptyResult = () => ({ projects: [], chats: [], messages: [] });

/** One folding for queries and stored text: Turkish i variants together, and accents ignored. */
export function foldSearchText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');
}

function searchWords(query) {
  if (typeof query !== 'string') return null;
  const q = query.trim();
  if (q.length < 2 || q.length > SEARCH_QUERY_LIMIT) return null;
  const words = [...new Set(foldSearchText(q).split(/\s+/u).filter(Boolean))];
  return words.length ? words : null;
}

const matches = (text, words) => {
  const folded = foldSearchText(text);
  return words.every((word) => folded.includes(word));
};

const likeWord = (word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`;

// SQLite's own lower() is ASCII-only. This function uses the same folding as project and chat names above.
db.function('search_fold', { deterministic: true }, foldSearchText);

/** Fold one original letter at a time so match positions still point into the original snippet. */
function matchesIn(text, words) {
  let folded = '';
  const positions = [];
  let original = 0;
  for (const letter of text) {
    const part = foldSearchText(letter);
    folded += part;
    for (let i = 0; i < part.length; i++) positions.push(original);
    original += letter.length;
  }
  const found = [];
  for (const word of words) {
    let at = 0;
    while ((at = folded.indexOf(word, at)) >= 0) {
      const start = positions[at];
      const end = positions[at + word.length] ?? text.length;
      found.push([start, Math.max(end, start + 1)]);
      at += word.length;
    }
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return found;
}

/** A single-line excerpt around the first match, with [start, length] ranges for every visible matched word. */
export function messageSnippet(content, words) {
  const text = String(content ?? '').replace(/\s+/g, ' ').trim();
  const found = matchesIn(text, words);
  if (!found.length) return { snippet: text.slice(0, 180), marks: [] };
  let start = Math.max(0, found[0][0] - 24);
  let end = Math.min(text.length, start + 180);
  if (start > 0) {
    const space = text.indexOf(' ', start);
    if (space >= 0 && space < found[0][0]) start = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space > start + 100) end = space;
  }
  const before = start > 0 ? 1 : 0;
  const snippet = `${before ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
  const marks = [];
  for (const [from, to] of found) {
    if (from >= end || to <= start) continue;
    const markStart = Math.max(from, start) - start + before;
    const markEnd = Math.min(to, end) - start + before;
    const previous = marks.at(-1);
    if (previous && markStart < previous[0] + previous[1]) {
      previous[1] = Math.max(previous[0] + previous[1], markEnd) - previous[0];
    } else marks.push([markStart, markEnd - markStart]);
  }
  return { snippet, marks };
}

export function searchAll(query) {
  const words = searchWords(query);
  if (!words) return emptyResult();

  const projects = listProjects();
  const matchingProjects = projects.filter((p) => matches(p.name, words)).slice(0, SEARCH_GROUP_LIMIT);
  const chats = [];
  for (const project of projects) {
    for (const chat of listConversations(project.id)) {
      if (matches(chat.title, words)) chats.push({ id: chat.id, project_id: project.id, title: chat.title, project_name: project.name });
      if (chats.length === SEARCH_GROUP_LIMIT) break;
    }
    if (chats.length === SEARCH_GROUP_LIMIT) break;
  }

  const conditions = words.map(() => "search_fold(l.content) LIKE ? ESCAPE '\\'").join(' AND ');
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT l.id AS message_id, l.run_id, l.seq, l.content,
             r.conversation_id AS id, r.project_id, p.name AS project_name,
             ROW_NUMBER() OVER (PARTITION BY r.conversation_id ORDER BY l.id DESC) AS result_number
      FROM run_logs l
      JOIN runs r ON r.id = l.run_id
      JOIN projects p ON p.id = r.project_id
      LEFT JOIN conversation_meta m ON m.conversation_id = r.conversation_id AND m.project_id = r.project_id
      WHERE l.type IN ('user', 'assistant') AND r.conversation_id IS NOT NULL AND m.deleted_at IS NULL
        AND ${conditions}
    )
    WHERE result_number = 1
    ORDER BY message_id DESC
    LIMIT ${SEARCH_GROUP_LIMIT}
  `).all(...words.map(likeWord));
  const messages = rows.map((row) => ({
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name,
    title: conversationTitle(row.id),
    run_id: row.run_id,
    seq: row.seq,
    ...messageSnippet(row.content, words),
  }));

  return {
    projects: matchingProjects.map((p) => ({ id: p.id, name: p.name })),
    chats,
    messages,
  };
}
