import { settingsIcon } from './icons.js';
import { signInIcon } from './signinPages.js';
import { esc, icon } from './util.js';

export const serviceIcon = (key) => key === 'google' ? signInIcon(key) : settingsIcon(key);
export const servicePath = (key) => key === 'mail' ? '/api/settings/mail' : `/api/settings/sign-in/${key}`;
const PROVIDER_NAMES = { github: 'GitHub', google: 'Google' };

const closeButton = `<button class="icon-btn" type="button" data-signin-close aria-label="Close">${settingsIcon('x')}</button>`;
export const dialogHead = (title, icon = '') =>
  `<div class="signin-dialog-head"><h2 id="signin-dialog-title">${icon}${title}</h2>${closeButton}</div>`;
export const dialogActions = (submitLabel, removeLabel = '') =>
  `<div class="signin-dialog-actions">
    ${removeLabel ? `<button class="linklike signin-remove" type="button" data-signin-remove>${removeLabel}</button>` : ''}
    <div><button type="button" data-signin-close>Cancel</button><button type="submit" class="primary">${submitLabel}</button></div>
  </div>`;

const external = (label, url) => `<a class="btn small signin-external" href="${url}" target="_blank" rel="noopener noreferrer">${label}${settingsIcon('external')}</a>`;
const step = (title, body, link = '') =>
  `<li><div class="signin-step-head"><b>${title}</b>${link}</div>${body}</li>`;
function copyBox(url) {
  const segments = esc(url).replace(/[^/]*\/|[^/]+$/g, (segment) =>
    `<span>${segment}</span>${segment.endsWith('/') ? '<wbr>' : ''}`);
  return `<div class="command-box"><code>${segments}</code><button class="small" type="button" data-copy="${esc(url)}">Copy</button></div>`;
}
const stepError = (name) => `<div class="field-msg bad" id="signin-error-${name}" role="alert"></div>`;
const savedPill = (saved, ending) => saved
  ? `<span class="signin-saved">${ending ? `Saved · ends in ${esc(ending)}` : 'Saved'}</span>` : '';
const field = (name, value, attributes) =>
  `<input id="signin-setup-${name}" name="${name}" value="${esc(value)}" ${attributes}>`;
const labeled = (name, label, input) =>
  `<div class="signin-setup-field"><label for="signin-setup-${name}">${label}</label>${input}</div>`;

function providerSteps(key, data) {
  const info = data[key];
  const keys = `${labeled('client_id', 'Client ID', field('client_id', info.client_id, 'type="text" class="mono" autocomplete="off" spellcheck="false" maxlength="200" aria-describedby="signin-error-keys"'))}
    ${labeled('client_secret', 'Client secret', `<div class="signin-saved-line">
      ${savedPill(info.secret_saved, info.secret_ends)}
      ${field('client_secret', '', 'type="password" autocomplete="off" spellcheck="false" maxlength="512" placeholder="Paste a new secret" aria-describedby="signin-error-keys"')}
    </div>`)}${stepError('keys')}`;

  if (key === 'github') {
    return `<ol class="signin-steps">
      ${step('Make an app on GitHub', `<p>Name it Subcrew. When GitHub asks, paste these two addresses:</p>
        <div class="signin-setup-field"><span>Homepage URL</span>${copyBox(data.web_address)}</div>
        <div class="signin-setup-field"><span>Authorization callback URL</span>${copyBox(info.callback)}</div>`,
        external('Open GitHub', 'https://github.com/settings/applications/new'))}
      ${step('Copy the keys from GitHub to here', `<p>Copy the Client ID. Then click “Generate a new client secret” and copy that too. GitHub shows it only once.</p>${keys}`)}
    </ol>`;
  }
  return `<ol class="signin-steps signin-steps-tight">
    ${step('Set up the sign-in screen', '<p>Press “Get started”. App name: Subcrew. Audience: External. Add your email where it asks.</p>',
      external('Open Google Cloud', 'https://console.cloud.google.com/auth/overview'))}
    ${step('Make the sign-in key', `<p>Press “Create client”, choose “Web application”, and under “Authorized redirect URIs” paste:</p>${copyBox(info.callback)}`,
      external('Open Clients', 'https://console.cloud.google.com/auth/clients/create'))}
    ${step('Copy the keys from Google to here', `<p>Google shows the Client secret when you create the client. Copy it right away.</p>${keys}`)}
    </ol>
    <div class="signin-google-testing">${settingsIcon('info')}<span><b>Who can use it:</b> while Google shows your app as “Testing”, only the Google accounts on its test list can sign in.</span>
      ${external('Open the test list', 'https://console.cloud.google.com/auth/audience')}</div>`;
}

function mailSteps(mail) {
  return `<ol class="signin-steps">
    ${step('<label for="signin-setup-user">Your Gmail address</label>',
      `${field('user', mail.user, 'type="text" autocomplete="off" spellcheck="false" maxlength="254" aria-describedby="signin-error-user"')}${stepError('user')}`)}
    ${step('<label for="signin-setup-password">A Gmail app password</label>', `<p>A 16-letter code you make in your Google account. Google calls it an “app password”. It is not your Gmail password and not your Subcrew password.</p>
      <p class="signin-step-note">Google shows this only when 2-Step Verification is on. If it says the setting isn’t available, turn that on first.</p>
      <div class="signin-saved-line">${savedPill(mail.password_saved, mail.password_ends)}
        ${field('password', '', 'type="password" autocomplete="off" spellcheck="false" maxlength="512" placeholder="Paste a new app password" aria-describedby="signin-error-password"')}</div>
      ${stepError('password')}`, external('Open Google', 'https://myaccount.google.com/apppasswords'))}
    </ol>
    <details class="signin-other-mail">
      <summary>${icon('chevron', 16)}Not using Gmail? Use another mail server</summary>
      ${labeled('host', 'Mail server', field('host', mail.host || 'smtp.gmail.com', 'type="text" autocomplete="off" spellcheck="false" maxlength="253" aria-describedby="signin-error-server"'))}
      ${labeled('port', 'Port', field('port', mail.port || 587, 'type="number" min="1" max="65535" step="1" aria-describedby="signin-error-server"'))}
      ${labeled('from', 'From address', field('from', mail.from, 'type="email" autocomplete="off" maxlength="254" aria-describedby="signin-error-server"'))}
      ${stepError('server')}
    </details>`;
}

export function setupHtml(key, data) {
  const isMail = key === 'mail';
  const info = data[key];
  const name = PROVIDER_NAMES[key];
  const title = isMail ? 'Email setup' : `${name} sign-in setup`;
  const lead = isMail ? 'Subcrew sends its emails from your Gmail.' : 'You only need this when you set it up or change it.';
  const remove = isMail ? (info.user || info.password_saved) && 'Remove email sending'
    : (info.client_id || info.secret_saved) && `Remove ${name} sign-in`;
  return `${dialogHead(title, serviceIcon(key))}
    <p class="signin-dialog-lead">${lead}</p>
    <form novalidate>
      ${isMail ? mailSteps(info) : providerSteps(key, data)}
      ${dialogActions('Save', remove)}
    </form>`;
}

export function setupBody(key, form) {
  const value = (name) => form.elements[name].value.trim();
  if (key === 'mail') {
    return { host: value('host'), port: value('port'), user: value('user'), from: value('from'),
      ...(value('password') && { password: form.elements.password.value }) };
  }
  return { client_id: value('client_id'), ...(value('client_secret') && { client_secret: value('client_secret') }) };
}

export function setupErrorStep(key, message) {
  if (key !== 'mail') return 'keys';
  if (/^Enter the user name/.test(message)) return 'user';
  if (/^Enter (the mail server's name|a port|a From address)/.test(message)) return 'server';
  return 'password';
}

export function removePrompt(key) {
  if (key === 'mail') {
    return ['Remove the email settings?', 'The user name and app password are deleted and email turns off. Invite and reset links still work: you copy them again.'];
  }
  const name = PROVIDER_NAMES[key];
  return [`Remove ${name} sign-in?`, `The client ID and secret are deleted and the sign-in page no longer shows ${name}. Accounts stay; their people sign in another way.`];
}
