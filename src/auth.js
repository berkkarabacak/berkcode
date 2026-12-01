// Signing in, for the web version (server mode): one shared password for everybody. The password is kept only as a
// scrypt hash; a signed-in browser holds a random session token in a cookie, of which only the SHA-256 is stored.
// Claude Code uses an access token instead, which opens its MCP server (/api/mcp) and the read-only API (/api/v1).
// Wrong passwords and wrong tokens are rate-limited per address and overall.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, now } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { APP_ROOT, DATA_DIR } from './paths.js';
import { PUBLIC_URL, SERVER_MODE } from './serverMode.js';

export const SESSION_COOKIE = 'ar_session';
const SESSION_DAYS = 30;
export const MIN_PASSWORD_LENGTH = 8;
/** Claude Code's MCP server (src/controlMcp.js). In the web version it takes an access token instead of a session. */
export const MCP_PATH = '/api/mcp';
export const PUBLIC_API_PATH = '/api/v1';
const MAX_ACCESS_TOKENS = 20;
/** Where a newly made password is left for the server's administrator (readable by the app's own user only). */
export const INITIAL_PASSWORD_FILE = path.join(DATA_DIR, 'initial-password.txt');

// ---------- The shared password ----------

const SCRYPT = { N: 16384, r: 8, p: 1 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64');
  try {
    const actual = crypto.scryptSync(String(password ?? ''), Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export const hasPassword = () => Boolean(getSetting('access_password_hash'));
export const checkPassword = (password) => verifyPassword(password, getSetting('access_password_hash'));

/**
 * Sets the shared password and signs everybody out, except the session with `keepSessionHash` (the browser that
 * changed it). Claude Code's access tokens are removed too: whoever had the old password may have made one. A
 * password file left from the first start no longer applies, so it is removed.
 */
export function setPassword(password, { keepSessionHash = null } = {}) {
  const value = String(password ?? '');
  if (value.trim().length < MIN_PASSWORD_LENGTH) throw new Error(`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`);
  setSetting('access_password_hash', hashPassword(value));
  if (keepSessionHash) db.prepare('DELETE FROM sessions WHERE token_hash != ?').run(keepSessionHash);
  else db.prepare('DELETE FROM sessions').run();
  db.prepare('DELETE FROM access_tokens').run();
  fs.rmSync(INITIAL_PASSWORD_FILE, { force: true });
}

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

/** At the first start of a server there is no password yet: one is made (see newPassword). Returns its file, or null. */
export function ensurePassword() {
  return hasPassword() ? null : newPassword();
}

// ---------- Sessions ----------

const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const expiry = () => new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();

function readCookie(req, name) {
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

/** Starts a session for a browser that gave the right password. Returns the token for its cookie. */
export function createSession(req) {
  const token = crypto.randomBytes(32).toString('base64url');
  const at = now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(at);
  db.prepare('INSERT INTO sessions(token_hash, created_at, last_seen, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)').run(
    tokenHash(token), at, at, expiry(), String(req.ip ?? ''), String(req.headers?.['user-agent'] ?? '').slice(0, 300)
  );
  return token;
}

/** The session of a request, or null. A session in use is renewed, so people who use the app stay signed in. */
export function sessionOf(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const hash = tokenHash(token);
  const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash);
  if (!row) return null;
  if (row.expires_at < now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    return null;
  }
  if (Date.now() - Date.parse(row.last_seen) > 3_600_000) {
    db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?').run(now(), expiry(), hash);
  }
  return { ...row };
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
// removes every token.

export function createAccessToken(name) {
  if (db.prepare('SELECT COUNT(*) AS n FROM access_tokens').get().n >= MAX_ACCESS_TOKENS) {
    throw new Error(`There are already ${MAX_ACCESS_TOKENS} access tokens. Remove one that is no longer used first.`);
  }
  const label = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Claude Code';
  const token = `arc_${crypto.randomBytes(32).toString('base64url')}`;
  const at = now();
  const res = db.prepare('INSERT INTO access_tokens(name, token_hash, created_at) VALUES (?, ?, ?)').run(label, tokenHash(token), at);
  return { id: Number(res.lastInsertRowid), name: label, created_at: at, last_used: null, sessions: 0, token };
}

export function listAccessTokens() {
  return db.prepare(`
    SELECT t.id, t.name, t.created_at, t.last_used,
           COUNT(CASE WHEN r.status != 'skipped' THEN r.id END) AS sessions
    FROM access_tokens t
    LEFT JOIN runs r ON r.started_by_kind = 'mcp' AND r.started_by_id = CAST(t.id AS TEXT)
    GROUP BY t.id ORDER BY t.id
  `).all().map((r) => ({ ...r, sessions: Number(r.sessions) }));
}

export function revokeAccessToken(id) {
  return db.prepare('DELETE FROM access_tokens WHERE id = ?').run(Number(id)).changes > 0;
}

/** The access token a request brings: undefined when it brings none, null when the one it brings is not valid. */
export function accessTokenOf(req) {
  const m = String(req.headers?.authorization ?? '').match(/^Bearer\s+(\S+)\s*$/i);
  if (!m) return undefined;
  const row = db.prepare('SELECT id, name, created_at, last_used FROM access_tokens WHERE token_hash = ?').get(tokenHash(m[1]));
  if (!row) return null;
  if (!row.last_used || Date.now() - Date.parse(row.last_used) > 60_000) db.prepare('UPDATE access_tokens SET last_used = ? WHERE id = ?').run(now(), row.id);
  return { ...row };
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

/** Reachable without signing in: the sign-in page and what it needs, and the health check. */
const OPEN_PATHS = new Set(['/login', '/api/login', '/api/ping', '/style.css', '/icon.png', '/icon.ico', '/js/login.js']);

const rpcError = (message) => ({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
const TOKEN_HELP = 'Make one in the app under Settings → Claude Code, and give it to Claude Code as the header "Authorization: Bearer <token>".';

/**
 * Adds signing in and out to the app and makes every other page and API call require a session. Claude Code's MCP
 * server (MCP_PATH) and the read-only API (PUBLIC_API_PATH) also take an access token. The memory addresses for agents
 * (/mcp/...) have their own one-time tokens and only answer this machine (src/mcpHttp.js).
 */
export function mountAuth(app) {
  // There is no OAuth here: MCP clients that look for it get a plain "not found" instead of the sign-in page.
  app.use('/.well-known', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.get('/login', (req, res) => {
    if (sessionOf(req)) return res.redirect(302, '/');
    res.set('Cache-Control', 'no-store').sendFile(path.join(APP_ROOT, 'public', 'login.html'));
  });

  app.post('/api/login', (req, res) => {
    const address = String(req.ip ?? '');
    const wait = loginWait(address);
    if (wait) {
      const minutes = Math.ceil(wait / 60);
      return res.status(429).json({ error: `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` });
    }
    if (!checkPassword(req.body?.password)) {
      loginFailed(address);
      return res.status(401).json({ error: 'That password is not right.' });
    }
    loginSucceeded(address);
    res.set('Set-Cookie', sessionCookie(createSession(req), req)).json({ ok: true });
  });

  app.use((req, res, next) => {
    if (OPEN_PATHS.has(req.path) || req.path.startsWith('/mcp/')) return next();
    // Routes ignore case and a trailing slash, so these access checks do too. An access token opens MCP and the
    // read-only API, but no other route.
    const requestPath = req.path.replace(/\/+$/, '').toLowerCase();
    const mcp = requestPath === MCP_PATH;
    const publicApi = requestPath === PUBLIC_API_PATH || requestPath.startsWith(`${PUBLIC_API_PATH}/`);
    if (publicApi && req.method !== 'GET') {
      return res.status(405).set('Allow', 'GET').json({ error: 'Method not allowed. This API is read-only; use GET.' });
    }
    if ((mcp || publicApi) && req.headers.authorization) {
      const address = String(req.ip ?? '');
      const error = (message) => publicApi ? { error: message } : rpcError(message);
      const wait = tokenFailures.wait(address);
      if (wait) return res.status(429).set('Retry-After', String(wait)).json(error('Too many wrong access tokens. Try again in a few minutes.'));
      const token = accessTokenOf(req);
      if (token) {
        tokenFailures.succeeded(address);
        req.accessToken = token;
        return next();
      }
      tokenFailures.failed(address);
      return res.status(401).json(error(`This access token is not valid: it was removed, or the sign-in password was changed. ${TOKEN_HELP}`));
    }
    const session = sessionOf(req);
    if (session) {
      req.session = session;
      return next();
    }
    if (mcp) return res.status(401).json(rpcError(`This address needs an access token. ${TOKEN_HELP}`));
    if (publicApi) return res.status(401).json({ error: `This address needs an access token or a signed-in browser session. ${TOKEN_HELP}` });
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please sign in again.', sign_in: true });
    if (req.method === 'GET') return res.redirect(302, '/login');
    return res.status(401).send('Please sign in.');
  });

  app.post('/api/logout', (req, res) => {
    endSession(req);
    res.set('Set-Cookie', clearedCookie()).json({ ok: true });
  });

  app.post('/api/password', (req, res) => {
    const { current, password } = req.body ?? {};
    if (!checkPassword(current)) return res.status(400).json({ error: 'The current password is not right.' });
    try {
      setPassword(password, { keepSessionHash: req.session.token_hash });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    return res.json({ ok: true });
  });

  // Managing access tokens takes a signed-in browser: a token itself only reaches MCP and the read-only API.
  app.get('/api/access-tokens', (req, res) => res.json(listAccessTokens()));
  app.post('/api/access-tokens', (req, res) => {
    try {
      res.json(createAccessToken(req.body?.name));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.delete('/api/access-tokens/:id', (req, res) =>
    revokeAccessToken(req.params.id) ? res.json({ ok: true }) : res.status(404).json({ error: 'This access token was already removed.' })
  );
}
