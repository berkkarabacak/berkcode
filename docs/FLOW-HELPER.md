# Google Flow helper

[Windows setup and removal](../flow-helper/README.md) · [Picture jobs API](IMAGE-JOBS.md)

The helper polls your Subcrew from your laptop. There is no inbound laptop port to expose. The owner signs into a separate Chrome profile in a plain window with debugging off. After that window closes, the helper starts visible Chrome with a temporary local debugging port and connects Playwright to one tab. It uses the installed Chrome, with no browser download. The server receives pictures and diagnostics. Google credentials stay in Chrome.

**This release contains a placeholder page driver.** It reports `needs_owner`. The real driver belongs in `flow-helper/flowDriver.mjs`. No live Flow generation has been tested here.

## Rules and risks

Flow website automation is unofficial. Google can change the site, ask for a human or limit accounts that generate very fast. Use made-up faces or your own photos only. Never send customer photos. Only use an included, zero-credit option on the owner's existing plan. The helper cannot infer a plan allowance from the model name. Stop for any charge, uncertainty, sign-in or challenge. Never solve a CAPTCHA, mask automation, call internal Google APIs or use a paid fallback.

An Agent link gives full owner access. Use one per laptop and revoke it if the laptop is lost. Keep the helper folder private. The server distributes executable updates, so use only a trusted Subcrew over HTTPS. Checksums catch damaged transfers. A compromised server can replace both a file and its checksum. Reports can contain private text and screenshots. Redaction of known keys in text cannot remove secrets visible in a screenshot. Never capture sign-in pages or credentials. Google may keep its own copies.

## Routing

The external provider stays `google`. Enable Picture jobs and **Allow Flow helpers** to use a ready laptop. Flow is preferred at submission. The separate **Allow Google** switch still permits the unverified Antigravity route when Flow is unavailable. Leave it off to use Flow alone. Try Google first controls the order for `auto`. Existing jobs, including retries, stay on the original route. Flow uses no weekly reserve percentage.

| Setting | Default | Meaning |
| --- | --- | --- |
| `picture_flow` | off | Allow new leases |
| `picture_flow_daily` | 100 | 1–1000 completed pictures across all helpers in the last 24 hours |
| `picture_flow_gap` | 45 | 15–600 seconds between hand-outs across all helpers, including retries |
| `picture_flow_model` | Nano Banana 3 | Model name passed to the driver |

The shared UTC-day limit also applies. Active leases reserve capacity. Deleting a job or forgetting a helper does not reset usage or pacing. A pause prevents new leases. Turning either required switch off stops unfinished jobs and invalidates their leases. Retry stopped jobs explicitly. A helper that goes offline leaves queued work waiting.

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
| POST `/:worker_id/reports` | Send level `info` or `error`, message, optional url, text up to 100,000 characters and optional screenshot_base64 (PNG up to 3 MiB). Returns id. Latest 20 per helper for seven days. |
| GET `/:worker_id/reports/:id/screenshot` | PNG from a retained report. |
| POST `/:worker_id/command` | Set `command` to `report`, `restart` or `update`. The next poll consumes it once. |
| DELETE `/:worker_id` | Forget the helper and reports and return active work. A running helper can register again. |
| GET `/helper/manifest` | Package name, version and files with path, bytes and sha256. Hidden files, symlinks and node_modules are excluded. |
| GET `/helper/files/<path>` | Exact bytes of a manifest file. |

Only the installer, `GET /flow-helper/install.ps1`, is public. It contains no credentials.

```json
{"worker_id":"laptop_01","provider":"flow","name":"Laptop","version":"1.0.0","state":"ready","wait_seconds":25}
```

Generate a stable worker_id once using 8–64 letters, digits, underscores or hyphens. State is `ready`, `busy`, `needs_sign_in` or `needs_owner`. An optional note explains it. Polls wait 0–25 seconds. Readiness expires after 90 seconds. Each poll response includes `helper.latest_version` and may include a one-shot `command`. When idle it has `task: null`, poll_after_seconds and reason `idle`, `pacing`, `daily_cap`, `provider_off` or `hold`.

A task includes task_id (`wt_…`), job_id, frame_id, attempt, prompt, aspect_ratio, model, references and lease_seconds. Each reference has index, url, media_type, bytes and sha256. One active lease per helper and per job preserves frame order. A lost, expired, finished or cancelled lease returns 410 `task_gone` except for successful result replays. Discard local work on 410. Live leases survive a server restart.

- `refused` fails the frame immediately.
- `error` and expired leases use an attempt. A second failure ends the frame.
- `needs_owner` returns the frame without using an attempt and makes the helper unavailable until it polls ready.
- `limit` refunds the attempt and stops the job with `allowance_exhausted`. The Flow-only hold defaults to six hours, capped at 24 hours. Retry the job after the hold.

## Driver handoff

Replace only `flow-helper/flowDriver.mjs`. Export three async functions. The helper supplies the Playwright page and `ctx = { log(text), dataDir }`.

- `check(page, ctx)` returns `{state, note?}`. Use ready, needs_sign_in or needs_owner. Keep returning needs_owner while a human decision is pending.
- `generate(page, task, ctx)` receives `{prompt, aspectRatio, model, references: [{path, mediaType}], timeoutMs}`. Use the files as supplied and return `{bytes: Buffer, mediaType}`. Throw `new DriverError(kind, message, {retryAfterSeconds})` from `./errors.mjs`. The helper owns retries, heartbeat, delivery and temporary file cleanup.
- `diagnose(page)` returns `{url, title, text, screenshot}`. The screenshot is a PNG Buffer. Omit sensitive information.

Bump the numeric x.y.z version in the helper package and lockfile for each release. The installer and updater verify every file before switching `current.txt` and keep the prior version. The supervisor holds the single-instance lock across worker restarts. Windows requests wakefulness only while running.

For isolated tests set `SUBCREW_HELPER_DIR` to a private fixture folder and `SUBCREW_HELPER_FAKE=1`. Never use the fake driver against a real queue. It needs no Chrome or dependency install. The prompts `refused`, `limit`, `error`, `needs_owner` simulate failures and `slow` delays a result for cancellation tests. Run `npm test` from the repository root.
