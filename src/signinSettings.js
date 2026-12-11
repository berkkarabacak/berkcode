// Settings → Sign-in and email (web version, owners only; sign-in and accounts, part 4): the GitHub and Google sign-in
// apps and the mail server. A secret is saved once and never sent back: the page sees only that it is saved and its
// last 4 characters. Each way in stays off until its keys are saved and an owner turns it on, and email is used only
// while it is set up and on; until then everything works as before (links to copy, no buttons).
import { getSetting, setSetting } from './settings.js';
import { PUBLIC_HOST } from './serverMode.js';
import { webOrigin } from './webAddress.js';
import { requireBrowser, requireOwner, userById } from './auth.js';
import { MailError, sendMail, validMailAddress } from './mail.js';

export const SIGN_IN_PROVIDERS = { github: 'GitHub', google: 'Google' };
const MAIL_DEFAULTS = { smtp_host: 'smtp.gmail.com', smtp_port: '587' };
const MAIL_PROBLEMS = {
  gmail: 'Gmail refused the app password.',
  password: 'The mail server refused the user name or app password.',
  connection: 'The mail server could not be reached.',
  secure: 'A secure connection to the mail server could not be made.',
  sender: 'The mail server refused the sender.',
  recipient: 'The mail server refused the recipient.',
  other: 'The mail server could not send the email.',
};

const httpError = (status, message) => Object.assign(new Error(message), { status });
const printable = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max && /^[\x21-\x7e]+$/.test(value);
const ending = (secret) => (secret && secret.length >= 8 ? secret.slice(-4) : '');

/** The address GitHub or Google sends people back to. It must be entered there exactly like this. */
export const callbackUrl = (provider) => `${webOrigin()}/api/login/${provider}/callback`;

export const providerKeys = (provider) => ({
  clientId: getSetting(`${provider}_client_id`),
  clientSecret: getSetting(`${provider}_client_secret`),
});
const providerReady = (provider) => {
  const { clientId, clientSecret } = providerKeys(provider);
  return Boolean(clientId && clientSecret && webOrigin());
};
/** Whether the sign-in page shows this way in: its keys are saved and an owner turned it on. */
export const providerOn = (provider) => Object.hasOwn(SIGN_IN_PROVIDERS, provider) && Boolean(getSetting(`${provider}_signin`)) && providerReady(provider);

export function mailConfig() {
  const user = getSetting('smtp_user');
  return {
    host: getSetting('smtp_host'),
    port: Number(getSetting('smtp_port')),
    user,
    password: getSetting('smtp_password'),
    from: getSetting('smtp_from') || user,
  };
}
/** Whether the mail server, user name, app password and From address are saved (it may still be off). */
export const mailReady = () => {
  const config = mailConfig();
  return Boolean(config.host && config.port && config.user && config.password && validMailAddress(config.from));
};
/** Whether Subcrew sends invites, reset links and sign-in links by email. */
export const mailOn = () => Boolean(getSetting('mail_on')) && mailReady();

/** The host people know this Subcrew by, for the emails' text. */
export const siteHost = () => {
  try {
    return new URL(webOrigin()).host;
  } catch {
    return PUBLIC_HOST ?? 'Subcrew';
  }
};

let lastMailAttempt;
let mailAttemptGeneration = 0;

function lastMailProblem() {
  if (lastMailAttempt === undefined) {
    try {
      lastMailAttempt = JSON.parse(getSetting('mail_last_attempt') || 'null');
    } catch {
      lastMailAttempt = null;
    }
  }
  if (lastMailAttempt?.ok === false && Number.isFinite(Date.parse(lastMailAttempt.at))
      && Object.values(MAIL_PROBLEMS).includes(lastMailAttempt.reason)) {
    return { ok: false, at: lastMailAttempt.at, reason: lastMailAttempt.reason };
  }
  return null;
}

function mailProblem(error, host) {
  // The SMTP client redacts its detailed error. Only our own fixed wording is kept in settings.
  const words = error instanceof MailError ? error.message : '';
  if (/^(The mail server did not accept the user name and password|Signing in failed)/.test(words)) {
    return host === 'smtp.gmail.com' ? MAIL_PROBLEMS.gmail : MAIL_PROBLEMS.password;
  }
  if (/^Giving the (sender|recipient) failed/.test(words)) {
    return words.startsWith('Giving the sender') ? MAIL_PROBLEMS.sender : MAIL_PROBLEMS.recipient;
  }
  if (/^Starting a secure connection failed|^The certificate of the mail server|^The mail server .*secure connection/.test(words)) {
    return MAIL_PROBLEMS.secure;
  }
  if (/^Connecting failed|^The mail server .*(connection|not found|not be reached|not answer|took too long)/.test(words)) {
    return MAIL_PROBLEMS.connection;
  }
  return MAIL_PROBLEMS.other;
}

function rememberMailAttempt(ok, reason = '') {
  lastMailAttempt = { ok, at: new Date().toISOString(), reason };
  try {
    setSetting('mail_last_attempt', JSON.stringify(lastMailAttempt));
  } catch {
    console.error('Could not save the last email result.');
  }
}

/** Sends one email with the saved settings and records the last completed attempt. */
export async function sendAppMail(message, config = mailConfig()) {
  const generation = mailAttemptGeneration;
  try {
    await sendMail(config, message, { ehloName: PUBLIC_HOST ?? 'localhost' });
  } catch (error) {
    if (generation === mailAttemptGeneration) rememberMailAttempt(false, mailProblem(error, config.host));
    throw error;
  }
  if (generation === mailAttemptGeneration) rememberMailAttempt(true);
}

function settingsView() {
  const provider = (name) => {
    const { clientId, clientSecret } = providerKeys(name);
    return {
      client_id: clientId,
      secret_saved: Boolean(clientSecret),
      secret_ends: ending(clientSecret),
      ready: providerReady(name),
      on: providerOn(name),
      callback: callbackUrl(name),
    };
  };
  const config = mailConfig();
  const lastProblem = lastMailProblem();
  return {
    web_address: webOrigin(),
    github: provider('github'),
    google: provider('google'),
    mail: {
      host: config.host,
      port: config.port,
      user: config.user,
      password_saved: Boolean(config.password),
      password_ends: ending(config.password),
      from: getSetting('smtp_from'),
      ready: mailReady(),
      on: mailOn(),
      ...(lastProblem && { last_problem: lastProblem }),
    },
  };
}

function cleanClientId(provider, value) {
  const id = String(value ?? '').trim();
  if (!printable(id, 200)) throw httpError(400, `Enter the client ID of your ${SIGN_IN_PROVIDERS[provider]} app.`);
  if (provider === 'google' && !/\.apps\.googleusercontent\.com$/i.test(id)) {
    throw httpError(400, 'A Google client ID ends in .apps.googleusercontent.com.');
  }
  return id;
}

function cleanSecret(value, what) {
  const secret = String(value ?? '').trim();
  if (!printable(secret, 512) || secret.length < 8) throw httpError(400, `Enter the ${what}.`);
  return secret;
}

function cleanSwitch(value) {
  if (typeof value !== 'boolean') throw httpError(400, 'Choose on or off.');
  return value;
}

/** A Google app password is shown as four groups of four letters; the spaces are not part of it. */
const cleanMailPassword = (value) => {
  const text = String(value ?? '').trim();
  const password = /^[a-z]{4}( [a-z]{4}){3}$/i.test(text) ? text.replace(/ /g, '') : text;
  if (!password || password.length > 512 || /[\r\n\0]/.test(password)) throw httpError(400, 'Enter the app password.');
  if (password.length < 8) throw httpError(400, 'An app password has at least 8 characters. For Gmail it has 16 letters.');
  return password;
};

function cleanHost(value) {
  const host = String(value ?? '').trim().toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host) && host !== '[::1]' || host.length > 253) {
    throw httpError(400, "Enter the mail server's name, such as smtp.gmail.com.");
  }
  return host;
}

function cleanPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'Enter a port from 1 to 65535.');
  return String(port);
}

const route = (fn) => async (req, res) => {
  try {
    const result = await fn(req, res);
    if (!res.headersSent) res.set('Cache-Control', 'no-store').json(result);
  } catch (err) {
    if (!err.status) {
      console.error('Sign-in and email settings failed:', err.message);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
    res.status(err.status).json({ error: err.message });
  }
};

export function mountSignInSettings(app) {
  const owner = [requireBrowser, requireOwner];
  app.get('/api/settings/sign-in', ...owner, route(() => settingsView()));

  for (const provider of Object.keys(SIGN_IN_PROVIDERS)) {
    const label = SIGN_IN_PROVIDERS[provider];
    app.put(`/api/settings/sign-in/${provider}`, ...owner, route((req) => {
      const body = req.body ?? {};
      const changes = {};
      if (Object.hasOwn(body, 'client_id')) changes[`${provider}_client_id`] = cleanClientId(provider, body.client_id);
      if (Object.hasOwn(body, 'client_secret') && String(body.client_secret ?? '').trim()) {
        changes[`${provider}_client_secret`] = cleanSecret(body.client_secret, `client secret of your ${label} app`);
      }
      const on = Object.hasOwn(body, 'on') ? cleanSwitch(body.on) : null;
      const id = changes[`${provider}_client_id`] ?? getSetting(`${provider}_client_id`);
      const secret = changes[`${provider}_client_secret`] ?? getSetting(`${provider}_client_secret`);
      if (on && !(id && secret)) throw httpError(400, `Save the client ID and client secret of your ${label} app first.`);
      for (const [key, value] of Object.entries(changes)) setSetting(key, value);
      if (on !== null) setSetting(`${provider}_signin`, on);
      return settingsView();
    }));
    app.delete(`/api/settings/sign-in/${provider}`, ...owner, route(() => {
      setSetting(`${provider}_signin`, false);
      setSetting(`${provider}_client_id`, '');
      setSetting(`${provider}_client_secret`, '');
      return settingsView();
    }));
  }

  app.put('/api/settings/mail', ...owner, route((req) => {
    const body = req.body ?? {};
    const changes = {};
    if (Object.hasOwn(body, 'host')) changes.smtp_host = cleanHost(body.host);
    if (Object.hasOwn(body, 'port')) changes.smtp_port = cleanPort(body.port);
    if (Object.hasOwn(body, 'user')) {
      const user = String(body.user ?? '').trim();
      if (!printable(user, 254)) throw httpError(400, 'Enter the user name. For Gmail it is your Gmail address.');
      changes.smtp_user = user;
    }
    if (Object.hasOwn(body, 'password') && String(body.password ?? '').trim()) changes.smtp_password = cleanMailPassword(body.password);
    if (Object.hasOwn(body, 'from')) {
      const from = String(body.from ?? '').trim();
      if (from && !validMailAddress(from)) throw httpError(400, 'Enter a From address such as name@example.com, or leave it empty to use the user name.');
      changes.smtp_from = from;
    }
    const on = Object.hasOwn(body, 'on') ? cleanSwitch(body.on) : null;
    const value = (key) => changes[key] ?? getSetting(key);
    // Else an owner (or a stolen owner session) could send the saved app password to a mail server of their own.
    const moved = ['smtp_host', 'smtp_port', 'smtp_user'].some((key) => Object.hasOwn(changes, key) && String(changes[key]) !== String(getSetting(key)));
    if (moved && getSetting('smtp_password') && !changes.smtp_password) {
      throw httpError(400, 'Enter the app password again to change the mail server, port or user name.');
    }
    const user = value('smtp_user');
    const from = value('smtp_from') || user;
    if (user && !validMailAddress(from)) throw httpError(400, 'Enter a From address such as name@example.com. The user name is not an email address.');
    if (on && !(value('smtp_host') && value('smtp_port') && user && value('smtp_password'))) {
      throw httpError(400, 'Save the mail server, user name and app password first.');
    }
    for (const [key, saved] of Object.entries(changes)) setSetting(key, saved);
    if (on !== null) setSetting('mail_on', on);
    return settingsView();
  }));

  app.delete('/api/settings/mail', ...owner, route(() => {
    setSetting('mail_on', false);
    for (const key of ['smtp_user', 'smtp_password', 'smtp_from']) setSetting(key, '');
    for (const [key, value] of Object.entries(MAIL_DEFAULTS)) setSetting(key, value);
    setSetting('mail_last_attempt', '');
    lastMailAttempt = null;
    // A send that started before removal cannot restore the cleared result.
    mailAttemptGeneration++;
    return settingsView();
  }));

  app.post('/api/settings/mail/test', ...owner, route(async (req) => {
    const to = String(req.body?.to ?? '').trim() || userById(req.session.user_id)?.email || '';
    if (!validMailAddress(to)) throw httpError(400, 'Enter the address to send the test email to.');
    if (!mailReady()) throw httpError(400, 'Save the mail server, user name and app password first.');
    try {
      await sendAppMail({
        to,
        subject: 'Subcrew test email',
        text: `This is a test email from Subcrew at ${siteHost()}.\n\nEmail works. While email is on, Subcrew sends invites, reset links and sign-in links from this address.\n`,
      });
    } catch (err) {
      if (err instanceof MailError) throw httpError(502, err.message);
      throw err;
    }
    return { ok: true, message: `Sent to ${to}. Look in the inbox, and in the spam folder too.` };
  }));
}
