import { $, api, esc, toast } from './util.js';
import { settingsIcon } from './icons.js';
import { EMAIL_CONFIRMED_NOTICE, signInIcon } from './signinPages.js';
import { SETTINGS_PAGES } from './settingsCatalog.js';
import { settingsSection, switchControl } from './settingsUi.js';
import { dialogActions, dialogHead, removePrompt, serviceIcon, servicePath, setupBody, setupErrorStep, setupHtml } from './signinSetup.js';

const SETTINGS_URL = '/api/settings/sign-in';
const SENT_KEY = 'subcrew-confirm-email-sent';
const LINK_DURATION = 15 * 60_000;
const RESEND_SECONDS = 45;
const services = [
  ['github', 'github-signin', 'takes about 5 minutes'],
  ['google', 'google-signin', 'takes about 10 minutes'],
  ['mail', 'mail', 'easiest with Gmail'],
].map(([key, id, hint]) => ({ key, hint, ...SETTINGS_PAGES['sign-in'].rows.find((row) => row.id === id) }));
const divider = '<span class="signin-state-divider" aria-hidden="true">·</span>';
const dot = '<i class="signin-state-dot" aria-hidden="true"></i>';
const openEmail = 'Open your email in a new tab of this browser and click the link within 15 minutes.';
const resendLabel = (wait) => wait ? `Send a new link in ${wait} s` : 'Send a new link';

const methodText = (icon, name, description, body = '', id = '') => `<div class="setting-text signin-method-text">
  <span class="signin-method-icon">${icon}</span>
  <div><div class="setting-name"${id ? ` id="setting-${id}-name"` : ''}>${name}</div>
    <div class="setting-description"${id ? ` id="setting-${id}-description"` : ''}>${description}</div>${body}
  </div>
</div>`;

const passwordRow = `<div class="setting-row signin-method">
  ${methodText(settingsIcon('key'), 'Email and password', 'People type their email and their Subcrew password.')}
  <div class="setting-control"><span class="signin-always">Always on</span></div>
</div>`;

function serviceRow({ key, id, name, description, hint }, info) {
  const change = `<button class="linklike" type="button" data-signin-setup="${key}">Change setup</button>`;
  const test = '<button class="linklike" type="button" data-signin-test>Send me a test</button>';
  const from = key === 'mail' && info?.ready ? `<b>${esc(info.from || info.user)}</b>` : '';
  const problem = key === 'mail' && info?.on && info.last_problem?.reason;
  const stateClass = problem ? 'failed' : info?.on ? 'ready' : 'off';
  let words = 'Loading…';
  let links = '';
  if (info && !info.ready) {
    words = 'Not set up';
    links = `${divider}<span>${hint}</span>`;
  } else if (info && !info.on) {
    words = 'Off';
    links = divider + change;
  } else if (problem) {
    words = `<span class="signin-failed-label">${dot}<b>Last email failed:</b></span> ${esc(problem)}`;
    links = divider + test + divider + change;
  } else if (info?.on) {
    words = 'Ready';
    if (key === 'mail') links = divider + test;
    if (key === 'google') links = `${divider}<span>only for Google accounts you add</span>`;
    links += divider + change;
  }
  const state = `<div class="signin-method-state ${stateClass}" id="${id}-state">
    ${problem ? '' : dot}<span class="signin-state-words">${words}</span>${links}</div>
    <div class="field-msg signin-row-message" role="status"></div>`;
  const control = info?.ready
    ? switchControl(`data-signin-switch="${key}" aria-label="${name}" aria-describedby="setting-${id}-description ${id}-state"`, info.on)
    : info ? `<button type="button" data-signin-setup="${key}" aria-label="Set up ${name}" aria-describedby="${id}-state">Set up</button>` : '';
  const detail = !from ? description : info.on
    ? `Invites and “Forgot password?” links go out from ${from}.`
    : `Turn it on to send invites and “Forgot password?” links from ${from}.`;
  return `${methodText(serviceIcon(key), name, detail, state, id)}
    <div class="setting-control">${control}</div>`;
}

function rowShell(service) {
  const { id } = service;
  return `<div class="setting-row signin-method" id="setting-${id}" tabindex="-1" role="group"
    aria-labelledby="setting-${id}-name" aria-describedby="setting-${id}-description ${id}-state">${serviceRow(service)}</div>`;
}

export function signInSettingsPage() {
  const [github, google, mail] = services;
  return `<div id="signin-settings">
    <div id="signin-email-card"></div>
    <span id="signin-resend-status" class="sr-only" role="status" aria-live="polite"></span>
    <div id="signin-settings-message" class="field-msg bad" role="status"></div>
    ${settingsSection('Ways to sign in', passwordRow + rowShell(github) + rowShell(google))}
    ${settingsSection('Emails', rowShell(mail) + '<p id="signin-setup-tip" class="settings-note" hidden>Each “Set up” shows the steps one by one, with a button that opens the right page.</p>')}
  </div>`;
}

function cardHtml(sent) {
  return `<div class="signin-email-card">
    <span class="signin-card-icon">${settingsIcon(sent ? 'mail' : 'mail-check')}</span>
    <div class="signin-card-text"><b>${sent ? `Link sent to ${esc(sent.email)}` : 'Confirm your email'}</b>
      <span>${sent ? openEmail : 'Then Subcrew can email you a link if you ever forget your Subcrew password.'}</span></div>
    ${sent ? `<button type="button" class="signin-resend-button" data-signin-confirm data-resend-width="${resendLabel(RESEND_SECONDS)}"><span>${resendLabel(0)}</span></button>`
      : '<button type="button" class="primary" data-signin-confirm>Confirm my email</button>'}
  </div>`;
}

const emailField = `<label class="signin-dialog-field" for="signin-your-email">Your email
  <input id="signin-your-email" type="email" name="email" autocomplete="email" maxlength="254" required autofocus aria-describedby="signin-email-error">
  <span id="signin-email-error" class="field-msg bad" role="alert"></span></label>`;

function confirmHtml(email) {
  return `${dialogHead('Confirm your email')}
    <p class="signin-dialog-lead">We’ll email a link to ${email ? `<b>${esc(email)}</b>` : 'your email address'}. You’ll open it in a new tab of this browser.</p>
    <form>
      ${email ? '' : emailField}
      <div class="signin-dialog-field">
        <label for="signin-confirm-password">Your Subcrew password</label>
        <div class="signin-input">
          <input id="signin-confirm-password" name="current_password" type="password" autocomplete="current-password" required ${email ? 'autofocus' : ''}
            aria-describedby="signin-password-hint signin-password-error">
          <button type="button" class="signin-eye" data-signin-eye aria-label="Show password" aria-controls="signin-confirm-password" aria-pressed="false">${signInIcon('eye')}</button>
        </div>
        <p id="signin-password-hint" class="signin-dialog-hint">${settingsIcon('info')}<span>The password of your Subcrew account. <b>Not a Gmail or Google password, and not the app password.</b></span></p>
        <div id="signin-password-error" class="field-msg bad" role="alert"></div>
      </div>
      ${dialogActions('Send the link')}
    </form>`;
}

function sentHtml(email) {
  return `<div class="signin-sent-head">${dialogHead('Check your email', settingsIcon('mail'))}</div>
    <p class="signin-dialog-lead">We sent a link to <b>${esc(email)}</b>.
      <span class="signin-open-desktop">${openEmail}</span>
      <span class="signin-open-phone">Open your email in a new tab of this browser, not in the Gmail app, and tap the link within 15 minutes.</span></p>
    <p class="signin-sent-note"><span class="signin-open-desktop">It won’t work from your phone or another browser. </span><span class="signin-open-phone">It won’t work in the Gmail app or another browser. </span>Nothing came? Look in Spam, or send a new link in 45 seconds.</p>
    <div class="signin-dialog-actions"><button type="button" class="primary" data-signin-close autofocus>OK</button></div>`;
}

// Native modal dialogs keep focus inside, make the settings page inert and dispatch a cancel event on Esc.
function showDialog(page, html, restoreFocus, { large = false, title = 'signin-dialog-title' } = {}) {
  const dialog = page.ownerDocument.createElement('dialog');
  dialog.className = `modal signin-settings-dialog${large ? ' signin-settings-dialog-wide' : ''}`;
  dialog.setAttribute('aria-labelledby', title);
  dialog.innerHTML = html;
  const close = () => {
    if (!dialog.isConnected) return;
    dialog.close();
    dialog.remove();
    restoreFocus()?.focus({ preventScroll: true });
  };
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-signin-close]')?.closest('dialog') === dialog) close();
  });
  page.append(dialog);
  dialog.showModal();
  return { dialog, close };
}

function readSent(storage) {
  try {
    const saved = JSON.parse((storage ?? globalThis.sessionStorage)?.getItem(SENT_KEY) ?? 'null');
    return Number.isFinite(saved?.expiresAt) && Number.isFinite(saved?.resendAt) ? saved : null;
  } catch {
    return null;
  }
}

function writeSent(storage, sent) {
  try {
    const store = storage ?? globalThis.sessionStorage;
    if (sent) store?.setItem(SENT_KEY, JSON.stringify(sent));
    else store?.removeItem(SENT_KEY);
  } catch {}
}

function takeConfirmationNotice(storage) {
  try {
    const store = storage ?? globalThis.sessionStorage;
    if (store?.getItem(EMAIL_CONFIRMED_NOTICE) !== '1') return false;
    store.removeItem(EMAIL_CONFIRMED_NOTICE);
    return true;
  } catch {
    return false;
  }
}

export function wireSignInSettings(root, { request = api, notify = toast, me = null, storage, onAccountSaved } = {}) {
  const page = $('#signin-settings', root);
  const card = $('#signin-email-card', page);
  const resendStatus = $('#signin-resend-status', page);
  const rowViews = new Map(services.map((service) => [service.key, { service, element: $(`#setting-${service.id}`, page) }]));
  let data;
  let sent = readSent(storage);
  let cardMarkup;
  let timer;
  let loading;
  let version = 0;
  let testing = false;
  let sending = false;
  let closeSentDialog;
  let confirmationStatus;
  let readyNoticeAt = sent?.resendAt > Date.now() ? sent.resendAt : null;

  function announceResend(text) {
    // The settings page is inert while the native dialog is open.
    const region = confirmationStatus?.isConnected ? confirmationStatus : resendStatus;
    region.textContent = text;
  }

  function setSent(next) {
    sent = next;
    writeSent(storage, sent);
  }

  function renderCard() {
    clearTimeout(timer);
    if (!page.isConnected) return;
    const now = Date.now();
    if (sent && sent.expiresAt <= now) setSent(null);
    const visible = Boolean(me?.main_owner && !me.email_proven && data?.mail.ready);
    const current = sent?.id === me?.id && sent?.email === me?.email ? sent : null;
    const html = visible ? cardHtml(current) : '';
    if (html !== cardMarkup) {
      card.innerHTML = html;
      cardMarkup = html;
    }
    if (!visible || !current) {
      readyNoticeAt = null;
      if (resendStatus.textContent) resendStatus.textContent = '';
      return;
    }
    const button = $('[data-signin-confirm]', card);
    const wait = Math.max(0, Math.ceil((current.resendAt - now) / 1000));
    const label = $('span', button);
    button.disabled = Boolean(wait);
    const text = resendLabel(wait);
    if (label.textContent !== text) label.textContent = text;
    if (readyNoticeAt !== null && now >= readyNoticeAt) {
      announceResend('You can send a new link now');
      readyNoticeAt = null;
    }
    const next = Math.min(current.expiresAt, wait ? now + 1000 : readyNoticeAt ?? Infinity);
    timer = setTimeout(renderCard, next - now);
    timer.unref?.();
  }

  function renderRows() {
    for (const [key, view] of rowViews) {
      const html = serviceRow(view.service, data[key]);
      if (view.html === html) continue;
      const focus = view.element.contains(root.ownerDocument.activeElement);
      view.element.innerHTML = html;
      view.html = html;
      if (focus) ($('[data-signin-switch], [data-signin-setup]', view.element) ?? view.element).focus({ preventScroll: true });
    }
    $('#signin-setup-tip', page).hidden = services.some(({ key }) => data[key].ready);
    renderCard();
  }

  function accountChanged(person) {
    if (person.main_owner && person.email_proven) {
      const wasUnconfirmed = me?.id === person.id && !me.email_proven && me.email === person.email;
      const hadSentLink = sent?.id === person.id && sent.email === person.email && sent.expiresAt > Date.now();
      const confirmedHere = takeConfirmationNotice(storage);
      if (hadSentLink || wasUnconfirmed || confirmedHere) notify('Your email is confirmed. “Forgot password?” now works for you.', 'success');
      if (sent?.id === person.id) setSent(null);
    }
    me = person;
    renderCard();
    if (person.email_proven) {
      closeSentDialog?.();
      closeSentDialog = null;
    }
  }

  function load() {
    if (loading) return loading;
    const started = version;
    const message = $('#signin-settings-message', page);
    loading = Promise.all([request('GET', SETTINGS_URL), request('GET', '/api/me').catch(() => null)])
      .then(([fresh, person]) => {
        if (!page.isConnected || started !== version) return;
        data = fresh;
        if (person) accountChanged(person);
        message.textContent = '';
        renderRows();
      })
      .catch((error) => { if (page.isConnected && !data) message.textContent = error.message; })
      .finally(() => { loading = null; });
    return loading;
  }

  function updateService(key, fresh) {
    version++;
    if (!page.isConnected) return;
    data[key] = fresh[key];
    renderRows();
  }

  async function refreshMail() {
    try {
      const fresh = await request('GET', SETTINGS_URL);
      updateService('mail', { mail: { ...data.mail, last_problem: fresh.mail.last_problem } });
    } catch {}
  }

  function rowMessage(key, text, failed = false) {
    const message = $('.signin-row-message', rowViews.get(key).element);
    message.classList.toggle('bad', failed);
    message.classList.toggle('ok', !failed);
    message.textContent = text;
  }

  function showSetup(key, trigger) {
    const row = rowViews.get(key).element;
    const { dialog, close } = showDialog(page, setupHtml(key, data),
      () => trigger.isConnected ? trigger : $('[data-signin-switch], [data-signin-setup]', row) ?? row, { large: true });
    const form = $('form', dialog);
    const save = $('button[type="submit"]', form);
    const remove = $('[data-signin-remove]', form);
    const saveSetup = async (method, body) => {
      save.disabled = true;
      if (remove) remove.disabled = true;
      for (const error of form.querySelectorAll('[role="alert"]')) error.textContent = '';
      try {
        updateService(key, await request(method, servicePath(key), body));
        if (dialog.isConnected) close();
      } catch (error) {
        const step = setupErrorStep(key, error.message);
        if (step === 'server') $('details', form).open = true;
        const field = $(`#signin-error-${step}`, form);
        field.textContent = error.message;
        field.scrollIntoView({ block: 'nearest' });
      } finally {
        save.disabled = false;
        if (remove) remove.disabled = false;
      }
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!save.disabled) return saveSetup('PUT', setupBody(key, form));
    });
    remove?.addEventListener('click', () => {
      const [title, message] = removePrompt(key);
      const prompt = showDialog(page, `<h2 id="signin-remove-title">${title}</h2><p class="signin-dialog-lead">${message}</p>
        <div class="signin-dialog-actions"><button type="button" data-signin-close autofocus>Cancel</button>
        <button type="button" class="danger" data-signin-remove-yes>Remove</button></div>`, () => remove, { title: 'signin-remove-title' });
      $('[data-signin-remove-yes]', prompt.dialog).addEventListener('click', () => {
        prompt.close();
        return saveSetup('DELETE');
      });
    });
  }

  function showConfirmation() {
    const html = `<div data-signin-confirm-content>${confirmHtml(me.email)}</div>
      <span data-signin-confirm-status class="sr-only" role="status" aria-live="polite"></span>`;
    const { dialog, close } = showDialog(page, html, () => $('[data-signin-confirm]', card) ?? $('h1', root));
    confirmationStatus = $('[data-signin-confirm-status]', dialog);
    const content = $('[data-signin-confirm-content]', dialog);
    const form = $('form', dialog);
    const password = form.elements.current_password;
    const eye = $('[data-signin-eye]', dialog);
    eye.addEventListener('click', () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      eye.setAttribute('aria-pressed', String(show));
      eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (sending || !form.reportValidity()) return;
      const button = $('button[type="submit"]', form);
      const emailError = $('#signin-email-error', form);
      const passwordError = $('#signin-password-error', form);
      const current_password = password.value;
      sending = button.disabled = true;
      password.removeAttribute('aria-invalid');
      passwordError.textContent = '';
      if (emailError) emailError.textContent = '';
      let savingEmail = !me.email;
      try {
        if (savingEmail) {
          const person = await request('PATCH', '/api/me', { email: form.elements.email.value.trim(), current_password });
          version++;
          accountChanged(person);
          form.elements.email.value = me.email;
          form.elements.email.readOnly = true;
          savingEmail = false;
          onAccountSaved?.();
        }
        const at = Date.now();
        const answer = await request('POST', '/api/settings/mail/test-link', { current_password });
        if (me.email_proven) return close();
        const receivedAt = Date.now();
        const resendAt = receivedAt + (answer.wait ?? RESEND_SECONDS) * 1000;
        // Keep the two announcements distinct if the wait passed while the mail was being sent.
        readyNoticeAt = Math.max(resendAt, receivedAt + 1000);
        if (resendStatus.textContent) resendStatus.textContent = '';
        setSent({ id: me.id, email: me.email, at, expiresAt: Date.parse(answer.expires_at) || at + LINK_DURATION, resendAt });
        renderCard();
        if (dialog.isConnected) {
          closeSentDialog = close;
          content.innerHTML = sentHtml(me.email);
          $('button[autofocus]', dialog)?.focus();
        }
        announceResend(`Link sent to ${me.email}.`);
        await refreshMail();
      } catch (error) {
        if (savingEmail && error.status !== 429 && !/password/i.test(error.message)) emailError.textContent = error.message;
        else {
          passwordError.textContent = error.message;
          if (/password.*(?:not right|required)/i.test(error.message)) password.setAttribute('aria-invalid', 'true');
        }
        if (error.status === 502) {
          setSent(null);
          renderCard();
          await refreshMail();
        }
      } finally {
        sending = button.disabled = false;
      }
    });
  }

  async function sendTest(to) {
    if (testing) return false;
    testing = true;
    const button = $('[data-signin-test]', page);
    if (button) button.disabled = true;
    try {
      const answer = await request('POST', '/api/settings/mail/test', { to });
      if (page.isConnected) notify(answer.message);
      await refreshMail();
      return true;
    } catch (error) {
      if (page.isConnected) notify(error.message, 'error');
      if (error.status === 502) await refreshMail();
      return error.status === 502;
    } finally {
      testing = false;
      if (button) button.disabled = false;
    }
  }

  page.addEventListener('click', (event) => {
    const setup = event.target.closest('[data-signin-setup]');
    if (setup) return showSetup(setup.dataset.signinSetup, setup);
    if (event.target.closest('[data-signin-confirm]') && !sending) return showConfirmation();
    if (!event.target.closest('[data-signin-test]') || testing) return;
    if (me?.email) return sendTest(me.email);
    const { dialog, close } = showDialog(page, `${dialogHead('Send me a test')}
      <form>${emailField}${dialogActions('Send me a test')}</form>`,
      () => $('[data-signin-test]', page) ?? $('[data-signin-setup="mail"]', page));
    $('form', dialog).addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = $('button[type="submit"]', form);
      if (button.disabled) return;
      button.disabled = true;
      if (await sendTest(form.elements.email.value.trim()) && dialog.isConnected) close();
      button.disabled = false;
    });
  });

  page.addEventListener('change', async (event) => {
    const input = event.target;
    const key = input.dataset.signinSwitch;
    if (!key) return;
    const on = input.checked;
    input.disabled = true;
    try {
      updateService(key, await request('PUT', servicePath(key), { on }));
      if (page.isConnected) rowMessage(key, on ? 'Turned on' : 'Turned off');
    } catch (error) {
      input.checked = data[key].on;
      if (page.isConnected) rowMessage(key, error.message, true);
    } finally {
      input.disabled = false;
    }
  });

  const win = root.ownerDocument.defaultView;
  if (win) {
    const observer = new win.MutationObserver(() => {
      if (root.isConnected) return;
      observer.disconnect();
      win.removeEventListener('focus', load);
      clearTimeout(timer);
    });
    observer.observe(root.parentNode, { childList: true });
    win.addEventListener('focus', load);
  }
  load();
  return { load };
}
