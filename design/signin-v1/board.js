// Subcrew sign-in and accounts, design V1: builds the board of screens. Open board.html (render.cjs takes the pictures).
import { agentIcon } from '../../public/js/agentIcons.js';

const line = (d, extra = '') => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
const I = {
  github: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
  google: '<svg viewBox="0 0 48 48"><path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z"/><path fill="#FF3D00" d="m6.306 14.691 6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z"/><path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238A11.91 11.91 0 0 1 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z"/><path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303a12.04 12.04 0 0 1-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z"/></svg>',
  mail: line('<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m3.5 7 8.5 6 8.5-6"/>'),
  eye: line('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>'),
  arrow: line('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  back: line('<path d="M19 12H5M11 18l-6-6 6-6"/>'),
  mic: line('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>'),
  check: line('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  x: line('<path d="M6 6l12 12M18 6 6 18"/>'),
  alert: line('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>'),
  lock: line('<rect x="5" y="11" width="14" height="9.5" rx="2"/><path d="M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11"/>'),
  play: line('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="m10.5 8 4 2.5-4 2.5Z"/><path d="M8 20.5h8"/>'),
  eyeView: line('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>'),
  user: line('<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>'),
  pr: line('<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-4M13 4.5 10.5 7 13 9.5"/>'),
};

const mark = (key, big = false) => `<span class="dot ${key}${big ? ' big' : ''}">${agentIcon(key, { size: big ? 15 : 13, label: false })}</span>`;
const brand = `<div class="brand"><img src="../../public/icon.png" alt="" /><span>Subcrew</span></div>`;
const where = (verb = 'Signing in to') => `<p class="where">${I.lock}<span>${verb} subcrew.berkkarabacak.com</span></p>`;
const or = `<div class="or"><i></i><span>or</span><i></i></div>`;
const gh = (text = 'Continue with GitHub', last = false) => `<div class="btn">${I.github}<span>${text}</span>${last ? '<span class="last">Last used</span>' : ''}</div>`;
const gg = (text = 'Continue with Google') => `<div class="btn">${I.google}<span>${text}</span></div>`;
const field = (label, input, right = '') => `<div class="field"><div class="lab"><span>${label}</span>${right}</div>${input}</div>`;
const empty = (ph, cls = '') => `<div class="input ${cls}"><span class="ph">${ph}</span></div>`;
const filled = (text, cls = '', end = '') => `<div class="input ${cls}"><span>${text}</span>${end}</div>`;
const pw = (cls = '') => `<div class="input ${cls}"><span class="dots">••••••••••••</span><span class="end">${I.eye}</span></div>`;
const demoBox = `<div class="demo"><span class="ic">${I.play}</span><span class="tx"><b>Here for a demo?</b><span>Open the view-only demo of Subcrew</span></span><span class="go">${I.arrow}</span></div>`;
const wave = [8, 14, 20, 12, 17, 9, 15, 6].map((h) => `<i style="height:${h}px"></i>`).join('');

const art = `
  <div class="art">
    <p class="say">Hand off the work. Keep control.</p>
    <p class="say-sub">Subcrew hands each job to an available AI agent, keeps to your budget and shows you every step.</p>
    <div class="stage">
      <div class="win">
        <div class="win-top">${mark('kimi')}<b>Family website</b><span class="dim">· Kimi</span><span class="status"><i></i>Working · step 12 of 50</span></div>
        <div class="win-body">
          <div class="me">Add a contact form and test it.</div>
          <div class="agent">${mark('kimi')}<div class="say-a"><span>Added the form and three tests. Every test passes.</span>
            <div class="minis"><span class="mini ok">${I.check}3 tests pass</span><span class="mini">${I.pr}Pull request #18</span></div></div></div>
        </div>
      </div>
      <div class="voice"><span class="mic">${I.mic}</span><span>“Which agent does hard tasks?”</span><span class="wave">${wave}</span></div>
    </div>
    <div class="crew"><span class="lbl">Works with</span>
      <span class="ag">${mark('claude')}Claude</span><span class="ag">${mark('codex')}ChatGPT</span><span class="ag">${mark('kimi')}Kimi</span>
      <span class="ag">${mark('antigravity')}Antigravity</span><span class="ag">${mark('openrouter')}OpenRouter</span></div>
  </div>`;

// ---------- the form for each screen ----------
const F = {
  signin: (phone = false) => `
    <h1 class="t">Sign in to Subcrew</h1>
    <p class="lead">Your AI coding agents, in one place.</p>
    ${gh('Continue with GitHub', true)}${gg()}
    ${or}
    ${field('Email', empty('you@example.com'))}
    <div class="btn primary">Continue with email</div>
    <p class="switch">New to Subcrew? <a>Create an account</a></p>
    ${phone ? '' : demoBox}`,
  password: () => `
    <span class="back">${I.back}Other ways to sign in</span>
    <h1 class="t">Enter your password</h1>
    <p class="lead">Welcome back. One more step.</p>
    ${field('Email', filled('alex@example.com', 'locked', '<span class="edit">Edit</span>'))}
    ${field('Password', pw('focus'), '<a>Forgot password?</a>')}
    <div class="btn primary">Sign in</div>
    <div class="btn plain">Email me a sign-in link instead</div>`,
  wrong: () => `
    <span class="back">${I.back}Other ways to sign in</span>
    <h1 class="t">Enter your password</h1>
    <p class="lead">Welcome back. One more step.</p>
    <div class="alert">${I.alert}<span><b>That password is not right.</b> Try again, or get a sign-in link by email.</span></div>
    ${field('Email', filled('alex@example.com', 'locked', '<span class="edit">Edit</span>'))}
    ${field('Password', pw('bad'), '<a>Forgot password?</a>')}
    <p class="hint">${I.lock}After 8 wrong tries, this address waits 15 minutes.</p>
    <div class="btn primary">Sign in</div>
    <div class="btn plain">Email me a sign-in link instead</div>`,
  emailOnly: () => `
    <h1 class="t">Sign in to Subcrew</h1>
    <p class="lead">Use the email and password you got from the owner of this Subcrew.</p>
    ${field('Email', filled('alex@example.com'))}
    ${field('Password', pw('focus'), '<a>Forgot password?</a>')}
    <div class="btn primary">Sign in</div>
    <p class="switch">No account yet? Ask the owner for an invite.</p>
    ${demoBox}`,
  create: () => `
    <h1 class="t">Create your account</h1>
    <p class="lead">Start with GitHub or Google, or use your email.</p>
    ${gh('Sign up with GitHub')}${gg('Sign up with Google')}
    ${or}
    ${field('Your name', filled('Alex Morgan'))}
    ${field('Email', filled('alex@example.com'))}
    ${field('Password', pw('focus'))}
    <p class="hint good">${I.check}At least 8 characters: good.</p>
    <div class="btn primary">Create account</div>
    <p class="switch">Already have an account? <a>Sign in</a></p>`,
  invite: () => `
    <div class="inviter"><span class="avatar">B</span><span class="who"><b>Berk</b><span>Owner of this Subcrew</span></span></div>
    <h1 class="t">Berk invited you to Subcrew</h1>
    <p class="lead">This invite is for alex@example.com and works for 7 days.</p>
    <div class="rolebox"><span class="chip role">${I.user}Member</span><span>You can <b>start agents, chat with them and change projects</b>. Settings and money stay with the owner.</span></div>
    ${gh('Accept with GitHub')}${gg('Accept with Google')}
    ${or}
    <div class="btn primary">Accept with email and a password</div>
    <p class="switch">Not you? Just ignore this invite.</p>`,
  email: () => `
    <span class="bigmark">${I.mail}</span>
    <h1 class="t">Check your email</h1>
    <p class="lead">We sent a sign-in link to <b style="color:var(--text)">alex@example.com</b>. Open it on this device. It works for 15 minutes.</p>
    <div class="btn">${I.back}<span>Back to sign in</span></div>
    <p class="switch" style="color:var(--faint)">You can send another link in 0:45</p>
    <p class="switch" style="margin-top:10px">Nothing came? Look in your spam folder.</p>`,
  demo: () => `
    <span class="back">${I.back}Back to sign in</span>
    <div class="title-row"><h1 class="t">Open the demo</h1><span class="chip view">${I.eyeView}View only</span></div>
    <p class="lead">See the real Subcrew with live projects. Nothing you do is saved.</p>
    ${field('Demo password', pw('focus'))}
    <p class="hint">It is in the message with your demo link.</p>
    <div class="btn primary">Open the demo</div>
    <ul class="checks">
      <li>${I.check}<span>Look at every project, chat, plan and the spending page.</span></li>
      <li>${I.check}<span>Ask the voice assistant anything. It can preview changes; nothing is saved.</span></li>
      <li class="no">${I.x}<span>Downloads and keys are off.</span></li>
    </ul>`,
};

const laptop = (theme, body, { verb, compact } = {}) => `<div class="frame laptop ${theme}${compact ? ' compact' : ''}"><div class="left">${brand}<div class="center">${body}</div>${where(verb)}</div>${art}</div>`;
const phone = (theme, body, demo = false) => `<div class="frame phone ${theme}">${brand}<div class="center">${body}</div>${demo ? demoBox : ''}<p class="where" style="margin-top:16px">${I.lock}<span>subcrew.berkkarabacak.com</span></p></div>`;

const SCREENS = [
  ['S1', 'laptop', 'Sign in', 'dark', laptop('dark', F.signin()),
    'GitHub first, then Google, then email. “Last used” remembers the last way in on this browser. The demo box opens today’s view-only demo login. The right side shows what Subcrew does.'],
  ['S2', 'laptop', 'Sign in', 'light', laptop('light', F.signin()),
    'The same page when the computer uses light mode. Light and dark follow the device, like the app.'],
  ['S3', 'laptop', 'Password', 'after the email', laptop('dark', F.password()),
    'The email stays on screen with Edit. The eye shows the password. “Email me a sign-in link” appears only when this server can send mail.'],
  ['S4', 'laptop', 'Wrong password', 'error', laptop('dark', F.wrong()),
    'Says plainly what went wrong in a red that is not the coral of the buttons, keeps the email and the sign-in-link way out, and shows the same lock-out rule the app has today (8 wrong tries per address, then 15 minutes).'],
  ['S5', 'laptop', 'Email only', 'a fresh copy from GitHub', laptop('dark', F.emailOnly()),
    'What a new copy of Subcrew shows before its owner sets up GitHub or Google sign-in: email and password on one page.'],
  ['S6', 'laptop', 'Create account', 'when sign-up is open', laptop('dark', F.create(), { verb: 'Joining', compact: true }),
    'Shown only when the owner allows sign-up, or from an invite. The password needs 8 characters; the line under it turns green when it is long enough.'],
  ['S7', 'laptop', 'Invite', 'from an invite link', laptop('dark', F.invite(), { verb: 'Joining' }),
    'What an invited person sees: who invited them, for which email, and what a Member may do. One click with GitHub or Google, or email and a password.'],
  ['S8', 'laptop', 'Check your email', 'after “Forgot password?”', laptop('dark', F.email()),
    'After “Forgot password?” or “Email me a sign-in link”. The link works for 15 minutes. A new link can be sent after 45 seconds; the line turns into a link then. On an invite-only Subcrew the page also says the owner can reset the password.'],
  ['S9', 'laptop', 'Demo', 'view only', laptop('dark', F.demo()),
    'For investors and visitors. This is the guest login that is live today, on a clearer page that says what works and what is switched off.'],
  ['P1', 'phone', 'Sign in', 'phone', phone('dark', F.signin(true), true), 'Phone: the same choices in one column; the product picture is left out.'],
  ['P2', 'phone', 'Wrong password', 'phone', phone('dark', F.wrong()), 'Phone: the error state.'],
  ['P3', 'phone', 'Demo', 'phone', phone('light', F.demo()), 'Phone, light mode: the demo login.'],
];

const shot = ([id, device, name, state, html, note]) => `
  <div class="shot ${device}" data-id="${id}">
    <div class="cap"><span class="id">${id}</span><span>${name}</span><small>${device === 'laptop' ? 'Laptop 1366 × 768' : 'Phone 390 × 844'} · ${state}</small></div>
    ${html.replace('class="frame', `id="frame-${id}" class="frame`)}
    <p class="note">${note}</p>
  </div>`;

const laptops = SCREENS.filter((s) => s[1] === 'laptop');
const phones = SCREENS.filter((s) => s[1] === 'phone');
const rows = [];
for (let i = 0; i < laptops.length; i += 2) rows.push(`<div class="row">${laptops.slice(i, i + 2).map(shot).join('')}</div>`);

document.getElementById('board').innerHTML = `
  <div class="b-head">
    <h1 class="b-title">Subcrew · Sign in and accounts · V1</h1>
    <p class="b-sub">Design for approval · 8 December 2026 · 9 laptop screens (1366 × 768) and 3 phone screens (390 × 844) · colours, corners and fonts are the app’s own · light and dark follow the device</p>
    <p class="b-refs">Ideas taken from real products: <b>Lovable</b> (form on the left, product on the right), <b>Vercel</b> (GitHub first), <b>Copy.ai</b> (“Last used” tag), <b>OpenAI</b> (password after the email), <b>Higgsfield</b> (a clear wrong-password box), <b>Vapi</b> (dark split page).</p>
  </div>
  <div class="b-section">Laptop <span>S1 to S9</span></div>
  ${rows.join('')}
  <div class="b-section">Phone <span>P1 to P3</span></div>
  <div class="row">${phones.map(shot).join('')}</div>
  <div class="b-section">How it works</div>
  <div class="notes">
    <div class="card"><h3>The rules</h3><ul>
      <li><b>Three ways in:</b> GitHub, Google, or email and password. GitHub and Google appear only when the server’s owner has set them up; a fresh copy shows email only (S5).</li>
      <li><b>The first person</b> on a new server becomes its Owner.</li>
      <li><b>Who may join</b> is the owner’s choice: invite only (the default), anyone with the address, or nobody new.</li>
      <li><b>Roles:</b> Owner (everything), Member (runs agents and changes projects), Guest (view only, today’s demo login).</li>
      <li><b>“Last used”</b> is remembered on this browser only.</li>
      <li><b>Wrong passwords:</b> the same rule as today, 8 wrong tries from one address, then a 15-minute wait.</li>
      <li><b>Forgot password:</b> an email link when the server can send mail; otherwise the owner resets it.</li>
    </ul></div>
    <div class="card"><h3>What changes from today</h3><ul>
      <li>Today everybody signs in with <b>one shared password</b>, plus the view-only demo password.</li>
      <li>New: <b>everyone has their own account</b>, so the activity log and spending can show who did what.</li>
      <li>The page is called <b>Subcrew</b> (today it says Claude Agent Runner).</li>
      <li>The <b>demo stays</b>: “Here for a demo?” opens the same view-only login that is live today.</li>
      <li>Nothing changes for the app on one computer: it still needs no sign-in.</li>
    </ul></div>
    <div class="card"><h3>Next, after this is approved</h3><ul>
      <li><b>Settings → People:</b> invite, change role, remove, and reset a password.</li>
      <li><b>Two-step sign-in</b> (an authenticator app) and passkeys.</li>
      <li><b>Paid plans and sign-up</b> for a Subcrew that we host for others.</li>
      <li>Build order after approval: accounts and roles first (server), then these pages, then Settings → People.</li>
    </ul></div>
  </div>`;
document.body.dataset.ready = '1';
