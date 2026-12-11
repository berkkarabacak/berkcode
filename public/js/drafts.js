// Unsent text in a chat's message box (chat.js) is kept in this browser, so a reload or a crash of the browser does not
// lose it. In the web version it is only for the person signed in: signing out removes it, and so does someone else
// (or the view-only demo login) opening Subcrew on the same browser. The Privacy page (public/privacy.html) says so.
export const DRAFT_PREFIX = 'draft:';
/** Whose unsent messages this browser keeps: 'person:<id>', 'main-owner', 'guest', or SIGNED_OUT. */
export const DRAFTS_OF = 'subcrew-drafts-of';
/** Nobody's: someone signed out here. Text a still-open tab saves after that goes when anyone opens Subcrew again. */
export const SIGNED_OUT = 'signed-out';

// The web version: whether this page has checked whose the kept messages are, and whether it found later that someone
// else is signed in now. Before the check and after that, it reads and saves none (mayKeepDrafts).
let checked = false;
let left = false;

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

/** Whether this page may read and save the unsent messages kept in this browser (the web version; chat.js). */
export const mayKeepDrafts = () => checked && !left;

/** Removes every unsent message this browser keeps. Whose they are stays as it is. */
export function removeDrafts(storage = browserStorage()) {
  if (!storage) return;
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(DRAFT_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    /* storage blocked: it keeps nothing */
  }
}

/** Removes every unsent message this browser keeps and marks the browser as nobody's: its other tabs start again. */
export function clearDrafts(storage = browserStorage()) {
  removeDrafts(storage);
  try {
    storage?.setItem(DRAFTS_OF, SIGNED_OUT);
  } catch {
    /* storage blocked */
  }
}

/**
 * Signing out (both Sign out buttons): removes the unsent messages first, in case the page closes meanwhile; ends the
 * sign-in with `logout`; then removes any that a still-open tab saved meanwhile and marks the browser as nobody's.
 * The mark comes only once the sign-in has ended, so this browser's other tabs start again at the sign-in page.
 */
export async function signOutClearingDrafts(logout, storage = browserStorage()) {
  removeDrafts(storage);
  try {
    await logout();
  } catch {
    /* signed out on this page all the same */
  }
  clearDrafts(storage);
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
    if (before !== null) removeDrafts(storage);
    storage.setItem(DRAFTS_OF, owner);
    return before !== null;
  } catch {
    return false;
  }
}

/**
 * The web version: returns `see`, called each time the page learns who is signed in: see(draftsOwner(state)).
 * - The first time, the kept messages become that person's (keepDraftsFor; `forget` is called when anyone else's went,
 *   so the page forgets the ones it holds too). From then on, a sign-out or someone else opening Subcrew in another tab
 *   of this browser starts this page again (`restart`).
 * - Later, only someone else being signed in now starts it again. Later answers leave the kept messages alone: a late
 *   answer for the previous person must not remove the new person's.
 * Before starting again, the page stops keeping any and `forget` is called, so nothing it still shows is saved under
 * someone else's name, even if the page stays open (its "Leave site?" question answered with Stay).
 * `see` returns false when the page is starting again.
 */
export function watchDrafts({ restart, forget = () => {}, storage = browserStorage(), target = globalThis }) {
  let owner = null;
  const leave = () => {
    left = true;
    forget();
    restart();
  };
  return (current) => {
    if (owner === null) {
      owner = current;
      if (keepDraftsFor(current, storage)) forget();
      target?.addEventListener?.('storage', (event) => {
        if ((event.key === DRAFTS_OF || event.key === null) && event.newValue !== owner) leave();
      });
      return true;
    }
    if (current === owner) return true;
    leave();
    return false;
  };
}
