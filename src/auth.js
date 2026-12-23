// Signing in, for the web version (server mode): each person has an account and a scrypt password hash. The original
// shared password becomes the main owner's password and still works without an email. A signed-in browser holds a
// random session token in a cookie, of which only the SHA-256 is stored. MCP clients and scripts use bearer tokens for
// /api/mcp and the public API (/api/v1). Wrong passwords and wrong tokens are rate-limited per address and overall.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { db, now, transaction } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { APP_ROOT, DATA_DIR } from './paths.js';
import { PUBLIC_URL, SERVER_MODE, isLoopback } from './serverMode.js';
import { acceptsOrigin, webAddress, webOrigin } from './webAddress.js';
import { hasWriteScope, makerMayUse, makerOf, oauthGrantOf, revokeAllOAuthGrants, tokenHash } from './oauthStore.js';
import { redact, redactAgentLinks } from './redact.js';
import { agentLinkGuide } from './agentLinkGuide.js';
import { LINK_COOKIE, clearedLinkCookie, finishLink } from './signinLinking.js';

export const SESSION_COOKIE = 'ar_session';
const SESSION_DAYS = 30;
export const MIN_PASSWORD_LENGTH = 8;
/** The app's MCP server (src/controlMcp.js). */
export const MCP_PATH = '/api/mcp';
export const PUBLIC_API_PATH = '/api/v1';
const MAX_ACCESS_TOKENS = 20;
/** Where a newly made password is left for the server's administrator (readable by the app's own user only). */
export const INITIAL_PASSWORD_FILE = path.join(DATA_DIR, 'initial-password.txt');

// ---------- Passwords and the main owner ----------

const SCRYPT = { N: 16384, r: 8, p: 1 };
/** The password of an account made with GitHub or Google: it matches no password (verifyPassword needs six parts). */
export const NO_PASSWORD = '!';
const DUMMY_PASSWORD_HASH = 'scrypt$16384$8$1$cnVubmVyLWR1bW15LXNhbHQ=$mQLT8pX7llbamS9+3bsl0arnjoymy62I/GmzdfF2ehc=';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$');
  // An account without a password (NO_PASSWORD) is checked against a stand-in hash, so that the answer takes as long as
  // for any other account and does not tell who signs in with GitHub or Google. It never matches.
  const usable = parts.length === 6 && parts[0] === 'scrypt';
  const [, N, r, p, salt, hash] = usable ? parts : DUMMY_PASSWORD_HASH.split('$');
  const expected = Buffer.from(hash, 'base64');
  try {
    const actual = crypto.scryptSync(String(password ?? ''), Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
    return usable && actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export const hasPassword = () => Boolean(mainOwner());
export const mainOwner = () => db.prepare("SELECT * FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get();
export const userById = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
export const userByEmail = (email) => db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(normalizeEmail(email));
export const checkPassword = (password) => verifyPassword(password, mainOwner()?.password_hash);

export function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function cleanPersonName(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function validPersonName(value) {
  const name = cleanPersonName(value);
  return name.length >= 1 && name.length <= 80;
}

export function validEmail(value) {
  const email = normalizeEmail(value);
  return email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
}

export function checkNewPassword(password) {
  const value = String(password ?? '');
  if (value.trim().length < MIN_PASSWORD_LENGTH) throw Object.assign(new Error(`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`), { status: 400 });
  return value;
}

function removeMainOwnerAccess() {
  db.prepare('DELETE FROM access_tokens').run();
  revokeAllOAuthGrants();
}

/** Changes one person's password and ends their other sessions. The main owner's old shared-password hash stays in step. */
export function changeOwnPassword(userId, password, { keepSessionHash = null, before = null } = {}) {
  const value = checkNewPassword(password);
  const user = userById(userId);
  if (!user) throw Object.assign(new Error('This account no longer exists.'), { status: 404 });
  const hash = hashPassword(value);
  const main = mainOwner();
  transaction(() => {
    before?.();
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    if (main?.id === user.id) setSetting('access_password_hash', hash);
    if (keepSessionHash) db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(user.id, keepSessionHash);
    else db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    if (main?.id === user.id) removeMainOwnerAccess();
  }, 'IMMEDIATE');
  if (main?.id === user.id) fs.rmSync(INITIAL_PASSWORD_FILE, { force: true });
}

/** The administrator's password command: set the main owner's password and sign every browser out. */
export function setPassword(password, { keepSessionHash = null } = {}) {
  const value = checkNewPassword(password);
  const hash = hashPassword(value);
  const owner = mainOwner();
  transaction(() => {
    if (owner) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, owner.id);
    setSetting('access_password_hash', hash);
    if (keepSessionHash) db.prepare('DELETE FROM sessions WHERE token_hash != ?').run(keepSessionHash);
    else db.prepare('DELETE FROM sessions').run();
    db.prepare('DELETE FROM access_tokens').run();
    revokeAllOAuthGrants();
  }, 'IMMEDIATE');
  fs.rmSync(INITIAL_PASSWORD_FILE, { force: true });
}

// ---------- The view-only guest password (investor demos) ----------

export const hasGuestPassword = () => Boolean(getSetting('guest_password_hash'));
export const checkGuestPassword = (password) => hasGuestPassword() && verifyPassword(password, getSetting('guest_password_hash'));

/** Makes a new guest password (shown once), and signs out guests who used the old one. */
export function newGuestPassword() {
  const password = generatePassword();
  transaction(() => {
    setSetting('guest_password_hash', hashPassword(password));
    db.prepare("DELETE FROM sessions WHERE role = 'guest'").run();
  }, 'IMMEDIATE');
  return password;
}

/** Turns the guest login off and signs every guest out. */
export function removeGuestPassword() {
  transaction(() => {
    setSetting('guest_password_hash', '');
    db.prepare("DELETE FROM sessions WHERE role = 'guest'").run();
  }, 'IMMEDIATE');
}

export const guestSessionCount = () => db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE role = 'guest' AND expires_at >= ?").get(now()).n;

const WORDS = `apple arrow autumn badge baker bamboo banana beach berry birch blossom border bottle branch bread breeze brick
bridge brook brush bubble bucket butter button cabin cactus camel candle canyon carpet carrot castle cedar chalk cherry
chess cider circle cliff clock cloud clover coast cocoa coffee comet coral cotton cousin crane crayon cricket daisy dancer
delta desert diamond dinner dolphin dragon dream drum eagle earth echo elbow ember engine falcon feather fence fern ferry
fiddle field finch flame flute forest fossil fox garden garlic giant ginger glacier globe grape gravel guitar hammer harbor
harvest hazel helmet heron hill honey horizon island ivory jacket jasmine jelly jungle kettle kitten koala ladder lagoon
lantern lemon letter lily lime lizard lobster lotus magnet mango maple marble meadow melon mint mirror monkey moon mosaic
mountain muffin napkin needle nest noodle oasis ocean olive onion orange orbit orchid otter owl paddle palace panda paper
parrot peach pearl pebble pencil pepper piano pillow pine planet plum pocket pond poppy potato prairie puzzle quilt rabbit
radio rainbow raven river robin rocket saddle sailor salmon sandal scarf shadow shell silver sketch sleigh slipper snow
sparrow spider spoon spring star stone storm sugar summer sunset swan table teapot temple thunder tiger timber tomato
tower trail tulip tunnel turtle valley velvet violin volcano wagon walnut water whale wheat willow window winter wizard
wolf yogurt zebra`.split(/\s+/);

/** A password that is easy to read out on the phone, such as "maple-river-candle-4821". */
export function generatePassword() {
  const pick = () => WORDS[crypto.randomInt(WORDS.length)];
  return `${pick()}-${pick()}-${pick()}-${crypto.randomInt(1000, 10000)}`;
}

/** Writes a file only the app's own user can read (replacing an older one). */
export function writePrivateFile(file, text) {
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, text, { mode: 0o600 });
}

/**
 * Makes a new password, signs everybody out and leaves the password in INITIAL_PASSWORD_FILE for the administrator.
 * It is never printed or logged. Returns the file.
 */
export function newPassword() {
  const password = generatePassword();
  setPassword(password);
  writePrivateFile(INITIAL_PASSWORD_FILE, `${password}\n`);
  return INITIAL_PASSWORD_FILE;
}

/** emailProvenAt: when the email was proven (an invite to it, or GitHub or Google); see src/signinLinking.js. */
export function insertUser({
  email = null, name, role, passwordHash, invitedBy = null, at = now(), lastSignInAt = null, emailProvenAt = null,
}) {
  const result = db.prepare(`INSERT INTO users(email, name, role, password_hash, created_at, last_sign_in_at, invited_by, email_proven_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(email, name, role, passwordHash, at, lastSignInAt, invitedBy, email ? emailProvenAt : null);
  return userById(Number(result.lastInsertRowid));
}

/** Moves an older shared password to the main owner once, or makes that owner on a brand-new server. */
export function ensureOwner() {
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
    keepMainOwnerInStep();
    return null;
  }
  const sharedHash = getSetting('access_password_hash');
  if (sharedHash) {
    transaction(() => {
      const owner = insertUser({ name: 'Owner', role: 'owner', passwordHash: sharedHash });
      db.prepare("UPDATE sessions SET user_id = ? WHERE role = 'owner'").run(owner.id);
    }, 'IMMEDIATE');
    return null;
  }
  const password = generatePassword();
  const hash = hashPassword(password);
  transaction(() => {
    insertUser({ name: 'Owner', role: 'owner', passwordHash: hash });
    setSetting('access_password_hash', hash);
  }, 'IMMEDIATE');
  writePrivateFile(INITIAL_PASSWORD_FILE, `${password}\n`);
  return INITIAL_PASSWORD_FILE;
}

/**
 * This version always changes the main owner's password and the old shared-password setting together. Only a version
 * from before accounts, put back for a while (for example after a failed deploy), changes the setting alone, and only
 * it makes owner sessions without a person. Both belong to the main owner, so they are joined up again at the start.
 */
function keepMainOwnerInStep() {
  const owner = mainOwner();
  if (!owner) return;
  const sharedHash = getSetting('access_password_hash');
  transaction(() => {
    if (sharedHash && sharedHash !== owner.password_hash) {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(sharedHash, owner.id);
    }
    db.prepare("UPDATE sessions SET user_id = ? WHERE role = 'owner' AND user_id IS NULL").run(owner.id);
  }, 'IMMEDIATE');
}

// Kept for callers and tests of the desktop version; server startup uses ensureOwner.
export function ensurePassword() {
  return ensureOwner();
}

// ---------- Sessions ----------

const expiry = () => new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();

export function readCookie(req, name) {
  for (const part of String(req.headers?.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export const personInfo = (user) => ({
  id: Number(user.id), name: user.name, email: user.email ?? null, role: user.role,
  needs_email: user.role === 'owner' && !user.email,
  // Settings → Your account: the main owner's new password also removes the access tokens and app connections.
  main_owner: user.role === 'owner' && Number(mainOwner()?.id) === Number(user.id),
  // An account made with GitHub or Google has no password until its person chooses one with a reset link.
  has_password: user.password_hash !== NO_PASSWORD,
  // Part 4: an invite, GitHub or Google, or a link sent to it proved the email (src/signinLinking.js). Until then the
  // main owner is emailed no reset or sign-in link, and Settings → Sign-in and email asks them to prove it.
  email_proven: Boolean(user.email && user.email_proven_at),
});

/** Starts a browser session. Without a person it keeps the desktop/OAuth behavior and the old role-string form. */
export function createSession(req, options = {}) {
  if (typeof options === 'string') options = { role: options };
  const user = options.userId == null ? null : userById(options.userId);
  if (options.userId != null && !user) throw Object.assign(new Error('This account no longer exists.'), { status: 404 });
  const role = user?.role ?? (options.role === 'guest' ? 'guest' : options.role === 'member' ? 'member' : 'owner');
  const token = crypto.randomBytes(32).toString('base64url');
  const at = now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(at);
  db.prepare('INSERT INTO sessions(token_hash, created_at, last_seen, expires_at, ip, user_agent, role, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    tokenHash(token), at, at, expiry(), String(req.ip ?? ''), String(req.headers?.['user-agent'] ?? '').slice(0, 300), role, user?.id ?? null
  );
  return token;
}

export function createUserSession(req, user) {
  const at = now();
  db.prepare('UPDATE users SET last_sign_in_at = ? WHERE id = ?').run(at, user.id);
  return createSession(req, { userId: user.id, role: user.role });
}

/** The session of a request, with the person's current role. A removed person's session ends on this request. */
export function sessionOf(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const hash = tokenHash(token);
  const row = db.prepare(`SELECT s.*, u.id AS person_id, u.role AS person_role, u.name, u.email
    FROM sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`).get(hash);
  if (!row) return null;
  if (row.expires_at < now() || (row.user_id != null && row.person_id == null)) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    return null;
  }
  if (Date.now() - Date.parse(row.last_seen) > 3_600_000) {
    db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?').run(now(), expiry(), hash);
  }
  const { person_id, person_role, ...session } = row;
  return { ...session, role: person_role ?? row.role };
}

export function endSession(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
}

export function sessionCookie(token, req) {
  const secure = req.secure || (SERVER_MODE && PUBLIC_URL.startsWith('https://'));
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}${secure ? '; Secure' : ''}`;
}

const clearedCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

// ---------- Access tokens for Claude Code and scripts ----------
// Claude Code reaches /api/mcp with the header "Authorization: Bearer <token>". The same header opens GET /api/v1.
// A token is shown once when it is made; only its SHA-256 is kept. It opens no other routes, and changing the password
// removes every token. Each token keeps who made it (createdBy, a person's id): removing that person removes it, and it
// works only while they are an owner (makerMayUse).

export function createAccessToken(name, createdBy = null, agentLink = false) {
  if (db.prepare('SELECT COUNT(*) AS n FROM access_tokens').get().n >= MAX_ACCESS_TOKENS) {
    throw new Error(`There are already ${MAX_ACCESS_TOKENS} access tokens. Remove one that is no longer used first.`);
  }
  const label = redactAgentLinks(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Claude Code';
  const token = `arc_${agentLink ? 'link_' : ''}${crypto.randomBytes(32).toString('base64url')}`;
  const at = now();
  const res = db.prepare('INSERT INTO access_tokens(name, token_hash, created_at, created_by, agent_link) VALUES (?, ?, ?, ?, ?)')
    .run(label, tokenHash(token), at, createdBy ?? null, Number(agentLink));
  return { id: Number(res.lastInsertRowid), name: label, created_at: at, last_used: null, sessions: 0, token };
}

export function listAccessTokens(linksOnly = false) {
  return db.prepare(`
    SELECT t.id, t.name, t.created_at, t.last_used, t.created_by, u.name AS maker_name, u.role AS maker_role,
           COUNT(CASE WHEN r.status != 'skipped' THEN r.id END) AS sessions
    FROM access_tokens t
    LEFT JOIN users u ON u.id = t.created_by
    LEFT JOIN runs r ON r.started_by_kind = 'mcp' AND r.started_by_id = CAST(t.id AS TEXT)
    WHERE ? = 0 OR t.agent_link = 1
    GROUP BY t.id ORDER BY t.id
  `).all(Number(linksOnly)).map(({ created_by: makerId, maker_name: makerName, maker_role: makerRole, ...r }) => ({
    ...r, sessions: Number(r.sessions), made_by: makerOf(makerId, makerName, makerRole),
  }));
}

export function revokeAccessToken(id) {
  return db.prepare('DELETE FROM access_tokens WHERE id = ?').run(Number(id)).changes > 0;
}

/** The access token a request brings: undefined when it brings none, null when the one it brings is not valid. */
function accessTokenOf(token, linkOnly = false) {
  const row = db.prepare(`SELECT t.id, t.name, t.created_at, t.last_used, t.created_by, u.role AS maker_role
    FROM access_tokens t LEFT JOIN users u ON u.id = t.created_by WHERE t.token_hash = ? AND (? = 0 OR t.agent_link = 1)`).get(tokenHash(token), Number(linkOnly));
  if (!row) return null;
  const { created_by: maker, maker_role: makerRole, ...found } = row;
  if (!makerMayUse(maker, makerRole)) {
    // Its maker is gone (removed by a version from before created_by, say): it goes too, as their sign-ins do.
    if (makerRole == null) db.prepare('DELETE FROM access_tokens WHERE id = ?').run(found.id);
    return null;
  }
  if (!found.last_used || Date.now() - Date.parse(found.last_used) > 60_000) db.prepare('UPDATE access_tokens SET last_used = ? WHERE id = ?').run(now(), found.id);
  return { ...found, created_by: maker };
}

function linkAddress(localPort) {
  const address = webAddress() || (!SERVER_MODE && localPort && `http://127.0.0.1:${localPort}`);
  if (!address) throw new Error('Set the public web address before making an Agent link.');
  return address;
}

export function createAgentLink(name, maker, localPort) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('Give the Agent link a name.');
  const address = linkAddress(localPort);
  const { token, ...row } = createAccessToken('Agent link · ' + name.trim(), maker, true);
  return { ...row, link: `${address}/connect/${token}` };
}

export function manageAgentLinks(req, { action, name, id }) {
  const credential = req.accessToken ?? req.oauthGrant;
  if (!credential || (req.oauthGrant && !hasWriteScope(req.oauthGrant.scope))) throw new Error('Owner write access required.');
  if (action === 'list') return { links: listAccessTokens(true) };
  if (action === 'delete') {
    if (!id) throw new Error('Give the Agent link id.');
    const deleted = db.prepare('DELETE FROM access_tokens WHERE id=? AND agent_link=1').run(id);
    return { deleted: deleted.changes > 0 };
  }
  if (action !== 'create') throw new Error('Unknown Agent link action.');
  // A legacy token with no recorded maker belongs to the original owner.
  const maker = credential.created_by ?? (SERVER_MODE ? mainOwner()?.id : null);
  if (SERVER_MODE && !maker) throw new Error('No owner found for this connection.');
  return createAgentLink(name, maker, req.socket.localPort);
}

// ---------- Wrong passwords and tokens ----------

const WINDOW_MS = 15 * 60_000;

/** Counts failures per address and overall; too many within WINDOW_MS make the address (or everybody) wait. */
function failureLimiter(maxPerAddress, maxOverall) {
  const failures = new Map(); // address -> times of failures
  let overall = [];
  const recent = (times, t) => times.filter((x) => t - x < WINDOW_MS);
  return {
    /** Seconds this address has to wait before trying again (0: it may try now). */
    wait(address, t = Date.now()) {
      overall = recent(overall, t);
      const mine = recent(failures.get(address) ?? [], t);
      if (mine.length) failures.set(address, mine);
      else failures.delete(address);
      const waits = [];
      if (mine.length >= maxPerAddress) waits.push(mine[0] + WINDOW_MS - t);
      if (overall.length >= maxOverall) waits.push(overall[0] + WINDOW_MS - t);
      return waits.length ? Math.max(1, Math.ceil(Math.max(...waits) / 1000)) : 0;
    },
    failed(address, t = Date.now()) {
      failures.set(address, [...recent(failures.get(address) ?? [], t), t]);
      overall.push(t);
    },
    succeeded(address) {
      failures.delete(address);
    },
    reset() {
      failures.clear();
      overall = [];
    },
  };
}

const passwordFailures = failureLimiter(8, 100);
// Counted apart from passwords, so a Claude Code with an old token cannot lock its owner's browser out.
const tokenFailures = failureLimiter(30, 300);

export const loginWait = (address, t) => passwordFailures.wait(address, t);
export const loginFailed = (address, t) => passwordFailures.failed(address, t);
export const loginSucceeded = (address) => passwordFailures.succeeded(address);

export function resetLoginLimits() {
  passwordFailures.reset();
  tokenFailures.reset();
}

// ---------- Routes ----------

/** Reachable without signing in: the sign-in and account pages and their files, the new account APIs, and the health check. */
const OPEN_PATHS = new Set([
  '/login', '/signup', '/api/login', '/api/login/options', '/api/signup', '/api/ping', '/style.css', '/icon.png', '/icon.ico',
  '/js/login.js', '/js/signinPages.js', '/js/agentIcons.js', '/js/theme.js',
  // The moving colours beside the sign-in form.
  '/js/colours.js', '/vendor/paper-shaders/shader-mount.js', '/vendor/paper-shaders/vertex-shader.js',
  '/vendor/paper-shaders/shaders/mesh-gradient.js', '/vendor/paper-shaders/shader-sizing.js', '/vendor/paper-shaders/shader-utils.js',
  // Part 4: GitHub and Google sign-in (src/signinProviders.js) and asking for a reset or sign-in link by email.
  '/api/login/github', '/api/login/google', '/api/login/github/callback', '/api/login/google/callback', '/api/login/email-link',
].map((openPath) => openPath.toLowerCase())); // isOpenPath compares lower-case paths.
/** The invite and reset links: their pages and their own API routes, each open only for the method it has. */
const OPEN_TOKEN_ROUTES = [
  ['GET', /^\/invite\/[^/]+$/],
  ['GET', /^\/reset\/[^/]+$/],
  ['GET', /^\/api\/invites\/[^/]+$/],
  ['POST', /^\/api\/invites\/[^/]+\/accept$/],
  ['GET', /^\/api\/reset\/[^/]+$/],
  ['POST', /^\/api\/reset\/[^/]+$/],
  // "Email me a sign-in link": the page the link opens, and its API.
  ['GET', /^\/login\/link\/[^/]+$/],
  ['GET', /^\/api\/login\/link\/[^/]+$/],
  ['POST', /^\/api\/login\/link\/[^/]+$/],
  // The public About and Privacy pages (src/signinPages.js), only to read: Google's sign-in screen links to them.
  ['GET', /^\/(?:about|privacy)$/],
];
export function isOpenPath(method, requestPath) {
  const p = String(requestPath).replace(/\/+$/, '').toLowerCase() || '/';
  if (OPEN_PATHS.has(p)) return true;
  const verb = String(method).toUpperCase() === 'HEAD' ? 'GET' : String(method).toUpperCase();
  return OPEN_TOKEN_ROUTES.some(([routeMethod, pattern]) => routeMethod === verb && pattern.test(p));
}

const rpcError = (message) => ({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
const TOKEN_HELP = 'Sign in from your client, or make a script token under Settings → Claude Code and send Authorization: Bearer <token>.';

export function appOrigin(req) {
  return SERVER_MODE ? webOrigin() : new URL(`http://${req.hostname}:${req.socket.localPort}`).origin;
}

export function browserSession(req) {
  if (req.headers.authorization !== undefined || (!SERVER_MODE && !isLoopback(req.socket.remoteAddress))) return null;
  return sessionOf(req);
}

export function requireOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin && !(SERVER_MODE ? acceptsOrigin(origin) : origin === appOrigin(req))) {
    return res.status(403).json(imagePath(req.path)
      ? { ...imageVersion, error: 'forbidden', message: 'Forbidden origin.' } : { error: 'Forbidden' });
  }
  next();
}

export function requireBrowser(req, res, next) {
  requireOrigin(req, res, () => {
    req.session = browserSession(req);
    if (!req.session) return res.status(401).json(SERVER_MODE
      ? { error: 'Open the app in your browser and sign in.', sign_in: true }
      : { error: 'Reload Claude Agent Runner in your browser.' });
    next();
  });
}

export function requireOwner(req, res, next) {
  const session = req.session ?? browserSession(req);
  if (session?.role === 'guest') return res.status(403).json({ error: GUEST_REFUSAL, guest: true });
  if (session?.role !== 'owner') return res.status(403).json({ error: OWNER_REFUSAL, owner_only: true });
  req.session = session;
  next();
}

export function bearerChallenge(resource, scope = 'read', error) {
  const metadata = getOAuthProtectedResourceMetadataUrl(resource);
  return `Bearer resource_metadata="${metadata}", scope="${scope}"${error ? `, error="${error}"` : ''}`;
}

export const imagePath = path => /^\/api\/v1\/images(?:\/|$)/i.test(path);
export const imageVersion = { api_version: 'images-v1' };

// Authenticate and remove the private URL before parsing JSON, routing or
// reporting errors. Only link credentials work here, even with a valid cookie.
export function agentLinkRequest(req, res, next) {
  if (!/^\/connect(?:\/|$)/i.test(req.path)) return next();
  const secret = /^\/connect\/([^/]+)\/?$/i.exec(req.path)?.[1];
  req.url = req.originalUrl = MCP_PATH;
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
  if (!SERVER_MODE && !isLoopback(req.socket.remoteAddress)) return res.status(403).end();
  if (req.get('origin') && !acceptsOrigin(req.get('origin'))) return res.status(403).end();
  const address = String(req.ip ?? '');
  const wait = tokenFailures.wait(address);
  if (wait) return res.status(429).set('Retry-After', String(wait)).end();
  const token = secret && accessTokenOf(secret, true);
  if (!token) {
    tokenFailures.failed(address);
    return res.status(404).end();
  }
  tokenFailures.succeeded(address);
  if (['GET', 'HEAD'].includes(req.method) && !/\btext\/event-stream\b/i.test(req.get('accept') ?? '')) {
    return res.type('text/markdown').send(agentLinkGuide(linkAddress(req.socket.localPort), secret));
  }
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return res.status(405).set('Allow', 'GET, POST, DELETE').end();
  req.accessToken = token;
  req.viaAgentLink = true;
  next();
}

export function mountResourceAuth(app) {
  app.use((req, res, next) => {
    // Express ignores case and a trailing slash in route matching.
    const requestPath = req.path.replace(/\/+$/, '').toLowerCase();
    const mcp = requestPath === MCP_PATH;
    if (mcp && req.viaAgentLink) return next();
    const publicApi = requestPath === PUBLIC_API_PATH || requestPath.startsWith(`${PUBLIC_API_PATH}/`);
    if (!mcp && !publicApi) {
      if (!SERVER_MODE && /^Bearer\s+(?:aro_at_|aro_rt_|arc_)/i.test(req.get('authorization') ?? '')) {
        return res.status(401).json({ error: 'This token only opens the MCP server and public API.' });
      }
      return next();
    }
    if (!SERVER_MODE && !isLoopback(req.socket.remoteAddress)) return res.sendStatus(403);
    const pictures = imagePath(requestPath);
    if (pictures && !['GET','POST','DELETE'].includes(req.method)) {
      return res.status(405).set('Allow', 'GET, POST, DELETE').json({ ...imageVersion, error: 'method_not_allowed', message: 'Use GET, POST or DELETE.' });
    }
    if (publicApi && !pictures && req.method !== 'GET') {
      return res.status(405).set('Allow', 'GET').json({ error: 'Method not allowed. This API is read-only; use GET.' });
    }

    const error = (message) => pictures ? { ...imageVersion, error: res.statusCode === 429 ? 'rate_limited' : 'unauthorized', message } : publicApi ? { error: message } : rpcError(message);
    const resource = new URL(mcp ? MCP_PATH : PUBLIC_API_PATH, appOrigin(req));
    const scope = mcp || pictures ? 'read write' : 'read';
    if (req.headers.authorization === undefined) {
      const session = publicApi && browserSession(req);
      if (session) {
        if (pictures && session.role !== 'owner') return res.status(403).json({ ...imageVersion, error: 'forbidden', message: 'Only an Owner can use picture jobs.' });
        req.session = session;
        if (pictures && req.method !== 'GET') return requireOrigin(req, res, next);
        return next();
      }
      return res.set('WWW-Authenticate', bearerChallenge(resource, scope)).status(401)
        .json(error(`This address needs an access token. ${TOKEN_HELP}`));
    }

    const address = String(req.ip ?? '');
    const wait = tokenFailures.wait(address);
    if (wait) return res.status(429).set('Retry-After', String(wait)).json(error('Too many wrong access tokens. Try again in a few minutes.'));
    const bearer = req.get('authorization').match(/^Bearer\s+(\S+)\s*$/i)?.[1];
    if (bearer?.startsWith('aro_at_')) req.oauthGrant = oauthGrantOf(bearer, resource.href);
    else if (bearer) req.accessToken = accessTokenOf(bearer);
    if (req.oauthGrant || req.accessToken) {
      tokenFailures.succeeded(address);
      return next();
    }
    tokenFailures.failed(address);
    return res.set('WWW-Authenticate', bearerChallenge(resource, scope, 'invalid_token')).status(401)
      .json(error(`This access token is not valid. ${TOKEN_HELP}`));
  });
}

// The login page may resume the app's own authorization endpoint after checking the password.
export function authorizeReturn(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  const base = 'https://app.invalid';
  const url = URL.parse(value, base);
  return url?.origin === base && url.pathname === '/oauth/authorize' ? url.pathname + url.search : null;
}

const waitText = (wait) => {
  const minutes = Math.ceil(wait / 60);
  return `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
};

export function passwordWait(res, wait) {
  return res.status(429).json({ error: waitText(wait) });
}

/**
 * The signed-in person's own password, typed again to confirm a change: a new email or password, the main owner's first
 * email, proving it (src/accountRoutes.js). A wrong one counts with the wrong passwords at sign-in, so a stolen session
 * can't keep guessing it here instead. Answers null when it is right, else the status and the words to answer with.
 */
export function ownPasswordRefusal(req, user, password, wrong = 'The current password is not right.') {
  const address = String(req.ip ?? '');
  const wait = loginWait(address);
  if (wait) return { status: 429, error: waitText(wait) };
  if (user && verifyPassword(password, user.password_hash)) return null;
  // Nothing typed is no guess: a page that did not ask for the password costs no try.
  if (typeof password === 'string' && password) loginFailed(address);
  return { status: 400, error: wrong };
}

export function sendLogin(req, res, user, continuation = null, guest = false, cookies = []) {
  const token = guest ? createSession(req, { role: 'guest' }) : createUserSession(req, user);
  return res.set('Set-Cookie', [sessionCookie(token, req), ...cookies]).json({
    ok: true,
    ...(continuation && { continue: continuation }),
    needs_email: guest ? false : personInfo(user).needs_email,
  });
}

/** Adds account sign-in and protects the web app. Internal agent memory routes have their own local credentials. */
export function mountAuth(app) {
  app.use('/.well-known', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.get('/login', (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'strict-origin' });
    if (sessionOf(req)) return res.redirect(302, authorizeReturn(req.query.continue) ?? '/');
    res.sendFile(path.join(APP_ROOT, 'public', 'login.html'));
  });

  app.post('/api/login', (req, res) => {
    const address = String(req.ip ?? '');
    const wait = loginWait(address);
    if (wait) return passwordWait(res, wait);
    const body = req.body ?? {};
    let user = null;
    let guest = false;
    if (Object.hasOwn(body, 'email')) {
      user = userByEmail(body.email);
      const valid = verifyPassword(body.password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
      if (!valid) user = null;
    } else {
      const owner = mainOwner();
      if (owner && verifyPassword(body.password, owner.password_hash)) user = owner;
      else guest = checkGuestPassword(body.password);
    }
    if (!user && !guest) {
      loginFailed(address);
      return res.status(401).json({ error: 'That password is not right.' });
    }
    // Only an owner's sign-in clears this address's wrong tries. The demo password, a Member's own password and the
    // invite and reset links never do, so none of them can be used to keep guessing an owner's password.
    if (user?.role === 'owner') loginSucceeded(address);
    // GitHub or Google sent this browser here to enter the account's password once (src/signinLinking.js): from now
    // on they sign in to it directly.
    const linked = Boolean(user && finishLink(readCookie(req, LINK_COOKIE), user.id));
    return sendLogin(req, res, user, user?.role === 'owner' ? authorizeReturn(body.continue) : null, guest, linked ? [clearedLinkCookie(req)] : []);
  });

  app.use((req, res, next) => {
    if (req.accessToken || req.oauthGrant || req.session || isOpenPath(req.method, req.path) || req.path.startsWith('/mcp/')) return next();
    const session = browserSession(req);
    if (session) {
      req.session = session;
      return next();
    }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please sign in again.', sign_in: true });
    if (req.method === 'GET') return res.redirect(302, '/login');
    return res.status(401).send('Please sign in.');
  });

  app.post('/api/logout', (req, res) => {
    endSession(req);
    res.set('Set-Cookie', clearedCookie()).json({ ok: true });
  });

  app.post('/api/password', requireOwner, (req, res) => {
    const { current, password } = req.body ?? {};
    const user = userById(req.session.user_id);
    const refusal = ownPasswordRefusal(req, user, current);
    if (refusal) return res.status(refusal.status).json({ error: refusal.error });
    try {
      changeOwnPassword(user.id, password, { keepSessionHash: req.session.token_hash });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    return res.json({ ok: true });
  });
}

export function mountAccessTokenSettings(app) {
  app.get('/api/access-tokens', requireBrowser, requireOwner, (req, res) => res.json(listAccessTokens()));
  app.post('/api/access-tokens', requireBrowser, requireOwner, (req, res) => {
    // The web version keeps who made every token, so one nobody could remove later is refused.
    if (SERVER_MODE && req.session.user_id == null) return res.status(403).json({ error: 'Sign in again to make an access token.' });
    try {
      const result = req.body?.agent_link === true
        ? createAgentLink(req.body.name, req.session.user_id, req.socket.localPort)
        : createAccessToken(req.body?.name, req.session.user_id);
      res.set('Cache-Control', 'no-store').json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.delete('/api/access-tokens/:id', requireBrowser, requireOwner, (req, res) =>
    revokeAccessToken(req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'This access token was already removed.' })
  );
}

// ---------- What a guest may do ----------

export const OWNER_REFUSAL = 'Only the owner of this Subcrew can change this.';
export const GUEST_REFUSAL = 'This is a view-only demo login. Nothing can be changed with it.';
/** The only requests that change something a guest may send: signing in or out, and talking to the voice assistant. */
const GUEST_WRITES = new Set(['/api/login', '/api/logout', '/api/login/email-link', '/api/voice/session', '/api/voice/usage', '/api/voice/tool']);
/** An emailed sign-in link works in a browser that has the demo login open, as the password sign-in does. */
const GUEST_SIGN_IN_LINK = /^\/api\/login\/link\/[^/]+$/;
/** Pages and data a guest may not open even to look: downloads, backups, tokens, sign-ins, diagnostics, app connections and credits. */
const GUEST_HIDDEN = [
  /^\/api\/backup/, /^\/api\/projects\/[^/]+\/download/, /^\/api\/access-tokens/, /^\/api\/diagnostics/, /^\/api\/connected-apps/,
  /^\/api\/agents\/[^/]+\/accounts/, /^\/api\/guest-login/, /^\/api\/mcp/, /^\/oauth/, /^\/mcp/,
  // Settings → Sign-in and email: client IDs, secrets' last characters and the mail account (owners only anyway).
  /^\/api\/settings\/(?:sign-in|mail)(?:\/|$)/,
  // feat/agent-credits: what each agent has left (money for the paid ones) is the owner's.
  /^\/api\/credits/,
];
/** Files whose names suggest secrets are not shown to a guest. */
const SECRET_FILE = /(^|[\\/])(\.env[^\\/]*|\.npmrc|\.netrc|id_[a-z0-9]+|[^\\/]*(secret|credential|password|token|private)[^\\/]*|[^\\/]*\.(pem|key|p12|pfx))$/i;

const redactDeep = (value) => typeof value === 'string' ? redact(value)
  : Array.isArray(value) ? value.map(redactDeep)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]))
      : value;

/** Whether a guest may make this request (the voice tool's apply and undo are refused by the voice routes). */
export function guestAllows(method, requestPath, query = {}) {
  const p = String(requestPath).replace(/\/+$/, '').toLowerCase() || '/';
  if (GUEST_HIDDEN.some((pattern) => pattern.test(p))) return false;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase())) return GUEST_WRITES.has(p) || GUEST_SIGN_IN_LINK.test(p);
  if (/^\/api\/projects\/[^/]+\/files$/.test(p) && SECRET_FILE.test(String(query.path ?? ''))) return false;
  return true;
}

/**
 * The guest login (web version): a guest sees the app as the owner does, but changes nothing, opens no downloads,
 * backups, tokens or sign-ins, and every answer has known key and token formats removed.
 */
export function mountGuestLimits(app) {
  app.use((req, res, next) => {
    // A valid token for /api/mcp or /api/v1 (checked by mountResourceAuth) is never a guest's. Any other Authorization
    // header changes nothing here: the session cookie decides, so adding a header cannot get past these limits.
    if (req.accessToken || req.oauthGrant) return next();
    const session = req.session ?? sessionOf(req);
    if (session?.role !== 'guest') return next();
    req.session = session;
    if (!guestAllows(req.method, req.path, req.query)) {
      return req.path.startsWith('/api/') || req.method !== 'GET'
        ? res.status(403).json({ error: GUEST_REFUSAL, guest: true })
        : res.redirect(302, '/');
    }
    const json = res.json.bind(res);
    res.json = (body) => json(redactDeep(body));
    const write = res.write.bind(res);
    res.write = (chunk, ...rest) => write(typeof chunk === 'string' ? redact(chunk) : chunk, ...rest);
    next();
  });
}

export function mountGuestLoginSettings(app) {
  // These routes come before the sign-in gate, so they check the role themselves: only an owner, never a guest or Member.
  app.get('/api/guest-login', requireBrowser, requireOwner, (req, res) => res.set('Cache-Control', 'no-store').json({ on: hasGuestPassword(), signed_in: guestSessionCount() }));
  app.post('/api/guest-login', requireBrowser, requireOwner, (req, res) => res.set('Cache-Control', 'no-store').json({ on: true, password: newGuestPassword() }));
  app.delete('/api/guest-login', requireBrowser, requireOwner, (req, res) => {
    removeGuestPassword();
    res.json({ on: false });
  });
}
