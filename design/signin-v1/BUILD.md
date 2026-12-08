# Sign-in and accounts V1: the build plan

The owner approved the design on 8 December 2026. The pictures are in `renders/` and `board.png`, the live board in
`board.html` (see README.md).

Only the web version changes (server mode, `RUNNER_SERVER=1`). The app on one computer keeps working as it does today,
with no sign-in.

## The rules (approved with the design)

- **Three ways in:** GitHub, Google, or email and password. GitHub and Google appear only when the server's owner has
  set them up. A copy without them shows email only (S5). That is every server until Part 4.
- **The first person** on a new server becomes its Owner.
- **Who may join** is the owner's choice: invite only (the default), anyone with the address, or nobody new.
- **Roles:**
  - **Owner** can do everything.
  - **Member** runs agents and changes projects.
  - **Guest** sees everything but changes nothing. This is today's view-only demo login: a second password, not an
    account.
- **"Last used"** is remembered on this browser only. It comes with GitHub and Google in Part 4.
- **Wrong passwords:** the same rule as today. After 8 wrong tries from one address, that address waits 15 minutes.
- **Forgot password:** an email link when the server can send mail (Part 4). Until then, the owner makes a reset link.
- Everyone has their own account, so the activity log and the spending page can say who did what.
- The sign-in page says **Subcrew**. Today it says Claude Agent Runner.

## Four parts, one pull request each, in this order

Each part must be safe to put live on its own. Nobody may be locked out at any step, and today's password must keep
working throughout.

1. **Accounts and roles on the server.** No new pages: today's sign-in page keeps working unchanged.
2. **The new sign-in pages** (S1 to S9, P1 to P3), the invite page, the reset page and the "Finish your account" step.
3. **Settings → People** and **Settings → Your account.**
4. **Later, not now:** GitHub and Google sign-in, and mail (invite emails, "Forgot password?" links, "Email me a
   sign-in link").

---

## Part 1: accounts and roles on the server

### Data (src/db.js)

Additive changes only, so the version before still runs on the same database.

New table `users`:

| Column | Meaning |
| --- | --- |
| `id INTEGER PRIMARY KEY AUTOINCREMENT` | |
| `email TEXT UNIQUE COLLATE NOCASE` | Stored trimmed and in lower case. NULL only for an owner who has not added one yet |
| `name TEXT NOT NULL` | 1 to 80 characters, with runs of spaces made single |
| `role TEXT NOT NULL CHECK (role IN ('owner', 'member'))` | |
| `password_hash TEXT NOT NULL` | The same scrypt format as `hashPassword()` in src/auth.js |
| `created_at TEXT NOT NULL`, `last_sign_in_at TEXT` | |
| `invited_by INTEGER` | A `users.id`, or NULL |

New table `invites`:

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `token_hash TEXT NOT NULL UNIQUE`
- `email TEXT NOT NULL COLLATE NOCASE`
- `role TEXT NOT NULL CHECK (role IN ('owner', 'member'))`
- `created_by INTEGER`, `created_at TEXT NOT NULL`, `expires_at TEXT NOT NULL`
- `used_at TEXT`, `used_by INTEGER`

New table `reset_links`:

- `id INTEGER PRIMARY KEY AUTOINCREMENT`
- `token_hash TEXT NOT NULL UNIQUE`
- `user_id INTEGER NOT NULL`
- `created_by INTEGER`, `created_at TEXT NOT NULL`, `expires_at TEXT NOT NULL`, `used_at TEXT`

New columns:

- `sessions.user_id INTEGER`: NULL for guest sessions.
- `projects.created_by_user_id INTEGER`: NULL for projects made before accounts, or in the app on one computer.

New setting:

- `signup_mode`: `'invite'` (the default), `'open'` or `'closed'`.

**The main owner** is the owner with the lowest `id`. Several rules below use it.

### Moving over from the shared password

`ensureOwner()` replaces `ensurePassword()` in server mode. It runs at every start and does something only once.

- **There are people already:** nothing happens.
- **The setting `access_password_hash` is set:**
  - Add the main owner: role owner, name "Owner", email NULL, and `password_hash` copied from that setting (not
    hashed again). Today's password keeps working.
  - Give every session with role 'owner' this owner's `user_id`, so the update signs nobody out.
- **A brand-new server:** make a password with `generatePassword()` as today, create the main owner with it, and write
  it to `INITIAL_PASSWORD_FILE` exactly as today. deploy/HANDOVER.md and deploy/smoke-test.sh stay right.
- Leave `access_password_hash` where it is. If the version before is ever put back, it still signs in with the old
  password. The new code reads it only for this move.
- Going back to a version before accounts while Members exist would make their sessions owner sessions. Before such a
  going back, sign everyone out with `node src/cli.js new-password`, and write this in deploy/HANDOVER.md.

### Signing in: `POST /api/login`

The body is `{ email?, password, continue? }`.

**With `email`:**

- Find the person by email, trimmed and in lower case, and check the password with `verifyPassword`.
- For an unknown email, still run one scrypt check against a fixed dummy hash, so the answer takes the same time. Then
  answer exactly as for a wrong password.

**Without `email`:** today's page, scripts and deploy/smoke-test.sh send only a password. Try, in this order:

1. The main owner's password. This works even after the main owner has added an email, so the deploy check and
   `cli.js new-password` keep working. Part 3 tells the owner that whoever knows this password signs in as them.
2. The guest (demo) password, which gives a guest session as today.

A Member's password alone signs nobody in.

**Wrong password:**

- 401 `{ "error": "That password is not right." }`, with the same text for an unknown email.
- The same lock-out as today (`passwordFailures`: 8 per address in 15 minutes, 100 overall), with today's 429 text.

**Right password:**

- Call `createSession(req, { userId, role })` and set `users.last_sign_in_at`.
- Resume the OAuth `continue` for owners only. Members and guests cannot approve app connections.
- Answer 200 `{ "ok": true, "continue"?: …, "needs_email": true | false }`. `needs_email` is true for an owner without
  an email; Part 2 then shows "Finish your account".

### Sessions carry the person

- `createSession` stores `user_id`.
- `sessionOf` joins `users` and returns the session with `user_id`, `role`, `name` and `email`.
  - The role comes from the `users` row at every request, so a role change or a removal works at once.
  - A session whose person no longer exists is deleted and counts as signed out.
  - Guest sessions keep role 'guest' and have no person.
- `requestAttribution` (src/attribution.js): a signed-in person becomes `{ kind: 'web', name: <their name>, id:
  'user:<id>' }`. A guest keeps today's browser label.
  - Change `attributionText` so it shows only the name for `user:` ids, not " · #user:3".
- Projects made from the web page store `created_by_user_id`.
- `/api/state` gets `me: { id, name, email, role, needs_email }`. It is null for a guest and in the app on one
  computer. Part 3 uses it to hide what a Member cannot change.

### What a Member may do (checked by the server)

Add `mountMemberLimits(app)` beside `mountGuestLimits`, in the same place and in server mode only. Requests with an
`Authorization` header are not affected, as with guests.

**Members may read** everything an owner reads, except:

- backups
- access tokens
- diagnostics
- connected apps
- the agents' accounts (sign-ins)
- the guest login
- People, invites and sign-up
- `/oauth`, `/mcp` and `/api/mcp`

Check that no other `GET` returns a secret. A route that would must become owner only.

**Members may change** only these. Map each to the real routes in src/server.js.

- **Their own session and account:** `POST /api/logout`, plus the `/api/me` routes below.
- **Projects:**
  - create one (`POST /api/projects`), and change one (`PUT /api/projects/:id`)
  - chat, run, stop, turn on or off, fresh session
  - the queue
  - conversations (rename, delete, restore)
  - memory (edit, delete, export, import, restore)
  - Undo (`POST /api/runs/:id/restore`)
  - `POST /api/schedule/preview`
- **Order and folders:** project order, conversation order, sidebar folders and their order.
- **Deleting projects:** only projects they made themselves (`created_by_user_id` is theirs). Any other gets 403
  `"Only the owner of this Subcrew can delete a project someone else made."`
- **The voice routes:** `POST /api/voice/session`, `/api/voice/usage` and `/api/voice/tool`. Apply and undo of a
  settings change are refused, as for a guest, with `"Only the owner of this Subcrew can change settings."`

Everything else that changes something gets 403 `{ "error": "Only the owner of this Subcrew can change this.",
"owner_only": true }`. That covers every `/api/settings` route, the web address, keys and test-key, agent accounts and
set-up, budget resume, backup import, share-copy, restart, shutdown, access tokens, connected apps, the guest login,
People, invites and sign-up, and `/api/password`.

**Route safety:** keep one table of the write routes a Member may use (method and path pattern).

- Add a test that walks Express's route list (including mounted routers).
- It fails when any non-GET route is in neither the Member table nor an explicit owner-only list.
- This way a route added later cannot slip through.

Members may use every agent, paid ones included. The owner's monthly caps still apply to everyone, and changing caps,
keys and limits is owner only.

### Your account (anyone signed in; a guest gets 403)

**`GET /api/me`**

- Answers `{ id, name, email, role, needs_email }`.
- For a guest, it answers `{ role: 'guest' }`.

**`PATCH /api/me`** with `{ name?, email?, current_password? }`

- Check the name and email as in "Data".
- An email must look like one: a single @, a dot after it, and at most 254 characters.
- The email must not belong to another person or to an open invite.
- Changing an email that is already set needs `current_password`. Adding the first one does not.

**`POST /api/me/password`** with `{ current, password }`

- The password needs at least `MIN_PASSWORD_LENGTH` (8) characters.
- It signs out the person's other sessions.
- When the main owner changes theirs, it also removes all access tokens and app connections (OAuth grants) and deletes
  `INITIAL_PASSWORD_FILE`, as `setPassword` does today.

**`POST /api/password`** (today's Settings → Password) keeps working. It is now "change my own password", for owners.

### People (owners only)

Part 3 builds its pages on these routes. All of them are browser-only (`requireBrowser`).

**`GET /api/people`** answers:

```json
{
  "people": [{ "id": 1, "name": "", "email": "", "role": "", "created_at": "", "last_sign_in_at": "", "invited_by_name": "", "signed_in": 0 }],
  "invites": [{ "id": 1, "email": "", "role": "", "created_at": "", "expires_at": "", "created_by_name": "" }],
  "signup_mode": "invite",
  "me": 1
}
```

**`POST /api/invites`** with `{ email, role }`

- Answers `{ id, email, role, expires_at, link }`. The link is shown once; only the SHA-256 of its token is kept.
- The link works for 7 days and only once.
- If the email already has an account, refuse with `"alex@example.com already has an account."`.
- If it has an open invite, refuse with `"There is already an invite for alex@example.com. Remove it to make a new
  link."`.
- At most 50 open invites.

**`DELETE /api/invites/:id`**

**`PATCH /api/people/:id`** with `{ role }`

- The role is `'owner'` or `'member'`.
- Never leave the server without an owner: refuse with `"Subcrew needs at least one owner."`.

**`DELETE /api/people/:id`**

- Removes the person and signs them out everywhere.
- Never removes the last owner.
- Their projects and runs stay. Runs keep the name they were started with.

**`POST /api/people/:id/reset-link`**

- Answers `{ link, expires_at }`.
- The link works for 24 hours and only once, and is shown once.
- A newer link replaces an older one for the same person.

**`PUT /api/signup`** with `{ mode }`: `'invite'`, `'open'` or `'closed'`.

### Links and sign-up (open routes, no sign-in)

**Invites:**

- `GET /api/invites/:token` answers `{ email, role, inviter, expires_at }`. If the link is not valid: 404
  `{ "error": "This invite has expired or was already used." }`.
- `POST /api/invites/:token/accept` with `{ name, password }`:
  - Creates the account with the email from the invite.
  - Marks the invite used, in the same transaction.
  - Signs this browser in.
  - 409 if that email got an account in the meantime.

**Reset links:**

- `GET /api/reset/:token` answers `{ email }`. If the link is not valid: 404
  `{ "error": "This link has expired or was already used." }`.
- `POST /api/reset/:token` with `{ password }`:
  - Sets the password and signs the person out everywhere.
  - Signs this browser in.
  - Does the same clean-up for the main owner as a password change.

**Sign-up:** `POST /api/signup` with `{ name, email, password }`

- Only when `signup_mode` is `'open'`. Otherwise 403 `"New accounts need an invite from the owner."`
- Makes a Member and signs them in.
- At most 5 new accounts per address per hour.

**Sign-in options:** `GET /api/login/options` answers:

```json
{ "main_owner_needs_email": false, "demo": true, "signup": "invite", "github": false, "google": false, "mail": false }
```

**Tokens:**

- 32 random bytes in base64url; keep only the SHA-256 (`tokenHash`).
- Look a token up by its hash. An expired or used token gets the 404 texts above.
- Wrong tokens count toward the same lock-out as wrong passwords.
- Never log a token or a link that contains one.

**Origins:** every new route that changes something refuses a foreign `Origin`, as `requireBrowser` does.

**Page addresses:** Part 2 makes the pages `/invite/<token>`, `/reset/<token>` and `/signup`.

- Links point there (`webOrigin()` + path).
- In Part 1 those pages answer 404 and nothing links to them.
- Add only the new open routes to the open paths.

### Admin commands (src/cli.js)

- `new-password` and `set-password` now set the main owner's password. They still sign everybody out, and
  `new-password` still uses the same file.
- New `people`: lists id, role, email (or "no email yet") and last sign-in. Never hashes.
- New `make-owner <email>`: for when nobody can sign in.

### Backups (src/backup.js)

- People, invites and reset links are never in a backup, like the sign-in password today. Add them to
  `OTHER_SECRETS` with plain descriptions.
- A restore keeps the people of the server it runs on.

### Docs

- deploy/HANDOVER.md: accounts instead of "one shared password", the main owner's password file, the new CLI commands,
  and the note about going back.
- README.md and CLAUDE_CODE.md: wherever they describe signing in.

### Tests (node --test, in the style of test/server-mode.test.js)

1. **Move-over.** Make a database with today's code: a shared password, a guest password and one owner session. After
   a start:
   - there is one owner with email NULL
   - the old password signs in without an email
   - the old session still works
   - the guest password still gives a guest session
2. **A brand-new server:** the owner is made, the password file is written, and it signs in.
3. **Email sign-in:** right, wrong, unknown email (the same text) and the lock-out after 8.
4. **Password-only:** the main owner's password alone signs in, also after an email was added. A Member's password
   alone does not.
5. **Invites:**
   - an owner makes one, and a Member gets 403
   - accepting makes a signed-in Member
   - a second use, and an expired invite, get 404
   - an email that already has an account gets 409
6. **Member limits:** the route-list test, 403 on owner-only routes and hidden reads, creating a project and sending a
   message work, and a Member deletes their own project but not the owner's.
7. **Role change and removal** work on the next request, and there are never zero owners.
8. **Reset link:** the person sets a password, their other sessions end, and the link works once.
9. **Password change:** the person's other sessions end. The main owner's change also removes access tokens and app
   connections.
10. **Sign-up modes:** 'open' makes a Member; 'invite' and 'closed' refuse.
11. **The app on one computer** (no `RUNNER_SERVER`) is unchanged.
12. **deploy/smoke-test.sh** still passes against a local server.

---

## Part 2: the new sign-in pages (after Part 1 is merged)

Build the approved screens as drawn.

- Start from `board.js` and `board.css`: the same structure, text and sizes.
- Take colours, corners and fonts from the variables in public/style.css. The board uses the same values.
- Light and dark follow the device, as in the app (public/js/theme.js).

### `/login`

- **Until Part 4 every server is email-only, so the page is S5:**
  - "Sign in to Subcrew"
  - "Use the email and password you got from the owner of this Subcrew."
  - Email, and Password with the eye button
  - "Forgot password?" and Sign in
  - "No account yet? Ask the owner for an invite." When sign-up is open this becomes "New to Subcrew? Create an
    account", linking to `/signup`.
  - The demo box, only when the demo login is on.
- **S1 to S3** (GitHub, Google, "or", email first and then the password) appear when `/api/login/options` reports
  GitHub or Google (Part 4). Build them now behind those flags.
- **Wrong password (S4):**
  - The red box: "That password is not right. Try again." Part 4 adds ", or get a sign-in link by email" when mail is
    on.
  - Keep the email, mark the password field red, and show "After 8 wrong tries, this address waits 15 minutes."
  - A 429 shows the server's text in the same red box.
- **The old shared password:** while `main_owner_needs_email` is true, show a quiet link under the form, "Sign in with
  the shared password". It opens one password field that sends only `{ password }`.
- **"Forgot password?":** while mail is off, show "Ask the owner of this Subcrew for a reset link." The S8 page comes
  with mail in Part 4.
- **Demo (S9):** "Here for a demo?" opens the demo panel. It sends only `{ password }` and gives a guest session.
- **Laptop (1024 px wide and more):** the right half is the product picture, exactly as on the board. It is static HTML
  and CSS, with the agents' icons from public/js/agentIcons.js. Narrower screens leave it out (P1 to P3).
- **Footer:** "Signing in to <the address's host>", with the lock icon.
- **Title:** "Sign in · Subcrew".

### The other pages

- **`/invite/<token>` (S7):**
  - It shows who invited the person, the email, and the role box text.
  - "Accept with email and a password" asks for a name and a password (8 characters, with the green hint from S6),
    then opens the app.
  - When the invite is not valid: "This invite has expired or was already used. Ask the owner for a new one."
- **`/reset/<token>`:** "Choose a new password". It shows the email, a password field with the eye, and the 8-character
  hint, then opens the app.
- **`/signup` (S6):** only when sign-up is open, and without GitHub and Google until Part 4.
- **"Finish your account":** after a sign-in that answered `needs_email`, the app asks for a name and an email in one
  small step (`PATCH /api/me`). "Later" skips it; a quiet banner then stays until it is done.

### For every page

- A label on every field, `role="alert"` on errors, and a sensible focus order.
- Enter sends the form, and touch targets are 44 px on phones.
- In deploy/smoke-test.sh, change the page-text check "Enter the password you were given" to the new page's text. Keep
  signing in with only the password.
- Tests: the new pages and their routes, in the style of the existing `*-ui.test.js` files.

## Part 3: Settings → People and Your account (after Part 1 is merged)

- **People** (owners only):
  - A list with name, email, a role chip, the last sign-in and a "signed in now" dot.
  - Each row's menu:
    - "Make owner" or "Make member".
    - "Make a reset link". It is shown once, with Copy and "Works for 24 hours, once."
    - "Remove". The confirmation reads "Remove Alex? They are signed out at once. Their projects stay."
  - **Invite someone:** an email and a role (Member by default). The link is shown once, with Copy and "Works for 7
    days, once."
  - **Open invites,** each with Remove.
  - **Who may join:**
    - Invite only (the default)
    - Anyone with the address
    - Nobody new
  - The **Demo login** row moves here from Access, with the same controls.
  - A note the owner can close: "Today everyone who has the shared password signs in as you. Invite each person, then
    change your password."
- **Your account** (everyone signed in):
  - Name.
  - Email, with Edit. Changing an email that is already set asks for the current password.
  - Change password. This replaces Access → Password and keeps its warning for the main owner about access tokens and
    app connections.
  - Sign out.
- **"Share the app"** in the web version points to People instead of explaining the shared password.
- **A Member** sees only Your account in Settings and no owner-only buttons elsewhere, using `me.role` from
  `/api/state`. The server refuses those requests anyway.

## Part 4 (later)

- **GitHub and Google sign-in:**
  - The owner sets a client ID and secret under People → Ways to sign in, and the page shows the callback addresses.
  - An account is linked by its verified email.
  - "Last used" comes with them.
- **Mail:**
  - Mail settings (SMTP).
  - Invite emails.
  - "Forgot password?" links that work for 15 minutes.
  - "Email me a sign-in link".
  - The S8 page, with a 45-second wait before sending again.
- **Next after that:**
  - Two-step sign-in (an authenticator app) and passkeys.
  - Paid plans and sign-up for a Subcrew we host for others.

## For every part

- Use short, plain English texts, as in the design.
- Never log or print passwords, tokens or links with tokens.
- Ship tests with each part. `npm test` must pass on Windows and Linux.
- Do not change how the app on one computer works.
