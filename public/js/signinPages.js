export const DEFAULT_LOGIN_OPTIONS = Object.freeze({
  main_owner_needs_email: false,
  demo: false,
  signup: 'invite',
  github: false,
  google: false,
  mail: false,
});

export const EMAIL_CONFIRMED_NOTICE = 'subcrew-email-confirmed';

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
  if (!response.ok) {
    throw Object.assign(new Error(data.error || `Request failed (${response.status})`), {
      status: response.status, ...(Number.isInteger(data.wait) && { wait: data.wait }),
    });
  }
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
// Part 4: links by email ("Forgot password?" and "Email me a sign-in link") and the page an emailed sign-in link opens.
export const requestEmailLink = ({ email, purpose }, fetcher = globalThis.fetch) =>
  requestJson('/api/login/email-link', { method: 'POST', body: { email, purpose }, fetcher });
export const getSignInLink = (token, fetcher = globalThis.fetch) =>
  requestJson(`/api/login/link/${encodeURIComponent(token)}`, { fetcher });
// The link that proves the main owner's email needs their password too.
export const useSignInLink = (token, password = '', fetcher = globalThis.fetch) =>
  requestJson(`/api/login/link/${encodeURIComponent(token)}`, {
    method: 'POST', body: password ? { current_password: password } : {}, fetcher,
  });

/** "Last used" is remembered on this browser only: a cookie that says nothing but the way in. */
export const LAST_USED_COOKIE = 'subcrew_last_signin';
export function lastUsedFrom(cookie = '') {
  return String(cookie).match(/(?:^|;\s*)subcrew_last_signin=(github|google|email)(?:;|$)/)?.[1] ?? '';
}
export const lastUsedCookie = (way, secure = false) =>
  `${LAST_USED_COOKIE}=${way}; Path=/; SameSite=Lax; Max-Age=31536000${secure ? '; Secure' : ''}`;

const PROVIDER_NAMES = { github: 'GitHub', google: 'Google' };
/** The words for the code GitHub or Google sign-in sends back in ?signin_error= (src/signinProviders.js). */
export function providerErrorText(code, provider) {
  const name = PROVIDER_NAMES[provider] ?? 'GitHub or Google';
  return ({
    off: `Sign-in with ${name} is not turned on here.`,
    busy: 'Too many sign-ins are starting right now. Try again in a few minutes.',
    state: 'That sign-in took too long or was started in another browser. Try again.',
    denied: `You cancelled the sign-in at ${name}. Try again, or use your email.`,
    failed: `${name} did not answer as expected. Try again in a moment.`,
    no_email: `Your ${name} account has no verified email. Verify one at ${name}, or use your email and password.`,
    no_account: `No account here uses the email of your ${name} account. Ask the owner for an invite.`,
    use_invite: `There is an invite for your email. Open the invite link from the owner, then choose Accept with ${name}.`,
    closed: 'This Subcrew is not taking new people right now. Ask the owner.',
    too_many: 'Too many new accounts from this address. Try again later.',
    wait: 'Too many wrong tries from this address. Try again in 15 minutes.',
    invite_used: 'This invite has expired or was already used. Ask the owner for a new one.',
    invite_mismatch: `This invite is for another email. Use the ${name} account with that email, or accept with email and a password.`,
    link_first: `This email already has an account here. Sign in with its password once, and ${name} works from then on.`,
  })[code] ?? `Sign-in with ${name} did not work. Try again.`;
}

export function pageRoute(pathname) {
  if (pathname === '/signup') return { page: 'signup', token: '' };
  const link = String(pathname).match(/^\/login\/link\/([^/]+)\/?$/);
  if (link) {
    try {
      return { page: 'link', token: decodeURIComponent(link[1]) };
    } catch {
      return { page: 'link', token: '' };
    }
  }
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
  mailCheck: lineIcon('<path d="M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h8"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/><path d="m16 19 2 2 4-4"/>'),
  laptop: lineIcon('<path d="M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z"/><path d="M20.054 15.987H3.946"/>'),
  info: lineIcon('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4m0-4h.01"/>'),
};
export const signInIcon = (name) => icons[name];

const or = '<div class="signin-or"><i></i><span>or</span><i></i></div>';
const back = (label = 'Other ways to sign in', id = 'back-signin') =>
  `<button class="signin-back" id="${id}" type="button">${icons.back}${esc(label)}</button>`;

export function oauthHref(provider, continuation = '', invite = '') {
  const params = new URLSearchParams();
  if (continuation) params.set('continue', continuation);
  if (invite) params.set('invite', invite);
  const query = params.toString();
  return `/api/login/${provider}${query ? `?${query}` : ''}`;
}

const lastTag = '<span class="signin-last">Last used</span>';

/**
 * "Continue with", "Sign up with" or "Accept with" GitHub and Google: only those the owner turned on. On the invite page
 * they are buttons: the browser code adds the invite from the address, so the token is never in the markup.
 */
function providerButtons(options, { continuation = '', verb = 'Continue', lastUsed = '', invite = false } = {}) {
  return ['github', 'google'].filter((provider) => options[provider]).map((provider) => {
    const inner = `${icons[provider]}<span>${verb} with ${PROVIDER_NAMES[provider]}</span>${lastUsed === provider ? lastTag : ''}`;
    return invite
      ? `<button class="signin-btn" type="button" data-oauth-provider="${provider}">${inner}</button>`
      : `<a class="signin-btn" href="${esc(oauthHref(provider, continuation))}">${inner}</a>`;
  }).join('\n    ');
}

const emailLinkButton = (options) => options.mail
  ? '<button class="signin-btn plain" id="email-link" type="button">Email me a sign-in link instead</button>' : '';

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

function passwordField({ id = 'password', label = 'Password', autocomplete = 'current-password', bad = false, forgot = false, focus = true, describedBy } = {}) {
  return `<div class="signin-field">
    <div class="signin-label"><label for="${id}">${esc(label)}</label>${forgot ? '<button class="signin-link" id="forgot-password" type="button">Forgot password?</button>' : ''}</div>
    <div class="signin-input${bad ? ' bad' : ''}">
      <input id="${id}" name="password" type="password" autocomplete="${autocomplete}" ${autocomplete === 'new-password' ? 'minlength="8"' : ''} required ${focus ? 'autofocus' : ''} ${bad ? 'aria-invalid="true"' : ''}${describedBy ? ` aria-describedby="${describedBy}"` : ''} />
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

export function providerStartHtml({ options, email = '', continuation = '', lastUsed = '', error = null }) {
  return `<h1 class="signin-title">Sign in to Subcrew</h1>
    <p class="signin-lead">Your AI coding agents, in one place.</p>
    ${errorAlert(error, options)}
    ${providerButtons(options, { continuation, lastUsed })}
    ${or}
    <form id="email-form">
      ${emailField(email, { focus: !error })}
      <button class="signin-btn primary" type="submit">Continue with email${lastUsed === 'email' ? lastTag : ''}</button>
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
      ${emailLinkButton(options)}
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
      ${emailLinkButton(options)}
    </form>`;
}

/** S8: after "Forgot password?" or "Email me a sign-in link". Another link can be asked for after 45 seconds. */
export function resendLine(wait) {
  if (wait > 0) return `You can send another link in ${Math.floor(wait / 60)}:${String(wait % 60).padStart(2, '0')}`;
  return '<button class="signin-resend" id="resend-link" type="button">Send another link</button>';
}

export function checkEmailHtml({ options = DEFAULT_LOGIN_OPTIONS, email, purpose = 'signin', wait = 0, error = null }) {
  return `<span class="signin-bigmark" aria-hidden="true">${icons.mail}</span>
    <h1 class="signin-title">Check your email</h1>
    ${errorAlert(error, options)}
    <p class="signin-lead">We sent ${purpose === 'reset' ? 'a link to choose a new password' : 'a sign-in link'} to <b>${esc(email)}</b>. Open it on this device. It works for 15 minutes.</p>
    <button class="signin-btn" id="back-signin" type="button">${icons.back}<span>Back to sign in</span></button>
    <p class="signin-switch signin-faint" id="resend-line" aria-live="polite">${resendLine(wait)}</p>
    <p class="signin-switch signin-small">Nothing came? Look in your spam folder.</p>`;
}

/**
 * The page an emailed sign-in link opens: signing in needs this button, so a mail scanner can't use the link up. The
 * link that proves the main owner's email asks for their password too (`linkNeedsPassword`).
 */
export function signInLinkHtml({ email, error = null, linkNeedsPassword = false, linkOpenElsewhere = false }) {
  if (linkOpenElsewhere) {
    return `<span class="signin-bigmark">${icons.laptop}</span>
      <h1 class="signin-title">Open this link on your computer</h1>
      <p class="signin-lead">This link works only in the browser where you use Subcrew. Open your email there and click the link again. It still works for 15 minutes.</p>
      <p class="signin-hint">${icons.info}Nothing was changed.</p>`;
  }
  if (linkNeedsPassword) {
    return `<span class="signin-bigmark">${icons.mailCheck}</span>
      <h1 class="signin-title">Confirm your email</h1>
      <p class="signin-lead">Type your Subcrew password once more to confirm <b>${esc(email)}</b>. We ask twice to keep your account safe.</p>
      <form id="link-form">
        ${errorAlert(error)}
        ${passwordField({ label: 'Your Subcrew password', bad: error?.status === 400 || error?.status === 429, describedBy: 'confirm-link-hint' })}
        <p class="signin-hint" id="confirm-link-hint">${icons.info}Not a Gmail, Google or app password.</p>
        <button class="signin-btn primary" type="submit">Confirm my email</button>
      </form>`;
  }
  return `<h1 class="signin-title">Sign in to Subcrew</h1>
    <p class="signin-lead">Sign in as <b>${esc(email)}</b> on this browser.</p>
    <form id="link-form">
      ${errorAlert(error)}
      <button class="signin-btn primary" type="submit">Sign in</button>
    </form>
    <p class="signin-switch">Not you? <a href="/login">Back to sign in</a></p>`;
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

export function signupHtml({ options = DEFAULT_LOGIN_OPTIONS, name = '', email = '', passwordValid = false, error = null }) {
  const providers = options.github || options.google;
  return `<h1 class="signin-title">Create your account</h1>
    <p class="signin-lead">${providers ? 'Start with GitHub or Google, or use your email.' : 'Use your email and a password.'}</p>
    ${providers ? `${providerButtons(options, { verb: 'Sign up' })}${or}` : ''}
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

export function inviteHtml({ invite, options = DEFAULT_LOGIN_OPTIONS, showForm = false, name = '', passwordValid = false, error = null, now = Date.now() }) {
  const providers = !showForm && (options.github || options.google);
  return `${inviteHead(invite, now)}
    ${errorAlert(error)}
    ${providers ? `${providerButtons(options, { invite: true, verb: 'Accept' })}${or}` : ''}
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
      ${email ? emailField(email, { locked: true, focus: false }) : ''}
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

export const loadingHtml = '<p class="signin-lead" role="status">Loading…</p>';
