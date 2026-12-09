import { api, esc, modal } from './util.js';

export const accountPromptNeeded = (state) => Boolean(state.serverMode && !state.guest && state.me?.needs_email === true);

export function takeFinishAccountPrompt(storage = globalThis.sessionStorage) {
  try {
    if (storage.getItem('subcrew-finish-account') !== '1') return false;
    storage.removeItem('subcrew-finish-account');
    return true;
  } catch {
    return false;
  }
}

export function accountFinishBannerHtml() {
  return '<div class="banner account-finish-banner"><span>Add your name and email when you’re ready.</span><button class="small" id="finish-account-open" type="button">Finish your account</button></div>';
}

export function finishAccountHtml(me = {}) {
  return `<h2 id="finish-account-title">Finish your account</h2>
    <p class="muted">Add your name and email. You can keep using Subcrew and do this later.</p>
    <form class="account-finish-form" id="finish-account-form">
      <label for="finish-name">Your name</label>
      <input id="finish-name" name="name" type="text" autocomplete="name" maxlength="80" value="${esc(me.name ?? '')}" required autofocus />
      <label for="finish-email">Email</label>
      <input id="finish-email" name="email" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="you@example.com" value="${esc(me.email ?? '')}" required />
      ${me.main_owner ? `<label for="finish-password">Your password <span class="hint">needed to add your email</span></label>
      <input id="finish-password" name="current_password" type="password" autocomplete="current-password" required />` : ''}
      <div class="form-error" id="finish-account-error" role="alert"></div>
      <div class="row account-finish-actions"><button data-close id="finish-account-later" type="button">Later</button><button class="primary" type="submit">Save account</button></div>
    </form>`;
}

export function finishAccount({ name, email, current_password: password }, request = api) {
  return request('PATCH', '/api/me', {
    name: String(name).trim().replace(/\s+/g, ' '),
    email: String(email).trim(),
    // The main owner's first email needs their password (src/accountRoutes.js).
    ...(password !== undefined && { current_password: String(password) }),
  });
}

export function showFinishAccount(me, { onSaved, request = api, dialog = modal } = {}) {
  return dialog(finishAccountHtml(me), (element, close) => {
    element.classList.add('modal-small', 'account-finish-modal');
    element.setAttribute('role', 'dialog');
    element.setAttribute('aria-modal', 'true');
    element.setAttribute('aria-labelledby', 'finish-account-title');
    const form = element.querySelector('#finish-account-form');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      element.querySelector('#finish-account-error').textContent = '';
      try {
        const saved = await finishAccount({
          name: form.querySelector('[name="name"]').value,
          email: form.querySelector('[name="email"]').value,
          ...(me.main_owner && { current_password: form.querySelector('[name="current_password"]').value }),
        }, request);
        close();
        await onSaved?.(saved);
      } catch (error) {
        element.querySelector('#finish-account-error').textContent = error.message || 'Saving did not work. Please try again.';
        button.disabled = false;
      }
    });
    element.querySelector('#finish-name').focus({ preventScroll: true });
  });
}
