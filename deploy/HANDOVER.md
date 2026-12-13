# Claude Agent Runner: deploying the web version on a Linux server

For whoever deploys and runs it: a person or an AI system administrator. Written by Claude (the session that built
the app) for Berk Karabacak, the owner, on 2026-11-28. Berk's word decides.

This file holds no passwords or keys, only where they are. Keep it that way.

**The short version**, for an experienced administrator (as root; the details are in sections 3 to 6):

```bash
git clone https://github.com/berkkarabacak/berkcode.git /opt/agent-runner
DOMAIN=agents.example.com /opt/agent-runner/deploy/run.sh   # the address Berk chose, already pointing to this server
/opt/agent-runner/deploy/https.sh                          # only if nothing listens on ports 80 and 443 (else section 5)
/opt/agent-runner/deploy/smoke-test.sh                     # ends with "All checks passed."
```

Then hand over to Berk (section 6) and report to him (section 11).

## 1. What it is
- **Claude Agent Runner**: AI coding agents that build software projects for Berk, his family and his friends, by chat
  in the browser and on schedules. **Claude** uses Berk's Anthropic API key, **Kimi** and **ChatGPT** use his subscriptions,
  and **Antigravity** uses his personal Google AI plan for his own work.
- **The web version**: everybody opens one address and signs in to an **Owner or Member account**. Owners manage the
  server; Members run agents and change projects. The optional demo password gives a Guest read-only access. The old
  shared password is the main Owner's password and still works without an email. Everybody works on the same projects.
  Claude Code and other MCP clients connect at `/api/mcp` and an Owner approves access in the browser.
- **Code**: <https://github.com/berkkarabacak/berkcode> (public, branch `main`, version 1.3.0 or newer). The web version
  is the app in *server mode*, packaged as one Docker image that is built on the server from this code.
- **What it adds to a server, and nothing else:**
  - the Docker container `agent-runner` (the app), published on `127.0.0.1` only;
  - its data folder, `/var/lib/agent-runner` unless chosen otherwise;
  - its settings, `/etc/agent-runner/run.env`;
  - for HTTPS, either a site in the server's existing web server, or one more container, `agent-runner-https` (Caddy),
    when the server has no web server.

## 2. Rules (binding)
- **Only add.** Do not stop, change or remove other sites, services or their configuration. In a shared web server,
  add a new site file, test the configuration before every reload (`nginx -t`, `apachectl configtest`), and reload,
  never restart.
- **Back up first.** Before changing any existing file: `cp file file.bak-$(date +%F)`, and write down how to undo it.
- **Secrets.** Never print, paste into a chat or ticket, or commit:
  - the main Owner's sign-in password (`<data folder>/app/initial-password.txt`), except when you hand it to Berk
    privately (section 6);
  - the Claude API key, Kimi's login (in `<data folder>/home/`), ChatGPT's login (in `<data folder>/app/codex/`), Antigravity's login and recovery copy (in `<data folder>/app/antigravity/`) and
    Claude Code access tokens;
  - invite links, password-reset links and their tokens. Show a link only to the person it is for, once; never log it.

  Berk signs in with his agent accounts and supplies his Claude key (section 6).
- **Load.** Start the first build while the server is quiet (a few minutes, up to 2 CPUs). Keep the container's
  limits on a shared server.
- **Ask Berk** whenever something here does not match the server.

## 3. What the server needs

| What | Needed |
|---|---|
| System | 64-bit Linux on **x86-64 or ARM64**: Ubuntu, Debian, Fedora, RHEL, Rocky, Alma and the like, with root access. Tested on Ubuntu 24.04, on both. |
| Docker | **Docker Engine** 20.10 or newer, as the system service that runs as root (not rootless Docker). If it is missing: Debian/Ubuntu `apt-get install -y docker.io`; other systems Docker CE from <https://docs.docker.com/engine/install/> (Podman's `podman-docker` is not tested). Then `systemctl enable --now docker`. |
| Tools | `git` and `curl`: `apt-get install -y git curl` or `dnf install -y git curl`. |
| Memory | **2 GB or more** (the app may use up to 1.5 GB). On a 1 GB server: `MEMORY=800m` (section 10), and swap. |
| Disk | About **6 GB free** for the image, plus room for the projects, which live in the data folder. |
| Address | A domain or subdomain, for example `agents.example.com`, chosen by Berk, with a DNS **A record** pointing to this server (and an AAAA record only if the server is reachable over IPv6). Whoever manages the domain creates it. |
| Ports | **80 and 443** open to the internet, for HTTPS and its certificate: `ufw allow 80,443/tcp`, or `firewall-cmd --permanent --add-service=http --add-service=https && firewall-cmd --reload`, and the cloud provider's firewall. |
| Internet | Outgoing HTTPS: for the build to Docker Hub, GitHub, `registry.npmjs.org` and `code.kimi.com`; while running to `api.anthropic.com`, Kimi's servers, and OpenAI's (`chatgpt.com`, `auth.openai.com`, `api.openai.com`). |

## 4. Install (as root)
1. **Check the server.**
   - `docker run --rm hello-world` works; `git --version` and `curl --version` answer.
   - `getent hosts agents.example.com` (Berk's address) shows this server's public IP. If it does not, the DNS record
     is missing or not visible yet: wait, or ask Berk.
   - `free -m` shows at least 2 GB; `df -h /var/lib` shows at least 6 GB free.
2. **Get the code:** `git clone https://github.com/berkkarabacak/berkcode.git /opt/agent-runner`
   (if it is already there: `git -C /opt/agent-runner pull`).
3. **Build and start:** `DOMAIN=agents.example.com /opt/agent-runner/deploy/run.sh`
   - The first build takes a few minutes. It ends with `OK: {"app":"claude-agent-runner","version":"1.3.0"}` and
     where the password file is.
   - It saves its settings in `/etc/agent-runner/run.env`, and every later run (an update) uses them again.
   - If port 4280 is taken on this server, or the data should live elsewhere, add for example
     `PORT=4290 DATA=/srv/agent-runner`. Section 10 lists all settings.
   - `docker ps --filter name=agent-runner` shows `(healthy)` after about 40 seconds.
4. **HTTPS:** section 5.
5. **Check everything**, on the server: `/opt/agent-runner/deploy/smoke-test.sh`, then through the public address:
   `BASE=https://agents.example.com /opt/agent-runner/deploy/smoke-test.sh`.
   - Each ends with `All checks passed.`
   - It signs in and out once, reading the password file without printing it, and makes, uses and removes one access
     token.
6. **Hand over** to Berk (section 6), and **report** to him (section 11).

## 5. HTTPS: one of four ways
The app answers only on `127.0.0.1:4280` (or the `PORT` chosen). Something must serve `https://<address>` and pass the
requests on to it. To see what the server has: `ss -ltnp | grep -E ':(80|443) '`.

**a. Nothing listens on ports 80 and 443** (a new server): `/opt/agent-runner/deploy/https.sh`
- It starts Caddy as the container `agent-runner-https`. Caddy gets the certificate from Let's Encrypt by itself and
  renews it.
- It ends with `OK: https://<address> answers.` The certificate can take a minute; the DNS record and ports 80 and 443
  must be in place.
- Optional: `EMAIL=admin@example.com /opt/agent-runner/deploy/https.sh`, for the certificate authority's expiry notices.
- Its configuration is `/etc/agent-runner/Caddyfile`, written by the script.

**b. The server already has nginx, Apache or Caddy:** add a site for the address with the configuration from section 9,
and get its certificate the way the server's other sites get theirs (for example with certbot).

**c. The web server runs in Docker** (Traefik, Nginx Proxy Manager, Caddy, ...): put the app into that web server's
Docker network, and point the new site at `http://agent-runner:4280`.
- `NETWORK=<that network> /opt/agent-runner/deploy/run.sh` (`docker network ls` lists the networks).
- Then add the site in that web server, like its other sites.

**d. The app gets a port of its own next to the server's web server**, for example because there is no DNS name and
people open the server's IP address: `https://203.0.113.10:8443`.
- `PUBLIC_URL=https://<address or IP>:8443 /opt/agent-runner/deploy/run.sh`, then add the small site for port 80 from
  section 9 to the web server (it passes the certificate check on to Caddy, and sends visitors to port 8443), then
  `/opt/agent-runner/deploy/https.sh`.
- Caddy takes only port 8443. For an IP address it gets Let's Encrypt's 6-day certificates, and renews them by itself
  every few days through that site, which must therefore stay.
- `STAGING=1 /opt/agent-runner/deploy/https.sh` tries it with a test certificate first; run it again without
  `STAGING` for the real one.

Whichever way: the web server must pass on the host name (`Host`) and the client's address (`X-Forwarded-For`,
`X-Forwarded-Proto`), and must not buffer or cut off long answers. The app streams live updates and Claude Code's
answers, for up to 10 minutes with a sign of life every 15 seconds. It sends `X-Accel-Buffering: no`, so nginx-based
web servers stream without changes.

## 6. Handing over to Berk
- **The main Owner's password.**
  - The app made one at its first start: three words and a number, in `/var/lib/agent-runner/app/initial-password.txt`
    (with another data folder: `<data folder>/app/initial-password.txt`). On an older server, the existing shared
    password became this password; no new file was made and existing browser sessions stayed signed in.
  - Give it to Berk **privately**: a direct message to him, never a group, ticket or log. It works with only the
    password, even after Berk adds an email, so anyone who knows it signs in as the main Owner.
  - He changes it in the app (Settings → Your account → Sign-in password), which deletes the file, ends his other
    sessions, and removes access tokens and connected apps. `node src/cli.js new-password` does the same for every signed-in browser and
    writes a new password to this file.
- **Claude:** Berk signs in and enters his Claude API key under Settings → Claude → Replace → Save.
- **Kimi:** Berk opens Settings → Kimi → **Sign in**, opens the link and confirms the code with his Kimi account.
- **ChatGPT:** Berk enables *device code sign-in for Codex* in his ChatGPT Security settings. He opens Settings → ChatGPT → **Sign in** in the app, opens the link and enters the code.
- **Antigravity:** Berk opens Settings → Antigravity → **Sign in**. He opens the Google link and pastes the authorization code or full callback URL. The server image includes `agy`. The Main terminal command is `docker exec -it agent-runner agy acp --login --gemini-dir /data/app/antigravity --app-data-dir antigravity-cli`.
- These steps also work for extra accounts in the Accounts list. If the panel fails, **Use a terminal instead** shows the account-specific `docker exec` command.
- **Claude Code** (Berk, when he wants it): Settings → Claude Code → Make an access token.
- **Projects from the app on Berk's computer:** Berk moves them himself, with a backup: on his computer Settings → Backup and restore → Download backup, then here Settings → Backup and restore → Restore from a backup. Nothing to do on the
  server, except that a web server in front must let the upload through (the nginx and Apache lines for
  `/api/backup/import` in section 9; Caddy needs nothing).
- **Sharing:** each person should have their own account. An Owner invites them under Settings → People: an email and
  a role (Member by default) make a link that works for 7 days, once; the Owner sends it. People also has each
  person's role, a reset link when someone forgot their password (24 hours, once; never for the main Owner, who uses
  `node src/cli.js new-password` here if locked out), Remove, **Who may join** (Invite
  only, Anyone with the address, or Nobody new, which also stops invite links) and the read-only demo login. Anyone
  given the main Owner's password still signs in as that Owner, so share it only with someone who should have full
  control.

### Sign-in with GitHub or Google, and email (optional)
All three are **off** until an Owner saves their keys under **Settings → Access → Sign-in and email** and turns them
on. Until then the sign-in page shows email and password only, and invites and reset links are copied by hand.

- **Rules that always hold.**
  - A GitHub or Google sign-in finds an account by an email the provider has **verified**. It reaches the main Owner
    only when that email is the main Owner's own email.
  - An account whose email was only typed here (made by open sign-up, or an email changed later, the main Owner's
    included) is not signed in to straight away: the sign-in page asks for that account's password **once**. A link
    sent to that email (*Forgot password?*, *Email me a sign-in link*) or a browser already signed in to the account
    does the same. After that, GitHub or Google signs in directly. Accounts made from an invite to their own email, or
    made with GitHub or Google, need nothing.
  - Until the main Owner's email is proven, Subcrew emails the main Owner **no** reset link and no sign-in link, and
    the sign-in page answers as it does for any email. To prove it, type your password and press **Send me a sign-in
    link** under Settings → Sign-in and email (shown until then). Open the link in **the same browser**, signed in, and
    type your password again. Opened anywhere else, it does nothing. GitHub or Google with that email, verified there,
    proves it too (with the password once, above). A main Owner who can't sign in runs `node src/cli.js new-password`
    on the server.
  - The main Owner's first email needs their password, like any change of email, so a signed-in browser alone can't
    add one. A password typed again to confirm a change counts with the wrong passwords at sign-in.
  - To change the mail server, port or user name, type the app password again: the saved one is never sent to another
    server.
  - New people still follow **Who may join**: with *Invite only* (the default) they need an invite, and the email they
    sign in with must be the invited email.
  - The secrets are kept in files in the data folder (`app/github-client-secret.key`, `app/google-client-secret.key`,
    `app/smtp-password.key`), never in backups. After a restore on another server, paste them again.
  - The callback addresses come from the app's address (Settings → Web address, else `PUBLIC_URL`). The settings page
    shows them with Copy buttons. When the address changes, change them at GitHub and Google too.
  - The server needs outgoing connections on port 443 (GitHub and Google) and 587 (mail).
- **GitHub sign-in.**
  1. Signed in to GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth App**
     (`https://github.com/settings/applications/new`).
  2. **Application name:** `Subcrew`. **Homepage URL:** the app's address, for example
     `https://agents.example.com`. **Authorization callback URL:** copy it from the settings page, for example
     `https://agents.example.com/api/login/github/callback`. Leave *Enable Device Flow* off. **Register application.**
  3. Copy the **Client ID**. Press **Generate a new client secret** and copy it at once: GitHub shows it only once.
  4. In the app, paste both under GitHub sign-in, **Save**, then turn **GitHub sign-in** on.
- **Google sign-in.** Google accepts only an address with a domain name, not an IP address.
  1. Open the Google Cloud console (`https://console.cloud.google.com`) and make a project, for example `Subcrew`.
  2. Open **Google Auth Platform** (APIs & Services → OAuth consent screen) and press **Get started**. App name
     `Subcrew`; your email as the support and contact email; **Audience: External**. Agree and **Create**.
  3. **Testing** mode is fine. Under **Audience → Test users**, add the Google account of each person who may sign
     in with Google (up to 100). Others are refused by Google.
  4. Open **Clients → Create client** (or APIs & Services → Credentials → Create credentials → OAuth client ID).
     **Application type: Web application**, name `Subcrew`. Under **Authorized redirect URIs** add the callback URL
     from the settings page, for example `https://agents.example.com/api/login/google/callback`. **Create.**
  5. Copy the **Client ID** and the **Client secret** at once: Google may not show the secret again.
  6. In the app, paste both under Google sign-in, **Save**, then turn **Google sign-in** on.
- **Email through Gmail** (an app password, with smtp.gmail.com, port 587 and STARTTLS).
  1. The Gmail account needs **2-Step Verification**: Google Account → **Security** → 2-Step Verification → turn it
     on.
  2. Open **App passwords** (`https://myaccount.google.com/apppasswords`), name it `Subcrew` and press **Create**.
     Copy the 16-letter password; the spaces don't matter. If the page says the setting is not available, 2-Step
     Verification is not on yet, or the account is a work account whose admin turned app passwords off.
  3. In the app, under Email: the mail server `smtp.gmail.com` and port `587` are filled in already. **User name:**
     the full Gmail address. **App password:** the 16 letters. Leave **From address** empty: Gmail sends from its own
     address. **Save.**
  4. Under **Send a test email**, enter an address and press the button. When it arrives (look in spam too), turn
     **Email** on.
  5. While email is on, invites and reset links are emailed (they are still shown to copy), and the sign-in page offers
     **Forgot password?** and **Email me a sign-in link**. Those links work for 15 minutes, once, for anyone with an
     account and an email, so keep that mailbox safe. A link can be sent again after 45 seconds. An email that fails is
     logged without its address and without its link.
  6. Main Owner: type your password, press **Send me a sign-in link**, and open the link in this same browser, where it
     asks for your password again. That proves your email; until then you get no reset or sign-in link by email.
  7. To stop it, turn Email off or press **Remove**, which also deletes the saved app password. Revoke the app password
     in the Google Account when it is no longer used.

## 7. Updates and going back
**Nothing updates by itself**, unless automatic updates from GitHub are set up (below). Release a new version when
Berk asks:

```bash
cd /opt/agent-runner && git pull && deploy/run.sh
```

- After building the image, `deploy/run.sh` runs `docker exec agent-runner node src/cli.js pause-new-work`.
  Running sessions finish normally and new messages queue up. Keep going waits. Each project with a schedule
  due during the pause runs once after it ends, provided it is still the same day in that project's time zone.
  Settings → Help shows when the pause began. An older version without the command only waits for idle.
- The script checks `docker exec agent-runner node src/cli.js busy` every ten seconds and reports every five
  minutes. The number includes running sessions and an extra one during a backup restore. The wait ends at zero
  or after 60 minutes. For one update, use `WAIT_IDLE_MINUTES=15 deploy/run.sh` to change the limit or
  `WAIT_IDLE_MINUTES=0 deploy/run.sh` to skip both the pause and the wait.
- The app gives any remaining agents up to 20 seconds to stop. After startup, interrupted work continues in the
  same chat with fresh step and time limits. A request can resume automatically twice, and queued messages follow
  in order. Startup clears the pause, including after a rollback. If a deploy stops midway, the pause expires
  after 90 minutes or 15 minutes beyond the requested wait, whichever is longer. Rollbacks and re-runs of the
  recorded deployed commit skip the pause and wait. To end a pause sooner, run `docker exec agent-runner node src/cli.js resume-new-work`.
- An MCP client whose connection was cut can call `wait_for_reply` again with the same ticket. If a backup restore was
  interrupted, upload that backup again.

**Automatic updates from GitHub** (when Berk wants them): every change of the `main` branch that passed GitHub's
checks (the "CI" workflow) is brought to this server by itself.
- Setting up, once, as root: `/opt/agent-runner/deploy/auto-deploy.sh install "<the public key>"`. Berk keeps the
  matching private key as the secret `DEPLOY_SSH_KEY` of the repository's `production` environment on GitHub, with the
  variables `DEPLOY_HOST` (this server's address), `DEPLOY_USER` (`agent-runner-deploy`), `DEPLOY_KNOWN_HOSTS` (this
  server's line from `ssh-keyscan -t ed25519 <address>`) and `APP_URL` (the app's address).
- It adds the user `agent-runner-deploy`, without a password. Its key can only start
  `/usr/local/sbin/agent-runner-deploy <commit>`, as root through one sudo rule: no shell, no other command.
- An update only takes a commit of GitHub's `main` that is newer than the one running. It runs `deploy/run.sh` and
  `deploy/smoke-test.sh` immediately. If either fails, it puts the previous version back.
- The local smoke test ends with `docker exec agent-runner node src/cli.js agent-check --changed`. A remote
  `BASE` skips this step. Set `SKIP_AGENT_CHECK=1` for one local smoke test or add that line to
  `/etc/agent-runner/run.env` for automatic updates and commands run through sudo. Remove the line to re-enable checks.
  Each available subscription agent whose version has changed answers a short prompt in
  a temporary folder. The first check covers all available subscription agents. Passing versions are saved in
  `/data/app/agent-checked.json` inside the container. Checks can use subscription quota. They never use Claude,
  OpenAI API or OpenRouter and leave no project history.
- Run `docker exec agent-runner node src/cli.js agent-check` to check all three again or add one or more names
  (`chatgpt`, `kimi`, `antigravity`). Exit 0 means the checked agents answered OK. Exit 2 means there was
  nothing conclusive to check. This includes signed-out or resting accounts, unreadable versions and temporary
  provider errors after one retry. A warning about saving a passing version means it will be checked again.
  Both exit codes pass. If a plan refuses a model, the check retries with the program’s own default and
  remembers the refusal for 24 hours. An OK from the default passes with a warning.
  Clear program, protocol, configuration or unresolved model failures return 1. This fails
  the smoke test, so automatic deployment puts the previous version back. On a manual update, use the
  rollback steps below if the checks fail.
- The helper runs the checked-out scripts. It refreshes itself when the new container answers.
- What it did: `agent-runner-deploy status`, and the log `/var/log/agent-runner-deploy.log`. GitHub shows every update
  under Actions → CI → "Deploy to the server".
- Switching it off: `/opt/agent-runner/deploy/auto-deploy.sh uninstall` (or Berk disables the workflow on GitHub).
- `deploy/https.sh` only needs to run again when the address changes.
- **Going back:**
  - **Before going back to a version from before accounts:** run
    `docker exec agent-runner node src/cli.js new-password`. This signs everybody out and writes the main Owner's new
    password to the usual file. Otherwise the old version treats Member sessions as Owner sessions. Then hand the new
    password to Berk privately before starting the old version.
  - Find the commit: `git -C /opt/agent-runner log --oneline -5`.
  - Go back: `git -C /opt/agent-runner checkout <commit> && /opt/agent-runner/deploy/run.sh`.
  - Back to the newest: `git -C /opt/agent-runner checkout main && git -C /opt/agent-runner pull && /opt/agent-runner/deploy/run.sh`.
  - Newer versions only add database tables and columns, so going back is safe.
  - Going back to a version from before 7 December 2026 (before agents could do each other's work): a project that
    another agent was working on stays on that agent, and messages waiting for an agent ("Waiting for …") stay held.
    Send them with **Send** in the project's queue. To put the projects back on their own agent first (app stopped):
    `UPDATE projects SET agent = home_agent, model = home_model, effort = home_effort, home_agent = NULL,
    home_model = NULL, home_effort = NULL, stand_in_since = NULL, session_id = NULL, session_account_id = NULL,
    runs_on_session = 0 WHERE home_agent IS NOT NULL;` in `data/app.db`.
  - Going back to a version without the activity log (before December 2026) is safe as well: its tables and the
    triggers that time the queue stay in the database and the older version ignores them. When the newer version runs
    again, it fills in the daily history of the last 35 days; the days in between have no step times.
  - Going back to a version from before 12 December 2026 (before access tokens and app connections kept who made
    them): removing a person there leaves what they made working, and what is made there keeps no maker. When the
    newer version runs again, it stops and deletes those of removed people on their next use. Under Settings → Claude
    Code, remove any that say "Who made it is not known" and that nobody recognises.
- **Changing a setting:** run `deploy/run.sh` with it, for example `CPUS=2 MEMORY=3g /opt/agent-runner/deploy/run.sh`;
  it is saved for later runs. A new address: `DOMAIN=new.example.com /opt/agent-runner/deploy/run.sh`, then HTTPS for
  it (section 5).

### Automatic agent updates

Leave updates off until the server can pause new work and check real agents. Right before pushing to main, the bot
checks again that the workflow is still enabled and, when its token may read repository variables, that
`AGENT_UPDATES` is still on and the program is not held. GitHub's built-in token usually may not read variables; then
the values the run started with count. To stop a run that is already testing, disable the workflow (Actions → Automatic
agent updates → Disable workflow), or cancel its CI run: a cancelled run is never re-run or deployed by itself. An optional Actions secret `AGENT_UPDATES_VARIABLES_TOKEN` (a fine-grained token
for this repository with read access to variables) makes the variable recheck live too.

The following GitHub repository variables control updates.

- `AGENT_UPDATES=on` enables checks every 30 minutes and manual runs on `main`. Off or unset disables both.
- `AGENT_UPDATES_MIN_AGE_HOURS` defaults to 6. Kimi's clock starts when the bot records a new version in
  the closed issue **Agent updates: Kimi first seen**. The others use their publication time.
- `AGENT_UPDATES_HOLD` skips a comma-separated list such as `kimi,claude-sdk`. Each run takes the first
  eligible program, checking `codex`, `kimi`, `antigravity` and `claude-sdk` in that order.

The bot runs full CI on a separate branch, pushes only if `main` is unchanged and updates are still on, then
waits for CI and deployment on `main`. Failed jobs get one retry. A failure opens one issue per version with a
run link. Close it to retry. Newer releases remain eligible. The next check makes one recovery attempt for a
bot commit missing a successful deployment. A failed real agent check restores the previous server version.

## 8. Everyday

| What | Command |
|---|---|
| State and limits | `docker ps --filter name=agent-runner` and `docker stats --no-stream agent-runner` |
| Version | `curl -s http://127.0.0.1:4280/api/ping` |
| Logs | `docker logs --tail 100 agent-runner` (Caddy: `docker logs --tail 50 agent-runner-https`) |
| Restart | `docker restart agent-runner` (or Settings → Help and troubleshooting → Restart app in the app) |
| New random main-Owner password, signs everybody out | `docker exec agent-runner node src/cli.js new-password`. It is saved in the same file, never printed. |
| Choose the main-Owner password, signs everybody out | `docker exec -it agent-runner node src/cli.js set-password` |
| List people, email and last sign-in (never hashes) | `docker exec agent-runner node src/cli.js people` |
| Make an existing account an Owner, for recovery | `docker exec agent-runner node src/cli.js make-owner <email>` |
| Kimi signed out | Settings → Kimi → **Sign in** |
| ChatGPT signed out | Settings → ChatGPT → **Sign in** |
| Antigravity signed out | Settings → Antigravity → **Sign in** |
| Stop / start | `docker stop agent-runner` / `docker start agent-runner` |
| Remove completely | `docker rm -f agent-runner agent-runner-https`; `docker volume rm agent-runner-caddy-data agent-runner-caddy-config`; the site in the web server (5b, 5c) and a reload; `/etc/agent-runner`; the data folder, which holds all projects and their history: ask Berk first. |

- **Backups:**
  - Include the data folder (`/var/lib/agent-runner`) in the server's backups.
  - For a consistent copy of the database while the app runs, take the newest file in `app/db-backups/` (one a day,
    the last 7 are kept), or stop the container first.
- **Problems:**
  - **502 / bad gateway:** the container is down. Check `docker ps -a` and `docker logs --tail 50 agent-runner`, then
    `docker start agent-runner`. On Fedora/RHEL with nginx or Apache: `setsebool -P httpd_can_network_connect 1`.
  - **`deploy/https.sh` does not finish:** the DNS record does not point to this server yet, an AAAA record points
    elsewhere, or a firewall (also the cloud provider's) blocks port 80 or 443. Caddy keeps trying by itself:
    `docker logs agent-runner-https`.
  - **"Forbidden" in the browser:** the address opened is not the one the app was set up for: see `DOMAIN` in
    `/etc/agent-runner/run.env`.
  - **Pages don't update live while an agent works:** the web server buffers the answers (section 5).
  - **"Too many wrong passwords":** it passes after 15 minutes; a restart clears it at once.
  - **Kimi runs fail with "not logged in":** log Kimi in again (section 6).
  - **ChatGPT runs fail with "not signed in":** sign ChatGPT in again (section 6). **"usage limit"**: Berk's ChatGPT
    plan is used up for now; nothing to do on the server.
  - **A run fails with "API key was rejected" or a billing problem:** that is Berk's Anthropic account.
  - **Berk's Claude Code shows `agent-runner` as failed:** the token was removed or the main Owner's password was
    changed; Berk makes a new one in the app.
  - **"Permission denied" on the data folder (Fedora/RHEL):** SELinux. `deploy/run.sh` labels the folder for
    containers, so run it again; `ausearch -m avc -ts recent` shows what was denied.
  - **`deploy/run.sh` notes that the kernel cannot limit CPU or memory:** the container runs without that limit (some
    virtual servers). Tell Berk if the server is shared with other services.

## 9. Web server configurations
Replace `agents.example.com` with the address, and `4280` with the `PORT` chosen, if it was changed.

**nginx**, in two steps, because the certificate comes first.

Step 1, only for the certificate: `/etc/nginx/sites-available/agents.example.com` (Fedora/RHEL family:
`/etc/nginx/conf.d/agents.example.com.conf`).

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name agents.example.com;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 404;
    }
}
```

- `install -d /var/www/certbot`; on Debian/Ubuntu enable the site:
  `ln -s /etc/nginx/sites-available/agents.example.com /etc/nginx/sites-enabled/`.
- `nginx -t && systemctl reload nginx`
- `certbot certonly --webroot -w /var/www/certbot -d agents.example.com --deploy-hook 'systemctl reload nginx'`

Step 2, the final file (if the other sites include common TLS settings, use the same lines), then
`nginx -t && systemctl reload nginx`:

```nginx
# agents.example.com -> Claude Agent Runner (container "agent-runner" on 127.0.0.1:4280)
server {
    listen 80;
    listen [::]:80;
    server_name agents.example.com;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name agents.example.com;

    ssl_certificate /etc/letsencrypt/live/agents.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/agents.example.com/privkey.pem;

    client_max_body_size 10m;
    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header Referrer-Policy "same-origin" always;

    # The agents' memory addresses only answer inside the container: never pass them on.
    location /mcp/ {
        return 404;
    }

    # Restoring a backup uploads one large file (the app itself refuses one above about 2.3 GB). It is passed on to the
    # app as it arrives; the app has no time limit for it, only for an upload that stops arriving.
    location = /api/backup/import {
        client_max_body_size 3g;
        proxy_request_buffering off;
        proxy_pass http://127.0.0.1:4280;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Connection "";
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

    location / {
        proxy_pass http://127.0.0.1:4280;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Connection "";
        # Live updates and Claude Code's answers (both streamed): pass every update on at once, keep the connection open.
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

**Apache**: modules `proxy proxy_http headers ssl` (Debian/Ubuntu: `a2enmod proxy proxy_http headers ssl`; Fedora/RHEL
family: `dnf install -y mod_ssl`). Certificate: `certbot --apache -d agents.example.com`, or like the other sites. The
site on port 443, plus one on port 80 that redirects to it (certbot adds that one):

```apache
<VirtualHost *:443>
    ServerName agents.example.com
    SSLEngine on
    SSLCertificateFile    /etc/letsencrypt/live/agents.example.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/agents.example.com/privkey.pem

    ProxyPreserveHost On
    RequestHeader set X-Forwarded-Proto "https"
    # Streamed answers: no compression, every part passed on at once, long requests allowed.
    SetEnv no-gzip 1
    ProxyPass        / http://127.0.0.1:4280/ flushpackets=on timeout=3600
    ProxyPassReverse / http://127.0.0.1:4280/

    # The agents' memory addresses only answer inside the container.
    <Location "/mcp/">
        Require all denied
    </Location>
    # Restoring a backup uploads one large file; the app checks its size itself.
    <Location "/api/backup/import">
        LimitRequestBody 0
    </Location>
</VirtualHost>
```

**Caddy** already on the server: add to its Caddyfile, then `systemctl reload caddy`. Caddy gets the certificate by
itself.

```caddy
agents.example.com {
    @memory path /mcp/*
    respond @memory 404
    reverse_proxy 127.0.0.1:4280 {
        flush_interval -1
    }
}
```

**A web server in Docker** (Traefik, Nginx Proxy Manager, ...): section 5c; the target is `http://agent-runner:4280`.

**A port of its own next to nginx** (section 5d), for example `https://203.0.113.10:8443`: nginx keeps ports 80 and 443
and only passes the certificate check on to Caddy, on port 80. `/etc/nginx/sites-available/agent-runner-8443` (with the
address or IP in `server_name`), enabled like the other sites, then `nginx -t && systemctl reload nginx`:

```nginx
# Claude Agent Runner on https://203.0.113.10:8443 (Caddy, deploy/https.sh): its certificate check, and a way in on port 80.
server {
    listen 80;
    server_name 203.0.113.10;

    location /.well-known/acme-challenge/ {
        proxy_pass http://127.0.0.1:8480;
        proxy_set_header Host $host;
    }

    location / {
        return 301 https://$host:8443$request_uri;
    }
}
```

## 10. All settings
`deploy/run.sh` saves them in `/etc/agent-runner/run.env`; every later run uses them, and a value given again replaces
the saved one.

| Setting | Default | Meaning |
|---|---|---|
| `DOMAIN` | (needed at the first install) | The address people open, without `https://`. |
| `PUBLIC_URL` | `https://<DOMAIN>` | Instead of `DOMAIN`, the full address. `http://` only inside a private network (a VPN), never on the internet. |
| `PORT` | `4280` | Where the web server in front reaches the app, on `127.0.0.1`. |
| `DATA` | `/var/lib/agent-runner` | The data folder holds the database, backups, projects, and agent logins. |
| `CPUS`, `MEMORY` | `1`, `1536m` | The container's limits. On a server of its own, raise them, for example `CPUS=2 MEMORY=3g`. |
| `TZ_NAME` | `Europe/Istanbul` | The time zone of the log. Schedules use each project's own time zone. |
| `NETWORK` | none | Also join this Docker network (section 5c). |

- `deploy/https.sh`: `EMAIL` (optional, for expiry notices); `TLS=internal` gives a self-signed test certificate, for
  tests only.
  `BIND=127.0.0.1` limits HTTPS and its port 80 redirect to that IPv4 address and is mainly for test machines.
  Leave it unset to listen on all addresses.
- `deploy/smoke-test.sh`: `BASE` (default: the app on this server) and `PASSWORD_FILE`; for tests `RESOLVE` and
  `INSECURE`.
- GitHub checks every change with these same scripts, on an x86-64 and on an ARM64 machine: the "CI" workflow.

## 11. Report to Berk
When you are done, send Berk:
1. **The address**, and that it shows the sign-in page from outside (`curl -sI https://agents.example.com/` gives `302`
   with `location: /login`).
2. **The version** (`curl -s https://agents.example.com/api/ping`) and the last line of both smoke tests
   (`All checks passed.`).
3. **How HTTPS is done** (5a, 5b or 5c), and that the certificate renews by itself.
4. **Privately:** the main Owner's password and which agent accounts still need to be signed in.
5. **Backups:** whether the data folder is in the server's backups.
6. **The update command** from section 7.
