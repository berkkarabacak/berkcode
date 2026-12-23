---
name: agent-runner
description: Use ChatGPT (Codex), Kimi, Antigravity, OpenAI API, Claude, OpenRouter or OpenAI API through the agent-runner MCP tools. Set up the connection, delegate work, send messages, wait for replies, and check or undo changes.
---

# Claude Agent Runner: a guide for Claude Code

You are Claude Code. This guide shows how to use **Claude Agent Runner**, an app that runs AI coding agents on
projects, as your team of sub-agents. You can give them coding work, chat with them back and forth, and check what
they did. Their work uses the app's Anthropic, OpenRouter or OpenAI API key, or its ChatGPT, Kimi and Antigravity accounts. Hand implementation work to them and keep your own messages and reads short.

The app belongs to Berk Karabacak. His family and friends use it too.

## 1. Connect once

Copy the command from Agent Runner under Settings → **Claude Code**. For the web version, it looks like this:

```bash
claude mcp add --transport http agent-runner https://agents.example.com/api/mcp
```

When Agent Runner runs on this computer, use the local address shown in Settings, usually
`http://127.0.0.1:4280/api/mcp`. Keep the app running.

1. In a Claude Code session, open `/mcp`, select **agent-runner**, and authenticate. If you have an older
   configuration that uses a header, remove it from the scope where you originally added it, then use the command
   above. [Claude Code MCP setup](https://code.claude.com/docs/en/mcp#authenticate-with-remote-mcp-servers)
2. In the browser, sign in to an Owner account if asked (the main Owner's original password also works without an
   email). **View projects, sessions and usage** is always on. Review **Make changes** before pressing **Allow**. Keep
   it checked to let Claude Code send messages, stop agents, undo work and manage projects. Clear it for view-only
   access. Members and Guests cannot approve app connections.
3. Check that `/mcp` shows **agent-runner** as connected, then call `status`. View-only connections can read
   project files, memory and replies. The other tools appear when the user allows changes.

In **claude.ai** or **Claude Desktop**, open **Customize → Connectors**, add a custom web connector, and enter
the public HTTPS address ending in `/api/mcp`. Choose **Sign in now** and **Register automatically** if prompted.
Complete the same browser approval. Anthropic's cloud needs to reach the address.
[Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

To change an app's grant, disconnect it under Settings → **Claude Code → Connected apps** and connect again.
Changing the main Owner's password disconnects all apps and removes script tokens. In the web version a grant or
script token belongs to the Owner who made it: removing that person removes it, and it stops working while that person
is a Member (the app may then have to connect again). Older ones, made before this was kept, stay until an Owner
removes them.

**Permissions.** Each tool asks for permission at its first use. To allow all of them, add `"mcp__agent-runner"` to
`permissions.allow` in `~/.claude/settings.json`. Ask the user before doing that.

**Timeouts.** You don't need to configure anything. A call that waits streams progress notifications, so Claude Code
keeps it alive, and a keep-alive every 15 seconds for everything in between. Do not set a per-server `timeout` lower
than the `wait_seconds` you use.

**Optional: load this guide in every session** by installing it as a skill (ask the user first):

```bash
mkdir -p ~/.claude/skills/agent-runner
curl -fsSL https://raw.githubusercontent.com/berkkarabacak/berkcode/main/CLAUDE_CODE.md -o ~/.claude/skills/agent-runner/SKILL.md
```

In Windows PowerShell:

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills\agent-runner" | Out-Null
Invoke-WebRequest https://raw.githubusercontent.com/berkkarabacak/berkcode/main/CLAUDE_CODE.md -OutFile "$HOME\.claude\skills\agent-runner\SKILL.md"
```

### Agent links

When the owner asks for access for another agent, call `agent_links` through the control MCP with an owner script token or an owner OAuth grant with **Make changes**. The owner does not have to open Settings or approve another sign-in.

| Request | Result |
|---|---|
| `{"action":"create","name":"Travel laptop"}` | Returns `id`, name, dates, session count and `link`. Deliver the link privately to the owner. This is the only creation response containing it. |
| `{"action":"list"}` | Returns `links` with IDs, names, makers, creation and last-use times and session counts. No secrets. |
| `{"action":"delete","id":42}` | Returns `deleted`. Only Agent links can be removed with this tool. |

**The whole URL is a full owner key.** Anyone with it can control projects, spend the owner's allowances and create other links. Keep it out of messages to coding agents, project files, memory and logs. A lost link can be revoked and replaced. Deleting a link does not revoke other links its holder created.

If you received a link, use the URL unchanged as a Streamable HTTP MCP server with no additional authentication. A regular GET returns setup instructions. With REST, send the last path segment as a bearer token. See [Agent links](docs/AGENT-LINKS.md) for client setup and troubleshooting.

## REST API (read-only except Picture jobs)

Use OAuth with the `/api/v1` resource to read the same state through version 1 of the REST API. For scripts, make a
token in Settings → **Claude Code → Access tokens for scripts** and send it as `Authorization: Bearer <token>`.
The same script token works with `/api/mcp`. A signed-in browser can also use the REST API. This API accepts GET
requests and returns JSON with snake_case fields and `{"error":"..."}` error responses. It excludes credentials
and conversation text.

```bash
export BASE="https://agents.example.com"
export TOKEN="<token>"

curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/overview"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/status"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/projects"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/projects/1"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/projects/1/runs?limit=20"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/runs/1"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/usage?period=7d"
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/activity?period=7d&agent=kimi"
```

`overview` includes the app version and mode, agent readiness, monthly spending and caps, each agent's `credits`,
active projects, and queue counts. `status` is the `status` tool's answer (compact; `?detail=true` for everything,
`?models=true` for only the model lists), with the credits and the suggestions per task level. Credits, suggestions and money figures (spending, caps, costs) are
the owner's: a demo guest's or a Member's browser session gets the rest without them. Run lists default to 20 sessions and allow at most 100. Usage periods are `today`, `7d`, and `30d`.
`activity` shows how the agents spent their time (the same as the `activity` tool below), for `today`, `7d`, `30d`
or `90d`, optionally for one `project` (its id) or one `agent`. Its slowest steps give only their kind and length,
never their text.

## Picture jobs

An Owner can enable Settings → **Picture jobs**. Start with `GET /api/v1/images/capabilities` to check routes, prices and remaining budgets. Automatic jobs can spend paid OpenAI credits first ($5 per day by default, shared OpenAI monthly cap), then use the ChatGPT subscription, then Google Flow for small batches. Use `allow_browser: false` to exclude Flow, or `provider: "openai_api"` for paid API only. Check each frame’s `route`, `model` and `cost_usd`. Coding still requires `allow_paid` for paid selection. Use a script token or approve **Make changes** for the `/api/v1` resource to upload references, submit jobs, cancel, retry or delete. A read-only grant can check status and download results. See [Picture jobs](docs/IMAGE-JOBS.md) for the full contract and curl examples.

For Google jobs, check `via: "flow_helper"` and `frames_left_today` in capabilities. The [Flow worker API](docs/FLOW-HELPER.md) requires owner write access even for GET. Use only made-up faces or the owner's own photos. Leave the switch off until the owner is ready to test the laptop.

## Voice assistant

The signed-in browser has a microphone and a text-capable assistant panel on every page, including the mobile Settings index. It uses OpenAI Realtime with the saved OpenAI API key, which is never sent to the browser. `src/voice.js` owns the server routes and `public/js/voice.js` owns WebRTC, captions, change cards, navigation and immediate UI refreshes.

- `POST /api/voice/session` mints a temporary Realtime credential for `gpt-realtime` with the Marin voice. It refuses requests without browser sign-in, without a saved key, after the OpenAI monthly cap, or after the daily voice allowance. The response contains only `ephemeral_token` and `expires_at`.
- `POST /api/voice/tool` accepts only `get_status`, `get_settings`, `list_projects`, `get_project`, `propose_change`, `apply_change`, `undo_last_change` and `open_page`. It never accepts a caller-supplied implementation or arbitrary route.
- `propose_change` only validates and stores a five-minute proposal. `apply_change` requires that proposal's ID in the same browser/conversation scope and applies it once after the owner's spoken confirmation. Undo stores the old settings, complete task-level entry, project fields, sidebar folder or browser appearance.
- Voice changes call the existing settings/project/message/availability functions rather than duplicating their validation. A confirmed voice proposal may change a project's own agent (the ordinary Setup and MCP routes still refuse that); changing it resets the incompatible agent session and keeps model/effort in the undo snapshot.
- Keys, passwords, tokens, account authentication, deletion, backup restore and project-file undo are refused. Project creation and sending messages are deliberately not reversible by voice.
- `POST /api/voice/usage` records elapsed Europe/Istanbul days in `voice_usage` and estimated Realtime cost in `openai_spending`. `voice_minutes_per_day` defaults to 30; 0 disables the assistant. The existing OpenAI monthly cap includes voice cost. `RUNNER_OPENAI_BASE_URL` also overrides the client-secret endpoint for tests; `test/voice.test.js` and `test/voice-ui.test.js` never call real OpenAI.

## 2. How the app works

- **Project:** a folder that one agent works in, plus that agent's memory, which carries over between sessions:
  - `/memories/brief.md`: what to build;
  - `/memories/plan.md`: a checklist;
  - `/memories/progress.md`: a note per session;
  - `/memories/decisions.md`, and notes in `/memories/notes/`.

  Choose `codex` (ChatGPT), `kimi`, `antigravity`, `openai` (OpenAI API), `claude` or `openrouter` when creating a project. The project keeps that agent,
  except while it is out of usage or credit: then another agent may do its work for a while (section 3).
- **The agents** are full coding agents. Inside their project folder they read and write files and run commands:
  builds, tests, git, package installs.
  - On the desktop app they work on Windows. The OpenRouter shell uses cmd.exe there. On the web version they work on Linux.
  - They cannot see your context; they only know their memory and what you send them.
- **Session:** one run of the agent, identified by a number (`session.id`). Each session has limits; the app's
  defaults are:
  - 50 steps;
  - 60 minutes;
  - a $5 budget for Claude, OpenRouter and OpenAI API.

  `set_limits` changes a project's steps and minutes (`get_project` shows them); 0, shown as "no limit", means none.
  The user can change budgets and defaults in the app. A per-session budget of 0 leaves the monthly cap in effect. Claude’s monthly cap starts at $100, OpenRouter’s at $20 and OpenAI API’s at $50. OpenAI API costs are estimates from Codex usage and public model prices. `status` with `detail: true` shows the spending for each (`spent_this_month_usd`, `monthly_cap_usd`); compact `status` shows what is left in `credits`.

  The app also stops a session that seems stuck, with or without limits: no sign of work for 30 minutes (for example
  a command or a server that never ends), or the same step with the same result 25 times in a row. `status` with
  `detail: true` shows both checks (`stuck_check`); the user can change them, or turn them off, in Settings.
- **Conversation:** sessions that continue one another, so the agent remembers what was said. Your messages continue
  the project's current conversation; `new_chat: true` starts a fresh one, in which the agent knows the project only
  from its memory.
- **Queue:** a project runs one session at a time. A message to a busy agent waits in the queue and is handed over, in
  order, at the agent's next pause. Different projects work at the same time.
- **Restore points:** before every session the app saves the project folder. `undo` brings back any of the last 5.
- **People:** the app's chat shows your messages like the user's own. The user and their family may read along and
  write in the same conversations.

## 3. Choosing the agent for a new project

Give `create_project` a `level` to use the owner's choices in **Settings → Task levels**. Use these levels:

- **Hard.** New features, changes across many files, tricky bugs and design work.
- **Medium.** Ordinary features and fixes in a few files.
- **Easy.** Small fixes, text changes, tests and simple checks.

`status` shows the choices in `task_levels`, with the model, effort, backup and readiness for each level.
If the chosen agent is unavailable, the app uses its ready backup with that agent's defaults. `effective_agent`
says which agent a new project at that level gets now, `backup_ready` whether the backup could take over, and
`main_available_again_at` when an agent that is out of usage or credit is expected back.
You can override the model or effort in your call. Give `agent` instead of `level` when the user asks for a specific agent.

### What each agent has left, and which one to use

Read `status` before you choose. Each agent has `credits`:

| Field | Meaning |
|---|---|
| `kind` | `subscription` (ChatGPT, Kimi, Antigravity: no per-use cost) or `paid` (OpenAI API, Claude, OpenRouter) |
| `left_percent` | The share left, 0 to 100 (left out while it is not known) |
| `left_usd` | Paid agents: dollars left this month (the monthly cap minus this month's spending; for OpenRouter the key's own remaining limit when that is smaller). `cap_usd` is the cap |
| `resets_at` | When it refills (ChatGPT: the usage window's reset; paid agents: the next month; unknown: left out) |
| `confidence` | `exact` (paid agents, from the app's own records), `reported` (ChatGPT: Codex CLI reported it after a session; `updated_at` and `source` say how old the reading is), `estimate` (Kimi and Antigravity, learned from their past limits; a ChatGPT reading whose window has refilled since) or `unknown` |
| `held`, `available_again_at` | The agent is out now (usage, credit or its cap): 0 left until then |

Kimi and Antigravity tell nothing about what is left. The app counts their steps since the last refill and learns their
limit from the steps done between a refill and the next time they ran out. Until it has seen one such cycle the
answer is `unknown` (`source` says "Learning: …"). Never treat an estimate as exact.

Each level in `task_levels` has `suggested_order`: the agents to use now, best first, each with `why` in plain words.

- Subscriptions come first. Among them, the one that refills soonest with plenty left (30% or more) is at the top:
  use it before it refills. Then the ones whose share is not known, then those with little left.
- Paid agents come after, most dollars left first, and only while under their cap.
- Agents with less than 10% left (estimates count too), agents that are out, and agents that are not set up are not
  suggested; `not_suggested` says why.
- The suggestion is advice. It never changes the owner's task levels or backups: `create_project` with only a
  `level` still uses those.
- `create_project` with `"agent": "suggested"` and a `level` (default `medium`) takes the top subscription in the
  level's `suggested_order` and answers with `suggested: { agent, why }`. It never takes a paid agent unless you pass
  `"allow_paid": true`. When no subscription qualifies, it makes nothing and its error lists the paid agents with
  their dollars left: ask the user, then call again with `allow_paid: true`, name the agent, or give only `level` for
  the owner's choice.
- Never switch a project to another agent yourself in the middle of a conversation. Only the app does that, while
  an agent is out (below). To use another agent, start a new project, or a new chat (`new_chat`) in a project made for
  that agent.

Example (compact `status`, shortened):

```json
{
  "codex": { "ready": true, "available": true, "default_model": "gpt-5.6-sol", "model_count": 4,
    "credits": { "kind": "subscription", "left_percent": 64, "resets_at": "2026-12-10T09:24:00.000Z", "confidence": "reported",
      "source": "Codex CLI reported 12 min ago (weekly 36% used).", "updated_at": "2026-12-09T09:48:00.000Z" } },
  "kimi": { "ready": true, "available": true, "model_count": 2,
    "credits": { "kind": "subscription", "left_percent": 75, "confidence": "estimate",
      "source": "Estimated from its past limits: about 200 steps from a refill to running out (1 time), 50 steps used since it refilled (…)." } },
  "openrouter": { "ready": true, "available": true, "model_count": 412,
    "credits": { "kind": "paid", "left_percent": 42.5, "left_usd": 8.5, "cap_usd": 20, "confidence": "exact",
      "source": "The OpenRouter key's own limit has $8.50 left, less than the monthly cap allows." } },
  "task_levels": { "medium": { "agent": "codex", "backup": "kimi", "ready": true, "suggested_order": [
    { "agent": "codex", "why": "Subscription (no per-use cost): 64% left (reported 12 min ago), refills tomorrow 12:24; use it before it refills. The owner's choice for medium work.", "left_percent": 64, "confidence": "reported" },
    { "agent": "kimi", "why": "Subscription (no per-use cost): about 75% left (estimate). The owner's backup for medium work.", "left_percent": 75, "confidence": "estimate" },
    { "agent": "antigravity", "why": "Subscription (no per-use cost); how much is left is not known yet.", "confidence": "unknown" },
    { "agent": "openrouter", "why": "Paid per use: $8.50 left on the OpenRouter key's own limit.", "left_percent": 42.5, "left_usd": 8.5, "confidence": "exact" } ] } },
  "not_suggested": [ { "agent": "claude", "why": "Claude has no API key." } ],
  "working_now": [], "projects_on_stand_in": [], "projects": 12, "idle_projects_count": 3
}
```

ChatGPT is first although Kimi has more left: both have plenty, and ChatGPT's share refills tomorrow, so what it
does not use by then is lost.

| | ChatGPT (`codex`) | Kimi (`kimi`) | Antigravity (`antigravity`) | OpenAI API (`openai`) | Claude (`claude`) | OpenRouter (`openrouter`) |
|---|---|---|---|---|---|---|
| Paid by | ChatGPT subscription quota | Kimi subscription quota | The owner's personal Google AI plan quota | OpenAI platform credits, with estimated cost counted against the monthly cap | Anthropic API use, counted against the monthly cap | OpenRouter credits, counted against the monthly cap |

When giving an agent directly, leave `model` out for its default. For OpenRouter, you can pass a tool-capable model ID from `status` with `models: true` (compact `status` gives only `default_model` and `model_count`). Its default is `deepseek/deepseek-v4.1-flash-1017` when available, or a cheap tool-capable model. For OpenAI API, use a model ID from its `status` block (`models: true`). Without a selection, ChatGPT, OpenAI API, Kimi and Antigravity use the newest version in their CLI default’s family and variant. Smaller models such as `kimi-code/k3.2-flash` are never the default: name them. Kimi’s list updates itself every 6 hours. An unlisted selection falls back to that same choice. `effort` is the thinking level for `kimi` (`low`,
`high` or `max`, default `max`) and for `codex` and `openai` (`low`, `medium`, `high`, `xhigh`, `max` or `ultra`), as far as the model
offers them (default `high`; a level the model does not have falls back to the model's own default). Higher levels
are slower and use more of the subscription's limits or paid tokens. Antigravity uses the CLI's default thinking level. Call `status` with `models: true` for the available Antigravity model IDs and thinking levels.

### When an agent runs out of usage or credit

- **Out** means:
  - ChatGPT, Kimi or Antigravity: every signed-in account has used up its usage for now;
  - Claude, OpenRouter or OpenAI API: the monthly cap is reached, or the provider says there is no credit. After no credit the
    app tries that agent again after 6 hours (longer if it happens again within a day), or earlier when the owner
    presses **Turn back on now**, OpenRouter's key shows spending left again, or OpenAI's key answers successfully again.
- **An agent that is out takes no new work.** Another agent does its projects' new work meanwhile:
  - first the level's agent and its backup (for a project made with a `level`);
  - then the owner's order in Settings → Task levels: ChatGPT, Antigravity, Kimi, then OpenAI API by default. OpenAI API takes over once its key is ready. Claude and OpenRouter cost money too, but they only take over when the owner adds them to that order or chose them for the project's level.
  - The owner can turn this off; then the project's own agent keeps all its work.
- **The other agent continues the same conversation** with a hand-over of the recent messages. The memory, the
  limits and, for a GitHub project, the chat's branch and pull request stay the same.
- **The project's own agent takes its work back by itself** once it has been available for 10 minutes and the
  other agent has had the work for 30 minutes (at once after **Turn back on now**): an idle project within a minute,
  a busy one at its next session. Its next session continues the same conversation with a hand-over.
- **A request cut off in the middle** (the agent ran out while it worked) goes to the front of the queue. Another
  agent finishes it, told to check what was already done. Its ticket follows it: `wait_for_reply` with the same
  ticket gets the reply.
- **When no agent can take the work now**, a message waits: `send_message` answers at once with
  `waiting_for_agent` and a ticket. It starts by itself, in order, when the agent is back or another agent can take
  it. **Never send it again.** `run_now` answers `waiting` and starts nothing, also not later: call it again after
  `until`.
- **What you see:**
  - `status`: an agent that is out has `ready: false`, `available: false`, `unavailable_reason` ("out of usage",
    "monthly cap reached" or "out of credit"), `available_again_at` and `takes_new_work_instead` (none: messages
    wait). `projects_on_stand_in` lists the projects another agent works on now, with their own `home_agent`.
  - `list_projects` and `get_project`: `agent` is the agent doing the work now, `home_agent` the project's own agent
    while another one stands in; `get_project` says it in `agent_note`, and shows `task_level` for a project made
    with a `level` (that level's agent and backup take its work first).
  - A reply from another agent has `agent` and a `note` that says why; so does `wait_for_reply` with the project when
    another agent did the last session.
  - `create_project` with an agent that is out says in `note` who does the work until it is back, or that messages
    wait.

## 4. The tools

`project` is a project's id, or its name (a unique part of the name works too). When two projects share a name, use the
id. A number is a project's id (or the exact name of a project called just that); it never matches part of a name, so
a number that no project has any more gives "There is no project". After the app was moved to another computer (a
backup restored), its projects may have new numbers: call `list_projects` again.

| Tool | Does | Arguments (optional in brackets) |
|---|---|---|
| `agent_links` | Manage full owner links with an owner script token or write grant. See [Agent links](#agent-links). | `action` (`create`, `list`, `delete`), `name` for create, `id` for delete |
| `status` | What each agent has left (`credits`), the suggested agents per task level (`suggested_order`, `not_suggested`), task levels, agent readiness and default model, which agents are out of usage or credit (and until when), projects another agent works on, who is working, and how many projects have nothing to do. Compact by default; `detail: true` adds every model list, monthly spending and caps, the idle projects (`idle_projects`), `keep_going` and the stuck check; `models: true` adds only the model lists | [`detail`, `models`] |
| `activity` | How the agents spent their time, day by day for up to 90 days: sessions, agent-hours, how busy the app was, time in tools, tests and thinking, why sessions ended, the slowest steps, waits in the queue and idle time between sessions. With a `project`, its idle time counts on days it worked or worked in the week before, and on every day it has keep going on. `availability` gives each agent's state now (as in `status`: `available`, `unavailable_reason`, `available_again_at`, `takes_new_work_instead`) and its time out in the period: `out_hours`, `times_out`, `out_hours_by_reason` (`usage`, `credit`, `refused`, `cap`) and `stood_in` (how often it took over another agent's project). Tests are part of the tool time and thinking is part of the model time; tools + model = the agent's time, so the shares overlap. Only reads | [`period` (`today`/`7d`/`30d`/`90d`, default `7d`), `project`, `agent`] |
| `list_projects` | Project IDs, names, agents (and their own agent while another stands in), OpenRouter models, queues, schedules, last sessions (with `ended_at`), and for an idle project `idle_since`, `idle_reason` and `open_plan_steps` | none |
| `get_project` | Agent, folder, limits, plan steps, queue, recent conversations, and since when and why it is idle, for one project | `project` |
| `create_project` | Creates a project with its brief. Enable `schedule_on` to run it on a schedule. | `name`, `brief`, either `level` (`hard`/`medium`/`easy`) or `agent` (`codex`/`kimi`/`antigravity`/`openai`/`claude`/`openrouter`, or `suggested` for the top subscription in the level's `suggested_order`; with `allow_paid: true` a paid agent may be taken), [`allow_paid`, `schedule`, `schedule_on`, `model`, `effort`, `folder`, `steps`, `minutes`] |
| `send_message` | A task, an answer or a follow-up for the agent; waits for its reply | `project`, `message` (at most 20,000 characters), [`new_chat`, `wait_seconds`] |
| `send_to_projects` | Sends a batch and waits for the first finished ticket or for all tickets | `messages` (1 to 10 items with `project`, `message` and optional `new_chat`), [`wait_seconds`, `wait_for` (`"any"` or `"all"`, default `"any"`)] |
| `wait_for_reply` | Follows one or more tickets, or waits until a project's agent has nothing left to do | `ticket`, `tickets` (up to 10) or `project`, [`wait_seconds`, `wait_for` for a ticket list (default `"any"`)] |
| `wait_for_idle` | Waits until one of the projects becomes idle (nothing runs, nothing waits for its turn), so you can give it its next job. Returns at once when none of them is working. Answers `checked_at`, `became_idle`, `still_working` and `already_idle` | [`projects` (up to 20; default: the ones you worked with in the last 7 days), `since` (the previous answer's `checked_at`), `wait_seconds`, `include_already_idle` (default false)] |
| `get_conversation` | The messages of a conversation, session by session, with outcome, cost and changed files | `project`, [`conversation_id`, `last_sessions` (default 5)] |
| `files` | `list`: the project's files (no `node_modules`, `.git` and similar). `read`: one text file, at most 256 KB | `project`, `action`, [`path`] |
| `memory` | `read` (without `path`: the list of entries) or `write` (replaces one entry) | `project`, `action`, [`path`, `content`] |
| `queue` | `list`, `send_held`, `remove` or `clear` the messages waiting for the agent | `project`, `action`, [`item_id`] |
| `stop` | Stops the agent now. Changes so far stay, and waiting messages are held | `project` |
| `run_now` | A session on the standing task (what the schedule would do: continue the plan), waited for like `send_message` | `project`, [`wait_seconds`] |
| `set_schedule` | Turns the schedule on or off, or changes it, and turns keep going on or off (`keep_going`: when nothing waits, the agent continues its plan by itself; the answer's `keep_going_note` says why it does not continue now) | `project`, [`on`, `schedule`, `keep_going`] |
| `set_limits` | Changes the steps and minutes per session (0: no limit; `"default"`: the app's setting). A session that is working keeps its old limits | `project`, [`steps` (0 to 500), `minutes` (0 to 1440)] |
| `publish` | GitHub projects: saves and pushes the folder's changes to the chat's branch and opens a pull request if needed. Use it after `undo`, a publishing failure, or edits made outside a session | `project`, [`conversation_id` (the chat to use when the folder is clean; default: the checked-out chat)] |
| `undo` | Puts the folder back to how it was before a session. Later changes are lost; memory stays | `project`, `session_id`, `confirm: true` |
| `delete_project` | Deletes a project: its schedule, sessions, memory and queue. The folder stays unless `delete_files`; even then only a folder the app made itself is deleted (the web version, or `create_project` without `folder`), never one chosen for the project. Answers `files`: `"deleted"` or `"kept at <folder>"`. While its agent works or messages wait in its queue, nothing is deleted: `deleted: false`, with `reason` and `next` | `project`, `confirm_name` (its exact name), [`delete_files` (default false)] |

**Schedules:**
- `{ "type": "interval", "minutes": 60 }`: 15, 30, 60, 120, 180, 240, 360, 480 or 720 minutes;
- `{ "type": "hours", "every": 3, "minute": 0 }`;
- `{ "type": "daily", "time": "09:00" }`;
- `{ "type": "weekdays", "days": [1, 3, 5], "time": "18:30" }`: 0 is Sunday;
- `{ "type": "cron", "expr": "0 */2 * * *" }`.

Times are in the project's time zone (Europe/Istanbul unless changed in the app).

### What a reply looks like

`send_message`, `wait_for_reply` and `run_now` answer with a `status`. An answer about a message or a session names its
`ticket`, also when it is final. When the agent runs out in the middle of a request and another agent finishes it, a call
that is still waiting follows it: its answer is the other agent's reply (or `waiting_for_agent`), not the first
agent's `limit_reached`.

| `status` | Meaning | What to do |
|---|---|---|
| `done` | The agent replied. `reply` holds its final message: what it said after its last step (a progress note after it does not count). When it said more while it worked, `earlier_messages` counts those messages and `get_conversation` shows them. `session` holds the outcome: `files_changed`, `steps`, `cost_usd` (Claude), `error`, `end_reason` (why it ended, such as `success`, `step_limit`, `time_limit`, `stuck`, `usage_limit` or `credit`: the agent ran out of credit, and another agent may take the work) and `timing` (seconds spent on setup, tools, thinking, the model, tests, and waiting in the queue; the parts nest: tests are part of the tool time and thinking is part of the model time, and tools + model = the agent's time). | Read it. If `session.status` is `still running`, the agent is finishing something (a progress note, or the next queued message); nothing to do. |
| `working` | Not done within `wait_seconds`. `latest_message` and `tool_calls_so_far` show progress; the whole reply comes with `done`. | `wait_for_reply` with the `ticket`. |
| `queued` | The message waits behind others (`position_in_queue`). | `wait_for_reply` with the `ticket`. |
| `held` | The queued message was held after a stop or a failure. | `queue` with `send_held` (and `item_id`), then `wait_for_reply` with the same ticket. |
| `waiting_for_agent` | The project's agent is out of usage or credit and no other agent can take the message now. `until` says when the agent is expected back. Not final: it starts by itself. `send_message` returns this at once instead of waiting. | Never send it again. Carry on with other work, and `wait_for_reply` with the same ticket later. |
| `waiting` | (`run_now`) No agent can do a session now. Nothing was started, and it does not start by itself. | Call `run_now` again after `until`. |
| `stopped`, `failed`, `limit_reached` | The session ended before the reply was complete. `session.error` says why. | See section 7. |
| `removed` | Taken out of the queue (by someone in the app, or with `queue`) before the agent got it. | Send it again if it is still wanted. |
| `idle` | (`wait_for_reply` with a project) The agent has nothing left to do: `last_message`, `last_reply` (its final message, like `reply`), `session`. When another agent did that last session, `agent` and `note` say so, as in a reply. `held_messages` counts messages held after a stop or a failure; `waiting_for_agent` counts messages that wait for an agent to be back (they start by themselves, and `note` says so). | Continue. Never send the waiting ones again. |
| `gone`, `unknown` | The project was deleted, or the message cannot be found. | `list_projects`, `get_conversation`. |

`send_to_projects` and `wait_for_reply` with `tickets` return a `results` array in input order. Each known ticket
uses the statuses above and includes the ticket itself, even when finished. Working and queued entries include
`latest_message` and `tool_calls_so_far`, with `null` and 0 when there is no progress to show. A message that could
not be sent or a ticket that was not found has an `error` field. `still_waiting` contains only the working and
queued tickets (and those waiting for their agent). Pass that array as `tickets` in the next call. A batch call that
sends messages does not keep waiting for `waiting_for_agent` tickets alone.

A finished reply, from a real session:

```json
{
  "project": "MCP Test", "project_id": 3, "ticket": "t_8a41c27e90", "status": "done",
  "reply": "Created `hello.html` with:\n\n<h1>Hello from the sub-agent</h1>\n\nVerified the file contains exactly the requested heading.",
  "tool_calls": 7,
  "session": { "id": 26, "status": "done", "conversation_id": 26, "duration_seconds": 69, "steps": 7,
               "files_changed": { "added": ["hello.html"] } }
}
```

And one that is not done yet:

```json
{ "project": "Shop", "project_id": 1, "status": "working", "tool_calls_so_far": 12, "latest_message": "The product list works; now the cart.",
  "session": { "id": 31, "status": "running" }, "ticket": "t_3f9c0a1b2d", "next": "Call wait_for_reply with ticket \"t_3f9c0a1b2d\"." }
```

### GitHub projects

Save a GitHub token in the app's Settings, then call `create_project` with
`repo` set to `owner/name` or the GitHub URL. Set `base` if you want to use a
branch other than the repository's default.

Each chat gets its own branch and pull request. Follow-ups in that chat add
commits to its pull request. A new chat starts a branch from the latest base,
as does the next message after a pull request is merged or closed. The finished
session's `github` field reports the branch, push, and pull request or any
publishing error.

Run `gh pr diff <number> --repo owner/name` to review the changes or
`gh pr checkout <number>` from a local clone to try them. Send review fixes in
the same chat. Use `publish` to retry a save or publish edits made in the
project folder. The owner merges the pull request.

## 5. Working well with the agents

### New work
1. `status`: are the agents ready, and what does each have left? Take the first agent in the level's
   `suggested_order` (subscriptions before paid agents), or pass `agent: "suggested"` to `create_project`.
2. `create_project` with a good **brief**. The agent reads it at the start of every session. Include:
   - what to build and for whom;
   - the tech stack and constraints;
   - what "done" means;
   - how to run and test it.
3. `send_message` with the first concrete task.
4. Check the result (below), then follow up in the same conversation with corrections and next steps.

### Existing work
`list_projects`, then `get_project` (its plan and queue), then `send_message`. Prefer continuing an existing project
over creating near-duplicates.

### Writing messages
The agents cannot see your context, so make every message self-contained:
- **Include everything they need:** requirements, file paths, examples, error messages copied exactly.
- **One clear task per message:** say what "done" means, and ask them to run the build or tests.
- **Ask for a short reply:** for example, "Reply with: the files you changed, how you tested, open questions." This
  keeps your own context small.
- **When they ask a question**, answer it with `send_message`.
- **Never put passwords or keys in messages or briefs:** they are stored and shown in the app.

### Waiting
- `send_message` waits up to `wait_seconds` and returns as soon as the reply is there.
  - The default is 200; at most 600 (Claude Code supports that, because it receives progress).
  - A client that asks for no progress notifications (a script, for example) waits at most 280 seconds per call. When
    that cuts a longer wait short, the answer says so in `wait_note`, with the ticket as usual.
  - Plain answers usually take 10 to 60 seconds; coding tasks take 1 to 15 minutes.
- When you get a ticket, call `wait_for_reply` with it, for example with `"wait_seconds": 600`, until the status is
  final.
- **Never send a message again because a call failed, timed out or was cut off** (for example "terminated"): it may
  have arrived, and the agent keeps working. Check with `wait_for_reply` and the same ticket or the `project`, or with
  `get_conversation`. After a restart or deploy, use the same ticket to wait for the resumed work. The app resumes
  an interrupted request up to twice in the same conversation, then hands over waiting messages in order.
- For independent work across projects, use `send_to_projects`. With `wait_for: "any"`, a batch wait returns
  when a ticket finishes. With `"all"`, it waits for every ticket to finish. Both modes return the current
  results when the time is up. Batch waits send one combined progress notification every five seconds to clients
  that request progress. Quiet clients get `wait_note` when the silent cap cuts the wait short. View-only
  connections can use `wait_for_reply` with tickets, and `wait_for_idle`.

Send work to three projects and pick up replies as they finish.

```js
let batch = await send_to_projects({
  messages: [
    { project: "Shop", message: "Add a product search box." },
    { project: "Billing", message: "Test refunds for partial payments." },
    { project: "Help", message: "Update the shipping FAQ." },
  ],
  wait_seconds: 0,
});
for (;;) {
  const { results, still_waiting } = batch;
  for (const result of results) {
    if (!still_waiting.includes(result.ticket)) console.log(result);
  }
  if (!still_waiting.length) break;
  batch = await wait_for_reply({ tickets: still_waiting, wait_for: "any" });
}
```

### Keeping the agents busy
To keep agents busy: `send_to_projects` with `wait_seconds` 0, then `wait_for_idle`. Give each project that became
idle its next job. Pass the previous reply's `checked_at` as `since`.

- **Idle** means no session runs and no message waits for its turn. Held messages do not count: they wait for the
  user (after Stop or a failure) or for an agent to be back (`waiting_for_agent`).
- `wait_for_idle` returns as soon as one listed project became idle after `since`, and at once when none of them is
  working. Without `projects` it watches the projects you started a session in, sent a message to or made in the last
  7 days (at most 20).
- Every answer has:
  - `checked_at`: the server's time of the answer. Pass it as `since` in the next call, so a project that finishes
    while you are busy is not missed.
  - `became_idle`: each project's `idle_since`, `idle_reason`, `open_plan_steps`, `last_reply` (its final message,
    at most 4000 characters) and `last_session`.
  - `still_working`: the projects that still work, with their `session` and `latest_message`.
  - `already_idle`: projects that were idle before `since`. With `include_already_idle: true` the call also returns
    at once for them, with their `last_reply`.
- `idle_reason` in plain words: "messages are held: …", "waiting for ChatGPT to be back (until …)", "plan is done",
  "only blocked plan steps", "last session failed", "last session was stopped", "last session hit a limit" or
  "waiting for a task".
- When everything is idle and you have no more work for the projects, stop calling `wait_for_idle`: it would return
  at once every time.
- **Keep going** (`set_schedule` with `keep_going: true`, off by default; ask the user first): when nothing waits, the
  app starts the next session itself (`trigger` "continue", started by "Keep going"), and the agent does the next open
  plan step. It starts at most `keep_going_sessions_per_day` sessions per project a day (from midnight in the
  project's time zone), waits `keep_going_gap_minutes` after a session, and runs at most `keep_going_max_parallel` at
  once (Settings → Runs and limits). It turns itself off after Stop, an undo, `keep_going_max_failures` failed
  sessions in a row, a session that seemed stuck or reached its budget, or 3 automatic sessions that changed nothing.
  Claude, OpenRouter and OpenAI API keep going only when the owner allows paid agents and the project has a budget per session.
  An automatic session that the app's restart interrupts is not resumed: keep going starts a fresh one when it may.
  - `list_projects` and `get_project` show `keep_going_note`: why a project does not continue now, or why it was
    turned off. `status` with `detail: true` lists the projects with keep going on in `keep_going`, each as `id`, `name` and `note` (the
    same text).
  - The answer of `set_schedule` has `keep_going_note` when keep going is on but does not start a session now (for
    example "Plan is done; …" or "It waits a moment after the last session."). Without a note, a session starts at
    once.

```js
const projects = firstJobs.map((job) => job.project);
// The time before the work starts: a project that finishes very fast is not missed.
let { checked_at: since } = await wait_for_idle({ projects, wait_seconds: 0 });
await send_to_projects({ messages: firstJobs, wait_seconds: 0 });
for (;;) {
  const answer = await wait_for_idle({ projects, since, wait_seconds: 600 });
  since = answer.checked_at;
  let sent = 0;
  for (const project of answer.became_idle) {
    const job = nextJobFor(project); // decide from project.last_reply and open_plan_steps
    if (job) {
      await send_message({ project: project.id, message: job, wait_seconds: 0 });
      sent++;
    }
  }
  if (!answer.still_working.length && !sent) break; // nothing works, and nothing new to do
}
```

### Checking the work
- **Files:** `files` with `list`, then `read` the files that matter.
- **Details:** `get_conversation` with `last_sessions: 1` to `3`: everything the agent said, also while it worked.
  Each message has `at`, the time it was said.
- **The agent's own notes:** `memory` read of `/memories/progress.md` and `/memories/plan.md`.
- **Let the agents make changes.** On the same computer you could edit the project folder yourself, but that can clash
  with a working agent and costs your own tokens.
- **Where the files are:** on the desktop app, in the folder that `get_project` shows on that computer. On the web
  version, the user downloads them as a ZIP in the app.

### Steering
- **Change the plan or the brief** with `memory` write:
  - plan steps look like `- [ ] step`;
  - `[x]` is done, `[~]` in progress, `[!]` blocked.

  Later sessions follow the plan.
- **`new_chat: true`** gives the agent a fresh start from its memory, when a conversation has drifted or grown long.
- **`stop`** interrupts the agent.
- **`undo`** with `session_id` and `confirm: true` restores the folder to how it was before that session.
- **Schedules:** `set_schedule` lets the agent continue the plan by itself, and `run_now` starts such a session at once.
  When every plan step is done, the schedule pauses itself. `keep_going` instead continues whenever nothing waits (see
  "Keeping the agents busy").

## 6. Rules

- **Only work on projects the user named or that you created.** The others belong to Berk's family and friends: do not
  message, stop, undo, change or delete them.
- **Ask the user first** before:
  - `undo`, which loses changes;
  - `queue` `clear` or `remove` on messages you did not send;
  - turning a schedule or keep going on: the agent then works, and spends, without anyone watching;
  - `delete_project`, unless the user asked for it: the conversations and memory cannot be brought back, nor the files
    with `delete_files`.
- **Mind the cost.** Claude, OpenRouter and OpenAI API charge for API use.
  - check `status` before large batches;
  - avoid starting paid sessions in a loop;
  - tell the user when the monthly spending gets close to the cap.

  ChatGPT, Kimi and Antigravity have usage limits on their accounts.
- **Never resend after a timeout** (section 5, Waiting).
- **No secrets** in messages, briefs or memory.
- **Use only these tools**, not the app's other web addresses.

## 7. When something goes wrong

| What you see | What to do |
|---|---|
| The `agent-runner` tools are missing, or the server shows as failed | Check that Agent Runner is running and open `/mcp` to reconnect. If you only see viewing tools, check the grant under Settings → Claude Code → Connected apps. |
| "Kimi Code CLI is not signed in" | Open Settings → Kimi and press **Sign in** for the account. |
| "not signed in with ChatGPT" or "Codex CLI … is not installed" | Open Settings → ChatGPT and press **Sign in**. On desktop, install Codex CLI there first if needed. |
| "Antigravity is not signed in" | Open Settings → Antigravity and press **Sign in**. Paste the authorization code or full callback URL into the panel. |
| "Usage limit reached" (ChatGPT, Kimi or Antigravity) | The account has used up its quota. Another agent may finish the request (section 3, "When an agent runs out of usage or credit"): keep waiting with the same ticket. Tell the user when it resets if the app shows a time. |
| `waiting_for_agent` | The project's agent is out and no other agent can take the message now. It starts by itself; never send it again. `status` shows when the agent is back (`available_again_at`). |
| "No Claude API key is set" or "The Claude API key was rejected" | The user enters a key in the app: Settings → Claude. |
| "monthly budget cap reached" | The user can raise the agent’s cap in Settings or wait until next month. |
| OpenRouter rejected its key, ran out of credit or could not use tools | Check the key under Settings → OpenRouter, check the credit or key limit in OpenRouter, or choose another model in Setup, depending on the error. |
| OpenAI API rejected its key or ran out of credit | The user checks the key under Settings → OpenAI API or adds OpenAI platform credit. A plain rate limit is not a credit outage. |
| "There is no project …" or "Several projects match …" | Call `list_projects` and use the id. |
| `limit_reached` | The session hit its step, time or budget limit, or the app stopped it because it seemed stuck (`session.error` says which, and `session.next` what to do). Its changes are in the folder: send a message such as "Continue where you stopped." If the work needs more, raise the steps or minutes with `set_limits`; for Claude, OpenRouter and OpenAI API, more steps can cost more, so raise only as far as the work needs. The budget is the user's to raise, in the project's Setup tab. After "seemed stuck", read `get_conversation` first and tell the agent what to do differently, so it does not get stuck the same way again. |
| `failed` | Read `session.error`. The next session starts fresh from memory by itself, so send the task again with the context it needs. |
| `held` | `queue` with `send_held`, then `wait_for_reply` with the same ticket. |
| "Unknown ticket" | Check the ticket, or call `wait_for_reply` with the `project`. |
| "Give projects: you have not started a session in the last 7 days." (from `wait_for_idle`) | Pass the projects to watch in `projects`. |
| "… is not a time" (from `wait_for_idle`) | Pass `since` as an ISO time: the `checked_at` of the previous answer. |
| A call that waited ends with an error such as "terminated" | The connection was cut, not the agent's work: `wait_for_reply` with the same ticket. Never send the message again. |
| Sessions seem slow, or agents sit idle | Call `activity`: `slowest_steps` and `tests` show what takes the time, `end_reasons` why sessions stop, and `idle_between_sessions` how long projects wait for their next job. `availability` shows how many hours each agent was out of usage, credit or its monthly cap. A session's own `timing` splits its time the same way. |
| "The agent of … is already working" (from `run_now`) | `wait_for_reply` with the `project`, or `stop` it first, if the user agrees. |

## 8. Example session

The user asks: *"Make a tiny landing page for my bakery, then change the headline."*

```text
status            {}
create_project    { "name": "Bakery landing page", "level": "easy",
                    "brief": "A one-page landing page for a small bakery: name, opening hours, address, three best-selling breads. Plain HTML and CSS in index.html and style.css, no frameworks. Done when the page looks good on phones and desktops." }
                  → { "created": true, "id": 7, "level": "easy", "agent": "kimi", ... }
send_message      { "project": 7, "message": "Build the page now. Reply with the files you created and anything you assumed." }
                  → { "status": "done", "reply": "Created index.html and style.css ...", "session": { "id": 41, "files_changed": { "added": ["index.html", "style.css"] } } }
files             { "project": 7, "action": "read", "path": "index.html" }
send_message      { "project": 7, "message": "Change the headline to 'Fresh bread every morning' and keep everything else. Reply in one sentence." }
                  → { "status": "done", "reply": "Changed the headline in index.html.", "session": { "id": 42, "conversation_id": 41, ... } }
```

Then tell the user what was built, where the files are, and what it cost. Claude, OpenRouter and OpenAI API sessions show `cost_usd` (an estimate for OpenAI API). ChatGPT, Kimi and Antigravity use their named account's quota.
