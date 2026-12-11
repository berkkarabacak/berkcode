// Unsent text in a chat's message box (chat.js) is kept in this browser, so a reload or a crash of the browser does not
// lose it. In the web version it is only for the person signed in: signing out removes it, and so does someone else
// (or the view-only demo login) signing in on the same browser. The Privacy page (public/privacy.html) says so.
export const DRAFT_PREFIX = 'draft:';
/** Whose unsent messages this browser keeps: 'person:<id>', 'guest' or 'owner'. */
export const DRAFTS_OF = 'subcrew-drafts-of';

function browserStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Removes every unsent message this browser keeps, and whose they were. */
export function clearDrafts(storage = browserStorage()) {
  if (!storage) return;
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(DRAFT_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
    storage.removeItem(DRAFTS_OF);
  } catch {
    /* storage blocked: it keeps nothing */
  }
}

/**
 * The web version, once it knows who is signed in: the unsent messages kept here are `person`'s from now on, and
 * another person's are removed first. Ones kept before this mark existed stay for whoever signs in first. True when
 * another person's were removed, so the page forgets the ones it holds too.
 */
export function keepDraftsFor(person, storage = browserStorage()) {
  if (!storage) return false;
  try {
    const before = storage.getItem(DRAFTS_OF);
    if (before === person) return false;
    if (before !== null) clearDrafts(storage);
    storage.setItem(DRAFTS_OF, person);
    return before !== null;
  } catch {
    return false;
  }
}
