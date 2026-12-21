# Picture jobs (API images-v1)

Subcrew makes pictures for another app with the picture tools included in the owner's subscriptions: ChatGPT (Codex signed in with a ChatGPT plan) and, once switched on, Google (the Flow helper on an owner laptop or Antigravity with a Google AI plan). It never uses an API key, a paid agent (OpenAI API, Claude, OpenRouter) or a stand-in. When the included allowance runs out, jobs stop and say so.

Base: `<Subcrew address>/api/v1/images`. JSON, snake_case. Every answer has `api_version: "images-v1"`. Errors: `{"error":"<code>","message":"<plain words>", ...details}`. Times: ISO 8601 UTC.

Auth: `Authorization: Bearer <token>`. Allowed: a script token an Owner makes under Settings → Claude Code, or an app grant with "Make changes". The secret at the end of an [Agent link](AGENT-LINKS.md) works as a script token. Keep it private and do not send customer photos. Write access lets the app spend the subscription's picture allowance. A read-only grant may only GET (403 `read_only`). Members and guests get 403. All other /api/v1 routes stay read-only. Only owners see `picture_jobs` counts in compact `/api/v1/status` and MCP `status`.

Switch: Settings → Picture jobs (off by default). While off, job and reference routes answer 503 `picture_jobs_off`. Capabilities and helper management remain available. Worker routes require write access even for GET.

## GET /capabilities
```json
{"api_version":"images-v1","on":true,"default_provider":"chatgpt",
 "providers":[
  {"id":"chatgpt","agent":"codex","metered":false,"available":true,"unavailable_reason":null,"available_again_at":null,
   "reference_images":true,"max_references_per_frame":5,"aspect_ratio":"best_effort","output_types":["image/png","image/jpeg","image/webp"],
   "allowance":{"left_percent":80,"resets_at":"2026-12-27T10:21:41Z","confidence":"reported","reserve_percent":25}},
  {"id":"google","agent":"antigravity","metered":false,"available":false,"unavailable_reason":"switched_off"}],
 "limits":{"max_frames_per_job":120,"max_prompt_chars":4000,"max_reference_bytes":10485760,
  "reference_types":["image/png","image/jpeg","image/webp"],"frames_per_session":4,"sessions_at_once":1,
  "frames_per_day":100,"frames_today":12,"retention_hours":168}}
```
`unavailable_reason` is one of: `switched_off`, `out_of_usage`, `reserve`, `not_signed_in`, `app_paused`, `helper_offline`, `helper_needs_owner` or `daily_cap`. Subcrew shares the Codex sign-in and usage check for up to 60 seconds per account. Picture holds take effect immediately.

For Google, a ready [Flow helper](FLOW-HELPER.md) takes priority. Capabilities report `"via":"flow_helper"` and `frames_left_today` for the rolling 24-hour limit. A hold reports `out_of_usage` and `available_again_at`. Each job keeps both provider and route, including on retry. The separate Allow Google switch permits Antigravity when Flow is unavailable.

## References
- `POST /references`: the raw image bytes, `Content-Type: image/png|image/jpeg|image/webp`, at most 10 MB, 8192 pixels per side and 40 megapixels (40,000,000 pixels) total. Answers 201 `{"reference_id":"ref_…","media_type":"image/jpeg","bytes":182733,"width":1080,"height":1350,"sha256":"…","expires_at":"…"}`. The same bytes again answer 200 with the same id. Errors: 413 `too_large`, 415 `unsupported_type`, 400 `not_an_image`, 400 `too_large_dimensions`.
- `GET /references/:id` returns the same metadata.
- `DELETE /references/:id` answers 204, or 409 `in_use` while a queued or running job needs it.

## POST /jobs
```json
{"client_job_id":"tl42-anchors-v1","provider":"auto","aspect_ratio":"3:4",
 "frames":[{"frame_id":"age-030","prompt":"…","references":["ref_ab12"]},
           {"frame_id":"age-060","prompt":"…","references":["ref_ab12","frame:age-030"]}]}
```
- `client_job_id`: required, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$`, unique in this Subcrew. Sending the same id and the same body again answers 200 with the existing job and starts no new work. The same id with a different body answers 409 `client_job_id_conflict` with `job_id`.
- `provider`: `auto` (default: the first available provider in the owner's order), `chatgpt` or `google`. It is fixed when the job is made; a job never switches provider.
- `aspect_ratio` is optional and best effort: `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `9:16` or `16:9`. ChatGPT gets it as words in the prompt and Google as its aspect setting. Read the real width and height on each frame.
- `frames`: 1 to 120. `frame_id` is unique in the job, `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. Both ids must begin with a letter or digit. `index` is the frame's position in the array. Frames run in that order. Subcrew names output files by index so `A`, `a`, `CON` and `NUL` all work as distinct frame ids.
- `references` (at most 5 per frame) can be:
  - a `reference_id`;
  - `frame:<frame_id>`, an earlier frame of the same job;
  - `job:<job_id>/<frame_id>`, a finished frame of another job.
  A frame whose dependency is `failed` or `not_run` fails with `dependency_failed`.
- Answers 202 `{"job_id":"img_…","client_job_id":"…","status":"queued","provider":"chatgpt","frames_total":2,"created_at":"…","poll_after_seconds":10}`.
- Errors:
  - 400 `invalid_request`, with `field`;
  - 404 `reference_not_found`;
  - 413 `too_many_frames`;
  - 429 `allowance_exhausted`, with `provider`, `reason` (`usage_limit`, `reserve` or `daily_cap`), `left_percent` and `available_again_at`;
  - 503 `no_image_provider`, with `providers:[{id, unavailable_reason}]`.

## GET /jobs/:job_id (also GET /jobs?client_job_id=…)
Optional `?wait_seconds=0..60` returns early when anything changes.
```json
{"api_version":"images-v1","job_id":"img_…","client_job_id":"…","provider":"chatgpt",
 "status":"running","stop_reason":null,"available_again_at":null,"metered_usage":false,
 "frames_total":2,"frames_done":1,"frames_failed":0,
 "created_at":"…","started_at":"…","finished_at":null,"expires_at":null,
 "frames":[
  {"frame_id":"age-030","index":0,"status":"done","attempts":1,"image_url":"/api/v1/images/jobs/img_…/frames/age-030",
   "media_type":"image/png","width":1254,"height":1254,"bytes":2704821,"sha256":"…","error":null,"message":null,"finished_at":"…"},
  {"frame_id":"age-060","index":1,"status":"running","attempts":1,"image_url":null,"error":null}]}
```
- Job `status`:
  - `queued` or `running`;
  - `done`: every frame done;
  - `partial`: some done, some failed;
  - `failed`: none done;
  - `stopped`: see `stop_reason`; frames that did not run are `not_run`;
  - `cancelled`.
- `stop_reason`: `allowance_exhausted` (with `available_again_at` when known), `daily_cap`, `no_image_provider`, `picture_jobs_off`, `picture_flow_off` (only Allow Flow helpers was switched off).
- Frame `status`: `queued`, `running`, `done`, `failed` or `not_run`.
- For each frame `error`, `message` contains a fixed explanation and up to 300 characters of redacted provider text.
  - `refused` for a content refusal. Subcrew does not retry it automatically, including after a restart.
  - `generation_failed`: after 2 attempts;
  - `invalid_output` for missing, multiple or invalid images, mismatched reference paths, or a Codex turn without exactly one completed image call, after at most two attempts.
  - `reference_missing`;
  - `dependency_failed`;
  - `allowance_exhausted`.

## GET /jobs/:job_id/frames/:frame_id
Answers with the image bytes and the right Content-Type, `ETag: "<sha256>"` and `Cache-Control: private, max-age=3600`. While the frame is not done it answers 404 `frame_not_ready`. Links need the token. They do not expire by themselves; they stop working when the job is deleted or its retention ends.

## Other job actions
- `POST /jobs/:job_id/cancel`: queued frames become `not_run`, a running session is stopped, and finished frames stay. It is idempotent.
- `POST /jobs/:job_id/retry`: queues every `failed` and `not_run` frame again, for example after the allowance refills. It answers 409 `job_running` while the job runs.
- `DELETE /jobs/:job_id`: cancels the job and deletes its record and files at once. Answers 204.

## How picture turns run

Each scheduled session is a batch. Each frame gets a fresh turn. Subcrew checks the reference paths against the frame when the tool exposes its arguments and copies the result itself.

**ChatGPT.** Codex runs with `--ephemeral` so picture turns do not persist a rollout or image history. Codex 0.179 calls the image generator through the Code Mode `exec` wrapper. Subcrew counts completed image calls and uses the thread ID from `thread.started` to find the output. Success requires exactly one completed image call and exactly one regular PNG, JPEG or WebP file in `<CODEX_HOME>/generated_images/<thread_id>/`. Subcrew validates the bytes before copying and ignores paths in the model's reply.

Picture turns disable the shell, image viewer, web search, hooks, local automation, subagents, goals, sleep, model lookup, tool suggestions and sign-in prompts. They have no MCP servers, shared MCP connections, automatic installation of skill MCP dependencies, memories or external memory imports. Remote plugins and plugin sharing are disabled. The existing Codex restrictions on apps, connectors, plugins, desktop and browser access also apply.

**Google Flow helper.** Settings → Picture jobs → Google Flow helper defaults off. A laptop leases one frame at a time through [the worker API](FLOW-HELPER.md) under `/api/v1/images/workers`. Only use made-up faces or your own photos. The rolling cap defaults to 100 and hand-outs are at least 45 seconds apart by default. The shared daily cap applies, and the weekly reserve is skipped. A helper asking for human attention returns its frame to the queue. Changing a Flow setting or restarting the helper ends its ten-minute pause early. A limit stops the job and holds Flow for six hours unless the helper specifies another duration, capped at 24 hours. The hold survives toggling the switch.

**Google Antigravity.** Keep Allow Google off pending verification. [Antigravity CLI permissions](https://antigravity.google/docs/permissions/?tab=cli) can allow workspace reads and writes without prompting the [ACP client](https://antigravity.google/docs/ide/extensions/acp/). Subcrew supplies no terminal or file system client tools, disables default customizations and passes per-session denials for file reads and writes, commands, unsandboxed actions, URL access and MCP. Only the image generator can receive one-time approval. The CLI accepts these rules, but enforcement for built-in reads and directory listings has not been verified in a live Google session.

## Allowance rules
- Before every Codex or Antigravity session Subcrew checks four things: the switch is on, the provider is available, its usage left (weekly) is at least the reserve, and the frames made today are under the daily cap. If one fails, the job stops with `stop_reason`.
- A picture tool limit stops the job with `allowance_exhausted` and places a picture-only hold on that provider for 60 minutes when reported by the worker. Subcrew ignores reset times in model replies. A structured tool or provider reset can set a different duration. Every picture hold is capped at 24 hours. Turning Picture jobs off clears Codex and Antigravity picture holds. Turning it back on leaves stopped jobs stopped. Capabilities report `out_of_usage` and `available_again_at`. Coding can continue.
- Only a Codex session usage limit can rest the ChatGPT account. The same reset and backoff rules apply as for coding sessions.
- Subcrew never resumes a stopped job by itself and never moves it to another agent or a paid one. Call retry later.
- `metered_usage` is always false. Subcrew refuses to run rather than use an API key.

## Retention
- Pictures and the job are deleted `retention_hours` (default 168) after the job finishes.
- A reference is deleted 168 hours after its last use.
- DELETE removes them at once. After checking a turn, Subcrew removes the original images in that picture thread’s folder, including rejected outputs. DELETE and the hourly sweep retry cleanup of leftover picture files.
- The provider (OpenAI or Google) may keep its own copies under its own terms; Subcrew cannot delete those.

## Making about 80 portraits
1. Upload the reference once.
2. Send a small anchors job, for example ages 30, 45, 60, 75 and 90, each frame referencing the upload. Check the anchors yourself.
3. Send the in-between job. Each frame references the upload and the nearest anchors (`job:<anchors_job>/<frame_id>`). Send it in parts of about 20 frames and check `capabilities.limits` and allowance between parts.

Expect about 30-45 seconds per frame with one session at a time.

## curl
```bash
B=https://subcrew.example.com/api/v1/images; H="Authorization: Bearer $TOKEN"
curl -H "$H" $B/capabilities
curl -H "$H" -H "Content-Type: image/jpeg" --data-binary @face.jpg $B/references
curl -H "$H" -H "Content-Type: application/json" -d @job.json $B/jobs
curl -H "$H" "$B/jobs/img_123?wait_seconds=30"
curl -H "$H" -o age-030.png $B/jobs/img_123/frames/age-030
curl -H "$H" -X POST $B/jobs/img_123/cancel
```
