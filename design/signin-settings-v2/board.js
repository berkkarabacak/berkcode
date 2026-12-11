// Subcrew Settings → Sign-in and email, design V2 (simpler): builds the board. Open board.html; render.cjs takes pictures.
import { settingsIcon } from '../../public/js/icons.js';
import { agentIcon } from '../../public/js/agentIcons.js';

const DOMAIN = 'subcrew.example.com';
const MAIL = 'you@gmail.com';

// Lucide shapes not in the app's icons.js yet (ISC).
const more = {
  key: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
  mailCheck: '<path d="M22 13V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h8"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/><path d="m16 19 2 2 4-4"/>',
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
};
const ic = (name, size = 18) => more[name]
  ? `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${more[name]}</svg>`
  : settingsIcon(name);
const GOOGLE = '<svg viewBox="0 0 48 48" width="19" height="19" aria-hidden="true"><path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z"/><path fill="#FF3D00" d="m6.306 14.691 6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z"/><path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238A11.91 11.91 0 0 1 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z"/><path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303a12.04 12.04 0 0 1-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z"/></svg>';

// ---------- the Settings column, as it is today ----------
function nav() {
  const link = (icon, title, { active = false, fuel = '', dot = '' } = {}) => `<a class="settings-link${active ? ' active' : ''}">
      ${icon}<span class="settings-link-label">${title}${fuel ? `<small class="fuel-line">${fuel}</small>` : ''}</span>
      ${dot ? `<span class="settings-dot ${dot}"></span>` : ''}</a>`;
  const agent = (key) => agentIcon(key, { size: 18, label: false });
  const group = (title, links) => `<div class="settings-group"><h3>${title}</h3>${links.join('')}</div>`;
  return `<aside class="settings-sidebar">
    <a class="settings-back btn ghost">${settingsIcon('back')} Back</a>
    <h2>Settings</h2>
    <div class="side-search settings-search">${settingsIcon('search')}<input type="search" placeholder="Search settings"></div>
    <nav>
      ${group('App', [link(settingsIcon('settings'), 'General'), link(settingsIcon('gauge'), 'Runs and limits'), link(settingsIcon('levels'), 'Task levels')])}
      ${group('Subscription agents', [link(agent('codex'), 'ChatGPT', { fuel: '99% left', dot: 'ready' }), link(agent('kimi'), 'Kimi', { dot: 'ready' }),
        link(agent('antigravity'), 'Antigravity', { fuel: 'None left now', dot: 'resting' })])}
      ${group('Pay-per-use agents', [link(agent('openai'), 'OpenAI API', { fuel: '$47.48 left', dot: 'ready' }), link(agent('claude'), 'Claude', { fuel: '$126.40 left', dot: 'ready' }),
        link(agent('openrouter'), 'OpenRouter', { fuel: '$7.19 left', dot: 'ready' })])}
      ${group('Integrations', [link(settingsIcon('github'), 'GitHub'), link(settingsIcon('terminal'), 'Claude Code')])}
      ${group('Access', [link(settingsIcon('users'), 'People'), link(settingsIcon('user'), 'Your account'),
        link(settingsIcon('mail'), 'Sign-in and email', { active: true }), link(settingsIcon('globe'), 'Web address'), link(settingsIcon('share'), 'Share the app')])}
      ${group('Data and help', [link(settingsIcon('archive'), 'Backup and restore'), link(settingsIcon('life-buoy'), 'Help and troubleshooting')])}
    </nav>
  </aside>`;
}

// ---------- pieces of the new page ----------
const header = `<header class="settings-page-header"><div><h1>Sign-in and email</h1><p>How people get into Subcrew, and the emails it sends.</p></div></header>`;
const todoCard = (sent = false) => sent
  ? `<div class="todo-card"><span class="todo-ic">${ic('mail', 20)}</span>
    <div class="todo-text"><b>Link sent to ${MAIL}</b><span>Open your email in a new tab of this browser and click the link within 15 minutes.</span></div>
    <button>Send a new link</button></div>`
  : `<div class="todo-card"><span class="todo-ic">${ic('mailCheck', 20)}</span>
    <div class="todo-text"><b>Confirm your email</b><span>Then Subcrew can email you a link if you ever forget your Subcrew password.</span></div>
    <button class="primary">Confirm my email</button></div>`;
const sw = (on = true) => `<label class="switch"><input type="checkbox" role="switch"${on ? ' checked' : ''}><span class="slider" aria-hidden="true"></span></label>`;
const ready = ({ note = '', links = ['Change setup'] } = {}) => `<div class="method-state"><i class="state-dot ok"></i><span class="ok-words">Ready</span>${note ? `<span class="sep">·</span><span>${note}</span>` : ''}${links
  .map((link) => `<span class="sep">·</span><button class="linklike">${link}</button>`).join('')}</div>`;
const notSetUp = (extra = '') => `<div class="method-state"><i class="state-dot off"></i><span>Not set up</span>${extra ? `<span class="sep">·</span><span>${extra}</span>` : ''}</div>`;
const method = ({ icon, name, desc, state = '', control = '' }) => `<div class="setting-row method">
  <div class="setting-text method-text"><span class="method-ic">${icon}</span>
    <div><div class="setting-name">${name}</div><div class="setting-description">${desc}</div>${state}</div></div>
  ${control ? `<div class="setting-control">${control}</div>` : ''}</div>`;
const section = (title, rows, tip = '') => `<section class="settings-section"><h2>${title}</h2>${rows.join('')}${tip}</section>`;

const passwordRow = method({ icon: ic('key'), name: 'Email and password', desc: 'People type their email and their Subcrew password.', control: '<span class="always">Always on</span>' });
const githubRow = (isReady = true) => method({ icon: settingsIcon('github'), name: 'Sign in with GitHub', desc: 'Adds a “Continue with GitHub” button to the sign-in page.',
  state: isReady ? ready() : notSetUp('takes about 5 minutes'), control: isReady ? sw(true) : '<button>Set up</button>' });
const googleRow = (isReady = true) => method({ icon: GOOGLE, name: 'Sign in with Google', desc: 'Adds a “Continue with Google” button to the sign-in page.',
  state: isReady ? ready({ note: 'only for Google accounts you add' }) : notSetUp('takes about 10 minutes'), control: isReady ? sw(true) : '<button>Set up</button>' });
const mailRow = (isReady = true) => method({ icon: ic('mail'), name: 'Send emails',
  desc: isReady ? `Invites and “Forgot password?” links go out from <b>${MAIL}</b>.` : 'Sends invites and “Forgot password?” links by email. Until you set this up, you copy each link and send it yourself.',
  state: isReady ? ready({ links: ['Send me a test', 'Change setup'] }) : notSetUp('easiest with Gmail'), control: isReady ? sw(true) : '<button>Set up</button>' });

function page({ card = '', fresh = false, phone = false } = {}) {
  return `<article class="settings-page">
    ${phone ? `<a class="settings-index-link btn ghost">${settingsIcon('chevron')} Settings</a>` : ''}
    ${header}
    ${card === 'confirm' ? todoCard(false) : card === 'sent' ? todoCard(true) : ''}
    ${section('Ways to sign in', [passwordRow, githubRow(!fresh), googleRow(!fresh)])}
    ${section('Emails', [mailRow(!fresh)],
      fresh ? '<p class="settings-note tip">Each “Set up” shows the steps one by one, with a button that opens the right page.</p>' : '')}
  </article>`;
}

const laptop = (inner, { overlay = '' } = {}) => `<div class="shell">${nav()}<div class="settings-view">${inner}</div></div>${overlay}`;
const modal = (width, inner) => `<div class="modal-backdrop"><div class="modal" style="width:${width}px">${inner}</div></div>`;
const closeBtn = `<button class="icon-btn" aria-label="Close">${ic('x')}</button>`;
// An address that breaks only after a slash.
const url = (text) => `<code>${text.replace(/\//g, '/<wbr>')}</code>`;
const copyBox = (text) => `<div class="command-box">${url(text)}<button class="small">Copy</button></div>`;
const external = (label) => `<button class="small">${label} ${ic('external', 15)}</button>`;

// ---------- the dialogs ----------
const confirmStep1 = modal(470, `
  <div class="modal-top"><h2>Confirm your email</h2>${closeBtn}</div>
  <p class="modal-lead">We’ll email a link to <b>${MAIL}</b>. You’ll open it in a new tab of this browser.</p>
  <div class="m-field"><span class="m-label">Your Subcrew password</span>
    <div class="m-input focus"><span class="dots">••••••••••••</span><span class="end">${ic('eye')}</span></div>
    <p class="m-hint">${ic('info')}<span>The password of your Subcrew account. <b>Not a Gmail or Google password, and not the app password.</b></span></p></div>
  <div class="modal-actions"><button>Cancel</button><button class="primary">Send the link</button></div>`);

const confirmStep2 = modal(470, `
  <div class="modal-top"><span></span>${closeBtn}</div>
  <span class="bigmark">${ic('mail')}</span>
  <p class="big-title">Check your email</p>
  <p class="modal-lead">We sent a link to <b>${MAIL}</b>. Open your email in a new tab of this browser and click the link within 15 minutes.</p>
  <p class="m-small">It won’t work from your phone or another browser. Nothing came? Look in Spam, or send a new link in 45 seconds.</p>
  <div class="modal-actions"><button class="primary">OK</button></div>`);

const githubSetup = modal(640, `
  <div class="modal-top"><h2>${settingsIcon('github')} GitHub sign-in setup</h2>${closeBtn}</div>
  <p class="modal-lead">You only need this when you set it up or change it.</p>
  <ol class="steps">
    <li><div class="step-head"><b>Make an app on GitHub</b>${external('Open GitHub')}</div>
      <p>Name it Subcrew. When GitHub asks, paste these two addresses:</p>
      <div class="kv"><span>Homepage URL</span>${copyBox(`https://${DOMAIN}`)}</div>
      <div class="kv"><span>Authorization callback URL</span>${copyBox(`https://${DOMAIN}/api/login/github/callback`)}</div></li>
    <li><div class="step-head"><b>Copy the keys from GitHub to here</b></div>
      <p>Copy the Client ID. Then click “Generate a new client secret” and copy that too. GitHub shows it only once.</p>
      <div class="kv"><span>Client ID</span><div class="m-input mono-val">Ov23li8kQx2PZr4mTnWc</div></div>
      <div class="kv"><span>Client secret</span><div class="saved-line"><span class="saved">Saved · ends in 3f2a</span><div class="m-input"><span class="ph">Paste a new secret</span></div></div></div></li>
  </ol>
  <div class="modal-actions spread"><button class="danger-link">Remove GitHub sign-in</button><span class="right"><button>Cancel</button><button class="primary">Save</button></span></div>`);

const googleSetup = modal(640, `
  <div class="modal-top"><h2>${GOOGLE} Google sign-in setup</h2>${closeBtn}</div>
  <p class="modal-lead">You only need this when you set it up or change it.</p>
  <ol class="steps tight">
    <li><div class="step-head"><b>Set up the sign-in screen</b>${external('Open Google Cloud')}</div>
      <p>Press “Get started”. App name: Subcrew. Audience: External. Add your email where it asks.</p></li>
    <li><div class="step-head"><b>Make the sign-in key</b>${external('Open Clients')}</div>
      <p>Press “Create client”, choose “Web application”, and under “Authorized redirect URIs” paste:</p>
      ${copyBox(`https://${DOMAIN}/api/login/google/callback`)}</li>
    <li><div class="step-head"><b>Copy the keys from Google to here</b></div>
      <p>Google shows the Client secret when you create the client. Copy it right away.</p>
      <div class="kv"><span>Client ID</span><div class="m-input mono-val">300562…apps.googleusercontent.com</div></div>
      <div class="kv"><span>Client secret</span><div class="saved-line"><span class="saved">Saved · ends in 9xQe</span><div class="m-input"><span class="ph">Paste a new secret</span></div></div></div></li>
  </ol>
  <div class="who-box">${ic('info')}<span><b>Who can use it:</b> while Google shows your app as “Testing”, only the Google accounts on its test list can sign in.</span>${external('Open the test list')}</div>
  <div class="modal-actions spread"><button class="danger-link">Remove Google sign-in</button><span class="right"><button>Cancel</button><button class="primary">Save</button></span></div>`);

const mailSetup = modal(640, `
  <div class="modal-top"><h2>${ic('mail')} Email setup</h2>${closeBtn}</div>
  <p class="modal-lead">Subcrew sends its emails from your Gmail.</p>
  <ol class="steps">
    <li><div class="step-head"><b>Your Gmail address</b></div><div class="m-input" style="margin-top:8px">${MAIL}</div></li>
    <li><div class="step-head"><b>A Gmail app password</b>${external('Open Google')}</div>
      <p>A 16-letter code you make in your Google account. Google calls it an “app password”. It is not your Gmail password and not your Subcrew password.</p>
      <p class="faint">Google shows this only when 2-Step Verification is on. If it says the setting isn’t available, turn that on first.</p>
      <div class="saved-line"><span class="saved">Saved · ends in wxyz</span><div class="m-input"><span class="ph">Paste a new app password</span></div></div></li>
  </ol>
  <div class="disclose">${ic('chevronDown')}Not using Gmail? Use another mail server</div>
  <div class="modal-actions spread"><button class="danger-link">Remove email sending</button><span class="right"><button>Cancel</button><button class="primary">Save</button></span></div>`);

// ---------- the page an emailed link opens ----------
const signinPage = (inner) => `<div class="signin-shell login-page">
  <div class="signin-left">
    <div class="signin-brand"><img src="../../public/icon.png" width="30" height="30" alt="">Subcrew</div>
    <div class="signin-center">${inner}</div>
    <p class="signin-where">${ic('lock')}<span>${DOMAIN}</span></p>
  </div>
  <div class="signin-art"><p class="signin-say">Hand off the work. Keep control.</p>
    <p class="signin-say-sub">Subcrew hands each job to an available AI agent, keeps to your budget and shows you every step.</p>
  </div>
</div>`;
const linkPage = signinPage(`
      <span class="signin-bigmark">${ic('mailCheck', 28)}</span>
      <h1 class="signin-title">Confirm your email</h1>
      <p class="signin-lead">Type your Subcrew password once more to confirm <b>${MAIL}</b>. We ask twice to keep your account safe.</p>
      <div class="signin-field"><div class="signin-label"><label>Your Subcrew password</label></div>
        <div class="signin-input mock"><span class="dots">••••••••••••</span><span class="signin-eye">${ic('eye')}</span></div></div>
      <p class="signin-hint">${ic('info')}Not a Gmail, Google or app password.</p>
      <div class="signin-btn primary">Confirm my email</div>`);
const linkElsewhere = signinPage(`
      <span class="signin-bigmark">${settingsIcon('laptop')}</span>
      <h1 class="signin-title">Open this link on your computer</h1>
      <p class="signin-lead">This link works only in the browser where you use Subcrew. Open your email there and click the link again. It still works for 15 minutes.</p>
      <p class="signin-hint">${ic('info')}Nothing was changed.</p>`);

const toast = `<div class="toast-mock">${ic('checkCircle')}<span>Your email is confirmed. “Forgot password?” now works for you.</span></div>`;

// ---------- the board ----------
const shot = (id, title, sub, frame, note, kind = 'laptop') => `<div class="shot ${kind}">
  <div class="cap"><span class="id">${id}</span>${title}<small>${sub}</small></div>
  <div class="frame ${kind}" id="frame-${id}">${frame}</div>
  ${note ? `<p class="note">${note}</p>` : ''}</div>`;

const board = `
  <header class="b-head">
    <h1 class="b-title">Subcrew · Sign-in and email · simpler (V2)</h1>
    <p class="b-sub">The page shows only what matters: what is on, and whether it is ready. Keys, addresses and mail-server details move behind “Change setup”, as numbered steps in GitHub’s and Google’s own words. “Prove your email” becomes “Confirm your email”, and every password box says which password it means.</p>
    <p class="b-refs"><b>Ideas from:</b> Vercel (Sign-in methods), Claude (Connectors), GitBook (Login), Unify (Integrations) on Mobbin. <b>Look:</b> the app’s own colours, fonts and rows. <b>Checked by:</b> a fresh reviewer reading it as a first-time owner; its 8 points are fixed here.</p>
  </header>

  <div class="b-section">Your screen today <span>one row per thing, a switch to turn it off</span></div>
  <div class="b-row">
    ${shot('D1', 'Sign-in and email', 'with one thing still to do', laptop(page({ card: 'confirm' })),
      'Before: about 20 boxes and buttons on one page. Now: a card for the one thing left to do, then four rows. Green “Ready” means it is set up and on; the switch turns it off.')}
    ${shot('D2', 'Confirm your email · 1', 'after “Confirm my email”', laptop(page({ card: 'confirm' }), { overlay: confirmStep1 }),
      'The password box says exactly which password: your Subcrew one, not Gmail, Google or the app password.')}
  </div>
  <div class="b-row">
    ${shot('D3', 'Confirm your email · 2', 'the link is on its way', laptop(page({ card: 'confirm' }), { overlay: confirmStep2 }),
      'Where to open it, and where it won’t work. On a phone it says: “Open your email in a new tab of this browser, not in the Gmail app.”')}
    ${shot('D4', 'Back on the page', 'after OK', laptop(page({ card: 'sent' })),
      'The card shows the link is on its way, with “Send a new link” (it counts down first).')}
  </div>
  <div class="b-row">
    ${shot('D5', 'The page the link opens', 'last step', linkPage,
      'Says why the password is asked again. Today this page says “Sign in to Subcrew … proves your email”.')}
    ${shot('D6', 'The link opened somewhere else', 'phone, Gmail app, another browser', linkElsewhere,
      'Checked before it asks for anything: no password box, just where to open it.')}
  </div>
  <div class="b-row">
    ${shot('D7', 'Every day after that', 'nothing left to do', laptop(page()) + toast,
      'The card is gone. This is the whole page from then on.')}
    ${shot('P1', 'On a phone', '', `<div class="settings-view">${page({ card: 'confirm', phone: true })}</div>`, 'The same rows; the button sits under the card text. The page scrolls a little.', 'phone')}
  </div>

  <div class="b-section">Only when you change something <span>behind “Change setup” or “Set up”</span></div>
  <div class="b-row">
    ${shot('D8', 'GitHub sign-in setup', '', laptop(page(), { overlay: githubSetup }),
      'Two numbered steps in GitHub’s own words. “Open GitHub” opens the right page; Copy buttons for the two addresses. A saved secret is never shown, only its last 4 characters.')}
    ${shot('D9', 'Google sign-in setup', '', laptop(page(), { overlay: googleSetup }),
      'Three steps in Google’s own words, and who can use it while Google calls the app “Testing”.')}
  </div>
  <div class="b-row">
    ${shot('D10', 'Email setup', 'Gmail first', laptop(page(), { overlay: mailSetup }),
      'Gmail is the normal case: address and app password, with the 2-Step Verification warning. Mail server, port and From address hide under “Not using Gmail?”.')}
    ${shot('D11', 'A new Subcrew', 'nothing set up yet', laptop(page({ fresh: true })),
      'Instead of empty boxes: “Not set up” and one “Set up” button each. The confirm card appears only after email works.')}
  </div>

  <div class="b-notes">
    <div class="b-card"><h3>What changes</h3><ul>
      <li><b>Four rows instead of about twenty boxes.</b> Each row: what it is, one plain line, “Ready” or “Not set up”, and one switch or button.</li>
      <li><b>Problems show on the row.</b> If an email can’t be sent (for example the app password stopped working), the Send emails row turns red and says what to do.</li>
      <li><b>Setup moves behind “Change setup”</b>, as numbered steps in GitHub’s and Google’s own words, with buttons that open the right page and Copy buttons.</li>
      <li><b>“Prove your email” becomes “Confirm your email”.</b> Every password box says “Your Subcrew password”, and that it is not a Gmail, Google or app password.</li>
      <li><b>The link page checks where it was opened</b> before it asks for anything.</li>
      <li><b>“Send me a test”</b> sits on the Send emails row and goes to you. No address to type.</li>
    </ul></div>
    <div class="b-card"><h3>What stays the same</h3><ul>
      <li>The same safety rules: your Subcrew password when sending the link and again when opening it, in the browser where you use Subcrew.</li>
      <li>A saved secret is never shown again, only its last 4 characters.</li>
      <li>GitHub and Google can be turned on only after their keys are saved.</li>
      <li>Members and the demo login never see this page.</li>
    </ul></div>
    <div class="b-card"><h3>Later, my call</h3><ul>
      <li><b>Google sign-in for everyone you invite.</b> Today Google lets in only accounts on its test list. I’ll make Google accept everyone; Google wants a privacy page and a short check first, so that is a separate step.</li>
      <li>Subcrew’s own invite rule still decides who gets in.</li>
    </ul></div>
  </div>`;

document.getElementById('board').innerHTML = board;
// The Settings column scrolls so its open page shows, as it does after one scrolls down to it in the app.
for (const list of document.querySelectorAll('.settings-sidebar nav')) {
  const active = list.querySelector('.settings-link.active');
  if (active) list.scrollTop = active.offsetTop - list.offsetTop - 170;
}
document.body.dataset.ready = '1';
