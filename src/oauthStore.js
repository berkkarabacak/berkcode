import crypto from 'node:crypto';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { db, now, transaction } from './db.js';
import { SERVER_MODE } from './serverMode.js';

export const tokenHash = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const randomCredential = () => crypto.randomBytes(32).toString('base64url');
export const OAUTH_SCOPES = ['read', 'write'];
export const hasWriteScope = (scope) => scope.split(' ').includes('write');

const ACCESS_SECONDS = 3600;
const REFRESH_MS = 30 * 86_400_000;
const CONSENT_MS = 10 * 60_000;
const CODE_MS = 2 * 60_000;

/**
 * Who made an access token or approved an app connection (created_by, src/db.js), as Settings shows it: null when that
 * was not kept (older ones, and the desktop version), else the person's id, name and role (name and role are null once
 * the person is gone).
 */
export const makerOf = (id, name, role) => id == null ? null : { id: Number(id), name: name ?? null, role: role ?? null };

/**
 * A token or app connection never does more than the person who made it may do now: it works only while they are an
 * owner (only owners make them), as a signed-in browser takes its person's current role. One whose maker was not kept
 * (id null) keeps working; a row read without its created_by (undefined) does not. role: the maker's role now, null if
 * they are gone.
 */
export const makerMayUse = (id, role) => id === null || role === 'owner';

export function getOAuthClient(id) {
  const row = db.prepare('SELECT metadata FROM oauth_clients WHERE id = ?').get(id);
  return row && JSON.parse(row.metadata);
}

function prune(at) {
  db.prepare('DELETE FROM oauth_pending WHERE expires_at <= ?').run(at);
  db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(at);
  db.prepare('DELETE FROM oauth_grants WHERE refresh_expires_at <= ?').run(at);
  db.prepare('DELETE FROM oauth_spent_refresh WHERE expires_at <= ?').run(at);
}

export function saveOAuthClient(client) {
  const at = Date.now();
  const stored = { ...client, client_secret: client.client_secret && tokenHash(client.client_secret) };
  transaction(() => {
    prune(at);
    // Abandoned registrations do not need to be kept forever.
    db.prepare(`DELETE FROM oauth_clients WHERE last_seen <= ?
      AND id NOT IN (SELECT client_id FROM oauth_pending)
      AND id NOT IN (SELECT client_id FROM oauth_codes)
      AND id NOT IN (SELECT client_id FROM oauth_grants)`).run(at - REFRESH_MS);
    db.prepare('INSERT INTO oauth_clients (id, name, metadata, last_seen) VALUES (?, ?, ?, ?)')
      .run(client.client_id, client.client_name, JSON.stringify(stored), at);
  }, 'IMMEDIATE');
  return client;
}

export function startConsent(client, sessionHash, { redirectUri, resource, codeChallenge, state }) {
  const request = randomCredential();
  const at = Date.now();
  transaction(() => {
    prune(at);
    db.prepare('UPDATE oauth_clients SET last_seen = ? WHERE id = ?').run(at, client.client_id);
    db.prepare(`INSERT INTO oauth_pending (request_hash, session_hash, client_id, redirect_uri, resource, challenge, state, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(tokenHash(request), sessionHash, client.client_id, redirectUri, resource, codeChallenge, state ?? null, at + CONSENT_MS);
  }, 'IMMEDIATE');
  return request;
}

export function finishConsent(request, sessionHash, { allow, write, pictures = false }) {
  return transaction(() => {
    const at = Date.now();
    const pending = db.prepare(`DELETE FROM oauth_pending WHERE request_hash = ? AND session_hash = ?
      AND expires_at > ? RETURNING client_id, redirect_uri, resource, challenge, state`).get(tokenHash(request), sessionHash, at);
    if (!pending) return null;
    if (!allow) return pending;
    const code = randomCredential();
    // The owner who approves: the code carries them to the app connection it becomes (none in the desktop version).
    const approvedBy = db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get(sessionHash)?.user_id ?? null;
    // The web version keeps who approved every connection, so one nobody could remove later is refused.
    if (approvedBy === null && SERVER_MODE) return pending;
    db.prepare(`INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, resource, challenge, scope, expires_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(tokenHash(code), pending.client_id, pending.redirect_uri, pending.resource,
      pending.challenge, (new URL(pending.resource).pathname === '/api/mcp' ? write : pictures) ? 'read write' : 'read', at + CODE_MS, approvedBy);
    return { ...pending, code };
  }, 'IMMEDIATE');
}

function newTokens(scope) {
  return { access_token: `aro_at_${randomCredential()}`, token_type: 'Bearer', expires_in: ACCESS_SECONDS,
    refresh_token: `aro_rt_${randomCredential()}`, scope };
}

function checkResource(expected, resource) {
  if (resource && resource.href !== expected) throw new InvalidTargetError('Use the same resource as in the authorization request.');
}

export function exchangeOAuthCode(client, code, verifier, redirectUri, resource) {
  return transaction(() => {
    const at = Date.now();
    const hash = tokenHash(code);
    const row = db.prepare(`SELECT c.*, u.role AS maker_role FROM oauth_codes c LEFT JOIN users u ON u.id = c.created_by
      WHERE c.code_hash = ? AND c.client_id = ? AND c.expires_at > ?`).get(hash, client.client_id, at);
    const challenge = /^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
      ? crypto.createHash('sha256').update(verifier).digest('base64url') : null;
    if (!row || row.redirect_uri !== redirectUri || row.challenge !== challenge) {
      throw new InvalidGrantError('The code, redirect_uri or PKCE verifier is invalid, or the code has expired.');
    }
    checkResource(row.resource, resource);
    if (!makerMayUse(row.created_by, row.maker_role)) {
      throw new InvalidGrantError('The person who approved this connection is no longer an owner here.');
    }
    db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(hash);
    const tokens = newTokens(row.scope);
    db.prepare(`INSERT INTO oauth_grants (id, client_id, resource, scope, created_at, access_hash, access_expires_at,
      refresh_hash, refresh_expires_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), row.client_id,
      row.resource, row.scope, now(), tokenHash(tokens.access_token), at + ACCESS_SECONDS * 1000,
      tokenHash(tokens.refresh_token), at + REFRESH_MS, row.created_by);
    return tokens;
  }, 'IMMEDIATE');
}

export function rotateOAuthToken(client, refresh, scopes, resource) {
  const tokens = transaction(() => {
    const at = Date.now();
    const hash = tokenHash(refresh);
    const row = db.prepare(`SELECT g.*, u.role AS maker_role FROM oauth_grants g LEFT JOIN users u ON u.id = g.created_by
      WHERE g.refresh_hash = ? AND g.client_id = ? AND g.refresh_expires_at > ?`).get(hash, client.client_id, at);
    if (!row) {
      // Reusing a rotated refresh token means that another party may hold the current tokens.
      db.prepare(`DELETE FROM oauth_grants WHERE client_id = ? AND resource = COALESCE(?, resource) AND id IN (
        SELECT grant_id FROM oauth_spent_refresh WHERE token_hash = ? AND expires_at > ?
      )`).run(client.client_id, resource?.href ?? null, hash, at);
      return null;
    }
    if (!makerMayUse(row.created_by, row.maker_role)) {
      // Whoever approved it is gone (removed by a version from before created_by, say): it goes too.
      if (row.maker_role == null) db.prepare('DELETE FROM oauth_grants WHERE id = ?').run(row.id);
      return null;
    }
    checkResource(row.resource, resource);
    const granted = row.scope.split(' ');
    if (scopes && (!scopes.includes('read') || scopes.some((scope) => !granted.includes(scope)))) {
      throw new InvalidScopeError('A refresh can only keep or narrow the granted permissions.');
    }
    const scope = scopes && !scopes.includes('write') ? 'read' : row.scope;
    const next = newTokens(scope);
    db.prepare('INSERT INTO oauth_spent_refresh (token_hash, grant_id, expires_at) VALUES (?, ?, ?)')
      .run(hash, row.id, row.refresh_expires_at);
    db.prepare(`UPDATE oauth_grants SET scope = ?, last_used = ?, access_hash = ?, access_expires_at = ?,
      refresh_hash = ?, refresh_expires_at = ? WHERE id = ?`).run(scope, now(),
      tokenHash(next.access_token), at + ACCESS_SECONDS * 1000, tokenHash(next.refresh_token), at + REFRESH_MS, row.id);
    db.prepare('DELETE FROM oauth_spent_refresh WHERE expires_at <= ?').run(at);
    return next;
  }, 'IMMEDIATE');
  if (!tokens) throw new InvalidGrantError('The refresh token is expired, revoked or invalid.');
  return tokens;
}

export function oauthGrantOf(token, resource) {
  const row = db.prepare(`SELECT g.id, c.name, g.scope, g.last_used, g.created_by, u.role AS maker_role FROM oauth_grants g
    JOIN oauth_clients c ON c.id = g.client_id LEFT JOIN users u ON u.id = g.created_by
    WHERE g.access_hash = ? AND g.resource = ? AND g.access_expires_at > ?`).get(tokenHash(token), resource, Date.now());
  if (!row) return null;
  const { created_by: maker, maker_role: makerRole, ...grant } = row;
  if (!makerMayUse(maker, makerRole)) {
    // Whoever approved it is gone (removed by a version from before created_by, say): it goes too.
    if (makerRole == null) db.prepare('DELETE FROM oauth_grants WHERE id = ?').run(grant.id);
    return null;
  }
  if (!grant.last_used || Date.now() - Date.parse(grant.last_used) > 60_000) {
    db.prepare('UPDATE oauth_grants SET last_used = ? WHERE id = ?').run(now(), grant.id);
  }
  return { ...grant, created_by: maker };
}

export function revokeOAuthToken(client, { token }) {
  const hash = tokenHash(token);
  db.prepare(`DELETE FROM oauth_grants WHERE client_id = ? AND (access_hash = ? OR refresh_hash = ?
    OR id IN (SELECT grant_id FROM oauth_spent_refresh WHERE token_hash = ?))`).run(client.client_id, hash, hash, hash);
}

export function listOAuthGrants() {
  return db.prepare(`SELECT g.id, c.name, g.scope, g.created_at, g.last_used, g.created_by, u.name AS maker_name, u.role AS maker_role
    FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id LEFT JOIN users u ON u.id = g.created_by
    WHERE g.refresh_expires_at > ? ORDER BY g.created_at DESC`).all(Date.now())
    .map(({ created_by: makerId, maker_name: makerName, maker_role: makerRole, ...grant }) => ({
      ...grant, made_by: makerOf(makerId, makerName, makerRole),
    }));
}

export function disconnectOAuthGrant(id) {
  return db.prepare('DELETE FROM oauth_grants WHERE id = ?').run(id).changes > 0;
}

export function revokeAllOAuthGrants() {
  db.exec('DELETE FROM oauth_grants; DELETE FROM oauth_codes; DELETE FROM oauth_pending;');
}
