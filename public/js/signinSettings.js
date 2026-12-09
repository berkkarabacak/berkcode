// Settings → Sign-in and email (web version, owners only; sign-in and accounts, part 4): the GitHub and Google sign-in
// apps and the mail server. The server never sends a saved secret back: this page sees only that it is saved and its
// last 4 characters (src/signinSettings.js). Each way in stays off until its keys are saved and the owner turns it on.
// The main owner whose email is not proven yet is asked to prove it here, with their password: until then Subcrew emails
// them no reset or sign-in link (src/accountRoutes.js).
import { $, api, confirmModal } from './util.js';
import { commandBox, pageRow, settingRow, settingsSection, switchControl } from './settingsUi.js';

const PROVIDERS = {
  github: {
    label: 'GitHub',
    steps: 'In GitHub, open <b>Settings → Developer settings → OAuth Apps → New OAuth App</b>. Use the web address of this Subcrew as the Homepage URL and the callback URL above as the Authorization callback URL. Then copy the Client ID here and make a client secret.',
  },
  google: {
    label: 'Google',
    steps: 'In Google Cloud, open <b>APIs &amp; Services → Credentials → Create credentials → OAuth client ID</b> and choose Web application. Add the callback URL above under Authorized redirect URIs. Then copy the Client ID and Client secret here. While the consent screen is in Testing, add each person as a test user.',
  },
};

const statusText = (label, info) => (info.on
  ? `On: the sign-in page shows “Continue with ${label}”.`
  : info.ready ? 'Off. Turn it on to show it on the sign-in page.' : 'Off. Save the client ID and client secret first.');

function providerSection(provider) {
  const { label, steps } = PROVIDERS[provider];
  const id = (part) => `${provider}-${part}`;
  return settingsSection(`${label} sign-in`, `<form id="${id('signin-form')}" data-signin-provider="${provider}" novalidate>
    ${pageRow('sign-in', `${provider}-signin`, {
      labelFor: id('signin-on'),
      control: switchControl(`id="${id('signin-on')}" name="on" data-provider-on="${provider}" disabled aria-describedby="${id('signin-state')}"`, false),
      detail: `<p class="settings-note" id="${id('signin-state')}" role="status">Loading…</p>`,
    })}
    ${settingRow({ name: 'Callback URL', description: `Enter it at ${label} exactly like this.`, detail: `<div id="${id('callback')}" class="signin-callback"></div>` })}
    ${settingRow({
      name: 'Client ID', labelFor: id('client-id'),
      control: `<input id="${id('client-id')}" name="client_id" type="text" autocomplete="off" spellcheck="false" maxlength="200">`,
    })}
    ${settingRow({
      name: 'Client secret', labelFor: id('client-secret'), description: 'A saved secret is never shown again.',
      control: `<div class="setting-actions"><span class="muted" id="${id('secret-mask')}">Not saved</span>
        <input id="${id('client-secret')}" name="client_secret" type="password" autocomplete="off" spellcheck="false" maxlength="512" placeholder="Paste the client secret"></div>`,
    })}
    <div class="setting-actions"><button type="submit" class="primary" id="${id('save')}">Save</button>
      <button type="button" class="danger" id="${id('remove')}" data-provider-remove="${provider}" hidden>Remove</button></div>
    <div class="field-msg" id="${id('msg')}" role="status"></div>
    <p class="settings-note">${steps}</p>
  </form>`);
}

/** Shown to the main owner only, while their email is not proven. */
function proveEmailForm(me) {
  if (!me?.main_owner || me.email_proven) return '';
  return `<form id="mail-prove-form" novalidate>
    ${settingRow({
      name: 'Prove your email',
      description: 'Prove your own email first: send yourself a test sign-in link. Until then Subcrew emails you no reset or sign-in link. '
        + 'Type your password here, and again when you open the link in this browser.',
      control: `<div class="setting-actions"><input id="mail-prove-password" name="current_password" type="password" autocomplete="current-password" placeholder="Your password" aria-label="Your password">
        <button type="submit" id="mail-prove-send" disabled>Send me a sign-in link</button></div>`,
      detail: '<div class="field-msg" id="mail-prove-msg" role="status"></div>',
    })}
  </form>`;
}

function mailSection(me) {
  return settingsSection('Email', `<form id="mail-form" novalidate>
    ${pageRow('sign-in', 'mail', {
      labelFor: 'mail-on',
      control: switchControl('id="mail-on" name="on" disabled aria-describedby="mail-state"', false),
      detail: '<p class="settings-note" id="mail-state" role="status">Loading…</p>',
    })}
    ${settingRow({
      name: 'Mail server', labelFor: 'mail-host', description: 'For Gmail: smtp.gmail.com and port 587. Subcrew always uses a secure connection.',
      control: `<div class="setting-actions"><input id="mail-host" name="host" type="text" autocomplete="off" spellcheck="false" maxlength="253">
        <label class="sr-only" for="mail-port">Port</label><input id="mail-port" name="port" type="number" min="1" max="65535" step="1" class="mail-port"></div>`,
    })}
    ${settingRow({
      name: 'User name', labelFor: 'mail-user', description: 'For Gmail: the Gmail address you send from.',
      control: '<input id="mail-user" name="user" type="text" autocomplete="off" spellcheck="false" maxlength="254" placeholder="name@example.com">',
    })}
    ${settingRow({
      name: 'App password', labelFor: 'mail-password',
      description: 'For Gmail: an app password, not your Google password. Making one needs 2-Step Verification.',
      control: `<div class="setting-actions"><span class="muted" id="mail-password-mask">Not saved</span>
        <input id="mail-password" name="password" type="password" autocomplete="off" spellcheck="false" maxlength="512" placeholder="Paste the app password"></div>`,
    })}
    ${settingRow({
      name: 'From address', labelFor: 'mail-from', description: 'Leave it empty to send from the user name.',
      control: '<input id="mail-from" name="from" type="email" autocomplete="off" maxlength="254" placeholder="Same as the user name">',
    })}
    <div class="setting-actions"><button type="submit" class="primary" id="mail-save">Save</button>
      <button type="button" class="danger" id="mail-remove" hidden>Remove</button></div>
    <div class="field-msg" id="mail-msg" role="status"></div>
  </form>
  <form id="mail-test-form" novalidate>
    ${pageRow('sign-in', 'test-mail', {
      labelFor: 'mail-test-to',
      control: `<div class="setting-actions"><input id="mail-test-to" name="to" type="email" inputmode="email" autocomplete="off" maxlength="254" placeholder="name@example.com">
        <button type="submit" id="mail-test-send">Send a test email</button></div>`,
      detail: '<div class="field-msg" id="mail-test-msg" role="status"></div>',
    })}
  </form>
  ${proveEmailForm(me)}`, 'While email is on, Subcrew emails invites and reset links, and people can use “Forgot password?” and “Email me a sign-in link”.');
}

export function signInSettingsPage(context = {}) {
  return `<div id="signin-settings">${providerSection('github')}${providerSection('google')}${mailSection(context.me)}</div>`;
}

export function wireSignInSettings(root, { request = api, confirm = confirmModal, me = null } = {}) {
  let data = null;
  const say = (element, text, kind = '') => {
    element.className = `field-msg${kind ? ` ${kind}` : ''}`;
    element.textContent = text;
  };

  function fill(fresh) {
    data = fresh;
    for (const provider of Object.keys(PROVIDERS)) {
      const info = data[provider];
      $(`#${provider}-callback`, root).innerHTML = commandBox(info.callback);
      $(`#${provider}-client-id`, root).value = info.client_id;
      const mask = $(`#${provider}-secret-mask`, root);
      mask.textContent = info.secret_saved ? `Saved · ends in ${info.secret_ends}` : 'Not saved';
      mask.className = info.secret_saved ? 'mono' : 'muted';
      const secret = $(`#${provider}-client-secret`, root);
      secret.value = '';
      secret.placeholder = info.secret_saved ? 'Paste a new secret' : 'Paste the client secret';
      const on = $(`#${provider}-signin-on`, root);
      on.checked = info.on;
      on.disabled = !info.ready && !info.on;
      $(`#${provider}-signin-state`, root).textContent = statusText(PROVIDERS[provider].label, info);
      $(`#${provider}-remove`, root).hidden = !(info.client_id || info.secret_saved);
    }
    const mail = data.mail;
    $('#mail-host', root).value = mail.host;
    $('#mail-port', root).value = String(mail.port);
    $('#mail-user', root).value = mail.user;
    $('#mail-from', root).value = mail.from;
    const mask = $('#mail-password-mask', root);
    mask.textContent = mail.password_saved ? `Saved · ends in ${mail.password_ends}` : 'Not saved';
    mask.className = mail.password_saved ? 'mono' : 'muted';
    const password = $('#mail-password', root);
    password.value = '';
    password.placeholder = mail.password_saved ? 'Paste a new app password' : 'Paste the app password';
    const on = $('#mail-on', root);
    on.checked = mail.on;
    on.disabled = !mail.ready && !mail.on;
    $('#mail-state', root).textContent = mail.on
      ? 'On: Subcrew sends invites, reset links and sign-in links by email.'
      : mail.ready ? 'Off. Send a test email, then turn it on.' : 'Off. Save the mail server, user name and app password first.';
    $('#mail-remove', root).hidden = !(mail.user || mail.password_saved);
    $('#mail-test-send', root).disabled = !mail.ready;
    const prove = $('#mail-prove-send', root);
    if (prove) prove.disabled = !mail.ready;
  }

  async function load() {
    try {
      const fresh = await request('GET', '/api/settings/sign-in');
      if (root.isConnected) fill(fresh);
    } catch (error) {
      if (root.isConnected) say($('#github-msg', root), error.message || 'The sign-in settings could not be loaded.', 'bad');
    }
  }

  /** Saves, then shows what the server now has. A refusal is shown next to the form. */
  async function save(form, message, run, done = 'Saved') {
    const buttons = [...form.querySelectorAll('button, input')];
    buttons.forEach((element) => { element.disabled = true; });
    say(message, 'Saving…');
    try {
      const fresh = await run();
      if (!root.isConnected) return;
      buttons.forEach((element) => { element.disabled = false; });
      fill(fresh);
      say(message, done, 'ok');
    } catch (error) {
      buttons.forEach((element) => { element.disabled = false; });
      // What was typed stays, to correct it; the switches go back to what is saved.
      if (data) syncSwitches();
      say(message, error.message, 'bad');
    }
  }

  function syncSwitches() {
    for (const provider of Object.keys(PROVIDERS)) {
      const on = $(`#${provider}-signin-on`, root);
      on.checked = data[provider].on;
      on.disabled = !data[provider].ready && !data[provider].on;
    }
    const on = $('#mail-on', root);
    on.checked = data.mail.on;
    on.disabled = !data.mail.ready && !data.mail.on;
    $('#mail-test-send', root).disabled = !data.mail.ready;
    const prove = $('#mail-prove-send', root);
    if (prove) prove.disabled = !data.mail.ready;
  }

  for (const provider of Object.keys(PROVIDERS)) {
    const form = $(`#${provider}-signin-form`, root);
    const message = $(`#${provider}-msg`, root);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const body = { client_id: form.elements.client_id.value.trim() };
      const secret = form.elements.client_secret.value.trim();
      if (secret) body.client_secret = secret;
      save(form, message, () => request('PUT', `/api/settings/sign-in/${provider}`, body));
    });
    $(`#${provider}-signin-on`, root).addEventListener('change', (event) => {
      const on = event.currentTarget.checked;
      save(form, message, () => request('PUT', `/api/settings/sign-in/${provider}`, { on }), on ? 'Turned on' : 'Turned off');
    });
    $(`#${provider}-remove`, root).addEventListener('click', async () => {
      const { label } = PROVIDERS[provider];
      if (!await confirm(`Remove ${label} sign-in?`, `The client ID and secret are deleted and the sign-in page no longer shows ${label}. Accounts stay; their people sign in another way.`, 'Remove', true)) return;
      save(form, message, () => request('DELETE', `/api/settings/sign-in/${provider}`), 'Removed');
    });
  }

  const mailForm = $('#mail-form', root);
  const mailMessage = $('#mail-msg', root);
  mailForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const field = (name) => mailForm.elements[name].value.trim();
    const body = { host: field('host'), port: field('port'), user: field('user'), from: field('from') };
    if (field('password')) body.password = mailForm.elements.password.value;
    save(mailForm, mailMessage, () => request('PUT', '/api/settings/mail', body));
  });
  $('#mail-on', root).addEventListener('change', (event) => {
    const on = event.currentTarget.checked;
    save(mailForm, mailMessage, () => request('PUT', '/api/settings/mail', { on }), on ? 'Turned on' : 'Turned off');
  });
  $('#mail-remove', root).addEventListener('click', async () => {
    if (!await confirm('Remove the email settings?', 'The user name and app password are deleted and email turns off. Invite and reset links still work: you copy them again.', 'Remove', true)) return;
    save(mailForm, mailMessage, () => request('DELETE', '/api/settings/mail'), 'Removed');
  });

  const testForm = $('#mail-test-form', root);
  const testMessage = $('#mail-test-msg', root);
  if (me?.email) $('#mail-test-to', root).placeholder = me.email;
  testForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const send = $('#mail-test-send', root);
    send.disabled = true;
    say(testMessage, 'Sending…');
    try {
      const to = testForm.elements.to.value.trim() || me?.email || '';
      const answer = await request('POST', '/api/settings/mail/test', { to });
      say(testMessage, answer.message, 'ok');
    } catch (error) {
      say(testMessage, error.message, 'bad');
    } finally {
      send.disabled = !data?.mail.ready;
    }
  });

  // The test sign-in link goes to the signed-in owner's own email. Sent with their password and opened in this browser
  // with it again, it proves the email.
  const proveForm = $('#mail-prove-form', root);
  if (proveForm) {
    const proveMessage = $('#mail-prove-msg', root);
    proveForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const password = $('#mail-prove-password', root);
      if (!password.value) {
        say(proveMessage, 'Type your password first.', 'bad');
        password.focus?.();
        return;
      }
      const send = $('#mail-prove-send', root);
      send.disabled = true;
      say(proveMessage, 'Sending…');
      try {
        say(proveMessage, (await request('POST', '/api/settings/mail/test-link', { current_password: password.value })).message, 'ok');
        password.value = '';
      } catch (error) {
        say(proveMessage, error.message, 'bad');
      } finally {
        send.disabled = !data?.mail.ready;
      }
    });
  }

  load();
  return { load };
}
