export const DEFAULT_LOGIN_OPTIONS = Object.freeze({
  main_owner_needs_email: false,
  demo: false,
  signup: 'invite',
  github: false,
  google: false,
  mail: false,
});

export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

export function normalizeLoginOptions(value = {}) {
  return {
    main_owner_needs_email: value?.main_owner_needs_email === true,
    demo: value?.demo === true,
    signup: ['invite', 'open', 'closed'].includes(value?.signup) ? value.signup : 'invite',
    github: value?.github === true,
    google: value?.google === true,
    mail: value?.mail === true,
  };
}

export async function requestJson(url, { method = 'GET', body, fetcher = globalThis.fetch } = {}) {
  const response = await fetcher(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `Request failed (${response.status})`), { status: response.status });
  return data;
}

export async function getLoginOptions(fetcher = globalThis.fetch) {
  try {
    return normalizeLoginOptions(await requestJson('/api/login/options', { fetcher }));
  } catch {
    return { ...DEFAULT_LOGIN_OPTIONS };
  }
}

export function signIn({ email, password, continuation }, fetcher = globalThis.fetch) {
  return requestJson('/api/login', {
    method: 'POST',
    fetcher,
    body: {
      ...(email !== undefined && { email }),
      password,
      ...(continuation && { continue: continuation }),
    },
  });
}

export const getInvite = (token, fetcher = globalThis.fetch) =>
  requestJson(`/api/invites/${encodeURIComponent(token)}`, { fetcher });
export const acceptInvite = (token, { name, password }, fetcher = globalThis.fetch) =>
  requestJson(`/api/invites/${encodeURIComponent(token)}/accept`, { method: 'POST', body: { name, password }, fetcher });
export const getReset = (token, fetcher = globalThis.fetch) =>
  requestJson(`/api/reset/${encodeURIComponent(token)}`, { fetcher });
export const resetPassword = (token, password, fetcher = globalThis.fetch) =>
  requestJson(`/api/reset/${encodeURIComponent(token)}`, { method: 'POST', body: { password }, fetcher });
export const createAccount = ({ name, email, password }, fetcher = globalThis.fetch) =>
  requestJson('/api/signup', { method: 'POST', body: { name, email, password }, fetcher });

export function pageRoute(pathname) {
  if (pathname === '/signup') return { page: 'signup', token: '' };
  const match = String(pathname).match(/^\/(invite|reset)\/([^/]+)\/?$/);
  if (!match) return { page: 'login', token: '' };
  try {
    return { page: match[1], token: decodeURIComponent(match[2]) };
  } catch {
    return { page: match[1], token: '' };
  }
}

const lineIcon = (content) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${content}</svg>`;
const icons = {
  github: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
  google: '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z"/><path fill="#FF3D00" d="m6.306 14.691 6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z"/><path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238A11.91 11.91 0 0 1 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z"/><path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303a12.04 12.04 0 0 1-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z"/></svg>',
  eye: lineIcon('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>'),
  arrow: lineIcon('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  back: lineIcon('<path d="M19 12H5M11 18l-6-6 6-6"/>'),
  check: lineIcon('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  x: lineIcon('<path d="M6 6l12 12M18 6 6 18"/>'),
  alert: lineIcon('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>'),
  lock: lineIcon('<rect x="5" y="11" width="14" height="9.5" rx="2"/><path d="M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11"/>'),
  play: lineIcon('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="m10.5 8 4 2.5-4 2.5Z"/><path d="M8 20.5h8"/>'),
  user: lineIcon('<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>'),
  mail: lineIcon('<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m3.5 7 8.5 6 8.5-6"/>'),
};

const or = '<div class="signin-or"><i></i><span>or</span><i></i></div>';
const back = (label = 'Other ways to sign in', id = 'back-signin') =>
  `<button class="signin-back" id="${id}" type="button">${icons.back}${esc(label)}</button>`;

export function oauthHref(provider, continuation = '') {
  const query = continuation ? `?${new URLSearchParams({ continue: continuation })}` : '';
  return `/api/login/${provider}${query}`;
}

function providerButtons(options, continuation) {
  return `${options.github ? `<a class="signin-btn" href="${esc(oauthHref('github', continuation))}">${icons.github}<span>Continue with GitHub</span></a>` : ''}
    ${options.google ? `<a class="signin-btn" href="${esc(oauthHref('google', continuation))}">${icons.google}<span>Continue with Google</span></a>` : ''}`;
}

function errorAlert(error, options = DEFAULT_LOGIN_OPTIONS) {
  if (!error) return '';
  let message;
  if (error.status === 401) {
    message = `<b>That password is not right.</b> ${options.mail ? 'Try again, or get a sign-in link by email.' : 'Try again.'}`;
  } else {
    message = esc(error.status ? error.message : 'The app cannot be reached right now. Check the internet connection and try again.');
  }
  return `<div class="signin-alert" role="alert">${icons.alert}<span>${message}</span></div>`;
}

function emailField(email = '', { locked = false, edit = false, focus = true } = {}) {
  return `<div class="signin-field">
    <div class="signin-label"><label for="email">Email</label></div>
    <div class="signin-input${locked ? ' locked' : ''}">
      <input id="email" name="email" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="you@example.com" value="${esc(email)}" ${locked ? 'readonly' : 'required'} ${focus ? 'autofocus' : ''} />
      ${edit ? '<button class="signin-edit" id="edit-email" type="button">Edit</button>' : ''}
    </div>
  </div>`;
}

function passwordField({ id = 'password', label = 'Password', autocomplete = 'current-password', bad = false, forgot = false, focus = true } = {}) {
  return `<div class="signin-field">
    <div class="signin-label"><label for="${id}">${esc(label)}</label>${forgot ? '<button class="signin-link" id="forgot-password" type="button">Forgot password?</button>' : ''}</div>
    <div class="signin-input${bad ? ' bad' : ''}">
      <input id="${id}" name="password" type="password" autocomplete="${autocomplete}" ${autocomplete === 'new-password' ? 'minlength="8"' : ''} required ${focus ? 'autofocus' : ''} ${bad ? 'aria-invalid="true"' : ''} />
      <button class="signin-eye" type="button" data-password-target="${id}" aria-label="Show password" aria-controls="${id}" aria-pressed="false">${icons.eye}</button>
    </div>
  </div>`;
}

const forgotNote = '<p class="signin-note" id="forgot-note" role="status" hidden>Ask the owner of this Subcrew for a reset link.</p>';
const wrongHint = (error) => error?.status === 401
  ? `<p class="signin-hint">${icons.lock}After 8 wrong tries, this address waits 15 minutes.</p>` : '';

export function passwordHint(valid) {
  return `<p class="signin-hint password-hint${valid ? ' good' : ''}" id="password-hint" aria-live="polite">${icons.check}<span>At least 8 characters${valid ? ': good.' : ''}</span></p>`;
}

function demoBox() {
  return `<button class="signin-demo" id="demo-open" type="button"><span class="signin-demo-icon">${icons.play}</span><span class="signin-demo-text"><b>Here for a demo?</b><span>Open the view-only demo of Subcrew</span></span><span class="signin-demo-go">${icons.arrow}</span></button>`;
}

function accountSwitch(options) {
  return options.signup === 'open'
    ? '<p class="signin-switch">New to Subcrew? <a href="/signup">Create an account</a></p>'
    : '<p class="signin-switch">No account yet? Ask the owner for an invite.</p>';
}

function sharedLink(options) {
  return options.main_owner_needs_email
    ? '<button class="signin-shared-link" id="shared-open" type="button">Sign in with the shared password</button>' : '';
}

export function providerStartHtml({ options, email = '', continuation = '' }) {
  return `<h1 class="signin-title">Sign in to Subcrew</h1>
    <p class="signin-lead">Your AI coding agents, in one place.</p>
    ${providerButtons(options, continuation)}
    ${or}
    <form id="email-form">
      ${emailField(email)}
      <button class="signin-btn primary" type="submit">Continue with email</button>
    </form>
    ${accountSwitch(options)}
    ${sharedLink(options)}
    ${options.demo ? demoBox() : ''}`;
}

export function emailOnlyHtml({ options, email = '', error = null }) {
  const bad = error?.status === 401 || error?.status === 429;
  return `<h1 class="signin-title">Sign in to Subcrew</h1>
    <p class="signin-lead">Use the email and password you got from the owner of this Subcrew.</p>
    <form id="login-form">
      ${errorAlert(error, options)}
      ${emailField(email, { focus: !error })}
      ${passwordField({ bad, forgot: true, focus: Boolean(error) })}
      ${forgotNote}
      ${wrongHint(error)}
      <button class="signin-btn primary" type="submit">Sign in</button>
    </form>
    ${accountSwitch(options)}
    ${sharedLink(options)}
    ${options.demo ? demoBox() : ''}`;
}

export function passwordStepHtml({ options, email, error = null }) {
  const bad = error?.status === 401 || error?.status === 429;
  return `${back()}
    <h1 class="signin-title">Enter your password</h1>
    <p class="signin-lead">Welcome back. One more step.</p>
    <form id="password-form">
      ${errorAlert(error, options)}
      ${emailField(email, { locked: true, edit: true, focus: false })}
      ${passwordField({ bad, forgot: true })}
      ${forgotNote}
      ${wrongHint(error)}
      <button class="signin-btn primary" type="submit">Sign in</button>
    </form>`;
}

export function sharedPasswordHtml({ error = null }) {
  return `${back('Back to sign in')}
    <h1 class="signin-title">Sign in with the shared password</h1>
    <p class="signin-lead">Use the password from the owner of this Subcrew.</p>
    <form id="shared-form">
      ${errorAlert(error)}
      ${passwordField({ label: 'Shared password', bad: error?.status === 401 || error?.status === 429 })}
      <button class="signin-btn primary" type="submit">Sign in</button>
    </form>`;
}

export function demoHtml({ error = null }) {
  return `${back('Back to sign in')}
    <div class="signin-title-row"><h1 class="signin-title">Open the demo</h1><span class="signin-chip view">${icons.eye}View only</span></div>
    <p class="signin-lead">See the real Subcrew with live projects. Nothing you do is saved.</p>
    <form id="demo-form">
      ${errorAlert(error)}
      ${passwordField({ id: 'demo-password', label: 'Demo password', bad: error?.status === 401 || error?.status === 429 })}
      <p class="signin-hint">It is in the message with your demo link.</p>
      <button class="signin-btn primary" type="submit">Open the demo</button>
    </form>
    <ul class="signin-checks">
      <li>${icons.check}<span>Look at every project, chat, plan and the spending page.</span></li>
      <li>${icons.check}<span>Ask the voice assistant anything. It can preview changes; nothing is saved.</span></li>
      <li class="no">${icons.x}<span>Downloads and keys are off.</span></li>
    </ul>`;
}

export function signupHtml({ name = '', email = '', passwordValid = false, error = null }) {
  return `<h1 class="signin-title">Create your account</h1>
    <p class="signin-lead">Start with GitHub or Google, or use your email.</p>
    <form id="signup-form">
      ${errorAlert(error)}
      <div class="signin-field"><div class="signin-label"><label for="name">Your name</label></div><div class="signin-input"><input id="name" name="name" type="text" autocomplete="name" maxlength="80" value="${esc(name)}" required autofocus /></div></div>
      ${emailField(email, { focus: false })}
      ${passwordField({ autocomplete: 'new-password', focus: false })}
      ${passwordHint(passwordValid)}
      <button class="signin-btn primary" type="submit">Create account</button>
    </form>
    <p class="signin-switch">Already have an account? <a href="/login">Sign in</a></p>`;
}

export function signupClosedHtml() {
  return `<h1 class="signin-title">Create your account</h1>
    <p class="signin-lead">New accounts need an invite from the owner.</p>
    <a class="signin-btn" href="/login">${icons.back}<span>Back to sign in</span></a>`;
}

function inviteDuration(expiresAt, now = Date.now()) {
  const days = Math.ceil((Date.parse(expiresAt) - now) / 86_400_000);
  if (!Number.isFinite(days)) return '7 days';
  if (days < 1) return 'less than a day';
  return `${days} day${days === 1 ? '' : 's'}`;
}

function inviteHead(invite, now) {
  const inviter = String(invite.inviter || 'The owner');
  const role = invite.role === 'owner' ? 'Owner' : 'Member';
  return `<div class="signin-inviter"><span class="signin-avatar">${esc(inviter.trim().charAt(0).toUpperCase() || 'O')}</span><span class="signin-who"><b>${esc(inviter)}</b><span>Owner of this Subcrew</span></span></div>
    <h1 class="signin-title">${esc(inviter)} invited you to Subcrew</h1>
    <p class="signin-lead">This invite is for ${esc(invite.email)} and works for ${inviteDuration(invite.expires_at, now)}.</p>
    <div class="signin-rolebox"><span class="signin-chip role">${icons.user}${role}</span><span>${role === 'Owner'
      ? 'You can <b>manage everything</b>, including agents, projects, people, settings and money.'
      : 'You can <b>start agents, chat with them and change projects</b>. Settings and money stay with the owner.'}</span></div>`;
}

export function inviteHtml({ invite, showForm = false, name = '', passwordValid = false, error = null, now = Date.now() }) {
  return `${inviteHead(invite, now)}
    ${errorAlert(error)}
    ${showForm ? `<form id="invite-form">
      <div class="signin-field"><div class="signin-label"><label for="name">Your name</label></div><div class="signin-input"><input id="name" name="name" type="text" autocomplete="name" maxlength="80" value="${esc(name)}" required autofocus /></div></div>
      ${passwordField({ autocomplete: 'new-password', focus: false })}
      ${passwordHint(passwordValid)}
      <button class="signin-btn primary" type="submit">Accept invite</button>
    </form>` : '<button class="signin-btn primary" id="invite-show-form" type="button">Accept with email and a password</button>'}
    <p class="signin-switch">Not you? Just ignore this invite.</p>`;
}

export function resetHtml({ email, passwordValid = false, error = null }) {
  return `<h1 class="signin-title">Choose a new password</h1>
    <p class="signin-lead">Choose a new password for your Subcrew account.</p>
    <form id="reset-form">
      ${errorAlert(error)}
      ${emailField(email, { locked: true, focus: false })}
      ${passwordField({ autocomplete: 'new-password' })}
      ${passwordHint(passwordValid)}
      <button class="signin-btn primary" type="submit">Save new password</button>
    </form>`;
}

export function invalidLinkHtml(kind, message) {
  return `<h1 class="signin-title">${kind === 'invite' ? 'This invite is not available' : 'This link is not available'}</h1>
    <div class="signin-alert" role="alert">${icons.alert}<span>${esc(message)}</span></div>
    <a class="signin-btn" href="/login">${icons.back}<span>Back to sign in</span></a>`;
}

export function checkEmailHtml(email) {
  return `<span class="signin-bigmark">${icons.mail}</span>
    <h1 class="signin-title">Check your email</h1>
    <p class="signin-lead">We sent a sign-in link to <b class="signin-email">${esc(email)}</b>. Open it on this device. It works for 15 minutes.</p>
    <a class="signin-btn" href="/login">${icons.back}<span>Back to sign in</span></a>
    <p class="signin-switch faint">You can send another link in 0:45</p>
    <p class="signin-switch spaced">Nothing came? Look in your spam folder.</p>`;
}

export const loadingHtml = '<p class="signin-lead" role="status">Loading…</p>';
