import { agentIcon } from './agentIcons.js';
import { driftingColours } from './colours.js';
import {
  DEFAULT_LOGIN_OPTIONS, pageRoute, getLoginOptions, signIn, getInvite, acceptInvite, getReset, resetPassword, createAccount,
  providerStartHtml, emailOnlyHtml, passwordStepHtml, sharedPasswordHtml, demoHtml, signupHtml, signupClosedHtml,
  inviteHtml, resetHtml, invalidLinkHtml, loadingHtml,
  // Part 4: GitHub and Google, links by email, and "Last used".
  checkEmailHtml, signInLinkHtml, resendLine, requestEmailLink, getSignInLink, useSignInLink, providerErrorText,
  lastUsedFrom, lastUsedCookie, oauthHref, EMAIL_CONFIRMED_NOTICE,
} from './signinPages.js';

const center = document.querySelector('#signin-center');
const shell = document.querySelector('#signin-shell');
const colours = document.querySelector('#signin-colours');
if (colours?.getClientRects?.().length) driftingColours(colours); // Not on a phone: the picture side is hidden there.
const route = pageRoute(location.pathname);
const params = new URLSearchParams(location.search);
const continuation = params.get('continue') || '';
const LINK_ERROR = 'This sign-in link has expired or was already used.';
const state = {
  options: { ...DEFAULT_LOGIN_OPTIONS },
  view: route.page === 'login' ? 'emailOnly' : 'loading',
  email: '',
  name: '',
  passwordValid: false,
  error: null,
  invite: null,
  reset: null,
  showInviteForm: false,
  lastUsed: lastUsedFrom(document.cookie),
  linkPurpose: 'signin',
  wait: 0,
};
let countdown = null;

// GitHub and Google send people back here with a short code (?signin_error=…&with=github) when sign-in did not work.
const signinError = params.get('signin_error');
if (signinError) {
  state.error = { status: 400, message: providerErrorText(signinError, params.get('with')) };
  params.delete('signin_error');
  params.delete('with');
  history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}${location.hash}`);
}

for (const element of document.querySelectorAll('[data-agent-icon]')) {
  element.innerHTML = agentIcon(element.dataset.agentIcon, { size: 13, label: false });
}

const TITLES = {
  login: ['Sign in', 'Sign in · Subcrew'],
  signup: ['Create an account', 'Create account · Subcrew'],
  invite: ['Accept your invite', 'Your invite · Subcrew'],
  reset: ['Choose a new password', 'Choose a new password · Subcrew'],
  link: ['Sign in', 'Sign in · Subcrew'],
};

function draw({ preservePassword = false, focus = false } = {}) {
  const oldPassword = preservePassword ? center.querySelector('input[type="password"]')?.value ?? '' : '';
  let html;
  if (state.view === 'providerStart') html = providerStartHtml({ ...state, continuation });
  else if (state.view === 'password') html = passwordStepHtml(state);
  else if (state.view === 'shared') html = sharedPasswordHtml(state);
  else if (state.view === 'demo') html = demoHtml(state);
  else if (state.view === 'signup') html = signupHtml(state);
  else if (state.view === 'signupClosed') html = signupClosedHtml();
  else if (state.view === 'invite') html = inviteHtml({ ...state, showForm: state.showInviteForm });
  else if (state.view === 'reset') html = resetHtml(state);
  else if (state.view === 'checkEmail') html = checkEmailHtml({ ...state, purpose: state.linkPurpose });
  else if (state.view === 'link') html = signInLinkHtml(state);
  else if (state.view === 'invalid') html = invalidLinkHtml(route.page, state.error?.message);
  else if (state.view === 'loading') html = loadingHtml;
  else html = emailOnlyHtml(state);
  center.innerHTML = html;
  if (oldPassword && ['emailOnly', 'password'].includes(state.view)) {
    const password = center.querySelector('#password');
    if (password) password.value = oldPassword;
  }
  shell.classList.toggle('compact', state.view === 'signup' || (state.view === 'invite' && state.showInviteForm));
  const confirming = state.view === 'link' && (state.linkNeedsPassword || state.linkOpenElsewhere);
  shell.classList.toggle('signin-confirm-link', Boolean(confirming));
  const confirmationTitle = state.linkOpenElsewhere ? 'Open this link on your computer' : 'Confirm your email';
  const [label, title] = confirming ? [confirmationTitle, `${confirmationTitle} · Subcrew`] : TITLES[route.page] ?? TITLES.login;
  document.querySelector('.signin-left').setAttribute('aria-label', label);
  document.title = title;
  document.querySelector('#signin-host').textContent = confirming
    ? location.host : `${['login', 'link'].includes(route.page) ? 'Signing in to' : 'Joining'} ${location.host}`;
  if (focus) center.querySelector('[autofocus]')?.focus({ preventScroll: true });
}

function stopCountdown() {
  clearInterval(countdown);
  countdown = null;
}

/** S8: "You can send another link in 0:45", then "Send another link". */
function startCountdown() {
  stopCountdown();
  if (state.wait <= 0) return;
  countdown = setInterval(() => {
    state.wait = Math.max(0, state.wait - 1);
    const line = center.querySelector('#resend-line');
    if (line) line.innerHTML = resendLine(state.wait);
    if (state.wait === 0) stopCountdown();
  }, 1000);
}

function show(view) {
  stopCountdown();
  state.view = view;
  state.error = null;
  state.passwordValid = false;
  draw({ focus: true });
}

const startView = () => (state.options.github || state.options.google ? 'providerStart' : 'emailOnly');

function destination(data) {
  return data.continue ?? (route.page === 'login' ? `/${location.hash}` : '/');
}

function rememberWay(way) {
  try {
    document.cookie = lastUsedCookie(way, location.protocol === 'https:');
  } catch {}
}

async function submit(form, action, { way = '' } = {}) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  state.error = null;
  try {
    const data = await action();
    if (way) rememberWay(way);
    if (route.page === 'link' && state.linkNeedsPassword) {
      try { sessionStorage.setItem(EMAIL_CONFIRMED_NOTICE, '1'); } catch {}
      location.replace('/#/settings/sign-in');
      return;
    }
    if (route.page === 'login' && data.needs_email === true) {
      try { sessionStorage.setItem('subcrew-finish-account', '1'); } catch {}
    }
    location.replace(destination(data));
  } catch (error) {
    state.error = error;
    if (error.status === 403 && state.view === 'link' && state.linkNeedsPassword) {
      state.linkOpenElsewhere = true;
    }
    if (error.status === 404 && ['invite', 'reset', 'link'].includes(state.view)) {
      state.error = new Error(state.view === 'invite'
        ? 'This invite has expired or was already used. Ask the owner for a new one.'
        : state.view === 'link' ? LINK_ERROR : 'This link has expired or was already used.');
      state.view = 'invalid';
    }
    draw({ focus: true });
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

/** "Forgot password?" (reset) and "Email me a sign-in link" (signin): the S8 page, whether or not the email has an account. */
async function sendEmailLink(purpose, email, button) {
  if (button) button.disabled = true;
  try {
    const data = await requestEmailLink({ email, purpose });
    state.email = email;
    state.linkPurpose = purpose;
    state.wait = data.wait ?? 45;
    state.error = null;
    state.view = 'checkEmail';
    draw({ focus: true });
    center.querySelector('.signin-title')?.setAttribute('tabindex', '-1');
    center.querySelector('.signin-title')?.focus({ preventScroll: true });
  } catch (error) {
    state.error = error;
    if (error.status === 429 && error.wait) state.wait = error.wait;
    draw({ preservePassword: true, focus: true });
  } finally {
    if (button?.isConnected) button.disabled = false;
    startCountdown();
  }
}

function askForEmail(message) {
  const note = center.querySelector('#forgot-note');
  if (note) {
    note.textContent = message;
    note.hidden = false;
  }
  center.querySelector('#email')?.focus();
}

center.addEventListener('input', (event) => {
  if (event.target.name === 'email') state.email = event.target.value;
  if (event.target.name === 'name') state.name = event.target.value;
  if (event.target.name === 'password' && ['signup', 'invite', 'reset'].includes(state.view)) {
    state.passwordValid = event.target.value.length >= 8;
    const hint = center.querySelector('#password-hint');
    hint.classList.toggle('good', state.passwordValid);
    hint.querySelector('span').textContent = `At least 8 characters${state.passwordValid ? ': good.' : ''}`;
  }
});

center.addEventListener('click', (event) => {
  const eye = event.target.closest('[data-password-target]');
  if (eye) {
    const input = document.getElementById(eye.dataset.passwordTarget);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    eye.setAttribute('aria-pressed', String(show));
    return;
  }
  const provider = event.target.closest('[data-oauth-provider]');
  if (provider) {
    // The invite page: the invite comes from this page's address, never from its markup.
    location.assign(`${oauthHref(provider.dataset.oauthProvider)}?${new URLSearchParams({ invite: route.token })}`);
    return;
  }
  const forgot = event.target.closest('#forgot-password');
  const emailLink = event.target.closest('#email-link');
  if (forgot || emailLink) {
    if (!state.options.mail) {
      center.querySelector('#forgot-note').hidden = false;
      return;
    }
    const email = (center.querySelector('#email')?.value ?? state.email).trim();
    if (!email) return askForEmail(forgot ? 'Enter your email first. We send the link there.' : 'Enter your email first.');
    sendEmailLink(forgot ? 'reset' : 'signin', email, forgot ?? emailLink);
    return;
  }
  const resend = event.target.closest('#resend-link');
  if (resend) {
    sendEmailLink(state.linkPurpose, state.email, resend);
    return;
  }
  if (event.target.closest('#demo-open')) return show('demo');
  if (event.target.closest('#shared-open')) return show('shared');
  if (event.target.closest('#edit-email') || event.target.closest('#back-signin')) return show(startView());
  if (event.target.closest('#invite-show-form')) {
    state.showInviteForm = true;
    state.error = null;
    draw({ focus: true });
  }
});

center.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  const value = (name) => form.querySelector(`[name="${name}"]`)?.value ?? '';
  if (form.id === 'email-form') {
    state.email = value('email').trim();
    show('password');
    return;
  }
  if (form.id === 'login-form' || form.id === 'password-form') {
    state.email = value('email').trim();
    const password = value('password');
    submit(form, () => signIn({ email: state.email, password, continuation }), { way: 'email' });
    return;
  }
  if (form.id === 'shared-form') {
    const password = value('password');
    submit(form, () => signIn({ password, continuation }));
    return;
  }
  if (form.id === 'demo-form') {
    const password = value('password');
    submit(form, () => signIn({ password }));
    return;
  }
  if (form.id === 'signup-form') {
    state.name = value('name').trim();
    state.email = value('email').trim();
    const password = value('password');
    submit(form, () => createAccount({ name: state.name, email: state.email, password }), { way: 'email' });
    return;
  }
  if (form.id === 'invite-form') {
    state.name = value('name').trim();
    const password = value('password');
    submit(form, () => acceptInvite(route.token, { name: state.name, password }), { way: 'email' });
    return;
  }
  if (form.id === 'reset-form') {
    const password = value('password');
    submit(form, () => resetPassword(route.token, password), { way: 'email' });
    return;
  }
  if (form.id === 'link-form') submit(form, () => useSignInLink(route.token, value('password')), { way: 'email' });
});

const invalidText = (page) => (page === 'invite'
  ? 'This invite has expired or was already used. Ask the owner for a new one.'
  : page === 'link' ? LINK_ERROR : 'This link has expired or was already used.');

async function init() {
  if (route.page === 'login') {
    state.options = await getLoginOptions();
    state.view = startView();
    draw({ preservePassword: true, focus: Boolean(state.error) });
    return;
  }
  const providerError = state.error;
  draw();
  if (route.page === 'signup') {
    state.options = await getLoginOptions();
    state.view = state.options.signup === 'open' ? 'signup' : 'signupClosed';
    draw({ focus: state.view === 'signup' });
    return;
  }
  if (!route.token) {
    state.error = new Error(invalidText(route.page));
    state.view = 'invalid';
    draw();
    return;
  }
  try {
    if (route.page === 'invite') {
      [state.invite, state.options] = await Promise.all([getInvite(route.token), getLoginOptions()]);
      state.email = state.invite.email;
      state.view = 'invite';
    } else if (route.page === 'link') {
      const link = await getSignInLink(route.token);
      state.email = link.email;
      state.linkNeedsPassword = link.needs_password === true;
      state.linkOpenElsewhere = link.open_elsewhere === true;
      state.view = 'link';
    } else {
      state.reset = await getReset(route.token);
      state.email = state.reset.email;
      state.view = 'reset';
    }
    state.error = providerError;
    draw({ focus: true });
  } catch (error) {
    state.error = error.status === 404 ? new Error(invalidText(route.page)) : error;
    state.view = 'invalid';
    draw();
  }
}

init();
