// Unsent text in a chat's message box (chat.js) is kept in this browser, so a reload or a crash of the browser does not
// lose it. In the web version it is only for the person signed in: signing out removes it, and so does someone else
// (or the view-only demo login) opening Subcrew on the same browser. The Privacy page (public/privacy.html) says so.
export const DRAFT_PREFIX = 'draft:';
/** Whose unsent messages this browser keeps: 'person:<id>', 'main-owner', 'guest', or SIGNED_OUT. */
export const DRAFTS_OF = 'subcrew-drafts-of';
/** Nobody's: someone signed out here. Text a still-open tab saves after that goes when anyone opens Subcrew again. */
export const SIGNED_OUT = 'signed-out';

let checked = false;

function browserStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Whose page this is, as the mark names it. The main owner may still have a sign-in from before accounts (no `me`). */
export function draftsOwner({ guest, me } = {}) {
  if (guest) return 'guest';
  if (!me || me.main_owner) return 'main-owner';
  return `person:${me.id}`;
}

/** Signing out: removes every unsent message this browser keeps, and marks the rest as nobody's. */
export function clearDrafts(storage = browserStorage()) {
  if (!storage) return;
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(DRAFT_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
    storage.setItem(DRAFTS_OF, SIGNED_OUT);
  } catch {
    /* storage blocked: it keeps nothing */
  }
}

/**
 * The web version, once it knows who is signed in: the unsent messages kept here are `owner`'s from now on, and anyone
 * else's are removed first. Ones kept before this mark existed stay for whoever opens Subcrew first. True when some
 * were removed, so the page forgets the ones it holds too.
 */
export function keepDraftsFor(owner, storage = browserStorage()) {
  checked = true;
  if (!storage) return false;
  try {
    const before = storage.getItem(DRAFTS_OF);
    if (before === owner) return false;
    if (before !== null) clearDrafts(storage);
    storage.setItem(DRAFTS_OF, owner);
    return before !== null;
  } catch {
    return false;
  }
}

/** Whether this page has checked whose the kept messages are (the web version shows none before that). */
export const draftsChecked = () => checked;

/**
 * Calls `onChange` when another tab of this browser changes whose the unsent messages are: a sign-out there, or
 * someone else opening Subcrew. This page then starts again, so it neither shows nor saves another person's text.
 */
export function watchDraftsOwner(owner, onChange, target = globalThis) {
  target.addEventListener?.('storage', (event) => {
    if ((event.key === DRAFTS_OF || event.key === null) && event.newValue !== owner) onChange();
  });
}
