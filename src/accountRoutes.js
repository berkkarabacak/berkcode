import { db, now, transaction } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { webOrigin } from './webAddress.js';
import { randomCredential, tokenHash } from './oauthStore.js';
import {
  GUEST_REFUSAL, changeOwnPassword, checkNewPassword, cleanPersonName,
  insertUser, loginFailed, loginWait, mainOwner, normalizeEmail, passwordWait, personInfo,
  requireBrowser, requireOrigin, requireOwner, sendLogin, userByEmail, userById, validEmail, validPersonName,
  verifyPassword, hashPassword,
} from './auth.js';

const INVITE_ERROR = 'This invite has expired or was already used.';
const RESET_ERROR = 'This link has expired or was already used.';
const SIGNUP_ERROR = 'New accounts need an invite from the owner.';
const LAST_OWNER_ERROR = 'Subcrew needs at least one owner.';
const MAIN_OWNER_ERROR = "The main owner of this Subcrew can't be removed or made a Member.";
// Who may join: "Nobody new" ('closed') turns off sign-up and invite links, also links made before.
const CLOSED_INVITE_ERROR = 'Who may join is set to Nobody new. Change it to make an invite link.';
const CLOSED_ERROR = 'This Subcrew is not taking new people right now. Ask the owner.';
const MAIN_OWNER_RESET_ERROR = 'The main owner changes their password under Your account. If they cannot sign in, run node src/cli.js new-password on the server.';
// People → the green dot: a browser of theirs used Subcrew in the last 2 hours. src/auth.js updates last_seen at most hourly.
const recentlySeen = () => new Date(Date.now() - 2 * 3_600_000).toISOString();
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const httpError = (status, message) => Object.assign(new Error(message), { status });

const route = (fn) => (req, res) => {
  try {
    return fn(req, res);
  } catch (err) {
    // Only errors made on purpose carry a status and a message meant for people. Anything else stays in the log.
    if (!err.status) {
      console.error('Account request failed:', err.message);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
    return res.status(err.status).json({ error: err.message });
  }
};

function requirePerson(req, res, next) {
  if (req.session?.role === 'guest') return res.status(403).json({ error: GUEST_REFUSAL, guest: true });
  const user = userById(req.session?.user_id);
  if (!user) return res.status(403).json({ error: GUEST_REFUSAL, guest: true });
  req.user = user;
  next();
}

function checkName(value) {
  const name = cleanPersonName(value);
  if (!validPersonName(name)) throw httpError(400, 'The name needs 1 to 80 characters.');
  return name;
}

function checkEmail(value) {
  const email = normalizeEmail(value);
  if (!validEmail(email)) throw httpError(400, 'Enter a valid email address.');
  return email;
}

function openInviteForEmail(email) {
  return db.prepare('SELECT * FROM invites WHERE email = ? COLLATE NOCASE AND used_at IS NULL AND expires_at > ?').get(email, now());
}

function checkEmailFree(email) {
  if (userByEmail(email)) throw httpError(409, `${email} already has an account.`);
  if (openInviteForEmail(email)) throw httpError(409, `There is already an invite for ${email}. Remove it to make a new link.`);
}

function validToken(req, res, table, message) {
  const address = String(req.ip ?? '');
  const wait = loginWait(address);
  if (wait) {
    passwordWait(res, wait);
    return null;
  }
  const token = String(req.params.token ?? '');
  const row = TOKEN.test(token) ? db.prepare(`SELECT * FROM ${table} WHERE token_hash = ?`).get(tokenHash(token)) : null;
  if (!row && table === 'invites') loginFailed(address);
  if (!row && table === 'reset_links') loginFailed(address);
  if (!row || row.used_at || row.expires_at <= now()) {
    res.status(404).json({ error: message });
    return null;
  }
  // A valid link never clears this address's wrong tries (see the sign-in route in src/auth.js).
  return row;
}

function makeLink(kind) {
  const token = randomCredential();
  return { token, hash: tokenHash(token), path: `/${kind}/${token}` };
}

const signupFailures = new Map();
function signupAllowed(address, at = Date.now()) {
  const recent = (signupFailures.get(address) ?? []).filter((time) => at - time < 3_600_000);
  signupFailures.set(address, recent);
  return recent.length < 5;
}
function signupMade(address, at = Date.now()) {
  signupFailures.set(address, [...(signupFailures.get(address) ?? []), at]);
}

function refuseWhenClosed() {
  if (getSetting('signup_mode') === 'closed') throw httpError(403, CLOSED_ERROR);
}

function meResponse(user) {
  return personInfo(user);
}

export function mountAccountRoutes(app) {
  app.get('/api/login/options', (req, res) => res.set('Cache-Control', 'no-store').json({
    main_owner_needs_email: Boolean(mainOwner() && !mainOwner().email),
    demo: Boolean(getSetting('guest_password_hash')),
    signup: getSetting('signup_mode'),
    github: false,
    google: false,
    mail: false,
  }));

  app.get('/api/me', requireBrowser, (req, res) => {
    if (req.session.role === 'guest') return res.json({ role: 'guest' });
    const user = userById(req.session.user_id);
    if (!user) return res.status(401).json({ error: 'Please sign in again.', sign_in: true });
    res.json(meResponse(user));
  });

  app.patch('/api/me', requireBrowser, requirePerson, route((req, res) => {
    const current = req.user;
    const body = req.body ?? {};
    if (!Object.hasOwn(body, 'name') && !Object.hasOwn(body, 'email')) throw httpError(400, 'Choose a name or email to change.');
    const name = Object.hasOwn(body, 'name') ? checkName(body.name) : current.name;
    const email = Object.hasOwn(body, 'email') ? checkEmail(body.email) : current.email;
    if (current.email && email !== current.email && !verifyPassword(body.current_password, current.password_hash)) {
      throw httpError(400, 'The current password is not right.');
    }
    if (email !== current.email) checkEmailFree(email);
    db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(name, email, current.id);
    res.json(meResponse(userById(current.id)));
  }));

  const changePassword = route((req, res) => {
    const { current, password } = req.body ?? {};
    if (!verifyPassword(current, req.user.password_hash)) throw httpError(400, 'The current password is not right.');
    changeOwnPassword(req.user.id, password, { keepSessionHash: req.session.token_hash });
    res.json({ ok: true });
  });
  app.post('/api/me/password', requireBrowser, requirePerson, changePassword);

  app.get('/api/people', requireBrowser, requireOwner, (req, res) => {
    const at = now();
    const people = db.prepare(`SELECT u.id, u.name, u.email, u.role, u.created_at, u.last_sign_in_at,
      inviter.name AS invited_by_name,
      (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at >= ? AND s.last_seen >= ?) AS signed_in
      FROM users u LEFT JOIN users inviter ON inviter.id = u.invited_by ORDER BY u.id`).all(at, recentlySeen());
    const invites = db.prepare(`SELECT i.id, i.email, i.role, i.created_at, i.expires_at, creator.name AS created_by_name
      FROM invites i LEFT JOIN users creator ON creator.id = i.created_by
      WHERE i.used_at IS NULL AND i.expires_at > ? ORDER BY i.id`).all(at);
    const mainId = Number(mainOwner()?.id);
    res.set('Cache-Control', 'no-store').json({
      people: people.map((person) => ({
        ...person, invited_by_name: person.invited_by_name ?? '', signed_in: Number(person.signed_in), main_owner: Number(person.id) === mainId,
      })),
      invites: invites.map((invite) => ({ ...invite, created_by_name: invite.created_by_name ?? '' })),
      signup_mode: getSetting('signup_mode'),
      me: req.session.user_id,
    });
  });

  app.post('/api/invites', requireBrowser, requireOwner, route((req, res) => {
    const email = checkEmail(req.body?.email);
    const role = req.body?.role;
    if (!['owner', 'member'].includes(role)) throw httpError(400, 'Choose owner or member.');
    if (getSetting('signup_mode') === 'closed') throw httpError(409, CLOSED_INVITE_ERROR);
    checkEmailFree(email);
    if (db.prepare('SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND expires_at > ?').get(now()).n >= 50) {
      throw httpError(400, 'There are already 50 open invites. Remove one before making another.');
    }
    const createdAt = now();
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const link = makeLink('invite');
    const result = db.prepare(`INSERT INTO invites(token_hash, email, role, created_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(link.hash, email, role, req.session.user_id, createdAt, expiresAt);
    res.set('Cache-Control', 'no-store').json({
      id: Number(result.lastInsertRowid), email, role, expires_at: expiresAt, link: webOrigin() + link.path,
    });
  }));

  app.delete('/api/invites/:id', requireBrowser, requireOwner, (req, res) => {
    const removed = db.prepare('DELETE FROM invites WHERE id = ?').run(Number(req.params.id)).changes > 0;
    if (!removed) return res.status(404).json({ error: 'This invite was already removed.' });
    res.json({ ok: true });
  });

  app.patch('/api/people/:id', requireBrowser, requireOwner, route((req, res) => {
    const id = Number(req.params.id);
    const user = userById(id);
    if (!user) throw httpError(404, 'This person is no longer here.');
    const role = req.body?.role;
    if (!['owner', 'member'].includes(role)) throw httpError(400, 'Choose owner or member.');
    if (role === 'member' && user.id === mainOwner()?.id) throw httpError(409, MAIN_OWNER_ERROR);
    if (user.role === 'owner' && role === 'member' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").get().n <= 1) {
      throw httpError(409, LAST_OWNER_ERROR);
    }
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
    res.json(meResponse(userById(id)));
  }));

  app.delete('/api/people/:id', requireBrowser, requireOwner, route((req, res) => {
    const id = Number(req.params.id);
    const user = userById(id);
    if (!user) throw httpError(404, 'This person is no longer here.');
    if (user.id === mainOwner()?.id) throw httpError(409, MAIN_OWNER_ERROR);
    if (user.role === 'owner' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").get().n <= 1) {
      throw httpError(409, LAST_OWNER_ERROR);
    }
    transaction(() => {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM reset_links WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    }, 'IMMEDIATE');
    res.json({ ok: true });
  }));

  app.post('/api/people/:id/reset-link', requireBrowser, requireOwner, route((req, res) => {
    const user = userById(req.params.id);
    if (!user) throw httpError(404, 'This person is no longer here.');
    // A reset link for the main owner would let another owner take over that account and the shared password.
    if (Number(user.id) === Number(mainOwner()?.id)) throw httpError(409, MAIN_OWNER_RESET_ERROR);
    const createdAt = now();
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const link = makeLink('reset');
    transaction(() => {
      db.prepare('DELETE FROM reset_links WHERE user_id = ?').run(user.id);
      db.prepare(`INSERT INTO reset_links(token_hash, user_id, created_by, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?)`).run(link.hash, user.id, req.session.user_id, createdAt, expiresAt);
    }, 'IMMEDIATE');
    res.set('Cache-Control', 'no-store').json({ link: webOrigin() + link.path, expires_at: expiresAt });
  }));

  app.put('/api/signup', requireBrowser, requireOwner, route((req, res) => {
    const mode = req.body?.mode;
    if (!['invite', 'open', 'closed'].includes(mode)) throw httpError(400, 'Choose invite, open or closed.');
    setSetting('signup_mode', mode);
    res.json({ signup_mode: mode });
  }));

  app.get('/api/invites/:token', route((req, res) => {
    refuseWhenClosed();
    const invite = validToken(req, res, 'invites', INVITE_ERROR);
    if (!invite) return;
    const inviter = userById(invite.created_by)?.name ?? 'The owner';
    res.set('Cache-Control', 'no-store').json({ email: invite.email, role: invite.role, inviter, expires_at: invite.expires_at });
  }));

  app.post('/api/invites/:token/accept', requireOrigin, route((req, res) => {
    refuseWhenClosed();
    const invite = validToken(req, res, 'invites', INVITE_ERROR);
    if (!invite) return;
    const name = checkName(req.body?.name);
    const password = checkNewPassword(req.body?.password);
    const at = now();
    const user = transaction(() => {
      if (userByEmail(invite.email)) throw httpError(409, `${invite.email} already has an account.`);
      const created = insertUser({
        email: invite.email, name, role: invite.role, passwordHash: hashPassword(password), invitedBy: invite.created_by,
        at, lastSignInAt: at,
      });
      const used = db.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
        .run(at, created.id, invite.id, at);
      if (used.changes !== 1) throw httpError(404, INVITE_ERROR);
      return created;
    }, 'IMMEDIATE');
    sendLogin(req, res, user);
  }));

  app.get('/api/reset/:token', route((req, res) => {
    const reset = validToken(req, res, 'reset_links', RESET_ERROR);
    if (!reset) return;
    res.set('Cache-Control', 'no-store').json({ email: userById(reset.user_id)?.email ?? null });
  }));

  app.post('/api/reset/:token', requireOrigin, route((req, res) => {
    const reset = validToken(req, res, 'reset_links', RESET_ERROR);
    if (!reset) return;
    const user = userById(reset.user_id);
    if (!user) throw httpError(404, RESET_ERROR);
    const password = checkNewPassword(req.body?.password);
    changeOwnPassword(user.id, password, {
      before: () => {
        const used = db.prepare('UPDATE reset_links SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
          .run(now(), reset.id, now());
        if (used.changes !== 1) throw httpError(404, RESET_ERROR);
      },
    });
    sendLogin(req, res, userById(user.id));
  }));

  app.post('/api/signup', requireOrigin, route((req, res) => {
    if (getSetting('signup_mode') !== 'open') throw httpError(403, SIGNUP_ERROR);
    const address = String(req.ip ?? '');
    if (!signupAllowed(address)) throw httpError(429, 'Too many new accounts from this address. Try again later.');
    const name = checkName(req.body?.name);
    const email = checkEmail(req.body?.email);
    const password = checkNewPassword(req.body?.password);
    if (userByEmail(email)) throw httpError(409, `${email} already has an account.`);
    const at = now();
    const user = insertUser({ email, name, role: 'member', passwordHash: hashPassword(password), at, lastSignInAt: at });
    signupMade(address);
    sendLogin(req, res, user);
  }));
}
