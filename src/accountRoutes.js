import { db, now, transaction } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { webOrigin } from './webAddress.js';
import { mailReady, providerOn } from './signinSettings.js';
import { randomCredential, tokenHash } from './oauthStore.js';
import { inviteMail, mailOn, resetMail, signInLinkMail, trySendMail } from './accountMail.js';
import { emailProven, markEmailProven } from './signinLinking.js';
import { addressGroup } from './addressGroup.js';
import {
  GUEST_REFUSAL, changeOwnPassword, checkNewPassword, cleanPersonName,
  insertUser, loginFailed, loginWait, mainOwner, normalizeEmail, ownPasswordRefusal, passwordWait, personInfo,
  requireBrowser, requireOrigin, requireOwner, sendLogin, sessionOf, userByEmail, userById, validEmail, validPersonName,
  hashPassword,
} from './auth.js';

const INVITE_ERROR = 'This invite has expired or was already used.';
const RESET_ERROR = 'This link has expired or was already used.';
const SIGN_IN_LINK_ERROR = 'This sign-in link has expired or was already used.';
const NO_MAIL_ERROR = "This Subcrew can't send email. Ask the owner of this Subcrew for a reset link.";
// "Forgot password?" and "Email me a sign-in link" (part 4): a link works for 15 minutes, once. One email address gets at
// most one link every 45 seconds, one network address 10 an hour (an IPv6 /64 network counts as one address), and the
// whole server 100 an hour.
const EMAIL_LINK_MINUTES = 15;
const EMAIL_LINK_GAP_SECONDS = 45;
const MAIN_OWNER_LINK_ERROR = 'This link proves your email. Open it in the browser where you are already signed in to Subcrew.';
const LINK_PASSWORD_ERROR = 'That password is not right.';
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
  if (!row) loginFailed(address);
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

// New accounts per address: 5 an hour, by email and password, GitHub or Google (src/signinProviders.js).
const signupFailures = new Map();
export function signupAllowed(address, at = Date.now()) {
  const recent = (signupFailures.get(address) ?? []).filter((time) => at - time < 3_600_000);
  if (recent.length) signupFailures.set(address, recent);
  else signupFailures.delete(address);
  return recent.length < 5;
}
export function signupMade(address, at = Date.now()) {
  signupFailures.set(address, [...(signupFailures.get(address) ?? []), at]);
}

// ---------- Links by email (part 4) ----------

const lastLinkTo = new Map(); // email -> time of the last link asked for
const lastTestLink = new Map(); // owner's id -> time of their last test sign-in link (Settings → Sign-in and email)
const linksFrom = new Map(); // network address (src/addressGroup.js) -> times
let linksOverall = [];

/** Seconds before `key` can have another link (0: now). `sent` maps keys to the time of their last link. */
function linkWait(sent, key, at) {
  for (const [other, time] of sent) if (at - time >= EMAIL_LINK_GAP_SECONDS * 1000) sent.delete(other);
  const last = sent.get(key);
  return last ? Math.max(1, Math.ceil((last + EMAIL_LINK_GAP_SECONDS * 1000 - at) / 1000)) : 0;
}

function emailLinkAllowed(address, at) {
  const hour = (times) => times.filter((time) => at - time < 3_600_000);
  linksOverall = hour(linksOverall);
  for (const [from, times] of linksFrom) {
    const recent = hour(times);
    if (recent.length) linksFrom.set(from, recent);
    else linksFrom.delete(from);
  }
  return (linksFrom.get(address)?.length ?? 0) < 10 && linksOverall.length < 100;
}

/** For tests: forget the email link limits. */
export function resetEmailLinkLimits() {
  lastLinkTo.clear();
  lastTestLink.clear();
  linksFrom.clear();
  linksOverall = [];
}

const isMainOwner = (user) => Number(user?.id) === Number(mainOwner()?.id);

/**
 * The main owner, while their email is not proven (src/signinLinking.js): Subcrew emails them no reset or sign-in link,
 * since a mistyped or old address would let its reader take over the whole Subcrew. Only their own test sign-in link
 * goes out, sent with their password, and it works only in a browser where they are signed in, with their password.
 */
const mainOwnerUnproven = (user) => isMainOwner(user) && !emailProven(user);
const signedInAs = (req, user) => Number(sessionOf(req)?.user_id) === Number(user.id);

/** The signed-in person's own password, typed again (src/auth.js): a wrong or missing one is refused. */
function checkOwnPassword(req, user, password, wrong) {
  const refusal = ownPasswordRefusal(req, user, password, wrong);
  if (refusal) throw httpError(refusal.status, refusal.error);
}

/** Makes the link and sends it. The answer to the browser never waits for the email, so it says nothing about accounts. */
function emailLink(user, purpose) {
  const createdAt = now();
  const expiresAt = new Date(Date.now() + EMAIL_LINK_MINUTES * 60_000).toISOString();
  const link = makeLink(purpose === 'reset' ? 'reset' : 'login/link');
  transaction(() => {
    if (purpose === 'reset') {
      // A link the person asked for replaces their earlier ones, but not a link an owner made for them.
      db.prepare('DELETE FROM reset_links WHERE user_id = ? AND emailed = 1').run(user.id);
      db.prepare('INSERT INTO reset_links(token_hash, user_id, created_by, created_at, expires_at, emailed) VALUES (?, ?, NULL, ?, ?, 1)')
        .run(link.hash, user.id, createdAt, expiresAt);
    } else {
      db.prepare('DELETE FROM sign_in_links WHERE user_id = ? OR expires_at < ?').run(user.id, createdAt);
      db.prepare('INSERT INTO sign_in_links(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(link.hash, user.id, createdAt, expiresAt);
    }
  }, 'IMMEDIATE');
  const message = purpose === 'reset'
    ? resetMail({ link: webOrigin() + link.path, works: `${EMAIL_LINK_MINUTES} minutes` })
    : signInLinkMail({ link: webOrigin() + link.path });
  return trySendMail(user.email, message, purpose === 'reset' ? 'reset link' : 'sign-in link')
    .then((result) => ({ ...result, expiresAt }));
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
    // Part 4: each is true only while it is set up and an owner turned it on (Settings → Sign-in and email).
    github: providerOn('github'),
    google: providerOn('google'),
    mail: mailOn(),
  }));

  // "Forgot password?" (purpose reset) and "Email me a sign-in link" (purpose signin). The answer is the same whether or
  // not the email has an account here.
  app.post('/api/login/email-link', requireOrigin, route((req, res) => {
    if (!mailOn()) throw httpError(409, NO_MAIL_ERROR);
    const purpose = req.body?.purpose;
    if (!['reset', 'signin'].includes(purpose)) throw httpError(400, 'Choose a reset link or a sign-in link.');
    const email = checkEmail(req.body?.email);
    const at = Date.now();
    const wait = linkWait(lastLinkTo, email, at);
    if (wait) return res.status(429).json({ error: `You can send another link in ${wait} seconds.`, wait });
    const group = addressGroup(req.ip);
    if (!emailLinkAllowed(group, at)) throw httpError(429, 'Too many emails from this address. Try again later.');
    lastLinkTo.set(email, at);
    linksFrom.set(group, [...(linksFrom.get(group) ?? []), at]);
    linksOverall.push(at);
    res.set('Cache-Control', 'no-store').json({ ok: true, wait: EMAIL_LINK_GAP_SECONDS, minutes: EMAIL_LINK_MINUTES });
    // The link is made and sent only after the answer, so the answer takes as long whether or not the email has an account.
    // The main owner gets none while their email is not proven, with the same answer, so nobody can tell; on the server,
    // node src/cli.js new-password stays their way back in.
    setImmediate(() => {
      try {
        const user = userByEmail(email);
        if (user?.email && !mainOwnerUnproven(user)) emailLink(user, purpose);
      } catch (err) {
        console.error(`Could not make the ${purpose === 'reset' ? 'reset' : 'sign-in'} link: ${err.message}`);
      }
    });
  }));

  // Settings → Sign-in and email: an owner emails themselves a sign-in link, to see one arrive. It is how the main owner
  // proves their email: opened in the browser where they are signed in, with their password (see the link routes). It
  // asks for the password too, so a signed-in browser alone sends none.
  app.post('/api/settings/mail/test-link', requireBrowser, requireOwner, requirePerson, route((req, res) => {
    const user = req.user;
    if (!user.email) throw httpError(400, 'Add your email under Your account first.');
    if (!mailReady()) throw httpError(400, 'Save the mail server, user name and app password first.');
    const at = Date.now();
    const wait = linkWait(lastTestLink, user.id, at);
    if (wait) return res.status(429).json({ error: `You can send another link in ${wait} seconds.`, wait });
    checkOwnPassword(req, user, req.body?.current_password);
    lastTestLink.set(user.id, at);
    res.set('Cache-Control', 'no-store');
    return emailLink(user, 'signin').then(({ sent, error, expiresAt }) => (sent
      ? res.json({
        ok: true, message: `Sent to ${user.email}. Open the link in this browser within ${EMAIL_LINK_MINUTES} minutes.`,
        wait: linkWait(lastTestLink, user.id, Date.now()), expires_at: expiresAt,
      })
      : res.status(502).json({ error })));
  }));

  app.get('/api/login/link/:token', route((req, res) => {
    const link = validToken(req, res, 'sign_in_links', SIGN_IN_LINK_ERROR);
    if (!link) return;
    const user = userById(link.user_id);
    if (!user) throw httpError(404, SIGN_IN_LINK_ERROR);
    const needsPassword = mainOwnerUnproven(user);
    res.set('Cache-Control', 'no-store');
    if (needsPassword && !signedInAs(req, user)) {
      return res.json({ needs_password: true, open_elsewhere: true });
    }
    return res.json({ email: user.email, ...(needsPassword && { needs_password: true }) });
  }));

  // The link opens a page with a button, so a mail scanner that only opens links can't use it up.
  app.post('/api/login/link/:token', requireOrigin, route((req, res) => {
    const link = validToken(req, res, 'sign_in_links', SIGN_IN_LINK_ERROR);
    if (!link) return;
    const user = userById(link.user_id);
    if (!user) throw httpError(404, SIGN_IN_LINK_ERROR);
    // A link to the main owner's email that is not proven yet works only where the main owner is signed in, with their
    // password, and proves it there. Whoever else reads that mailbox, or has only their browser, gets nowhere, and the
    // link stays for the right browser.
    if (mainOwnerUnproven(user)) {
      if (!signedInAs(req, user)) throw httpError(403, MAIN_OWNER_LINK_ERROR);
      checkOwnPassword(req, user, req.body?.current_password, LINK_PASSWORD_ERROR);
    }
    const used = db.prepare('UPDATE sign_in_links SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?').run(now(), link.id, now());
    if (used.changes !== 1) throw httpError(404, SIGN_IN_LINK_ERROR);
    // The link went to this email only, so whoever uses it reads that mailbox.
    markEmailProven(user.id);
    sendLogin(req, res, userById(user.id));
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
    // A new email needs the current password. So does the main owner's first one: with a signed-in browser alone,
    // someone could add their own email, prove it and take the whole Subcrew with "Forgot password?".
    if (email !== current.email && (current.email || isMainOwner(current))) checkOwnPassword(req, current, body.current_password);
    if (email !== current.email) checkEmailFree(email);
    // A new email is not proven until a link sent to it is used (src/signinLinking.js).
    const proven = email === current.email ? current.email_proven_at : null;
    db.prepare('UPDATE users SET name = ?, email = ?, email_proven_at = ? WHERE id = ?').run(name, email, proven, current.id);
    res.json(meResponse(userById(current.id)));
  }));

  const changePassword = route((req, res) => {
    const { current, password } = req.body ?? {};
    checkOwnPassword(req, req.user, current);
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
    const answer = { id: Number(result.lastInsertRowid), email, role, expires_at: expiresAt, link: webOrigin() + link.path };
    res.set('Cache-Control', 'no-store');
    if (!mailOn()) return res.json(answer);
    // While email is on, the invite is emailed too. The link is still shown once, to copy if the email does not arrive.
    const inviter = userById(req.session.user_id)?.name;
    return trySendMail(email, inviteMail({ inviter, role, link: answer.link }), 'invite')
      .then(({ sent, error }) => res.json({ ...answer, emailed: sent, ...(error && { email_error: error }) }));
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
    // Everything kept about the person goes with them (the Privacy page says so): their sign-ins, their links, the
    // access tokens and app connections they made (and codes they approved that no app has used yet), and the invites
    // to their email address. Those are the one they joined with, unused or expired ones to the address they use now
    // (while they hold it nobody can be invited to it), and ones from before they joined to the address they joined
    // with, if they have moved on from it (a later one is for whoever uses that address now). Invites and links they
    // made for other people stay. Their name stays on the work they started.
    transaction(() => {
      db.prepare('DELETE FROM access_tokens WHERE created_by = ?').run(id);
      db.prepare('DELETE FROM oauth_grants WHERE created_by = ?').run(id);
      db.prepare('DELETE FROM oauth_codes WHERE created_by = ?').run(id);
      const unused = 'DELETE FROM invites WHERE used_by IS NULL AND email = ? COLLATE NOCASE';
      if (user.email) db.prepare(unused).run(user.email);
      for (const { email } of db.prepare('SELECT email FROM invites WHERE used_by = ?').all(id)) {
        if (email.toLowerCase() !== user.email?.toLowerCase()) db.prepare(`${unused} AND created_at <= ?`).run(email, user.created_at);
      }
      db.prepare('DELETE FROM invites WHERE used_by = ?').run(id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM reset_links WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM sign_in_links WHERE user_id = ?').run(id);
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
    const answer = { link: webOrigin() + link.path, expires_at: expiresAt };
    res.set('Cache-Control', 'no-store');
    if (!mailOn() || !user.email) return res.json(answer);
    return trySendMail(user.email, resetMail({ link: answer.link, works: '24 hours' }), 'reset link')
      .then(({ sent, error }) => res.json({ ...answer, email: user.email, emailed: sent, ...(error && { email_error: error }) }));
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
      // An owner invited this email, so it counts as proven (src/signinLinking.js).
      const created = insertUser({
        email: invite.email, name, role: invite.role, passwordHash: hashPassword(password), invitedBy: invite.created_by,
        at, lastSignInAt: at, emailProvenAt: at,
      });
      const used = db.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
        .run(at, created.id, invite.id, at);
      if (used.changes !== 1) throw httpError(404, INVITE_ERROR);
      return created;
    }, 'IMMEDIATE');
    sendLogin(req, res, user);
  }));

  // An emailed reset link for the main owner works only once their email is proven: Subcrew no longer sends one before
  // that, and one sent earlier (or to an email they have since changed) stops working.
  const heldReset = (reset, user) => Boolean(reset.emailed) && mainOwnerUnproven(user);

  app.get('/api/reset/:token', route((req, res) => {
    const reset = validToken(req, res, 'reset_links', RESET_ERROR);
    if (!reset) return;
    const user = userById(reset.user_id);
    if (user && heldReset(reset, user)) throw httpError(404, RESET_ERROR);
    res.set('Cache-Control', 'no-store').json({ email: user?.email ?? null });
  }));

  app.post('/api/reset/:token', requireOrigin, route((req, res) => {
    const reset = validToken(req, res, 'reset_links', RESET_ERROR);
    if (!reset) return;
    const user = userById(reset.user_id);
    if (!user || heldReset(reset, user)) throw httpError(404, RESET_ERROR);
    const password = checkNewPassword(req.body?.password);
    changeOwnPassword(user.id, password, {
      before: () => {
        const used = db.prepare('UPDATE reset_links SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
          .run(now(), reset.id, now());
        if (used.changes !== 1) throw httpError(404, RESET_ERROR);
      },
    });
    // A link the person asked for went to their email only (an owner's link was shown to the owner as well).
    if (reset.emailed) markEmailProven(user.id);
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
