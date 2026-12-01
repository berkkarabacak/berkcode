import crypto from 'node:crypto';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { db, now, transaction } from './db.js';

export const tokenHash = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const randomCredential = () => crypto.randomBytes(32).toString('base64url');
export const OAUTH_SCOPES = ['read', 'write'];
export const hasWriteScope = (scope) => scope.split(' ').includes('write');

const ACCESS_SECONDS = 3600;
const REFRESH_MS = 30 * 86_400_000;
const CONSENT_MS = 10 * 60_000;
const CODE_MS = 2 * 60_000;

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

export function finishConsent(request, sessionHash, { allow, write }) {
  return transaction(() => {
    const at = Date.now();
    const pending = db.prepare(`DELETE FROM oauth_pending WHERE request_hash = ? AND session_hash = ?
      AND expires_at > ? RETURNING client_id, redirect_uri, resource, challenge, state`).get(tokenHash(request), sessionHash, at);
    if (!pending) return null;
    if (!allow) return pending;
    const code = randomCredential();
    db.prepare(`INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, resource, challenge, scope, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tokenHash(code), pending.client_id, pending.redirect_uri, pending.resource,
      pending.challenge, write && new URL(pending.resource).pathname === '/api/mcp' ? 'read write' : 'read', at + CODE_MS);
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
    const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ? AND client_id = ? AND expires_at > ?')
      .get(hash, client.client_id, at);
    const challenge = /^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
      ? crypto.createHash('sha256').update(verifier).digest('base64url') : null;
    if (!row || row.redirect_uri !== redirectUri || row.challenge !== challenge) {
      throw new InvalidGrantError('The code, redirect_uri or PKCE verifier is invalid, or the code has expired.');
    }
    checkResource(row.resource, resource);
    db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(hash);
    const tokens = newTokens(row.scope);
    db.prepare(`INSERT INTO oauth_grants (id, client_id, resource, scope, created_at, access_hash, access_expires_at,
      refresh_hash, refresh_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), row.client_id,
      row.resource, row.scope, now(), tokenHash(tokens.access_token), at + ACCESS_SECONDS * 1000,
      tokenHash(tokens.refresh_token), at + REFRESH_MS);
    return tokens;
  }, 'IMMEDIATE');
}

export function rotateOAuthToken(client, refresh, scopes, resource) {
  const tokens = transaction(() => {
    const at = Date.now();
    const hash = tokenHash(refresh);
    const row = db.prepare('SELECT * FROM oauth_grants WHERE refresh_hash = ? AND client_id = ? AND refresh_expires_at > ?')
      .get(hash, client.client_id, at);
    if (!row) {
      // Reusing a rotated refresh token means that another party may hold the current tokens.
      db.prepare(`DELETE FROM oauth_grants WHERE client_id = ? AND resource = COALESCE(?, resource) AND id IN (
        SELECT grant_id FROM oauth_spent_refresh WHERE token_hash = ? AND expires_at > ?
      )`).run(client.client_id, resource?.href ?? null, hash, at);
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
  const row = db.prepare(`SELECT g.id, c.name, g.scope, g.last_used FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
    WHERE g.access_hash = ? AND g.resource = ? AND g.access_expires_at > ?`).get(tokenHash(token), resource, Date.now());
  if (row && (!row.last_used || Date.now() - Date.parse(row.last_used) > 60_000)) {
    db.prepare('UPDATE oauth_grants SET last_used = ? WHERE id = ?').run(now(), row.id);
  }
  return row;
}

export function revokeOAuthToken(client, { token }) {
  const hash = tokenHash(token);
  db.prepare(`DELETE FROM oauth_grants WHERE client_id = ? AND (access_hash = ? OR refresh_hash = ?
    OR id IN (SELECT grant_id FROM oauth_spent_refresh WHERE token_hash = ?))`).run(client.client_id, hash, hash, hash);
}

export function listOAuthGrants() {
  return db.prepare(`SELECT g.id, c.name, g.scope, g.created_at, g.last_used FROM oauth_grants g
    JOIN oauth_clients c ON c.id = g.client_id WHERE g.refresh_expires_at > ? ORDER BY g.created_at DESC`).all(Date.now());
}

export function disconnectOAuthGrant(id) {
  return db.prepare('DELETE FROM oauth_grants WHERE id = ?').run(id).changes > 0;
}

export function revokeAllOAuthGrants() {
  db.exec('DELETE FROM oauth_grants; DELETE FROM oauth_codes; DELETE FROM oauth_pending;');
}
