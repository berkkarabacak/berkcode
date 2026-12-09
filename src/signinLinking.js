// GitHub and Google sign in to an existing account only when its email was proven here (sign-in and accounts, part 4).
// An account's email is proven when the account was made with GitHub or Google, when someone used a link Subcrew
// emailed to it, or when its password was entered on the browser that had just come back from GitHub or Google with
// that email verified. Before that, anyone could have typed the email (open sign-up, or a changed email): a GitHub or
// Google sign-in with it then asks for the account's password once instead of signing in.
import crypto from 'node:crypto';
import { db, now } from './db.js';
import { SERVER_MODE, PUBLIC_URL } from './serverMode.js';

export const LINK_COOKIE = 'ar_signin_link';
const LINK_MS = 10 * 60_000;
const MAX_WAITING = 2000;
const waiting = new Map(); // cookie token -> { userId, provider, expires }

export const emailProven = (user) => Boolean(user?.email && user.email_proven_at);

export function markEmailProven(userId) {
  db.prepare('UPDATE users SET email_proven_at = ? WHERE id = ? AND email IS NOT NULL').run(now(), Number(userId));
}

function prune(t = Date.now()) {
  for (const [token, link] of waiting) if (link.expires <= t) waiting.delete(token);
}

/** This browser came back from GitHub or Google with the email of this account: the token for its cookie. */
export function waitForPassword(userId, provider) {
  prune();
  if (waiting.size >= MAX_WAITING) waiting.delete(waiting.keys().next().value);
  const token = crypto.randomBytes(32).toString('base64url');
  waiting.set(token, { userId: Number(userId), provider, expires: Date.now() + LINK_MS });
  return token;
}

/** What this browser's cookie waits for, or null. */
export function waitingLink(token) {
  prune();
  return (typeof token === 'string' && waiting.get(token)) || null;
}

/** The right password for that account was entered: its email is proven. Returns the provider, or null. */
export function finishLink(token, userId) {
  const link = waitingLink(token);
  if (!link || link.userId !== Number(userId)) return null;
  waiting.delete(token);
  markEmailProven(userId);
  return link.provider;
}

/** For tests: forget every waiting link. */
export function resetWaitingLinks() {
  waiting.clear();
}

const secure = (req) => req.secure || (SERVER_MODE && PUBLIC_URL.startsWith('https://'));
export const linkCookie = (token, req) =>
  `${LINK_COOKIE}=${token}; Path=/api/login; HttpOnly; SameSite=Lax; Max-Age=${LINK_MS / 1000}${secure(req) ? '; Secure' : ''}`;
export const clearedLinkCookie = (req) => `${LINK_COOKIE}=; Path=/api/login; HttpOnly; SameSite=Lax; Max-Age=0${secure(req) ? '; Secure' : ''}`;
