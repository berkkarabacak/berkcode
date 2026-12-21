# Google Flow helper

[Windows setup and removal](../flow-helper/README.md) · [Picture jobs API](IMAGE-JOBS.md)

The helper polls your Subcrew from your laptop. There is no inbound laptop port to expose. The owner signs into a separate Chrome profile in a plain window with debugging off. After that window closes, the helper starts visible Chrome with a temporary local debugging port and connects Playwright to one tab. It uses the installed Chrome, with no browser download. The server receives pictures and diagnostics. Google credentials stay in Chrome.

The plain Chrome window opens Google sign-in directly and returns you to Flow.

> Sign in to Google in the Chrome window that just opened. When Flow greets you by name (Hi ...), close that window. The helper then starts by itself.

If you close the window before signing in, the helper says “Not signed in yet. Opening the sign-in window again.” It waits five seconds before reopening Google sign-in.

The live page driver is in `flow-helper/flowDriver.mjs`. Automated tests use a separate fake driver and make no Google requests.

## Rules and risks

Flow website automation is unofficial. Google can change the site, ask for a human or limit accounts that generate very fast. Use made-up faces or your own photos only. Never send customer photos. Only use an included, zero-credit option on the owner's existing plan. The helper cannot infer a plan allowance from the model name. Stop for any charge, uncertainty, sign-in or challenge. Never solve a CAPTCHA, mask automation, call internal Google APIs or use a paid fallback.

An Agent link gives full owner access. Use one per laptop and revoke it if the laptop is lost. Keep the helper folder private. The server distributes executable updates, so use only a trusted Subcrew over HTTPS. Checksums catch damaged transfers. A compromised server can replace both a file and its checksum. Reports can contain private text and screenshots. Redaction of known keys in text cannot remove secrets visible in a screenshot. Never capture sign-in pages or credentials. The helper skips diagnostics on accounts.google.com. Windows restricts config.json to the installing user. Google may keep its own copies.

## Routing

The external provider stays `google`. Enable Picture jobs and **Allow Flow helpers** to use a ready laptop. Flow is preferred at submission. The separate **Allow Google** switch still permits the unverified Antigravity route when Flow is unavailable. Leave it off to use Flow alone. Try Google first controls the order for `auto`. Existing jobs, including retries, stay on the original route. Flow uses no weekly reserve percentage.

| Setting | Default | Meaning |
| --- | --- | --- |
| `picture_flow` | off | Allow new leases |
| `picture_flow_rights` | off | Agree to Flow's upload notice on the owner's behalf |
| `picture_flow_daily` | 100 | 1–1000 completed pictures across all helpers in the last 24 hours |
| `picture_flow_gap` | 45 | 15–600 seconds between hand-outs across all helpers, including retries |
| `picture_flow_model` | Nano Banana 3 | Model name passed to the driver |

The shared UTC-day limit also applies. Active leases reserve capacity. Deleting a job or forgetting a helper does not reset usage or pacing. A pause prevents new leases. Turning either required switch off stops unfinished jobs and invalidates their leases. Turning off only Flow gives `picture_flow_off`. Turning off all Picture jobs gives `picture_jobs_off`. Retry stopped jobs explicitly. A helper that goes offline leaves queued work waiting.

## Agree to Flow's upload notice

This switch under **Settings → Picture jobs → Google Flow helper** starts off. Leave it off unless you can confirm the notice for every reference picture sent to this helper. Flow's notice reads as follows.

> Rights to use this image — Make sure you have the necessary rights to any content or files that you upload, including content of minors. Don't generate content that infringes on others' rights, including content that deceives, harasses, or harms. When using Flow, you must comply with Google's Prohibited Use Policy.

When the switch is on, the driver can press **I agree** for you. When it is off, the driver returns `needs_owner` for reference frames and names this setting in its note. Subcrew sends the current choice on every hand-out. Frames without references need no upload confirmation.

## Worker API

All paths below are relative to `/api/v1/images/workers`. Every route, including downloads, needs picture **write** access. Use an owner script token, the secret from an owner Agent link or a write grant as Bearer. The owner's browser uses the normal session and origin checks. Responses are no-store, JSON includes `api_version: "images-v1"`. Registration, commands, reports and updates work with generation disabled.

| Method and path | Request and result |
| --- | --- |
| POST `/poll` | Register or refresh a helper. Example below. A ready poll can lease one frame. |
| GET `/tasks/:task_id/references/:index` | Authenticated bytes for the resolved upload, earlier frame or other job frame, in request order. Check length and SHA-256. |
| POST `/tasks/:task_id/heartbeat` | Renew for 180 seconds. Send every 30 seconds. |
| POST `/tasks/:task_id/result` | Raw PNG, JPEG or WebP up to 32 MiB with matching Content-Type. Subcrew checks dimensions and signature. Reposting identical bytes returns 200 without double counting. |
| POST `/tasks/:task_id/fail` | Send `kind`, a redacted `message` up to 500 characters and optional positive `retry_after_seconds`. |
| GET `/` | Returns `workers` with state, last_seen, version, note, frames_last_24h and reports, newest first. No screenshot bytes. |
| POST `/:worker_id/reports` | Send level `info` or `error`, message, optional url, text up to 100,000 characters and optional screenshot_base64 (PNG up to 1 MiB). Returns id. Latest 20 per helper for seven days. |
| GET `/:worker_id/reports/:id/screenshot` | PNG from a retained report. |
| POST `/:worker_id/command` | Set `command` to `report`, `restart` or `update`. The next poll consumes it once. |
| DELETE `/:worker_id` | Forget the helper and reports and return active work. A running helper can register again. |
| GET `/helper/manifest` | Package name, version and files with path, bytes and sha256. Hidden files, symlinks and node_modules are excluded. |
| GET `/helper/files/<path>` | Exact bytes of a manifest file. |

Only the installer, `GET /flow-helper/install.ps1`, is public. It contains no credentials.

```json
{"worker_id":"laptop_01","provider":"flow","name":"Laptop","version":"1.0.3","state":"ready","wait_seconds":25}
```

Generate a stable worker_id once using 8–64 letters, digits, underscores or hyphens. State is `ready`, `busy`, `needs_sign_in` or `needs_owner`. An optional note explains it. Polls wait 0–25 seconds. Readiness expires after 90 seconds. Each successful poll includes `helper.latest_version` and `settings_version`, a short hash of the Flow switch and its settings. Send the last `settings_version` with the next poll so a change ends the wait early. A response can also include a one-shot `command`. When idle it has `task: null`, poll_after_seconds and reason `idle`, `pacing`, `daily_cap`, `provider_off` or `hold`.

Keep only one poll open per helper. A replacement poll, disconnection or deletion ends the old wait. A superseded or deleted poll can return 410 `poll_ended`.

A task includes task_id (`wt_…`), lease_token, job_id, frame_id, attempt, prompt, aspect_ratio, model, the boolean `accept_upload_rights`, references and lease_seconds. Each reference has index, url, media_type, bytes and sha256. One active lease per helper and per job preserves frame order. A lost, expired, finished or cancelled lease returns 410 `task_gone` except for successful result replays. Discard local work on 410. Live leases survive a server restart.

**Task authentication**. Send the task's private `lease_token` in the `X-Flow-Lease` header alongside normal authorization on every `/tasks/:task_id/*` request, including reference downloads and result retries. Keep it in memory only. Never put it in a URL or log. The server stores its SHA-256 hash and returns 410 `task_gone` for missing or incorrect tokens. Helper results and report screenshots have the same limits as uploads, 8192 pixels per side and 40 megapixels total.

- `refused` fails the frame immediately.
- `error` and expired leases use an attempt. A second failure ends the frame.
- `needs_owner` returns the frame without using an attempt. After generation needs attention, the helper keeps polling with the same note for ten minutes before checking the page again. Changing a Flow setting or restarting the worker ends this pause and triggers a fresh check. Asking for a report leaves the pause in place.
- `limit` refunds the attempt and stops the job with `allowance_exhausted`. The Flow-only hold defaults to six hours, capped at 24 hours. Retry the job after the hold.

## Driver handoff

Replace only `flow-helper/flowDriver.mjs`. Export three async functions. The helper supplies the Playwright page and `ctx = { log(text), dataDir }`.

- `check(page, ctx)` returns `{state, note?}`. Use ready, needs_sign_in or needs_owner. Keep returning needs_owner while a human decision is pending.
- `generate(page, task, ctx)` receives `{prompt, aspectRatio, model, references: [{path, mediaType}], acceptUploadRights, timeoutMs}`. The driver gets 300,000 ms. The worker keeps renewing the lease and allows one more minute for a specific driver error before its own safety timeout. Use the files as supplied and return `{bytes: Buffer, mediaType}`. Throw `new DriverError(kind, message, {retryAfterSeconds})` from `./errors.mjs`. The helper owns retries, heartbeat, delivery and temporary file cleanup.
- `diagnose(page)` returns `{url, title, text, screenshot}`. The screenshot is a PNG Buffer. Omit sensitive information.

Use the writable `ctx.dataDir` for `flow-state.json`, `uploads/` and `downloads/`. Startup only removes abandoned temporary reference folders. Release files and recovery records live under `app/`. Updates only switch the top-level version pointer `current.txt` and preserve driver data.

## Recovery and updates

Before either Chrome launch, the helper checks for an old debugging session in its own profile and tries to close that specific browser. If Chrome hands off to an existing window and exits immediately, close the helper's Chrome window. The helper reports `needs_owner` and tries again.

Unexpected worker exits trigger a restart after five seconds, doubling up to five minutes. The worker signals readiness after its first successful poll. Requested restarts after readiness start at one second and also double up to five minutes. Exit code 75 before readiness counts as a crash. Ten healthy minutes reset the delay.

A release becomes healthy after a successful poll and one minute of uptime. If updates arrive in quick succession, the last healthy release stays available for rollback. Three consecutive crashes during the trial restore that release. The helper reports the rollback and skips the failing release until the server offers a different one. If no healthy version exists yet, the supervisor reports the crashes and continues retrying with longer delays. An unreadable recovery record is reset so the installed helper can still start.

Bump the numeric x.y.z version in the helper package and lockfile for each release. The installer and updater verify every file before switching `current.txt` and keep the prior version. Both install dependencies with `npm ci` from the checked lockfile. If a folder rename fails, the installer restores the inactive version it moved aside. The supervisor holds the single-instance lock across worker restarts. Windows requests wakefulness only while running.

For isolated tests set `SUBCREW_HELPER_DIR` to a private fixture folder and `SUBCREW_HELPER_FAKE=1`. Never use the fake driver against a real queue. It needs no Chrome or dependency install. The prompts `refused`, `limit`, `error`, `needs_owner` simulate failures and `slow` delays a result for cancellation tests. Run `npm test` from the repository root.
