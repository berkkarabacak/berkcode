// GitHub and Google sign-in (web version; sign-in and accounts, part 4). An owner saves each provider's client ID and
// secret and turns it on in Settings → Sign-in and email (src/signinSettings.js); until then these routes only send the
// browser back to the sign-in page.
//
// The flow is OAuth's authorization code with PKCE. GET /api/login/<provider> sends the browser to GitHub or Google,
// which sends it back to GET /api/login/<provider>/callback. The state value in that address must match this browser's
// cookie (so nobody can finish a sign-in they started for someone else's browser) and a flow this server started in the
// last 10 minutes (kept in memory, used once, with its PKCE verifier and invite).
//
// Accounts are matched only by an email GitHub or Google has verified. The main owner is never matched any other way:
// an owner without an email can't be reached this way at all. A new account is made only from a valid invite for one of
// those emails, or as a Member while "Who may join" is "Anyone with the address". An existing account whose email was
// only typed here (open sign-up, or a changed email) is not signed in to until its email is proven: its password is
// asked for once (src/signinLinking.js), so an account someone made with another person's email can't catch them.
import crypto from 'node:crypto';
import net from 'node:net';
import { db, now, transaction } from './db.js';
import { getSetting } from './settings.js';
import { SERVER_MODE, PUBLIC_URL } from './serverMode.js';
import { tokenHash } from './oauthStore.js';
import {
  NO_PASSWORD, authorizeReturn, cleanPersonName, createUserSession, insertUser, loginFailed, loginWait, mainOwner, normalizeEmail,
  readCookie, sessionCookie, sessionOf, userByEmail, validEmail, validPersonName,
} from './auth.js';
import { SIGN_IN_PROVIDERS, callbackUrl, providerKeys, providerOn } from './signinSettings.js';
import { emailProven, linkCookie, markEmailProven, waitForPassword } from './signinLinking.js';
import { webOrigin } from './webAddress.js';
import { signupAllowed, signupMade } from './accountRoutes.js';

const STATE_COOKIE = 'ar_signin_state';
export const LAST_USED_COOKIE = 'subcrew_last_signin';
const STATE_MS = 10 * 60_000;
const MAX_FLOWS = 10_000;
const MAX_FLOWS_PER_ADDRESS = 20;
const TIMEOUT_MS = 10_000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

// Tests point the provider addresses at a fake GitHub and Google on this machine. Only a loopback http address is taken.
const TEST_BASE = /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(process.env.RUNNER_TEST_SIGNIN_PROVIDERS ?? '')
  ? process.env.RUNNER_TEST_SIGNIN_PROVIDERS : null;
const at = (real, test) => (TEST_BASE ? `${TEST_BASE}${test}` : real);

class ProviderError extends Error {}

const short = (value) => String(value ?? '').slice(0, 60).replace(/[^\w.-]/g, '');

async function getJson(url, headers) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Subcrew', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error',
  });
  if (!response.ok) throw new ProviderError(`${new URL(url).pathname} answered ${response.status}`);
  return response.json();
}

const PROVIDERS = {
  github: {
    authorize: at('https://github.com/login/oauth/authorize', '/github/authorize'),
    token: at('https://github.com/login/oauth/access_token', '/github/token'),
    scope: 'read:user user:email',
    params: {},
    async profile(accessToken) {
      const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
      const user = await getJson(at('https://api.github.com/user', '/github/user'), headers);
      const list = await getJson(at('https://api.github.com/user/emails', '/github/emails'), headers);
      const verified = (Array.isArray(list) ? list : []).filter((item) => item?.verified === true && typeof item.email === 'string');
      verified.sort((a, b) => Number(b.primary === true) - Number(a.primary === true));
      return { emails: verified.map((item) => item.email), name: String(user?.name || user?.login || '') };
    },
  },
  google: {
    authorize: at('https://accounts.google.com/o/oauth2/v2/auth', '/google/authorize'),
    token: at('https://oauth2.googleapis.com/token', '/google/token'),
    scope: 'openid email profile',
    params: { response_type: 'code', prompt: 'select_account' },
    async profile(accessToken) {
      const info = await getJson(at('https://openidconnect.googleapis.com/v1/userinfo', '/google/userinfo'), { Authorization: `Bearer ${accessToken}` });
      const verified = info?.email_verified === true || info?.email_verified === 'true';
      return { emails: verified && typeof info.email === 'string' ? [info.email] : [], name: String(info?.name || '') };
    },
  },
};

async function exchange(provider, code, verifier) {
  const { clientId, clientSecret } = providerKeys(provider);
  const response = await fetch(PROVIDERS[provider].token, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Subcrew' },
    body: new URLSearchParams({
      client_id: clientId, client_secret: clientSecret, code, redirect_uri: callbackUrl(provider),
      grant_type: 'authorization_code', code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'error',
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.access_token !== 'string' || !data.access_token) {
    throw new ProviderError(`the code was not accepted (${response.status}${data?.error ? ` ${short(data.error)}` : ''})`);
  }
  return data.access_token;
}

// ---------- The flows this server started ----------

const flows = new Map(); // state -> { provider, verifier, invite, continuation, group, expires }

/** Addresses that count together: an IPv6 address by its /64 network, which one home or phone usually has. */
export function addressGroup(ip) {
  const text = String(ip ?? '').toLowerCase();
  const mapped = text.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!net.isIPv6(text)) return text;
  const [head, tail = ''] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = text.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function prune(t = Date.now()) {
  for (const [state, flow] of flows) if (flow.expires <= t) flows.delete(state);
}

/** For tests: forget every started flow. */
export function resetSignInFlows() {
  flows.clear();
}

const secure = (req) => req.secure || (SERVER_MODE && PUBLIC_URL.startsWith('https://'));
const stateCookie = (state, req) =>
  `${STATE_COOKIE}=${state}; Path=/api/login; HttpOnly; SameSite=Lax; Max-Age=${STATE_MS / 1000}${secure(req) ? '; Secure' : ''}`;
const clearedStateCookie = (req) => `${STATE_COOKIE}=; Path=/api/login; HttpOnly; SameSite=Lax; Max-Age=0${secure(req) ? '; Secure' : ''}`;
// "Last used" on the sign-in page: remembered on this browser only, and it says nothing but the way in.
const lastUsedCookie = (provider, req) =>
  `${LAST_USED_COOKIE}=${provider}; Path=/; SameSite=Lax; Max-Age=${365 * 86_400}${secure(req) ? '; Secure' : ''}`;

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

/** Back to the page the person came from, with only a short code for the page to explain (never an email). */
function back(res, code, provider, invite = null) {
  const page = invite && TOKEN.test(invite) ? `/invite/${invite}` : '/login';
  res.redirect(302, `${page}?${new URLSearchParams({ signin_error: code, with: provider })}`);
}

const refusal = (code) => Object.assign(new Error(code), { refusal: code });

// ---------- Matching an account ----------

function nameFor(name, email) {
  const clean = cleanPersonName(name).slice(0, 80);
  return validPersonName(clean) ? clean : email.split('@')[0].slice(0, 80);
}

function acceptInvite(token, emails, name) {
  if (getSetting('signup_mode') === 'closed') throw refusal('closed');
  const invite = db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(tokenHash(token));
  if (!invite || invite.used_at || invite.expires_at <= now()) throw refusal('invite_used');
  const email = normalizeEmail(invite.email);
  if (!emails.includes(email)) throw refusal('invite_mismatch');
  // Someone who already has an account for the invited email is simply signed in; the invite stays as it is.
  const existing = userByEmail(email);
  if (existing) return existing;
  const at = now();
  return transaction(() => {
    if (userByEmail(email)) throw refusal('invite_used');
    const created = insertUser({
      email, name: nameFor(name, email), role: invite.role, passwordHash: NO_PASSWORD, invitedBy: invite.created_by, at, lastSignInAt: at,
      emailProvenAt: at,
    });
    const used = db.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
      .run(at, created.id, invite.id, at);
    if (used.changes !== 1) throw refusal('invite_used');
    return created;
  }, 'IMMEDIATE');
}

const openInviteFor = (emails) => emails.some((email) =>
  db.prepare('SELECT 1 FROM invites WHERE email = ? COLLATE NOCASE AND used_at IS NULL AND expires_at > ?').get(email, now()));

/**
 * The account for these verified emails (primary first): an existing one, one made from the invite, or a new Member
 * while sign-up is open. Throws a refusal with a code for the sign-in page otherwise.
 */
export function accountFor({ emails: given, name }, { invite = null, address = '' } = {}) {
  const emails = [...new Set((given ?? []).map(normalizeEmail).filter(validEmail))];
  if (!emails.length) throw refusal('no_email');
  if (invite) return acceptInvite(invite, emails, name);
  const owner = mainOwner();
  for (const email of emails) {
    const user = userByEmail(email);
    if (!user) continue;
    // Belt and braces: the main owner only by their own email, and only when GitHub or Google verified it.
    if (owner && Number(user.id) === Number(owner.id) && !(owner.email && emails.includes(normalizeEmail(owner.email)))) continue;
    return user;
  }
  const mode = getSetting('signup_mode');
  if (mode === 'closed') throw refusal('closed');
  if (mode !== 'open') throw refusal(openInviteFor(emails) ? 'use_invite' : 'no_account');
  if (!signupAllowed(address)) throw refusal('too_many');
  const at = now();
  const user = insertUser({
    email: emails[0], name: nameFor(name, emails[0]), role: 'member', passwordHash: NO_PASSWORD, at, lastSignInAt: at, emailProvenAt: at,
  });
  signupMade(address);
  return user;
}

// ---------- Routes ----------

function start(provider) {
  return (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const address = String(req.ip ?? '');
    const invite = typeof req.query.invite === 'string' ? req.query.invite : null;
    // The state cookie must be set on the address GitHub or Google sends the browser back to. Once only, so a proxy
    // that hides the address can't make this go round in circles.
    const origin = webOrigin();
    const home = origin ? URL.parse(origin)?.hostname.toLowerCase() : null;
    if (home && String(req.hostname ?? '').toLowerCase() !== home && req.query.moved !== '1') {
      const target = new URL(req.originalUrl, origin);
      target.searchParams.set('moved', '1');
      return res.redirect(302, target.href);
    }
    if (!providerOn(provider)) return back(res, 'off', provider, invite);
    if (invite !== null) {
      // The invite is checked now too, counted like a wrong password, as on the invite page itself.
      if (loginWait(address)) return back(res, 'wait', provider, invite);
      const row = TOKEN.test(invite) ? db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(tokenHash(invite)) : null;
      if (!row) loginFailed(address);
      if (!row || row.used_at || row.expires_at <= now()) return back(res, 'invite_used', provider, invite);
    }
    prune();
    const group = addressGroup(address);
    let mine = 0;
    for (const flow of flows.values()) if (flow.group === group) mine += 1;
    if (flows.size >= MAX_FLOWS || mine >= MAX_FLOWS_PER_ADDRESS) return back(res, 'busy', provider, invite);
    const state = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(48).toString('base64url');
    flows.set(state, {
      provider, verifier, invite, continuation: authorizeReturn(req.query.continue), group, expires: Date.now() + STATE_MS,
    });
    const target = new URL(PROVIDERS[provider].authorize);
    target.search = new URLSearchParams({
      client_id: providerKeys(provider).clientId,
      redirect_uri: callbackUrl(provider),
      scope: PROVIDERS[provider].scope,
      state,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...PROVIDERS[provider].params,
    }).toString();
    res.set('Set-Cookie', stateCookie(state, req)).redirect(302, target.href);
  };
}

function callback(provider) {
  return async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': clearedStateCookie(req) });
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const flow = state ? flows.get(state) : null;
    if (flow) flows.delete(state); // used once, whatever happens next
    if (!flow || flow.provider !== provider || flow.expires <= Date.now() || !sameText(state, readCookie(req, STATE_COOKIE) ?? '')) {
      return back(res, 'state', provider);
    }
    if (typeof req.query.error === 'string') return back(res, 'denied', provider, flow.invite);
    const code = typeof req.query.code === 'string' && req.query.code.length <= 2048 ? req.query.code : '';
    if (!code) return back(res, 'failed', provider, flow.invite);
    if (!providerOn(provider)) return back(res, 'off', provider, flow.invite);
    let user;
    try {
      const profile = await PROVIDERS[provider].profile(await exchange(provider, code, flow.verifier));
      user = accountFor(profile, { invite: flow.invite, address: String(req.ip ?? '') });
    } catch (err) {
      if (err.refusal) return back(res, err.refusal, provider, flow.invite);
      // Only the step that failed is logged: never a code, token or email.
      console.error(`${SIGN_IN_PROVIDERS[provider]} sign-in failed: ${err instanceof ProviderError ? err.message : err?.name ?? 'error'}`);
      return back(res, 'failed', provider, flow.invite);
    }
    if (!emailProven(user)) {
      // This account's email was only typed here, so anyone could have made the account with it. This browser is
      // signed in to it already, or the account's password is entered once on the sign-in page (POST /api/login).
      const signedIn = sessionOf(req);
      if (signedIn?.user_id != null && Number(signedIn.user_id) === Number(user.id)) markEmailProven(user.id);
      else {
        res.append('Set-Cookie', linkCookie(waitForPassword(user.id, provider), req));
        return back(res, 'link_first', provider);
      }
    }
    // Like the invite and reset links, this never clears the address's wrong passwords (see POST /api/login).
    const token = createUserSession(req, user);
    res.set('Set-Cookie', [clearedStateCookie(req), sessionCookie(token, req), lastUsedCookie(provider, req)]);
    res.redirect(302, (user.role === 'owner' && flow.continuation) || '/');
  };
}

export function mountSignInProviders(app) {
  for (const provider of Object.keys(SIGN_IN_PROVIDERS)) {
    app.get(`/api/login/${provider}`, start(provider));
    app.get(`/api/login/${provider}/callback`, callback(provider));
  }
}
