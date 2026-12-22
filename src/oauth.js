import express from 'express';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import {
  InvalidClientMetadataError, InvalidRequestError, InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  appOrigin, browserSession, createSession, MCP_PATH, PUBLIC_API_PATH, requireBrowser, requireOwner, sessionCookie,
} from './auth.js';
import { SERVER_MODE, isLoopback } from './serverMode.js';
import {
  disconnectOAuthGrant, exchangeOAuthCode, finishConsent, getOAuthClient, listOAuthGrants, OAUTH_SCOPES,
  revokeOAuthToken, rotateOAuthToken, saveOAuthClient, startConsent, tokenHash,
} from './oauthStore.js';

const RESOURCE_METADATA = '/.well-known/oauth-protected-resource';
const GRANT_TYPES = ['authorization_code', 'refresh_token'];
const CLIENT_AUTH_METHODS = ['none', 'client_secret_post'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function redirectUrl(value) {
  if (value.length > 2048 || !/^https?:\/\//i.test(value) || /[\\#\s\x00-\x1f\x7f]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?]|$)/i.test(value) ? url : null;
}

function registerClient(client) {
  const { redirect_uris, token_endpoint_auth_method, client_id, client_id_issued_at, client_secret, client_secret_expires_at } = client;
  if (!CLIENT_AUTH_METHODS.includes(token_endpoint_auth_method)) {
    throw new InvalidClientMetadataError('Use token_endpoint_auth_method none or client_secret_post.');
  }
  if (!redirect_uris.length || redirect_uris.length > 10 || redirect_uris.some((uri) => !redirectUrl(uri))) {
    throw new InvalidClientMetadataError('Use HTTPS redirect URIs or HTTP loopback redirects on localhost, 127.0.0.1 or [::1].');
  }
  if (client.grant_types && (!client.grant_types.includes('authorization_code') ||
    client.grant_types.some((grant) => !GRANT_TYPES.includes(grant)))) {
    throw new InvalidClientMetadataError('The supported grant types are authorization_code and refresh_token.');
  }
  if (client.response_types && (client.response_types.length !== 1 || client.response_types[0] !== 'code')) {
    throw new InvalidClientMetadataError('The supported response type is code.');
  }
  const client_name = client.client_name?.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 100) || 'MCP client';
  return saveOAuthClient({
    client_id, client_id_issued_at, client_name, redirect_uris, token_endpoint_auth_method, client_secret, client_secret_expires_at,
    grant_types: GRANT_TYPES, response_types: ['code'],
  });
}

const html = (value) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function consentPage(client, redirect, request, { canWrite, writeChecked }) {
  return '<!doctype html>' +
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Connect to Claude Agent Runner</title><link rel="icon" href="/icon.ico">' +
    '<script src="/js/theme.js"></script><link rel="stylesheet" href="/style.css"></head>' +
    '<body class="oauth-consent-page"><main class="oauth-consent"><img src="/icon.png" alt="" width="52" height="52">' +
    '<h1>' + html(client.client_name) + ' wants to use Claude Agent Runner</h1>' +
    '<p class="muted">You’ll return to <b>' + html(redirect.host) + '</b>.</p>' +
    '<form method="post" action="/oauth/consent"><input type="hidden" name="request" value="' + request + '">' +
    '<fieldset><legend>Permissions</legend>' +
    '<label><input type="checkbox" checked disabled><span>View projects, sessions and usage</span></label>' +
    (canWrite
      ? '<label><input type="checkbox" name="write" value="yes"' + (writeChecked ? ' checked' : '') +
        '><span>Make changes: send messages to agents, stop, undo, create and change projects</span></label>'
      : '<label><input type="checkbox" name="pictures" value="yes"><span>Make changes to picture jobs and references</span></label>' +
        '<p class="muted">Picture write access lets this app spend your subscription’s picture allowance and paid OpenAI API credits.</p>') +
    '</fieldset><div class="oauth-consent-actions"><button type="submit" name="decision" value="cancel">Cancel</button>' +
    '<button type="submit" name="decision" value="allow" class="primary">Allow</button></div></form></main></body></html>';
}

function authorize(client, params, res) {
  const req = res.req;
  const origin = appOrigin(req);
  const resource = params.resource?.href ?? origin + MCP_PATH;
  const mcp = resource === origin + MCP_PATH;
  if (!mcp && resource !== origin + PUBLIC_API_PATH) {
    throw new InvalidTargetError('Use the app’s /api/mcp or /api/v1 resource URL.');
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) || params.state?.length > 1024) {
    throw new InvalidRequestError('Use a valid S256 PKCE challenge and a state of at most 1024 characters.');
  }
  const scopes = params.scopes.filter((scope) => OAUTH_SCOPES.includes(scope));
  const writeChecked = !scopes.length || scopes.includes('write');

  let sessionHash = browserSession(req)?.token_hash;
  if (!sessionHash) {
    if (SERVER_MODE) return res.redirect(302, '/login?' + new URLSearchParams({ continue: req.originalUrl }));
    const token = createSession(req);
    res.set('Set-Cookie', sessionCookie(token, req));
    sessionHash = tokenHash(token);
  }
  const request = startConsent(client, sessionHash, { ...params, resource });
  res.type('html').send(consentPage(client, new URL(params.redirectUri), request, { canWrite: mcp, writeChecked }));
}

function browserRoute(req, res, next) {
  res.set({
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin',
  });
  if (req.headers.authorization !== undefined) return res.status(401).send('Open this authorization request in your browser.');
  next();
}

function ownerAuthorization(req, res, next) {
  if (!browserSession(req)) return next();
  requireOwner(req, res, next);
}

function authorizeGet(req, res, next) {
  if (req.method !== 'GET') return res.set('Allow', 'GET').sendStatus(405);
  const { redirect_uri, client_id } = req.query;
  if (typeof redirect_uri === 'string') {
    const url = redirectUrl(redirect_uri);
    if (!url) return res.status(400).json(new InvalidRequestError('Invalid redirect_uri.').toResponseObject());
    // The SDK allows a variable port on loopback. HTTPS callbacks still require an exact registration match.
    if (url.protocol === 'https:' && LOOPBACK_HOSTS.has(url.hostname) &&
      typeof client_id === 'string' && !getOAuthClient(client_id)?.redirect_uris.includes(redirect_uri)) {
      return res.status(400).json(new InvalidRequestError('Unregistered redirect_uri.').toResponseObject());
    }
  }
  next();
}

function decideConsent(req, res) {
  const { request, decision, write } = req.body ?? {};
  if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(request) || !['allow', 'cancel'].includes(decision)) {
    return res.status(400).send('Open the connection request again and choose Allow or Cancel.');
  }
  const pending = finishConsent(request, req.session.token_hash, { allow: decision === 'allow', write: write === 'yes', pictures: req.body.pictures === 'yes' });
  if (!pending) return res.status(400).send('This connection request has expired or belongs to another browser. Start again from your client.');
  const destination = new URL(pending.redirect_uri);
  // Keep the registered callback’s query parameters and set the authorization response fields.
  destination.searchParams.delete('code');
  destination.searchParams.delete('error');
  destination.searchParams.delete('state');
  if (pending.code) destination.searchParams.set('code', pending.code);
  else destination.searchParams.set('error', 'access_denied');
  if (pending.state !== null) destination.searchParams.set('state', pending.state);
  res.redirect(303, destination.href);
}

const parseClientForm = express.urlencoded({ extended: false });

function clientForm(req, res, next) {
  if (req.method !== 'POST') return next();
  if (!req.is('application/x-www-form-urlencoded') || req.headers.authorization !== undefined) {
    return res.status(400).json(new InvalidRequestError('Send the client ID and any client secret as form fields.').toResponseObject());
  }
  parseClientForm(req, res, (error) => {
    if (error) return next(error);
    const secret = req.body?.client_secret;
    // Let the SDK authenticate the client against the secret hash in its client store.
    if (typeof secret === 'string' && secret) req.body.client_secret = tokenHash(secret);
    next();
  });
}

export function mountOAuth(app) {
  const clientsStore = { getClient: getOAuthClient, registerClient };
  const provider = {
    clientsStore, authorize, exchangeAuthorizationCode: exchangeOAuthCode,
    exchangeRefreshToken: rotateOAuthToken, revokeToken: revokeOAuthToken,
    // Verify PKCE in the same transaction that consumes the code.
    skipLocalPkceValidation: true,
  };
  const oauthTransport = (req, res, next) => {
    if (!SERVER_MODE && !isLoopback(req.socket.remoteAddress)) return res.sendStatus(403);
    const url = new URL(appOrigin(req));
    if (url.protocol !== 'https:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      return res.status(403).json({ error: 'OAuth requires an HTTPS app address.' });
    }
    next();
  };
  const resourceMetadata = (path, scopes) => (req, res) => res.set('Access-Control-Allow-Origin', '*').json({
    resource: appOrigin(req) + path,
    authorization_servers: [appOrigin(req)],
    scopes_supported: scopes,
    bearer_methods_supported: ['header'],
    resource_name: 'Claude Agent Runner',
  });
  app.get([RESOURCE_METADATA, RESOURCE_METADATA + MCP_PATH], oauthTransport, resourceMetadata(MCP_PATH, OAUTH_SCOPES));
  app.get(RESOURCE_METADATA + PUBLIC_API_PATH, oauthTransport, resourceMetadata(PUBLIC_API_PATH, OAUTH_SCOPES));
  app.get('/.well-known/oauth-authorization-server', oauthTransport, (req, res) => {
    const issuer = appOrigin(req);
    res.set('Access-Control-Allow-Origin', '*').json({
      issuer,
      authorization_endpoint: issuer + '/oauth/authorize',
      token_endpoint: issuer + '/oauth/token',
      registration_endpoint: issuer + '/oauth/register',
      revocation_endpoint: issuer + '/oauth/revoke',
      response_types_supported: ['code'],
      grant_types_supported: GRANT_TYPES,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
      revocation_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
      scopes_supported: OAUTH_SCOPES,
    });
  });

  app.use('/oauth', oauthTransport, (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    next();
  });
  // Keep the client credential usable for the lifetime of a grant with sliding refresh expiry.
  app.use('/oauth/register', clientRegistrationHandler({ clientsStore, clientSecretExpirySeconds: 0 }));
  app.use('/oauth/authorize', browserRoute, authorizeGet, ownerAuthorization, authorizationHandler({ provider }));
  app.post('/oauth/consent', browserRoute, requireBrowser, requireOwner, express.urlencoded({ extended: false, limit: '4kb' }), decideConsent);
  app.use('/oauth/token', clientForm, tokenHandler({ provider }));
  app.use('/oauth/revoke', clientForm, revocationHandler({ provider }));
  app.use('/oauth', (err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status === 413 ? 413 : err.status >= 400 && err.status < 500 ? 400 : 500;
    res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
  });

  app.get('/api/connected-apps', requireBrowser, requireOwner, (req, res) => res.set('Cache-Control', 'no-store').json(listOAuthGrants()));
  app.delete('/api/connected-apps/:id', requireBrowser, requireOwner, (req, res) => disconnectOAuthGrant(req.params.id)
    ? res.json({ ok: true }) : res.status(404).json({ error: 'This app is already disconnected.' }));
}
