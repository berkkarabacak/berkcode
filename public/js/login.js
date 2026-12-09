import { agentIcon } from './agentIcons.js';
import {
  DEFAULT_LOGIN_OPTIONS, pageRoute, getLoginOptions, signIn, getInvite, acceptInvite, getReset, resetPassword, createAccount,
  providerStartHtml, emailOnlyHtml, passwordStepHtml, sharedPasswordHtml, demoHtml, signupHtml, signupClosedHtml,
  inviteHtml, resetHtml, invalidLinkHtml, loadingHtml,
} from './signinPages.js';

const center = document.querySelector('#signin-center');
const shell = document.querySelector('#signin-shell');
const route = pageRoute(location.pathname);
const continuation = new URLSearchParams(location.search).get('continue') || '';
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
};

for (const element of document.querySelectorAll('[data-agent-icon]')) {
  element.innerHTML = agentIcon(element.dataset.agentIcon, { size: 13, label: false });
}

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
  else if (state.view === 'invalid') html = invalidLinkHtml(route.page, state.error?.message);
  else if (state.view === 'loading') html = loadingHtml;
  else html = emailOnlyHtml(state);
  center.innerHTML = html;
  if (oldPassword && state.view === 'emailOnly') {
    const password = center.querySelector('#password');
    if (password) password.value = oldPassword;
  }
  shell.classList.toggle('compact', state.view === 'signup' || (state.view === 'invite' && state.showInviteForm));
  document.querySelector('.signin-left').setAttribute('aria-label', route.page === 'login' ? 'Sign in' : route.page === 'signup' ? 'Create an account' : route.page === 'invite' ? 'Accept your invite' : 'Choose a new password');
  document.title = route.page === 'login' ? 'Sign in · Subcrew' : route.page === 'signup' ? 'Create account · Subcrew' : route.page === 'invite' ? 'Your invite · Subcrew' : 'Choose a new password · Subcrew';
  document.querySelector('#signin-host').textContent = `${route.page === 'login' ? 'Signing in to' : 'Joining'} ${location.host}`;
  if (focus) center.querySelector('[autofocus]')?.focus({ preventScroll: true });
}

function show(view) {
  state.view = view;
  state.error = null;
  state.passwordValid = false;
  draw({ focus: true });
}

function destination(data) {
  return data.continue ?? (route.page === 'login' ? `/${location.hash}` : '/');
}

async function submit(form, action) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  state.error = null;
  try {
    const data = await action();
    if (route.page === 'login' && data.needs_email === true) {
      try { sessionStorage.setItem('subcrew-finish-account', '1'); } catch {}
    }
    location.replace(destination(data));
  } catch (error) {
    state.error = error;
    if (error.status === 404 && ['invite', 'reset'].includes(state.view)) {
      state.error = new Error(state.view === 'invite'
        ? 'This invite has expired or was already used. Ask the owner for a new one.'
        : 'This link has expired or was already used.');
      state.view = 'invalid';
    }
    draw({ focus: true });
  } finally {
    if (button.isConnected) button.disabled = false;
  }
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
  if (event.target.closest('#forgot-password')) {
    center.querySelector('#forgot-note').hidden = false;
    return;
  }
  if (event.target.closest('#demo-open')) return show('demo');
  if (event.target.closest('#shared-open')) return show('shared');
  if (event.target.closest('#edit-email') || event.target.closest('#back-signin')) {
    return show(state.options.github || state.options.google ? 'providerStart' : 'emailOnly');
  }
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
    submit(form, () => signIn({ email: state.email, password, continuation }));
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
    submit(form, () => createAccount({ name: state.name, email: state.email, password }));
    return;
  }
  if (form.id === 'invite-form') {
    state.name = value('name').trim();
    const password = value('password');
    submit(form, () => acceptInvite(route.token, { name: state.name, password }));
    return;
  }
  if (form.id === 'reset-form') {
    const password = value('password');
    submit(form, () => resetPassword(route.token, password));
  }
});

async function init() {
  if (route.page === 'login') {
    state.options = await getLoginOptions();
    state.view = state.options.github || state.options.google ? 'providerStart' : 'emailOnly';
    draw({ preservePassword: true });
    return;
  }
  draw();
  if (route.page === 'signup') {
    state.options = await getLoginOptions();
    state.view = state.options.signup === 'open' ? 'signup' : 'signupClosed';
    draw({ focus: state.view === 'signup' });
    return;
  }
  if (!route.token) {
    state.error = new Error(route.page === 'invite'
      ? 'This invite has expired or was already used. Ask the owner for a new one.'
      : 'This link has expired or was already used.');
    state.view = 'invalid';
    draw();
    return;
  }
  try {
    if (route.page === 'invite') {
      state.invite = await getInvite(route.token);
      state.email = state.invite.email;
      state.view = 'invite';
    } else {
      state.reset = await getReset(route.token);
      state.email = state.reset.email;
      state.view = 'reset';
    }
    draw({ focus: true });
  } catch (error) {
    state.error = error.status === 404
      ? new Error(route.page === 'invite'
        ? 'This invite has expired or was already used. Ask the owner for a new one.'
        : 'This link has expired or was already used.')
      : error;
    state.view = 'invalid';
    draw();
  }
}

init();
