# Settings → Sign-in and email, V2 (simpler) — build notes

The owner found this page too complicated: about 20 boxes and buttons on one page (client IDs, callback URLs, secrets,
mail server, port, user name, app password, From address, test address, "Prove your email"). They once thought "your
password" meant their Gmail password. V2 shows only what matters (what is on, and whether it is ready) and moves every
setup detail behind **Change setup** / **Set up**, as numbered steps in GitHub's and Google's own words.

Pictures: `renders/D1.png` … `renders/D11.png`, `renders/P1.png`; the whole board: `board.png`. The pictures'
source (`board.html`, `board.css`, `board.js`) uses the app's own `public/style.css` and icons, so class names and colours are the
real ones; new CSS is in `board.css` (marked NEW, plus the "V2 review round" block). The wording on the pictures is the
wording to build — copy it exactly.

**No change to the security rules.** Same endpoints and rules as today: secrets never come back (only "Saved · ends in
1a2b"); the main owner's first email and the confirm link need their Subcrew password when the link is sent and again
when it is opened, in a browser signed in as the main owner; GitHub/Google can be turned on only after their keys are
saved; owners only. Members and the demo login never see this page. Two small server additions are listed below
("Last email failed" and the link page's where-was-it-opened check); neither loosens a rule.

## The page (D1, D4, D7, D11, P1)

Header: **Sign-in and email** — "How people get into Subcrew, and the emails it sends." (also the catalog subtitle).

1. **The card** at the top, only while needed: the **main owner** whose email is not confirmed (`me.main_owner &&
   !me.email_proven`) **and** email sending is ready (`mail.ready`).
   - Before sending (D1): mail-check icon tile, **Confirm your email**, "Then Subcrew can email you a link if you ever
     forget your Subcrew password.", primary button **Confirm my email** (opens D2).
   - After a link was sent (D4; remember it in `sessionStorage` with the send time): mail icon, **Link sent to
     <email>**, "Open your email in a new tab of this browser and click the link within 15 minutes.", button **Send a
     new link** (disabled with a countdown "Send a new link in 45 s" until the server's wait has passed; it opens D2
     again). After 15 minutes the card goes back to the D1 state.
   - Gone once confirmed (D7), with the toast "Your email is confirmed. “Forgot password?” now works for you." when the
     page sees the change.
2. Section **Ways to sign in** — rows with an icon tile (36 px, border, panel background), a name, one line and a
   state line:
   - **Email and password** — "People type their email and their Subcrew password." Right: pill **Always on**.
   - **Sign in with GitHub** — "Adds a “Continue with GitHub” button to the sign-in page."
   - **Sign in with Google** — "Adds a “Continue with Google” button to the sign-in page." While ready, its state line
     adds "only for Google accounts you add" (Google's test mode; see D9).
3. Section **Emails**:
   - **Send emails** — ready: "Invites and “Forgot password?” links go out from **<From address or user name>**."
     Not set up: "Sends invites and “Forgot password?” links by email. Until you set this up, you copy each link and send
     it yourself."

State line under each Sign in with GitHub / Sign in with Google / Send emails row (13 px, muted):

| State | Dot | Words | Links | Right side |
|---|---|---|---|---|
| keys not saved | hollow grey ring | **Not set up** · "takes about 5 minutes" (GitHub) / "takes about 10 minutes" (Google) / "easiest with Gmail" (email) | — | button **Set up** (opens the setup dialog) |
| saved, switched off | hollow grey ring | **Off** | **Change setup** | switch (off) |
| saved, on | green | **Ready** (green, 600) | Send emails: **Send me a test** · **Change setup**; others: **Change setup** | switch (on) |
| email: last send failed (new) | red | **Last email failed:** short reason | **Change setup** | switch (on) |

The switch turns it on/off at once (the same PUT as today, `{ on }`), with "Turned on" / "Turned off" under the row.
A new Subcrew (D11) shows "Not set up" rows and, under the Emails section, the note "Each “Set up” shows the steps one
by one, with a button that opens the right page."

### Server addition 1: "Last email failed"

Remember the result of the last real email attempt (invite, reset, sign-in link, test), in memory and in settings:
`{ ok, at, reason }`. `reason` is a short plain sentence with **no address, password or link** in it (use the existing
redaction; for example "Gmail refused the app password." or "The mail server could not be reached."). Return it as
`mail.last_problem` (only while the last attempt failed) from `GET /api/settings/sign-in`. A later success clears it.

## Confirm your email (D2 → D3 → D4 → D5 / D6)

- **D2** dialog (470 px): **Confirm your email**; "We’ll email a link to **<email>**. You’ll open it in a new tab of this
  browser."; field **Your Subcrew password** (password input with the show/hide eye); hint with an info icon: "The
  password of your Subcrew account. **Not a Gmail or Google password, and not the app password.**"; buttons **Cancel**
  and **Send the link** (primary). It calls the existing `POST /api/settings/mail/test-link { current_password }`. A
  wrong password shows the server's message under the field.
  - If the main owner has **no email yet**, the dialog first shows **Your email** (email input) above the password. Save
    it with the existing `PATCH /api/me { email, current_password }`, then send the link with the same password.
- **D3** (same dialog): mail icon tile, **Check your email**, "We sent a link to **<email>**. Open your email in a new
  tab of this browser and click the link within 15 minutes.", small faint line "It won’t work from your phone or another
  browser. Nothing came? Look in Spam, or send a new link in 45 seconds." On a phone (≤ 760 px) the first sentence reads
  "Open your email in a new tab of this browser, not in the Gmail app, and tap the link within 15 minutes." Button **OK**.
- **D5** the page the link opens (`signInLinkHtml` when `linkNeedsPassword`): mail-check icon tile; title **Confirm your
  email**; lead "Type your Subcrew password once more to confirm **<email>**. We ask twice to keep your account safe.";
  field **Your Subcrew password**; hint "Not a Gmail, Google or app password."; button **Confirm my email**. No "Not you?
  Back to sign in" line on this page. The plain sign-in link page (no password) stays as it is today.
- **D6** the same link opened somewhere it can't work (not signed in as the main owner in this browser: a phone, the
  Gmail app's own browser, another browser). **Server addition 2:** the link's GET answer says so before anything is
  asked (for example `open_elsewhere: true` when the link needs the main owner's signed-in browser and this request is
  not that), without using the link up. The page then shows a laptop icon tile, **Open this link on your computer**,
  "This link works only in the browser where you use Subcrew. Open your email there and click the link again. It still
  works for 15 minutes.", hint "Nothing was changed." — and no password box.

## Change setup / Set up (D8, D9, D10)

Dialogs (640 px): title with the service icon, close button, a lead line, numbered steps (accent-soft number circles),
and a footer with a red text button on the left and **Cancel** / **Save** on the right. Saving uses today's PUTs; a
refusal shows under the step it belongs to; success closes the dialog and the row shows its new state. Addresses in copy
boxes break only after a "/" (insert `<wbr>` after each slash; no `overflow-wrap: anywhere` there).

- **GitHub** (D8), lead "You only need this when you set it up or change it.":
  1. **Make an app on GitHub** + small button **Open GitHub ↗** (`https://github.com/settings/applications/new`, new tab);
     "Name it Subcrew. When GitHub asks, paste these two addresses:"; **Homepage URL** (the web address) and
     **Authorization callback URL** in copy boxes with **Copy**.
  2. **Copy the keys from GitHub to here** — "Copy the Client ID. Then click “Generate a new client secret” and copy that
     too. GitHub shows it only once."; **Client ID** (text); **Client secret** (green "Saved · ends in 3f2a" pill when
     saved + "Paste a new secret" input).
  Footer left: **Remove GitHub sign-in** (the same confirm as today).
- **Google** (D9), same lead:
  1. **Set up the sign-in screen** + **Open Google Cloud ↗** (`https://console.cloud.google.com/auth/overview`): "Press
     “Get started”. App name: Subcrew. Audience: External. Add your email where it asks."
  2. **Make the sign-in key** + **Open Clients ↗** (`https://console.cloud.google.com/auth/clients/create`): "Press
     “Create client”, choose “Web application”, and under “Authorized redirect URIs” paste:" + the callback in a copy box.
  3. **Copy the keys from Google to here** — "Google shows the Client secret when you create the client. Copy it right
     away."; Client ID; Client secret as for GitHub.
  Below the steps, a hint box: "**Who can use it:** while Google shows your app as “Testing”, only the Google accounts on
  its test list can sign in." + **Open the test list ↗** (`https://console.cloud.google.com/auth/audience`).
  Footer left: **Remove Google sign-in**.
- **Email** (D10), lead "Subcrew sends its emails from your Gmail.":
  1. **Your Gmail address** (the user name).
  2. **A Gmail app password** + **Open Google ↗** (`https://myaccount.google.com/apppasswords`): "A 16-letter code you
     make in your Google account. Google calls it an “app password”. It is not your Gmail password and not your Subcrew
     password." and, smaller: "Google shows this only when 2-Step Verification is on. If it says the setting isn’t
     available, turn that on first."; saved pill + "Paste a new app password".
  A closed disclosure **Not using Gmail? Use another mail server** holds Mail server, Port and From address (defaults
  smtp.gmail.com / 587 / empty). Footer left: **Remove email sending** (today's "Remove" with its confirm). Changing the
  server, port or user name still needs the app password again (server rule): show the server's message under step 2.

## Other details

- **Send me a test** sends to the signed-in owner's email (`POST /api/settings/mail/test { to: me.email }`) and shows the
  server's message as a toast. If the owner has no email, a small dialog asks for an address first.
- `settingsCatalog.js`: the rows `github-signin`, `google-signin` and `mail` keep their ids; their names become "Sign in
  with GitHub", "Sign in with Google", "Send emails"; their search keywords also cover "client id secret callback smtp app
  password test". Drop the separate `test-mail` row (a search for "test email" lands on `mail`). Deep links
  `#/settings/sign-in/<row>` keep working; an old `#/settings/sign-in/test-mail` link goes to the `mail` row.
- Phone (P1, ≤ 760 px): the same rows; the card's button goes full width under its text; dialogs full width.
- Light and dark themes: use the existing tokens only.
- Accessibility: dialogs trap focus and close on Esc; switches keep their labels; the state line is part of the row's
  description (`aria-describedby`); the countdown is announced politely.
- Tests: update the existing sign-in settings and page tests for the new markup, and add tests for: the card's
  visibility rule and its "sent" state; the confirm dialog's calls (with and without an existing email); the state table
  above; "Send me a test" going to `me.email`; `mail.last_problem` (set on failure without address/password, cleared on
  success); the link page's `open_elsewhere` answer (no password box, the link not used up) and the normal D5 path.
  The full `npm test` passes.
