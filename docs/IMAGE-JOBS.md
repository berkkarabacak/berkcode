# Picture jobs (API images-v1)

Subcrew makes pictures for another app. **Automatic jobs can spend money.** Each frame tries the paid OpenAI Images API first, then the ChatGPT subscription through Codex, then an optional Google Flow helper. A job can contain frames made by different routes. Paid coding agents still require the owner's approval through `allow_paid`.

Base: `<Subcrew address>/api/v1/images`. JSON, snake_case. Every answer has `api_version: "images-v1"`. Errors: `{"error":"<code>","message":"<plain words>", ...details}`. Times: ISO 8601 UTC.

Auth: `Authorization: Bearer <token>`. Allowed: a script token an Owner makes under Settings → Claude Code, or an app grant with "Make changes". The secret at the end of an [Agent link](AGENT-LINKS.md) works as a script token. Keep it private and do not send customer photos. Write access lets the app spend OpenAI API credits and subscription allowances. A read-only grant may only GET (403 `read_only`). Members and guests get 403. All other /api/v1 routes stay read-only. Only owners see `picture_jobs` counts in compact `/api/v1/status` and MCP `status`.

Switch: Settings → Picture jobs (off by default). While off, job and reference routes answer 503 `picture_jobs_off`. Capabilities and helper management remain available. Worker routes require write access even for GET.

## GET /capabilities
```json
{"api_version":"images-v1","on":true,"default_provider":"openai_api",
 "providers":[
  {"id":"openai_api","via":"openai_api","metered":true,"available":true,"unavailable_reason":null,"available_again_at":null,
   "model":"gpt-image-2.6-sunburst","quality":"medium","size":"1024x1024","estimated_price_usd":0.04347,
   "budget_left_today_usd":5,"budget_left_month_usd":50,"reference_images":true,"max_references_per_frame":5,
   "aspect_ratio":"exact","output_types":["image/png"]},
  {"id":"chatgpt","agent":"codex","metered":false,"available":true,"unavailable_reason":null,"available_again_at":null,
   "reference_images":true,"max_references_per_frame":5,"aspect_ratio":"best_effort","output_types":["image/png","image/jpeg","image/webp"],
   "allowance":{"left_percent":80,"resets_at":"2026-12-27T10:21:41Z","confidence":"reported","reserve_percent":25}},
  {"id":"google","via":"flow_helper","metered":false,"available":false,"unavailable_reason":"switched_off"}],
 "limits":{"max_frames_per_job":120,"max_prompt_chars":4000,"max_reference_bytes":10485760,
  "reference_types":["image/png","image/jpeg","image/webp"],"frames_per_session":4,"sessions_at_once":1,
  "frames_per_day":100,"frames_today":12,"retention_hours":168}}
```
API reasons include `no_key`, `invalid_key`, `daily_budget`, `monthly_budget`, `insufficient_quota`, `rate_limit` and `outage`. Other `unavailable_reason` values include `switched_off`, `out_of_usage`, `reserve`, `not_signed_in`, `app_paused`, `helper_offline`, `helper_needs_owner` or `daily_cap`. Subcrew shares the Codex sign-in and usage check for up to 60 seconds per account. Picture holds take effect immediately.

The Google route uses only a ready [Flow helper](FLOW-HELPER.md). It is slow and intended for small batches. Capabilities report `frames_left_today` for its rolling 24-hour limit. Antigravity is disabled for pictures.

## Paid API and budget

In Settings → Picture jobs, **Use the OpenAI API first (paid)** defaults on and needs a saved OpenAI key. The master Picture jobs switch still defaults off. Subcrew sends descriptions directly to the Images API over HTTPS. It uses `/v1/images/generations` without references and `/v1/images/edits` with the original reference files in order. There is no coding session. [OpenAI's prompting guide](https://developers.openai.com/api/docs/guides/image-prompting?model=gpt-image-2.6) instructs clients to omit `input_fidelity` for this generation. The default [Sunburst](https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst) is designed for precise edits. [Flare](https://developers.openai.com/api/docs/models/gpt-image-2.6-flare) is also selectable.

The settings are `picture_api` for the switch, `picture_api_model` for the model, `picture_api_quality` for quality (default medium), `picture_api_parallel` for concurrency (default 4, range 1–10) and `picture_api_daily_usd` for the daily dollar limit (default $5). The daily budget resets at midnight UTC. The existing OpenAI monthly cap ($50 by default) includes coding, voice and pictures. Only subscription and Flow pictures use the shared count limit of 100 per day.

| Aspect ratio | API size |
| --- | --- |
| 1:1 or omitted | 1024×1024 |
| 3:4 or 4:3 | 960×1280 or 1280×960 |
| 2:3 or 3:2 | 1024×1536 or 1536×1024 |
| 9:16 or 16:9 | 864×1536 or 1536×864 |

The [OpenAI calculator](https://developers.openai.com/api/docs/guides/image-generation#calculating-costs) estimates **output only**. At 960×1280 it gives $0.01953 low, $0.03456 medium and $0.04185 high. Capabilities show the square estimate. Actual cost uses response usage at $5 per million text input tokens, $8 per million image input tokens and $30 per million output tokens.

Before sending, Subcrew reserves the estimated output plus a conservative input allowance (one token per UTF-8 prompt byte, 128 extra tokens and 8,192 per reference) in both budgets. Parallel calls see earlier reservations. Actual usage replaces the estimate when reported. Provider usage can differ from an estimate. A missing usage report, ambiguous disconnect or restart keeps the estimate, even after deleting the job. Subcrew never automatically replays an uncertain paid request.

## References
- `POST /references`: the raw image bytes, `Content-Type: image/png|image/jpeg|image/webp`, at most 10 MB, 8192 pixels per side and 40 megapixels (40,000,000 pixels) total. Answers 201 `{"reference_id":"ref_…","media_type":"image/jpeg","bytes":182733,"width":1080,"height":1350,"sha256":"…","expires_at":"…"}`. The same bytes again answer 200 with the same id. Errors: 413 `too_large`, 415 `unsupported_type`, 400 `not_an_image`, 400 `too_large_dimensions`.
- `GET /references/:id` returns the same metadata.
- `DELETE /references/:id` answers 204, or 409 `in_use` while a queued or running job needs it.

## POST /jobs
```json
{"client_job_id":"tl42-anchors-v1","provider":"auto","allow_browser":true,"aspect_ratio":"3:4",
 "frames":[{"frame_id":"age-030","prompt":"…","references":["ref_ab12"]},
           {"frame_id":"age-060","prompt":"…","references":["ref_ab12","frame:age-030"]}]}
```
- `client_job_id`: required, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$`, unique in this Subcrew. Sending the same id and the same body again answers 200 with the existing job and starts no new work. The same id with a different body answers 409 `client_job_id_conflict` with `job_id`.
- `provider` controls allowed routes. The default `auto` tries `openai_api`, then `chatgpt` (Codex subscription), then `flow_helper`. Select `chatgpt` for the first two, `openai_api` for the paid API alone, or `google` for Flow alone.
- `allow_browser` is a boolean, default true. False excludes Flow, even for `google` (which then has no eligible route).
- `aspect_ratio` is optional and best effort: `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `9:16` or `16:9`. Codex gets it as words in the prompt and Flow as its aspect setting. The API uses the sizes in the table above. Read the real width and height on each frame.
- `frames`: 1 to 120. `frame_id` is unique in the job, `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. Both ids must begin with a letter or digit. `index` is the frame's position in the array. Results stay in that order. Independent API frames may run concurrently. A frame waits for all its dependencies. Subcrew names output files by index so `A`, `a`, `CON` and `NUL` all work as distinct frame ids.
- `references` (at most 5 per frame) can be:
  - a `reference_id`;
  - `frame:<frame_id>`, an earlier frame of the same job;
  - `job:<job_id>/<frame_id>`, a finished frame of another job.
  A frame whose dependency is `failed` or `not_run` fails with `dependency_failed`.
- Answers 202 `{"job_id":"img_…","client_job_id":"…","status":"queued","provider":"chatgpt","via":"openai_api","frames_total":2,"created_at":"…","poll_after_seconds":10}`.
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
 "status":"running","stop_reason":null,"available_again_at":null,"requested_provider":"auto","allow_browser":true,"via":"openai_api","metered_usage":true,"cost_usd":0.04261,
 "frames_total":2,"frames_done":1,"frames_failed":0,
 "created_at":"…","started_at":"…","finished_at":null,"expires_at":null,
 "frames":[
  {"frame_id":"age-030","index":0,"status":"done","attempts":1,"route":"openai_api","model":"gpt-image-2.6-sunburst","cost_usd":0.04261,"cost_estimated":false,"image_url":"/api/v1/images/jobs/img_…/frames/age-030",
   "media_type":"image/png","width":960,"height":1280,"bytes":2704821,"sha256":"…","error":null,"message":null,"finished_at":"…"},
  {"frame_id":"age-060","index":1,"status":"queued","attempts":0,"route":null,"model":null,"cost_usd":0,"cost_estimated":false,"image_url":null,"error":null}]}
```
Use `requested_provider` for the original selection and each frame's `route`, `model`, `cost_usd` and `cost_estimated` for actual work. The job-level `provider` groups OpenAI routes under `chatgpt`. A subscription frame shows the reported Codex model or “Codex default” if none was reported. Included routes add zero dollars. Costs include prior charged attempts. The job's `metered_usage` indicates money charged or reserved.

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
  - `billing_unknown` if a paid call could have completed without a confirmed reply. Check usage before manually retrying.
  - `generation_failed` after two subscription or Flow attempts or a rejected API request.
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

Each Codex session is a batch. Each frame gets a fresh turn. Subcrew checks the reference paths against the frame when the tool exposes its arguments and copies the result itself.

**ChatGPT.** Codex runs with `--ephemeral` so picture turns do not persist a rollout or image history. Codex 0.179 calls the image generator through the Code Mode `exec` wrapper. Subcrew counts completed image calls and uses the thread ID from `thread.started` to find the output. Success requires exactly one completed image call and exactly one regular PNG, JPEG or WebP file in `<CODEX_HOME>/generated_images/<thread_id>/`. Subcrew validates the bytes before copying and ignores paths in the model's reply.

Picture turns disable the shell, image viewer, web search, hooks, local automation, subagents, goals, sleep, model lookup, tool suggestions and sign-in prompts. They have no MCP servers, shared MCP connections, automatic installation of skill MCP dependencies, memories or external memory imports. Remote plugins and plugin sharing are disabled. The existing Codex restrictions on apps, connectors, plugins, desktop and browser access also apply.

**Google Flow helper.** Settings → Picture jobs → Google Flow helper defaults off. A laptop leases one frame at a time through [the worker API](FLOW-HELPER.md) under `/api/v1/images/workers`. Only use made-up faces or your own photos. The rolling cap defaults to 100 and hand-outs are at least 45 seconds apart by default. The shared daily cap applies, and the weekly reserve is skipped. A helper asking for human attention returns its frame to the queue. Changing a Flow setting or restarting the helper ends its ten-minute pause early. A limit stops the job and holds Flow for six hours unless the helper specifies another duration, capped at 24 hours. The hold survives toggling the switch.

## Fallback and allowance

- Missing credentials, insufficient budget or credit, rate limits and outages move a frame to the next permitted route without using an attempt. A content refusal ends that frame immediately. If no route remains the job stops.
- OpenAI `insufficient_quota` holds the API for six hours. A 429 uses `Retry-After` or one minute by default. Settings and capabilities show the reason and return time.
- Each Codex session checks the switch, login, weekly reserve and shared daily count. A worker picture limit holds only that route for 60 minutes. Structured resets are capped at 24 hours. Turning off Picture jobs clears the Codex hold.

- Only a Codex session usage limit can rest the ChatGPT account. The same reset and backoff rules apply as for coding sessions.
- Stopped jobs require an explicit retry. Retry checks the allowed routes again and may spend money.

## Retention
- Pictures and the job are deleted `retention_hours` (default 168) after the job finishes.
- A reference is deleted 168 hours after its last use.
- DELETE removes them at once. After checking a turn, Subcrew removes the original images in that picture thread’s folder, including rejected outputs. DELETE and the hourly sweep retry cleanup of leftover picture files.
- The provider (OpenAI or Google) may keep its own copies under its own terms; Subcrew cannot delete those.

## Making about 80 portraits
1. Upload the reference once.
2. Send a small anchors job, for example ages 30, 45, 60, 75 and 90, each frame referencing the upload. Check the anchors yourself.
3. Send the in-between job. Each frame references the upload and the nearest anchors (`job:<anchors_job>/<frame_id>`). Send it in parts of about 20 frames and check `capabilities.limits` and allowance between parts.

Check the actual cost of the anchors before committing to a large batch. Flow is slow and best for small jobs.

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
