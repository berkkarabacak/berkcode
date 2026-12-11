// Settings → People (owners) and Settings → Your account (everyone with an account), in the web version: sign-in and
// accounts, part 3. The server checks every change again (src/accountRoutes.js). An invite or reset link is shown once,
// in the page or its dialog, and never kept or logged here.
import { $, $$, api, confirmModal, esc, icon, modal, timeAgo, toast } from './util.js';
import { appearanceControl, commandBox, pageRow, settingRow, settingsSection, wireCopyButtons } from './settingsUi.js';
import { openMenu } from './menu.js';
import { signOutClearingDrafts } from './drafts.js';

const ROLE_WORDS = { owner: 'Owner', member: 'Member' };
const NOTE_KEY = 'subcrew-people-note-closed';
const MAIN_OWNER_PASSWORD = 'Changing it signs you out on every other browser and removes all access tokens and app connections. Whoever signs in with the shared password then needs the new one.';

export const SIGNUP_MODES = [
  ['invite', 'Invite only', 'People join with an invite link from an owner.'],
  ['open', 'Anyone with the address', 'Anyone who opens the address can make a Member account.'],
  ['closed', 'Nobody new', 'Nobody can make an account, and invite links stop working until you change this.'],
];

/** A Member runs agents and changes projects; settings, people and other people's projects are for owners. */
export const isMember = (state) => Boolean(state?.serverMode && state.me?.role === 'member');

const displayName = (person) => person.name || person.email || 'this person';

export const roleChip = (role) => `<span class="person-role ${role === 'owner' ? 'owner' : 'member'}">${ROLE_WORDS[role] ?? 'Member'}</span>`;

/** The choices in a person's ⋯ menu. The main owner can't be removed or made a Member, and nobody removes themselves. */
export function personMenuItems(person, me) {
  const items = [];
  if (person.role === 'member') items.push({ label: 'Make owner', action: 'owner' });
  else if (!person.main_owner) items.push({ label: 'Make member', action: 'member' });
  if (person.id !== me && !person.main_owner) items.push({ label: 'Make a reset link', action: 'reset' });
  if (person.id !== me && !person.main_owner) items.push({ label: 'Remove', action: 'remove', danger: true });
  return items;
}

export function personRowHtml(person, me) {
  const facts = [
    person.email || 'No email yet',
    person.main_owner ? 'Main owner' : '',
    person.last_sign_in_at ? `Last sign-in ${timeAgo(person.last_sign_in_at)}` : 'Has not signed in yet',
  ].filter(Boolean);
  const signedIn = person.signed_in > 0
    ? '<span class="settings-dot ready" role="img" aria-label="Active in the last 2 hours" title="Active in the last 2 hours"></span>' : '';
  const menu = personMenuItems(person, me).length
    ? `<button type="button" class="small ghost person-menu" data-person-menu="${Number(person.id)}" aria-haspopup="menu" aria-expanded="false" aria-label="${esc(`Options for ${displayName(person)}`)}" title="Options">${icon('dots', 16)}</button>`
    : '';
  return settingRow({
    name: `${person.name || 'No name yet'}${person.id === me ? ' (you)' : ''}`,
    description: facts.join(' · '),
    control: `<div class="setting-actions person-actions">${signedIn}${roleChip(person.role)}${menu}</div>`,
  });
}

export function inviteRowHtml(invite) {
  const by = invite.created_by_name ? ` · Made by ${invite.created_by_name}` : '';
  const until = new Date(invite.expires_at).toLocaleDateString([], { day: 'numeric', month: 'short' });
  return settingRow({
    name: invite.email,
    description: `${ROLE_WORDS[invite.role] ?? 'Member'}${by} · Works until ${until}`,
    control: `<button type="button" class="small danger" data-remove-invite="${Number(invite.id)}" aria-label="${esc(`Remove the invite for ${invite.email}`)}">Remove</button>`,
  });
}

export function signupChoicesHtml(mode) {
  return `<fieldset class="signup-modes"><legend class="sr-only">Who may join</legend>${SIGNUP_MODES.map(([value, label, help]) =>
    `<label class="signup-mode"><input type="radio" name="signup_mode" value="${value}"${mode === value ? ' checked' : ''}${mode ? '' : ' disabled'}>
      <span><span class="signup-mode-name">${label}</span><span class="setting-description">${help}</span></span></label>`).join('')}</fieldset>`;
}

const SET_UP_MAIL = 'To have Subcrew send it by email, set up email under <a href="#/settings/sign-in">Sign-in and email</a>.';

/**
 * Shown once, right after the owner made the link. While email is on (part 4) the server has emailed it too: `emailed`
 * says whether that worked, and the link stays here to copy in case the email does not arrive.
 */
export function inviteResultHtml({ email, link, emailed, email_error: emailError }) {
  const said = emailed === true
    ? `<p>We emailed the invite to <b>${esc(email)}</b>. You can also send this link yourself.</p>`
    : emailed === false
      ? `<p class="field-msg bad" role="alert">The email to <b>${esc(email)}</b> could not be sent: ${esc(emailError || 'the mail server did not take it')}. Send this link yourself.</p>`
      : `<p>Send this link to <b>${esc(email)}</b> yourself. ${SET_UP_MAIL}</p>`;
  return `<div class="link-once">${said}
    ${commandBox(link)}<p class="settings-note">Works for 7 days, once. It is shown only now.</p></div>`;
}

export function resetLinkHtml(person, { link, emailed, email, email_error: emailError }) {
  const said = emailed === true
    ? `<p>We emailed it to <b>${esc(email)}</b>. With it they choose a new password and sign in. You can also send it yourself.</p>`
    : emailed === false
      ? `<p class="field-msg bad" role="alert">The email to <b>${esc(email)}</b> could not be sent: ${esc(emailError || 'the mail server did not take it')}. Send it to them yourself.</p>`
      : '<p>Send it to them yourself. With it they choose a new password and sign in.</p>';
  return `<h2 id="reset-link-title">Reset link for ${esc(person.name || person.email || 'this person')}</h2>
    ${said}
    ${commandBox(link)}<p class="settings-note">Works for 24 hours, once. It is shown only now.</p>
    <div class="row" style="justify-content:flex-end"><button type="button" class="primary" data-close>Done</button></div>`;
}

function noteClosed(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(NOTE_KEY) === '1';
  } catch {
    return false;
  }
}

/** The main owner's closable note: until each person has their own account, the shared password signs in as them. */
export function peopleNoteHtml(me, storage) {
  if (!me?.main_owner || noteClosed(storage)) return '';
  return `<div class="banner people-note" data-people-note><span>Today everyone who has the shared password signs in as you. Invite each person, then <a href="#/settings/account/password">change your password</a>.</span>
    <button type="button" class="small ghost" data-people-note-close aria-label="Close this note" title="Close">${icon('x', 14)}</button></div>`;
}

export function peoplePage({ me }) {
  const people = settingsSection('People', '<div id="setting-people" tabindex="-1"><div id="people-list" aria-live="polite"><p class="settings-note">Loading…</p></div></div>',
    'Owners can change everything. Members run agents and change projects, but not settings.');
  const invite = pageRow('people', 'invite', {
    labelFor: 'invite-email',
    control: `<div class="setting-actions invite-controls">
      <input type="email" id="invite-email" name="email" inputmode="email" autocomplete="off" maxlength="254" placeholder="name@example.com" required>
      <select id="invite-role" name="role" aria-label="Role for the invite"><option value="member" selected>Member</option><option value="owner">Owner</option></select>
      <button type="submit" class="primary" id="invite-make">Make invite link</button></div>`,
    detail: '<p class="settings-note" id="invite-closed" hidden>Who may join is set to Nobody new, so invite links do not work.</p><div id="invite-result"></div>',
  });
  const invites = settingsSection('Invites', `<form id="invite-form" novalidate>${invite}</form>
    <div id="setting-invites" tabindex="-1"><div id="invite-list" aria-live="polite"></div></div>`);
  const join = settingsSection('Joining and guests', pageRow('people', 'signup', {
    detail: `${signupChoicesHtml(null)}<div class="field-msg" id="signup-msg" role="status"></div>`,
  }) + pageRow('people', 'guest-login', {
    control: '<div class="setting-actions"><button type="button" id="guest-make">Make a guest password</button><button type="button" id="guest-off" hidden>Turn off</button></div>',
    detail: '<div id="guest-result" role="status"></div>',
  }));
  return `<div id="people">${peopleNoteHtml(me)}${people}${invites}${join}</div>`;
}

/** The demo (guest) login: a second, view-only password. It moved here from Settings → Access. */
export function wireGuestLogin(root, request = api) {
  const make = $('#guest-make', root);
  const off = $('#guest-off', root);
  const result = $('#guest-result', root);
  if (!make) return;
  const show = ({ on, signed_in: signedIn = 0 }) => {
    off.hidden = !on;
    make.textContent = on ? 'Make a new guest password' : 'Make a guest password';
    if (!result.dataset.password) result.innerHTML = on
      ? `<p class="settings-note">The guest login is on${signedIn ? ` (${signedIn} guest${signedIn === 1 ? '' : 's'} signed in)` : ''}. A new password signs guests out.</p>`
      : '<p class="settings-note">Off. Nobody can sign in as a guest.</p>';
  };
  request('GET', '/api/guest-login').then(show).catch(() => {});
  make.onclick = async () => {
    make.disabled = true;
    try {
      const { password } = await request('POST', '/api/guest-login');
      result.dataset.password = '1';
      result.innerHTML = `<p>Give this password to your guests with the app address. It is shown only once.</p>${commandBox(password)}`;
      show({ on: true });
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      make.disabled = false;
    }
  };
  off.onclick = async () => {
    off.disabled = true;
    try {
      delete result.dataset.password;
      show(await request('DELETE', '/api/guest-login'));
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      off.disabled = false;
    }
  };
}

export function wirePeople(root, {
  request = api, confirm = confirmModal, menu = openMenu, dialog = modal, storage = globalThis.localStorage, onSelfChanged,
} = {}) {
  const list = $('#people-list', root);
  const invites = $('#invite-list', root);
  const form = $('#invite-form', root);
  const result = $('#invite-result', root);
  const signupMsg = $('#signup-msg', root);
  let data = null;

  const closed = () => data?.signup_mode === 'closed';
  function syncInviteForm() {
    $('#invite-make', root).disabled = closed();
    $('#invite-closed', root).hidden = !closed();
  }
  function draw() {
    list.innerHTML = data.people.map((person) => personRowHtml(person, data.me)).join('');
    invites.innerHTML = data.invites.length ? data.invites.map(inviteRowHtml).join('') : '<p class="settings-note">No open invites.</p>';
    for (const input of $$('input[name="signup_mode"]', root)) {
      input.checked = input.value === data.signup_mode;
      input.disabled = false;
    }
    syncInviteForm();
  }
  async function load() {
    let fresh;
    try {
      fresh = await request('GET', '/api/people');
    } catch (error) {
      if (root.isConnected) list.innerHTML = `<p class="settings-note field-msg bad">${esc(error.message || 'People could not be loaded.')}</p>`;
      return;
    }
    if (!root.isConnected) return;
    data = fresh;
    draw();
  }
  /** Runs a change; a refusal shows as a toast and the list is loaded again, as it may be out of date. */
  async function change(run, done) {
    try {
      const value = await run();
      if (done) toast(done);
      return value ?? true;
    } catch (error) {
      toast(error.message, 'error');
      load();
      return null;
    }
  }

  async function act(person, action) {
    const name = displayName(person);
    if (action === 'remove') {
      if (!await confirm(`Remove ${name}?`, 'They are signed out at once, and the access tokens and app connections that Settings → Claude Code lists as theirs stop working. Their projects stay.', 'Remove', true)) return;
      if (await change(() => request('DELETE', `/api/people/${person.id}`), `${name} was removed.`)) load();
    } else if (action === 'reset') {
      const link = await change(() => request('POST', `/api/people/${person.id}/reset-link`));
      if (link) dialog(resetLinkHtml(person, link), (element) => {
        element.setAttribute('role', 'dialog');
        element.setAttribute('aria-modal', 'true');
        element.setAttribute('aria-labelledby', 'reset-link-title');
        wireCopyButtons(element);
        $('[data-copy]', element)?.focus();
      });
    } else {
      const self = person.id === data.me;
      if (self && !await confirm('Make yourself a Member?', 'You can no longer change settings or invite people. The access tokens and app connections listed as yours stop working while you are a Member, and apps may have to connect again.', 'Make me a Member', true)) return;
      const role = action === 'owner' ? 'owner' : 'member';
      if (!await change(() => request('PATCH', `/api/people/${person.id}`, { role }), `${name} is now ${role === 'owner' ? 'an owner' : 'a Member'}.`)) return;
      if (self) onSelfChanged?.();
      else load();
    }
  }

  root.addEventListener('click', async (event) => {
    const target = event.target;
    const menuButton = target.closest?.('[data-person-menu]');
    if (menuButton && data) {
      const person = data.people.find(({ id }) => String(id) === menuButton.dataset.personMenu);
      if (!person) return;
      menu(menuButton, personMenuItems(person, data.me).map((item) => ({ ...item, run: () => act(person, item.action) })));
      return;
    }
    const removeInvite = target.closest?.('[data-remove-invite]');
    if (removeInvite && data) {
      const invite = data.invites.find(({ id }) => String(id) === removeInvite.dataset.removeInvite);
      if (!invite) return;
      if (!await confirm('Remove this invite?', `The link for <b>${esc(invite.email)}</b> stops working.`, 'Remove', true)) return;
      if (await change(() => request('DELETE', `/api/invites/${invite.id}`), 'Invite removed.')) load();
      return;
    }
    if (target.closest?.('[data-people-note-close]')) {
      try {
        storage?.setItem(NOTE_KEY, '1');
      } catch {
        /* the note comes back next time */
      }
      target.closest('[data-people-note]').remove();
    }
  });

  root.addEventListener('change', async (event) => {
    const input = event.target;
    if (input.name !== 'signup_mode' || !data) return;
    const previous = data.signup_mode;
    signupMsg.className = 'field-msg';
    signupMsg.textContent = 'Saving…';
    try {
      data.signup_mode = (await request('PUT', '/api/signup', { mode: input.value })).signup_mode;
      signupMsg.className = 'field-msg ok';
      signupMsg.textContent = 'Saved';
    } catch (error) {
      data.signup_mode = previous;
      signupMsg.className = 'field-msg bad';
      signupMsg.textContent = error.message;
    }
    for (const choice of $$('input[name="signup_mode"]', root)) choice.checked = choice.value === data.signup_mode;
    syncInviteForm();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const email = form.elements.email.value.trim();
    if (!email) {
      result.innerHTML = '<p class="field-msg bad" role="alert">Enter the email address of the person you invite.</p>';
      form.elements.email.focus();
      return;
    }
    const button = $('#invite-make', root);
    button.disabled = true;
    result.innerHTML = '';
    try {
      const invite = await request('POST', '/api/invites', { email, role: form.elements.role.value });
      if (!root.isConnected) return;
      form.reset();
      result.innerHTML = inviteResultHtml(invite);
      load();
    } catch (error) {
      result.innerHTML = `<p class="field-msg bad" role="alert">${esc(error.message)}</p>`;
    } finally {
      button.disabled = closed();
    }
  });

  wireGuestLogin(root, request);
  load();
  return { load };
}

// ---------------- Your account ----------------

function valueControl(field, value, empty, label) {
  return `<div class="setting-actions account-value-row"><span class="account-value${empty ? ' muted' : ''}" id="account-${field}-value">${esc(value)}</span>
    <button type="button" id="account-${field}-edit" aria-expanded="false" aria-controls="account-${field}-form">${label}</button></div>`;
}

const formButtons = (label) =>
  `<div class="setting-actions"><button class="primary" type="submit">${label}</button><button type="button" data-cancel>Cancel</button></div>`;

// A new email needs the current password, and so does the main owner's first one (src/accountRoutes.js).
const emailNeedsPassword = (me) => Boolean(me.email || me.main_owner);

/** Name, email and role: drawn again with the saved account after each change. */
export function profileHtml(me) {
  const role = pageRow('account', 'role', {
    description: me.role === 'owner' ? 'You can change everything, settings and people too.' : 'You run agents and change projects. Settings and people are for owners.',
    control: roleChip(me.role),
  });
  const name = pageRow('account', 'name', {
    control: valueControl('name', me.name || 'No name yet', !me.name, 'Edit'),
    detail: `<form id="account-name-form" class="account-form" hidden>
      <label for="account-name">Your name</label>
      <input id="account-name" name="name" type="text" autocomplete="name" maxlength="80" required value="${esc(me.name ?? '')}">
      ${formButtons('Save name')}</form><div class="field-msg" id="account-name-msg" role="status"></div>`,
  });
  const email = pageRow('account', 'email', {
    control: valueControl('email', me.email || 'No email yet', !me.email, me.email ? 'Edit' : 'Add'),
    detail: `<form id="account-email-form" class="account-form" hidden>
      <label for="account-email">${me.email ? 'New email' : 'Your email'}</label>
      <input id="account-email" name="email" type="email" inputmode="email" autocomplete="email" maxlength="254" required value="${esc(me.email ?? '')}">
      ${emailNeedsPassword(me) ? `<label for="account-email-password">Current password <span class="hint">needed to ${me.email ? 'change' : 'add'} your email</span></label>
      <input id="account-email-password" name="current_password" type="password" autocomplete="current-password" required>` : ''}
      ${formButtons('Save email')}</form><div class="field-msg" id="account-email-msg" role="status"></div>`,
  });
  return role + name + email;
}

// An account made with GitHub or Google (part 4) has no password until its person gets one with a reset link.
const NO_PASSWORD_YET = 'You sign in with GitHub or Google, so you have no password here yet. To get one, use “Forgot password?” on the sign-in page, or ask an owner for a reset link.';

export function accountPage({ me }) {
  if (!me) return settingsSection('Your account', '<p class="settings-note">Sign in with your own account to see it here.</p>');
  const password = me.has_password === false ? pageRow('account', 'password', { description: NO_PASSWORD_YET }) : pageRow('account', 'password', {
    ...(me.main_owner ? { description: MAIN_OWNER_PASSWORD } : {}),
    control: '<button type="button" id="password-change" aria-expanded="false" aria-controls="password-form">Change</button>',
    detail: `<form id="password-form" hidden>
      <label for="password-current">Current password</label>
      <input id="password-current" type="password" name="current" autocomplete="current-password" required>
      <label for="password-new">New password <span class="hint">at least 8 characters</span></label>
      <input id="password-new" type="password" name="password" autocomplete="new-password" minlength="8" required>
      <label for="password-again">New password again</label>
      <input id="password-again" type="password" name="again" autocomplete="new-password" required>
      <div class="setting-actions"><button class="primary" type="submit">Change password</button><button type="button" id="password-cancel">Cancel</button></div>
    </form><div class="field-msg" id="password-msg" role="status"></div>`,
  });
  const signOut = pageRow('account', 'sign-out', { control: '<button type="button" id="account-sign-out">Sign out</button>' });
  const display = me.role === 'member'
    ? settingsSection('Display', pageRow('account', 'appearance', { labelFor: 'appearance', control: appearanceControl() })) : '';
  return settingsSection('Profile', `<div id="account-profile">${profileHtml(me)}</div>`) + settingsSection('Sign-in', password + signOut) + display;
}

function wireField(box, field, { save, onSaved }) {
  const edit = $(`#account-${field}-edit`, box);
  const form = $(`#account-${field}-form`, box);
  const out = $(`#account-${field}-msg`, box);
  const show = (open) => {
    form.hidden = !open;
    edit.hidden = open;
    edit.setAttribute('aria-expanded', String(open));
    if (open) $('input', form).focus();
    else {
      form.reset();
      edit.focus();
    }
  };
  edit.onclick = () => {
    out.textContent = '';
    show(true);
  };
  $('[data-cancel]', form).onclick = () => show(false);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const button = $('button[type=submit]', form);
    button.disabled = true;
    out.textContent = '';
    try {
      const saved = await save(form);
      onSaved(saved, field);
    } catch (error) {
      out.className = 'field-msg bad';
      out.textContent = error.message;
      button.disabled = false;
    }
  };
}

function wireProfile(box, me, { request, onSaved }) {
  const saved = (account, field) => {
    box.innerHTML = profileHtml(account);
    wireProfile(box, account, { request, onSaved });
    const out = $(`#account-${field}-msg`, box);
    out.className = 'field-msg ok';
    out.textContent = field === 'name' ? 'Name saved.' : 'Email saved.';
    $(`#account-${field}-edit`, box).focus();
    onSaved?.(account);
  };
  wireField(box, 'name', {
    save: (form) => request('PATCH', '/api/me', { name: form.elements.name.value.trim().replace(/\s+/g, ' ') }),
    onSaved: saved,
  });
  wireField(box, 'email', {
    save: (form) => request('PATCH', '/api/me', {
      email: form.elements.email.value.trim(),
      ...(emailNeedsPassword(me) ? { current_password: form.elements.current_password.value } : {}),
    }),
    onSaved: saved,
  });
}

/** The password form: the person's own password (POST /api/me/password). Their other browsers sign in again. */
export function wirePassword(root, { request = api, url = '/api/me/password', done = 'Password changed. Your other browsers sign in again with the new one.' } = {}) {
  const change = $('#password-change', root);
  const form = $('#password-form', root);
  const out = $('#password-msg', root);
  const show = (open) => {
    form.hidden = !open;
    change.setAttribute('aria-expanded', String(open));
    if (open) $('#password-current', root).focus();
    else {
      form.reset();
      change.focus();
    }
  };
  change.onclick = () => {
    out.textContent = '';
    show(form.hidden);
  };
  $('#password-cancel', root).onclick = () => show(false);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (form.elements.password.value !== form.elements.again.value) {
      out.className = 'field-msg bad';
      out.textContent = 'The two new passwords are different.';
      return;
    }
    const save = $('button[type=submit]', form);
    save.disabled = true;
    try {
      await request('POST', url, { current: form.elements.current.value, password: form.elements.password.value });
      out.className = 'field-msg ok';
      out.textContent = done;
      if (root.isConnected) show(false);
    } catch (error) {
      out.className = 'field-msg bad';
      out.textContent = error.message;
    } finally {
      save.disabled = false;
    }
  };
}

export function wireAccount(root, {
  me, request = api, onSaved, signOut = () => { location.href = '/login'; }, endSignIn = signOutClearingDrafts,
} = {}) {
  if (!me) return;
  wireProfile($('#account-profile', root), me, { request, onSaved });
  if (me.has_password !== false) wirePassword(root, { request });
  const button = $('#account-sign-out', root);
  button.onclick = async () => {
    button.disabled = true;
    // Signing out removes the unsent messages this browser keeps around ending the sign-in; its other tabs start again
    // (drafts.js).
    await endSignIn(() => request('POST', '/api/logout'));
    signOut();
  };
}
