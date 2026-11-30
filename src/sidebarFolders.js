// Folders in the sidebar: the owner groups projects in them, and folds them shut. A project is in one folder or in
// none. Only the sidebar uses them: they are not folders on disk (a project's own folder is projects.folder), and a
// project works the same in a folder or out of one. Deleting a folder keeps its projects: they are then in none.
import { db, now, transaction } from './db.js';

/** The longest folder name, counted as the browser counts it. */
export const MAX_FOLDER_NAME = 80;

export class FolderError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** A name as the app keeps it: on one line, without spaces around it, at most MAX_FOLDER_NAME long (never cut in a letter). */
export function cleanFolderName(name) {
  let clean = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_FOLDER_NAME);
  if (/[\uD800-\uDBFF]$/.test(clean)) clean = clean.slice(0, -1);
  return clean.trim();
}

const nameKey = (name) => name.toLocaleLowerCase();

/** The folders in the owner's order (dragged in the sidebar); folders never placed come first, by name. */
export function listFolders() {
  return db
    .prepare(
      `SELECT f.*, (SELECT COUNT(*) FROM projects p WHERE p.sidebar_folder_id = f.id) AS projects
       FROM sidebar_folders f ORDER BY f.position IS NOT NULL, f.position, f.name COLLATE NOCASE`
    )
    .all();
}

export function getFolder(id) {
  return db.prepare('SELECT * FROM sidebar_folders WHERE id = ?').get(Number(id)) ?? null;
}

function requireFolder(id) {
  const folder = getFolder(id);
  if (!folder) throw new FolderError('There is no such folder: it was deleted meanwhile.', 404);
  return folder;
}

/** The name the owner typed for a folder, checked. `except`: the folder that is being renamed. */
function checkName(name, except = null) {
  if (typeof name !== 'string' || !name.trim()) throw new FolderError('Give the folder a name.');
  if (name.trim().length > MAX_FOLDER_NAME) throw new FolderError(`A folder name can be at most ${MAX_FOLDER_NAME} letters long.`);
  const clean = cleanFolderName(name);
  const same = db.prepare('SELECT id, name FROM sidebar_folders').all().find((f) => f.id !== except && nameKey(f.name) === nameKey(clean));
  if (same) throw new FolderError(`There is already a folder called "${same.name}".`, 409);
  return clean;
}

export function createFolder(name) {
  const clean = checkName(name);
  const res = db.prepare('INSERT INTO sidebar_folders (name, position, created_at) VALUES (?, NULL, ?)').run(clean, now());
  return getFolder(Number(res.lastInsertRowid));
}

export function renameFolder(id, name) {
  const folder = requireFolder(id);
  const clean = checkName(name, folder.id);
  db.prepare('UPDATE sidebar_folders SET name = ? WHERE id = ?').run(clean, folder.id);
  return getFolder(folder.id);
}

/** Deletes a folder; its projects stay, in no folder. Returns how many projects were in it. */
export function deleteFolder(id) {
  const folder = requireFolder(id);
  return transaction(() => {
    const moved = db.prepare('UPDATE projects SET sidebar_folder_id = NULL WHERE sidebar_folder_id = ?').run(folder.id).changes;
    db.prepare('DELETE FROM sidebar_folders WHERE id = ?').run(folder.id);
    return Number(moved);
  });
}

/**
 * The owner dragged the folders into this order: `ids` from the top. Numbers of folders that are not here (deleted
 * meanwhile) are left out; folders missing from `ids` (made meanwhile) come first again, as new ones do.
 */
export function setFolderOrder(ids) {
  const known = new Set(db.prepare('SELECT id FROM sidebar_folders').all().map((r) => r.id));
  const order = [...new Set(ids.map(Number))].filter((id) => known.has(id));
  const place = db.prepare('UPDATE sidebar_folders SET position = ? WHERE id = ?');
  transaction(() => {
    db.prepare('UPDATE sidebar_folders SET position = NULL').run();
    order.forEach((id, i) => place.run(i, id));
  });
}

/**
 * Restoring a backup: the folder with this name (as a name is compared: in any case), made if there is none.
 * `created` says whether it was made now.
 */
export function folderNamed(name) {
  const clean = cleanFolderName(name);
  if (!clean) return null;
  const same = db.prepare('SELECT * FROM sidebar_folders').all().find((f) => nameKey(f.name) === nameKey(clean));
  return same ? { ...same, created: false } : { ...createFolder(clean), created: true };
}
