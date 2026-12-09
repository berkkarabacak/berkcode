// The emails of the web version's accounts (sign-in and accounts, part 4): invites, reset links and sign-in links. They
// are sent only while email is set up and on (Settings → Sign-in and email); otherwise the owner copies the links, as
// before. A link is put in the email and nowhere else: it is never logged, and a failure is logged without it and
// without the address it was for.
import { mailOn, sendAppMail, siteHost } from './signinSettings.js';
import { hideIn } from './mail.js';

export { mailOn };

export function inviteMail({ inviter, role, link }) {
  const who = inviter || 'The owner';
  return {
    subject: `${who} invited you to Subcrew`,
    text: `${who} invited you to Subcrew at ${siteHost()} as ${role === 'owner' ? 'an Owner' : 'a Member'}.\n\n`
      + `Accept the invite here. The link works for 7 days, once:\n${link}\n\n`
      + `If you don't know ${who}, ignore this email.\n`,
  };
}

export function resetMail({ link, works }) {
  return {
    subject: 'Choose a new Subcrew password',
    text: `Someone asked for a new password for your Subcrew account at ${siteHost()}.\n\n`
      + `Choose a new password here. The link works for ${works}, once:\n${link}\n\n`
      + 'If it was not you, ignore this email. Your password stays the same.\n',
  };
}

export function signInLinkMail({ link }) {
  return {
    subject: 'Your Subcrew sign-in link',
    text: `Open this link to sign in to Subcrew at ${siteHost()}. It works for 15 minutes, once:\n${link}\n\n`
      + 'If you did not ask for it, ignore this email.\n',
  };
}

/** Sends one account email. Never rejects: answers { sent: true } or { sent: false, error } in plain words. */
export async function trySendMail(to, message, what) {
  try {
    await sendAppMail({ to, ...message });
    return { sent: true };
  } catch (err) {
    // src/mail.js already leaves the address out of its errors; this keeps any other error from bringing it in.
    const error = hideIn(err?.message ?? err, [[to, 'the recipient']]);
    console.error(`Could not send the ${what} email: ${error}`);
    return { sent: false, error };
  }
}
