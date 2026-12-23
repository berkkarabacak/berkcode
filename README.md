# Subcrew

Subcrew (the desktop icon and the ZIP file still say **Claude Agent Runner**) lets an AI agent (ChatGPT, Kimi, Antigravity, OpenAI API, Claude or OpenRouter) build a software project for you **step by step**, in chat and **on a schedule** while you are away.
You use it from your web browser.

Every session remembers what the earlier sessions did and carries on from there. You can read what happened in each session, and undo any session with one click.

---

## What you need

- A Windows 10 or Windows 11 computer with an internet connection.
- At least one of these agents:
  - **Claude**: a Claude API key from the Claude Console (<https://console.anthropic.com/settings/keys>). Claude's work is billed to that account, per use.
  - **Kimi**: a Kimi Code subscription (<https://www.kimi.com/code>). No per-use cost and no API key. Kimi Code CLI must be installed and logged in on the computer; the app can do both for you (Settings → **Kimi**).
  - **ChatGPT**: a ChatGPT plan that includes Codex, such as Plus or Pro (<https://chatgpt.com/codex>). No per-use cost and no API key. OpenAI's Codex CLI must be installed and signed in with your ChatGPT account on the computer; the app can do both for you (Settings → **ChatGPT**).
  - **OpenAI API**: an API key from the [OpenAI platform](https://platform.openai.com/api-keys), paid per use from that account's prepaid credits. It uses the same Codex CLI as ChatGPT, but with a separate API-key login.
  - **Antigravity** uses your personal Google AI plan (Free, Plus, Pro or Ultra). The server includes the CLI. On desktop, install the CLI from the link in Settings → **Antigravity**, then sign in there. Use it for your own work only.

Nothing else. The app downloads everything else it needs by itself the first time it starts (about 400 MB).

## The start page

**Home** shows everything at a glance: which agents work now, the last 30 days in numbers, the agents linked to their latest results, and the hours worked each day. All of it is counted from the sessions on this app. Press a result to open its conversation. If your device is set to reduce motion, nothing on the page moves.

## Choosing an agent

You choose the agent when you create a project. You can also ask the voice assistant to change it later, after confirming its proposal.

Older Gemini projects can still be opened, renamed and deleted, including after a backup restore. Their sessions and schedules are disabled. To continue that work, create a new Antigravity project that uses your Google AI plan.

| | ChatGPT | Kimi | Antigravity | OpenAI API | Claude | OpenRouter |
| --- | --- | --- | --- | --- | --- | --- |
| How it is paid | Your ChatGPT subscription | Your Kimi Code subscription | Your Google AI plan quota | Your OpenAI platform credits, per use | Your Anthropic API key, per use | Your OpenRouter credits, per use |
| Default model | Automatic with High reasoning | Automatic with Max thinking | Automatic with the default thinking level | Automatic with High reasoning | Newest Sonnet (5.5 if unavailable) | DeepSeek V4.1 Flash 1017 if available |
| Limits per session | Steps and time | Steps and time | Steps and time | Steps, time and money | Steps, time and money | Steps, time and money |
| Chat, message queue, memory, schedules, Stop, restore points, run history | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

ChatGPT, OpenAI API, Kimi and Antigravity follow the program’s default model and choose a newer version only within the same family and variant. A project’s own model takes priority while it is available.

All agents share the same project memory system. Each session reads what earlier sessions recorded and writes down what it did.

Open Settings → **ChatGPT**, **Kimi** or **Antigravity** and press **Sign in** for Main or for an extra account in the Accounts list. Open the link in the sign-in panel. ChatGPT and Kimi show a one-time code to enter on the provider's page. For Antigravity, paste Google's authorization code or the full callback URL into the app and press **Done**.

The same steps work on the web and desktop versions. On Windows and macOS, use the Main Antigravity account. The app checks the account automatically when the sign-in finishes. To replace a login or refresh the models it offers, press **Sign in again**. If the panel fails, open **Use a terminal instead** in the account's row for the fallback command. After running it, press **Check again**.

For ChatGPT, enable device code sign-in for Codex in ChatGPT's Security settings first. The app keeps its own Codex login, settings and history and turns off access to connected apps such as Gmail and Google Drive. Your plan's Codex usage limits apply.

For OpenAI API, install Codex CLI under **Settings → ChatGPT** if needed, then open **Settings → OpenAI API**, paste your [OpenAI platform API key](https://platform.openai.com/api-keys) and choose **Save**. Saving checks the key with OpenAI and signs in a separate Codex home (`data/codex-api`) used only for paid API runs. ChatGPT still uses only its own subscription login. The project’s model and reasoning choices come from Codex under this key. Costs are estimates from Codex’s token usage and OpenRouter’s public prices, shown with “about”. The defaults are **$5 per session** and **$50 per month**; 0 for a session budget means no per-session limit, but the monthly cap still applies. **Remove** deletes both the saved key and its Codex API login. Neither is included in backups or share copies.

For OpenRouter, open **Settings → OpenRouter**, choose **Replace**, paste a standard [OpenRouter API key](https://openrouter.ai/keys) and choose **Save**. OpenRouter shows the remaining spending limit for a capped key. The account-wide balance is in your OpenRouter dashboard. In **Add project** or **Setup**, search for a model and compare its input and output prices per million tokens. If `deepseek/deepseek-v4.1-flash-1017` is unavailable, the default is a cheap tool-capable model from the public catalog.

## Start the app

1. If you received the app as a **ZIP file**: right-click the ZIP file → **Properties** → tick **Unblock** (if you see it) → **OK**. Then right-click it again → **Extract All…** → **Extract**.
2. Open the extracted folder and double-click **`start.bat`**.
   - If Windows asks "Do you want to run this file?" or shows "Windows protected your PC", click **Run** (or **More info** → **Run anyway**).
3. The first start takes a few minutes while the app downloads what it needs. A black window shows what is happening.
4. Your browser opens the app. The black window closes by itself. **The app keeps running in the background.**

A **Claude Agent Runner** icon is added to your desktop. Use it to open the app from now on.

While the app runs, its icon also sits **next to the clock**. Windows may hide new icons behind the small arrow (**^**); drag it from there onto the taskbar to always see it.

| Icon next to the clock | Meaning |
| --- | --- |
| App icon | Running, waiting for the next scheduled session (hover over it to see when) |
| With a **blue** dot | Working on a project right now |
| With a **red** dot | Something needs your attention: click it and the app shows what |
| No icon | The app is not running: double-click the desktop icon |

Click the icon to open the app; right-click it to turn *Start with Windows* on or off, or to quit the app.

> Tip: if you put a file called `claudeapi.key` containing your API key next to `start.bat`, the app picks the key up automatically.

## First-time setup (about 2 minutes)

1. For Claude: **Settings** → paste your API key → press **Test key**. When it says "The key works and has been saved", you are done.
   For Kimi or ChatGPT, use the installation button on that agent's Settings page if the CLI is missing. Once installed, press **Check again**, then **Sign in**.
2. **New project** (top left):
   1. Give it a name, for example *My website*.
   2. Pick **Hard**, **Medium** or **Easy** under **How hard is the work?**, or select an agent yourself. Choose the agent, model, thinking effort and backup for each level in **Settings → Task levels**.
   3. A folder is suggested for you inside the app's **`projects`** folder, so the project moves along if you ever copy the app to another computer. You can press **Browse…** to choose another one.
   4. Describe in your own words what should be built.
   5. Choose when it should work on it: **Repeat every** 15 or 30 minutes or 1–12 hours, **every day** at a set time, or **on selected weekdays**. You can change this later under **Scheduled tasks**.
3. The project opens with a new chat. Tell the agent what to do first (for example *Start with the home page*) and press **Enter**. You watch it answer and work right away.

## Every day

| Where | What you can do |
| --- | --- |
| **Left side** | Your projects, each with its conversations (newest first). **New chat** starts a fresh conversation. A **blue** dot means the agent is working there, a **red** one that something needs your attention. |
| **Chat** | Type a message and press **Enter**: the agent works on it right away, and you watch its answer and its steps live. Scheduled sessions continue the same conversation. **Stop** ends the agent's work safely. Under each session: how long it took, which files changed, and **Undo: restore the folder to before this**. |
| **Message queue** | While the agent works, just keep typing. Your messages wait in a list above the message box, and the agent gets them **one at a time**, each when it finishes its current reply. **Edit** (✎) puts a message back into the box, **✕** removes it. After **Stop** or a failed session, waiting messages are held until you press **Send** (or **Send all**). |
| **Scheduled tasks** (bottom left) | Every project's schedule: switch it **on or off**, **Change schedule** (for example from every 30 minutes to every 2 hours), **Run now**. |
| **Memory** tab | **Brief** (what to build), **Plan** (a checklist you can edit), **Progress** (one note per session), notes, search, history of every change. |
| **Runs** tab | Every session in a list: when, how it went, cost, files changed. Click one to open it in its conversation. |
| **Setup** tab | Name, folder, instructions, model, limits, schedule and **Keep going**: when nothing is waiting, the agent continues the plan by itself (off by default). The **folder** and **website** buttons are at the top right. |

**To steer the agent**, tell it in the chat, or edit the **Brief** or the **Plan**. Later sessions follow your changes.

**Scheduled sessions only happen while the app is running.** The first time you turn a schedule on, the app asks whether it should start by itself when you log in to Windows: say **Yes**, so a Windows restart (for example an update during the night) does not stop your projects. You can change it later in **Settings** or in the menu of the icon next to the clock. If the computer was off at the scheduled time, the app does that session once when it starts again.

**Active work resumes after an app restart or deploy.** The agent checks the files and continues in the same chat, with fresh step and time limits. Each request can resume automatically twice. Waiting messages follow in order, and MCP clients can keep using the same ticket. The app allows up to 20 seconds for agents to stop at shutdown. Set `RUNNER_SHUTDOWN_GRACE_MS` to change this.

## Voice assistant

The **microphone at the top right is on every page**, on the web and desktop versions. Tap it and speak naturally in English or Turkish. For example: **“Set the hard task default model to Gemini.”** The assistant answers aloud and shows live captions in its small panel. Tap the microphone again, or say **“stop”** or **“that’s all”**, to end the conversation. You can also type into the panel when speaking is not convenient.

The assistant can read status and settings, list and inspect projects, change task levels and ordinary settings, change a project’s agent/model/effort/limits/schedule/keep-going/sidebar folder, create a project, send a project message without waiting, turn a resting agent back on, and open the relevant page. Appearance changes apply to the current browser.

Every change is **proposed first**. Check its card and listen to the summary; one **“yes”**, **“do it”** or **“okay”** applies it. Ask **“undo my last change”** to put back the previous values. Creating a project and sending a message cannot be undone by voice. API keys, passwords, tokens, account sign-in/out, project/file deletion, backup restore and project-file undo must still be done by hand; the assistant can open their pages.

Voice uses **OpenAI Realtime (`gpt-realtime`, Marin voice)** with your saved key under **Settings → OpenAI API**. The saved key stays on the server; the browser receives only a temporary credential. If no key is saved, the panel links to that page and the text box explains the same requirement. Realtime spending is included in the existing **OpenAI API monthly cap**. **Voice minutes per day** defaults to **30** and resets at midnight Europe/Istanbul; **0** turns the assistant off. The microphone’s tooltip and the panel explain when the allowance or monthly cap is used up.

## Safety and cost

- Before every session the app saves a **restore point** of the project folder (the last 5 are kept).
- Each session has limits: **50 steps**, **$5** (Claude, OpenRouter and OpenAI API), and **60 minutes** by default (change them in Settings or per project; 0 means no limit).
- A **stuck agent stops by itself**, also without limits: after **30 minutes** without any sign of work (for example a command or a server that never ends), or when it does the same step with the same result **25 times in a row**. Its changes stay in the folder, and a message lets it go on. Change or turn off these checks in Settings.
- Claude, OpenRouter and OpenAI API have separate monthly caps. The defaults are **$100 for Claude**, **$20 for OpenRouter** and **$50 for OpenAI API**. Reaching a cap blocks new sessions on that agent until next month. While another agent may take its work (the default, see **When an agent is out** below), that agent’s projects keep going: their messages and scheduled sessions run on another agent, or wait until one can take them. With that turned off, reaching the cap pauses that agent’s schedules. OpenRouter checks spending between requests, and OpenAI API checks after each Codex turn, so work already in flight can take the total above the cap.
- **When an agent is out** of usage, credit or its monthly cap, another agent does its projects' new work in the same chat (ChatGPT, Antigravity, Kimi, then OpenAI API by default once its key is ready; change the order or turn this off in Settings → Task levels). Claude, OpenRouter and OpenAI API take over only when you add them to the order. The project's own agent takes the work back by itself when it is available again. When no agent can take the work, messages wait and start by themselves, in order.
- After **3 failed sessions in a row** a project's schedule pauses and the reason is shown.
- **Keep going** (a project's Setup tab, off by default) starts the next plan step by itself when nothing is waiting: at most **8 sessions** per project a day, **2 minutes** apart and **3 at the same time** (Settings → Runs and limits). It turns itself off after **Stop**, an undo, **2 failed sessions in a row**, a stuck session, or **3 sessions that changed nothing**, and the Setup tab says why. Claude, OpenRouter and OpenAI API keep going only when you allow paid agents in Settings and the project has a budget per run. The **Usage** page lists idle projects, with **Continue the plan**.
- When a session ends with a problem, the next one starts a fresh agent session (the memory carries everything over), so one broken session cannot keep failing.
- The agent only works inside the project folder. Your API key stays in the app folder and never appears in logs or project files.
- The app can only be opened from this computer.

## If something goes wrong

| Problem | What to do |
| --- | --- |
| The page says **"The app is not running"**, or there is no icon next to the clock | Double-click the **Claude Agent Runner** icon on the desktop (or `start.bat`). |
| The icon next to the clock has a **red dot** | Click it to open the app, which shows what needs your attention. (Right-clicking the icon lists it too.) |
| A session failed with **"API key was rejected"** | Settings → **Claude** → **Replace** → **Save**. Use **Test** to check the saved key. |
| OpenRouter rejected its key | Open **Settings → OpenRouter**, choose **Replace**, paste a working key and choose **Save**. |
| OpenAI API rejected its key | Check or replace the key under **Settings → OpenAI API**. |
| OpenAI API ran out of credit | Add credit to the OpenAI platform account. The app hands new work to another agent and checks the key again periodically. A plain rate limit is not treated as out of credit. |
| A session failed with a **billing** message | For Claude, check Billing in the Claude Console. For OpenRouter, add credit or check the key’s limit in OpenRouter. For OpenAI API, check the platform account’s credit. |
| OpenRouter could not find a provider that supports tools | Choose another OpenRouter model in the project’s **Setup** tab. |
| A Kimi session failed with **"not logged in"** or **"not installed"** | Settings → **Kimi** → **Sign in**. Use **Install Kimi Code CLI** first if it is missing. |
| A Kimi session failed with **"usage limit"** | Your Kimi subscription's usage window is used up. Another agent finishes the request if one is free; otherwise it waits and starts by itself when Kimi is back. |
| A ChatGPT session failed with **"not signed in"** or **"not installed"** | Settings → **ChatGPT** → **Sign in**. Use **Install Codex CLI** first if it is missing. |
| A ChatGPT session failed with **"usage limit"** | Your ChatGPT plan's Codex limit is used up for now. Another agent finishes the request if one is free; otherwise it waits and starts by itself when ChatGPT is back. |
| A project says its **folder was not found** | The folder was moved or not copied along. Open the project → **Setup** → **Browse…** to where it is now → **Save**. |
| The agent made a mess | In the chat, under that session: **Undo: restore the folder to before this** (older sessions: **Runs** tab → click the session). |
| `start.bat` shows an error | Check the internet connection and start it again. If it keeps failing, send the file `data\logs\setup.log` to whoever gave you the app. |
| Anything else | Settings → **Help and troubleshooting** shows a health check, **Open log folder**, **Restart app** and **Shut down app**. |

## Where things are stored

Everything is inside the app folder (the folder with `start.bat`):

- `projects`: the project folders (new projects are created here).
- `data\app.db`: settings, the API key, projects, run history and all of the agents' memory (copied to `data\db-backups` once a day, last 7 kept).
- `data\backups`: restore points of your project folders.
- `data\logs`: log files for troubleshooting.
- `data\codex`: the app's own ChatGPT sign-in (Codex) and the agents' ChatGPT sessions. Like the API key, it is private: never share this folder.
- `data\antigravity` holds the Main Antigravity account's settings and sessions. On Linux servers, it holds the sign-in and its recovery copy. Keep this folder private.
- `data\openrouter.key` holds the OpenRouter API key. It stays out of database backups and exported backups.
- `data\openai.key` holds the OpenAI API key, and `data\codex-api` holds its separate Codex API login and sessions. Both are private and stay out of backups and share copies.

The app's own downloads (Node.js, and Git if your computer has none) are in the `runtime` folder. To remove the app completely, shut it down (Settings → Help and troubleshooting → Shut down app), then delete its folder and the desktop icon.

If the app folder is inside a **OneDrive** folder, the app installs itself into `%LOCALAPPDATA%\Claude Agent Runner` instead, because syncing would damage its database. The desktop icon opens that copy, and that is the folder to copy when you move the app (Settings shows which folder is in use).

## Moving the app to another computer

The app folder is portable: it contains the app, its settings and API key, the memory and run history of every project, and the project folders in `projects`.

1. **Settings** → **Shut down app**, so everything is saved.
2. Copy the whole app folder to the other computer (USB stick, network, anywhere you like). Settings → *Move to another computer* shows the folder and has an **Open app folder** button.
3. On the other computer, double-click **`start.bat`** in the copied folder. It starts right away, because everything it needs was copied along, and adds the desktop icon there. (Only if that computer has no Git and the app never needed its own copy before, Git is downloaded once.)
4. If you use **Kimi**: Kimi Code CLI is installed per computer, not inside the app folder. Settings → **Kimi** → **Install Kimi Code CLI** and log in with your Kimi account. The app shows a reminder until this is done.
   If you use **ChatGPT**, install Codex CLI under Settings → **ChatGPT** → **Install Codex CLI**. The ChatGPT sign-in is copied with the app folder. If Settings asks, press **Sign in**.
5. If *Start the app automatically when I log in to Windows* was on, it is set up on the new computer by itself.

Good to know:

- Projects whose folder is **outside** the app folder (for example older projects in *Documents*) are not copied along. Settings → *Move to another computer* lists them, with a **Move into the app folder** button for each (also in each project's **Setup** tab).
- The first session of each project on the new computer starts a fresh agent session, because the old one remembers the old location. The project memory carries everything over, so the work simply continues.
- Copying the folder to a second place on the same computer gives you an independent second copy; it never takes over the original's desktop icon or Windows startup entry.

## Back up, or move to the web version

Settings → **Backup and restore** makes one ZIP file of the app: your settings and every project (its brief, standing task, agent, model, limits, schedule and memory). Restore it in another copy of the app, for example to move from the app on your computer to the web version, or back.

1. Press **Download backup**. Tick **Include project files** to take the project folders along too (without `node_modules` folders, which the agent installs again; `.git` stays). A backup holds at most 2 GB of project files, and at most 200,000 files; copy larger folders separately. Uploading a large backup to the web version may take a while over a slow connection: there is no time limit, as long as the upload keeps going.
2. In the other copy of the app: Settings → **Backup and restore** → **Restore from a backup**: choose the file and press **Restore**. On a computer you choose where the project folders go (the app's `projects` folder unless you pick another one); the web version puts them in its own projects folder. Every project gets a new folder of its own, never one that already has files in it.
3. Read the report: which projects were restored and under which number, which were skipped and why, which settings changed, and what to set up again.

Good to know:

- The Claude, OpenRouter and OpenAI API keys, app password, connected app grants, script tokens, agent logins, and conversations stay in the original app. Each restored project starts a fresh session with its project memory.
- A project with the same name as one that is already there is skipped, never overwritten. Projects in the backup that share a name all come along.
- Links inside the project folders, and files that another program has open while the backup is made, are not in it: the message after **Download backup** and the report after a restore name them.
- A project keeps its number when that number was never given out in the other copy of the app; otherwise it gets a new number, and the report says which. A number is never given out twice, also not after a project was deleted, so "project 5" always means the same project in one copy of the app.
- Every restored schedule is switched off. Turn them on under **Scheduled tasks** when you are ready. **Keep going** is switched off too: the report names the projects that had it on.
- The settings in the backup (the defaults for runs and the monthly cap) replace the ones there. The port, *Start with Windows* and the icon next to the clock stay as they are on each computer.
- Keep a backup private: the memory and the project files may hold things only you should see.

---

## Sharing the app with family and friends

Sharing a copy of the app lets people use the agent accounts configured on their computer.

1. **Settings** → **Share the app with family and friends** → **Create the ZIP file**. It saves `Claude Agent Runner.zip` on your Desktop: the app, your Claude API key, and a monthly Claude limit for their computer ($20 unless you change it). Your projects, their history and your settings are not in it.
2. Give them the ZIP **privately**, on a USB stick or in a private message. Never upload it anywhere public, and never add your key to the GitHub repository: the repository is public, and a key published online is blocked within minutes, which stops the app on every computer that uses it.
3. On their computer: unblock and extract the ZIP, then double-click `start.bat` (the `START HERE.txt` inside explains it). Claude works right away.
4. On their computer, open Settings → **Kimi**, **ChatGPT** or **Antigravity**. Install the CLI if needed and press **Sign in**. Each account's usage limits apply. Anyone using Antigravity signs in with their own Google account.
5. Each computer only counts its own Claude spending against its own limit. To cap the total, set a monthly spend limit in the Claude Console (console.anthropic.com → Settings → Limits).

To share without your key, untick **Include my Claude API key**: they then paste their own key in Settings. The app without any key can also be downloaded from GitHub (Code → Download ZIP).

## Web version: one address for everybody

The app can also run on a server. Your family and friends then simply open an address, for example
`https://agents.berkkarabacak.com`, and sign in to their own account: nothing to install, and everybody works on the
same projects. Owners can manage people and settings; Members can run agents and change projects; the optional demo
password gives a Guest read-only access. The original shared password belongs to the main Owner and still works without
an email. The server runs on Linux with Docker (x86-64 or ARM64), and a few commands set it up, HTTPS included.
Everything is in one file, [deploy/HANDOVER.md](deploy/HANDOVER.md), written for whoever runs the server.
Your projects and settings from the app on your computer move along with a backup (see
[Back up, or move to the web version](#back-up-or-move-to-the-web-version)).

### Automatic agent updates

Updates are off by default. After [setup](deploy/HANDOVER.md#automatic-agent-updates), set the GitHub repository
variable `AGENT_UPDATES=on` to check every 30 minutes. Each run updates at most one program, in order of Codex,
Kimi, Antigravity, then Claude Agent SDK. Releases must be six hours old by default, counted from first sight
for Kimi. Change the wait with `AGENT_UPDATES_MIN_AGE_HOURS`. Set `AGENT_UPDATES_HOLD=codex,kimi`, for example,
to skip those two programs.

GitHub tests the update on a separate branch and again on `main` before deployment. Failed checks open one issue
for that version. Close it to retry, or wait for a newer release. A failed real agent check restores the previous
server version. Set `AGENT_UPDATES=off` to stop updates.

## Agent links

Ask an owner-authorized MCP client to create an [Agent link](docs/AGENT-LINKS.md) with `agent_links`, or use **Settings → Claude Code → Agent link → Make link**. Paste the private URL into a trusted agent. The same URL serves a setup guide and the control MCP server. Its secret also works with the REST API and Picture jobs.

**Anyone with the URL has full owner access**, including the ability to spend money and make more links. Remove **Agent link · name** under **Access tokens for scripts** to revoke it. A reverse proxy may log URLs. Exclude `/connect/` paths from logging before sharing links, and keep them out of shell history, screenshots and shared configuration.

## Connecting Claude Code, claude.ai or Claude Desktop

Claude Code can use the agents in this app as its helpers: give them coding work, chat with them back and forth, and
check what they did. The work uses the app's Claude, OpenRouter or OpenAI API key, or the ChatGPT, Kimi and Antigravity accounts. Claude Code spends its own tokens on instructions and replies.

- **Claude Code.** Copy the command from Settings → **Claude Code**, for example
  `claude mcp add --transport http agent-runner https://agents.example.com/api/mcp`. Open `/mcp`, select
  **agent-runner**, and authenticate. With Agent Runner on the same computer, use the local address shown in Settings
  (usually `http://127.0.0.1:4280/api/mcp`). [Claude Code MCP setup](https://code.claude.com/docs/en/mcp#authenticate-with-remote-mcp-servers)
- **claude.ai and Claude Desktop.** In **Customize → Connectors**, add a custom web connector with your Agent Runner
  address ending in `/api/mcp`. Choose **Sign in now** and **Register automatically** if prompted. Both clients
  connect through Anthropic's cloud, so use the web version's public HTTPS address.
  [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

In the browser, enter the app password if asked. Review **Make changes** before choosing **Allow**. Clear it for
view-only access to projects, sessions, usage, files and memory. With it checked, Claude can send messages, stop
agents, undo work and manage projects.
For example, you can ask Claude to make a small to-do site as an easy project and review the result. Claude Code uses the choices in **Settings → Task levels**, just like New project.

There is also a guide written for Claude Code itself: [CLAUDE_CODE.md](CLAUDE_CODE.md). It covers the setup, every
tool, good practice and the rules. Give Claude Code this repository's address and ask it to read that file and set
itself up; it can also install the guide as a skill, so that it knows it in every session.

Claude Code then has tools such as `create_project`, `send_message` (it waits for the agent's reply), `wait_for_reply`,
`wait_for_idle` (it waits until a project has nothing left to do, so Claude Code can give it its next job),
`get_conversation`, `files`, `memory`, `stop` and `undo`. Its messages appear in the app's chat like your own, so you
can watch along and step in.

**Connected apps** in Settings → **Claude Code** shows what each app can do, its connection and last-used times,
and a **Disconnect** button. If a connection ends, sign in again from the client. Changing the main Owner's password
disconnects all apps and removes script tokens. In the web version each connection and script token belongs to the
Owner who made it: removing that person under Settings → People removes them too, and they stop working while that
person is a Member (an app may then have to connect again). Older ones, made before this was kept, show "Who made it is
not known": they keep working until an Owner removes them.

For scripts, create a token under **Access tokens for scripts** and send it as `Authorization: Bearer <token>`
to `/api/mcp` or to the `/api/v1` API. Copy it when it appears and keep it private.

[Picture jobs](docs/IMAGE-JOBS.md) lets Yearloop request pictures under `/api/v1/images`. Once enabled in Settings → Picture jobs, automatic requests try the paid OpenAI API first with a saved key ($5 daily by default), then the ChatGPT subscription, then optional Google Flow for small batches.

The optional [Google Flow helper](flow-helper/README.md) uses your existing Google sign-in. In `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and choose `%LOCALAPPDATA%\SubcrewFlowHelper\extension` once. The helper reconnects automatically. Chrome shows a debugging banner while Subcrew controls its own Flow tab. This is expected. The debugger permission is powerful. Install the extension only from your own trusted Subcrew and keep the helper folder private. See [setup and risks](docs/FLOW-HELPER.md).

## For developers

- One Node.js process (`src/server.js`): Express web server on `127.0.0.1`, `croner` scheduler, and a runner built on `@anthropic-ai/claude-agent-sdk`. `src/launcher.js` keeps it running in the background, writes `data/logs`, and restarts it after a crash.
- `scripts/start.ps1` (called by `start.bat`) installs a private Node.js 24 LTS into `runtime/node` (checksum-verified), a portable Git into `runtime/git` when the computer has no Git, runs `npm ci`, and starts the launcher hidden.
- Storage is Node's built-in `node:sqlite` with FTS5, so nothing needs compiling.
- Memory lives in SQLite. The Agent SDK cannot plug its native memory tool into custom storage, so the agent gets an MCP tool `memory` (view / create / str_replace / insert / delete / rename, the same semantics as Anthropic's memory tool) plus `memory_search` (`src/memory.js`, `src/memoryTools.js`). Claude Code's own auto-memory is turned off, and the agent's config and transcripts live in `data/agent`.
- `src/runner.js` holds the run lifecycle shared by all agents. The adapters in `src/agents/` run the conversations.
- Chat: a message from the owner is a run with trigger `chat` and `runs.user_message`. Every run belongs to a conversation (`runs.conversation_id`, the id of the run that started it, `src/conversations.js`); a fresh agent session starts a new conversation, so scheduled runs continue the current one. The first message of a conversation gets the memory snapshot (`buildChatPrompt`), later ones a short prompt (`chatTurnPrompt`), and chat sessions use `CHAT_SYSTEM_APPEND` instead of the unattended rules (`src/prompt.js`).
- Message queue: messages sent while the agent is busy are stored in the `chat_queue` table. The runner hands the first waiting one over at the agent's next pause (the `onTurnEnd` hook, one message per turn), or starts a run for it once the current run ends. Subscription agents count steps per turn. Messages for a new chat wait until the current run ends. After Stop, a failed run, or when the app closes, the owner can release held messages with `POST /api/projects/:id/queue[/:qid]/send`.
- The browser UI is plain ES modules without a build step: `public/app.js` (sidebar, router, pages), `public/js/chat.js` (conversation view, message box, queue), `public/js/util.js` (helpers and icons). Live updates come over Server-Sent Events through one connection shared by all open pages (`public/js/events-worker.js`, a SharedWorker), because browsers allow only about six connections per host and every click on the tray or desktop icon opens another tab; each page falls back to its own connection where shared workers are unavailable. After a lost connection the page reloads its data, because events may have been missed meanwhile. Agent text is rendered with `marked`; raw HTML is escaped and only http(s)/mailto links stay clickable (they open in a new tab). Unsent text in the message box is kept in `localStorage`.
- Sessions: a chat keeps its agent session up to three times longer than "Fresh session every N runs" (scheduled runs use N), so the agent does not forget a chat; a session is kept when it did work or replied (a plain Kimi answer takes no steps, because Kimi counts only tool calls); after a failed run that reached the agent, the next run starts fresh (`fresh_pending = 2`).
- Stuck agents (`src/stuck.js`): every log entry, every message from the Agent SDK and every Kimi update that shows work counts as a sign of work (`ctx.touch()`); after `stuck_minutes` without one, the run is stopped like Stop does (`limit_reached`). A watcher over the log's steps (a tool call and its result) stops a run when the same block of up to four steps comes `loop_repeats` times in a row. A run that has still not ended a minute after its agent was killed is let go of, so its project is never blocked for good. Tests shorten the times with `RUNNER_STUCK_MS` and `RUNNER_HARD_STOP_MS`.
- **Claude** runs in-process through the Agent SDK with streaming input, so Stop and the time limit interrupt the agent gracefully and still report cost. On a resumed session the SDK reports cost cumulatively, and the runner subtracts what was spent before.
- **OpenRouter** uses the [Chat Completions API](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion), with file and shell tools, project memory and the latest session saved locally. OpenRouter’s [Claude SDK integration](https://openrouter.ai/docs/guides/coding-agents/claude-code-integration) only guarantees compatibility with Anthropic’s first-party provider. When a chat gets close to the model’s context limit, the app shortens older tool output. If the chat still needs more room, it starts a fresh session with the project memory. The app records the cost from the stream and looks up the generation when cost is missing. It retries temporary errors up to three times, and Stop cancels the retry wait. [OpenRouter usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting)
- **Kimi** runs as `kimi acp` (Agent Client Protocol over stdio, `src/agents/kimi.js`). The memory tools are attached per session as an HTTP MCP server served by the app itself at `/mcp/<one-time token>` (`src/mcpHttp.js`), so nothing is written to Kimi's config or the project folder and the tool names match Claude's (`mcp__agent_memory__memory`). Sessions continue with `session/load`, Stop uses `session/cancel`, and runs use Never Ask mode. Kimi's own per-turn step limit ends a turn silently (it reports a normal end), so it is switched off (`KIMI_LOOP_MAX_STEPS_PER_TURN=0`) and the app counts tool calls itself and cancels at the limit. Kimi may end a turn and start another one by itself (for example after a background task), so a session only counts as finished after 10 quiet seconds with no tool running. `test/fixtures/fake-kimi.mjs` stands in for Kimi in the tests.
- **ChatGPT** is OpenAI's Codex CLI signed in with a ChatGPT account (`src/agents/codex.js`, `src/agents/codexInfo.js`). Each prompt is one `codex exec --json` process (the prompt on stdin, JSONL events on stdout); the next prompt of a session continues the thread with `codex exec resume <thread>`. The app starts Codex's native program directly (found in the global npm package `@openai/codex`; `RUNNER_CODEX_COMMAND` overrides it in the tests), so Stop and the step limit end it together with the commands it started (`taskkill /T` on Windows, its own process group on Linux). Codex gets a home of its own (`CODEX_HOME` = `data/codex`, or `RUNNER_CODEX_HOME`), never the owner's `~/.codex`, and never `OPENAI_API_KEY`; an API-key login counts as not signed in, because it would bill per use. The standing rules go in as `developer_instructions` and the memory tools as the HTTP MCP server `agent_memory` (as for Kimi). Every start gets these settings with `-c`: no sandbox and no approvals (like the other agents), the login kept in a file in its home, Codex's own memories, history and update check off, and the apps connected to the ChatGPT account, plugins, computer use and browser use off (the account is shared with family and friends). Codex ignores settings it does not know, so older and newer versions accept them. The readiness check asks `codex app-server` (`account/read`, `model/list`), which uses no quota, and falls back to `codex login status`. A thread that cannot be continued gives way to a fresh session with the full prompt. `test/fixtures/fake-codex.mjs` stands in for Codex in the tests.
- **OpenAI API** reuses the ChatGPT Codex adapter with `apiKey: true` (`src/agents/openai.js`). Its home is `data/codex-api` (`RUNNER_CODEX_API_HOME` overrides it), completely separate from ChatGPT and its accounts. Saving a key checks `GET /v1/models`, then runs `codex login --with-api-key` with the key only on stdin. `turn.completed` usage is priced from OpenRouter’s public `openai/*` catalog (cached for a day), with conservative fallback prices; input includes cached input, so cached tokens are subtracted before the uncached part is priced. Costs go to `runs.cost_usd` and `openai_spending`. The shared adapter stops after a turn at the session budget or monthly cap, and maps `insufficient_quota` to a fatal credit error (not an ordinary rate limit). `test/openai.test.js` covers it with the fake Codex CLI and fake HTTP APIs.
- **Voice assistant** (`src/voice.js`, `public/js/voice.js`): `POST /api/voice/session` requires the signed-in browser and mints an ephemeral credential through `POST $RUNNER_OPENAI_BASE_URL/realtime/client_secrets` (default `https://api.openai.com/v1`), returning only `ephemeral_token` and `expires_at`. The browser connects WebRTC to `/realtime/calls`, exchanges function calls over `oai-events`, and posts their arguments to `POST /api/voice/tool`. Only the server allowlist runs; proposals are scoped to the browser session plus a random conversation ID, expire after five minutes, and can be applied once. The same `updateSettingsFromBody`, `updateProjectFromBody`, `createProjectFromBody`, availability and `sendMessageTicket` code paths serve the UI/MCP and voice. `response.done` usage goes to `/api/voice/usage`: catalog prices cover text/audio where available, otherwise a conservative $0.60/minute estimate is used. Costs join `openai_spending`; elapsed time joins `voice_usage` by Europe/Istanbul day. `GET /api/voice/status` drives availability and the allowance timer. The shared-shell microphone and responsive panel have no build step. Tests: `test/voice.test.js`, `test/voice-ui.test.js`, and Realtime pricing in `test/openai.test.js`; all OpenAI calls are faked.
- **Antigravity** uses `agy acp --process-per-session` with project memory attached to each session. The app uses a private copy of the account home to check sign-in and models without running a prompt. It also keeps a private recovery copy of the sign-in file on Linux. See `test/antigravity.test.js`.
- **Subscription sign-in** (`src/loginSessions.js`) runs Codex, Kimi and Antigravity with ordinary pipes. Antigravity runs `agy acp --login` in a temporary account folder and installs the new file after sign-in succeeds. See `test/login-sessions.test.js`.
- Portability: project folders inside the app folder are stored relative to it (`src/projects.js`); folder paths are compared in canonical form (8.3 short names and links resolved, `src/paths.js`); `data/runtime.json` records the app folder, so a copied file never makes one copy mistake another for itself; each project remembers the folder its agent session ran in (`session_folder`) and starts a fresh session when that changes; the desktop icon and the Startup entry are only created or taken over when they are missing or point at a folder that no longer exists. Because people copy the folder while the app runs in the background, the write-ahead log is folded into `app.db` after every idle heartbeat and every run (`checkpoint()` in `src/db.js`), and at startup a damaged database is set aside and replaced by the newest daily backup, with a banner explaining it.
- The icon next to the clock is `scripts/tray.ps1` (Windows PowerShell 5.1 + Windows Forms, so no native modules or compiled binaries). The server starts it (`src/tray.js`) only when it was started by the launcher; it polls `GET /api/tray` every 2 seconds (state, tooltip and menu lines from `src/status.js`) and closes itself when the server process is gone or the icon is switched off in Settings. It is launched through a short-lived `Start-Process`, because Node kills its direct children together with itself (which would leave a dead icon until the mouse passes over it) and Windows PowerShell started as a detached process without a console exits at once. If the icon stops checking in, the server starts it again (at most 4 times an hour). `-SelfTest` builds the icon and menu without showing them.
- Web version (server mode, `RUNNER_SERVER=1` with `RUNNER_PUBLIC_URL`, `src/serverMode.js`): individual Owner and Member accounts (`users` in `src/db.js`, scrypt hashes in `src/auth.js`), plus the view-only Guest password. `ensureOwner()` moves the original shared password to the main Owner and attaches existing Owner sessions without signing anyone out; password-only login still finds that Owner, while email login finds any person. Sessions have random tokens stored only as SHA-256, a 30-day sliding cookie and the person's current role from `users`; wrong passwords and unknown invite/reset tokens share per-address and overall limits. `src/accountRoutes.js` provides `/api/me`, People, hashed one-time invite/reset links, sign-up modes (Nobody new also stops invite links) and login options; Settings → People (Owners) and Settings → Your account (everyone with an account; a Member sees only this page) are `public/js/people.js`. `src/memberLimits.js` has the single Member write-route allow-list, hidden Owner reads and explicit Owner/public route tables; `test/accounts.test.js` walks the real Express routers so an unclassified write route fails. Projects remember `created_by_user_id`, and activity uses the person's name and stable `user:<id>`. Browser pages and APIs need a session; host and Origin checks accept the public address; computer-only endpoints answer 400; project folders are always chosen by the app; `/preview/:id/` uses `CSP: sandbox`; `/mcp/` only answers loopback. The desktop app still needs no account. Admin commands: `src/cli.js` (`set-password`, `new-password`, `people`, `make-owner`). Packaging: `Dockerfile`; `deploy/run.sh` builds and (re)starts the container with limits, and saves settings in `/etc/agent-runner/run.env`; `deploy/https.sh` puts Caddy in front when the server has no web server; `deploy/HANDOVER.md` covers deployment, recovery and safe rollback. Tests: `test/auth.test.js`, `test/accounts.test.js`, `test/server-mode.test.js` (real servers, including desktop mode).
- Claude Code as the master (`src/controlMcp.js`): an MCP server at `POST /api/mcp` (stateless Streamable HTTP, streamed answers) with 20 tools for projects, chat, queue, schedules, limits, memory, files, undo, publishing, deleting projects, waiting for idle projects and the activity report, sharing the REST routes' code (`createProjectFromBody`, `updateProjectFromBody`, `deleteProjectFromApp`, `restoreRunFolder` in `src/server.js`). `delete_project` deletes a folder only when the app made it itself (`projects.folder_by_app`: the web version, or `create_project` without a folder; never a folder chosen in Setup or moved into the app folder), and renames it out of the way first, so a folder in use is left whole. `send_message` waits up to `wait_seconds` (default 200, at most 600, or 280 for clients that send no progress token: an answer that came sooner than asked for because of that says so in `wait_note`) and otherwise returns a ticket for `wait_for_reply`. A ticket follows its message through the queue by the delivery the runner records (`queueDelivery` in `src/runner.js`), not by its text, and a reply is complete at the agent's "Finished" result. The `reply` is only the agent's final message, its text after its last tool call (memory writes do not count; `src/replies.js`), with `earlier_messages` counting what it said before; `get_conversation` shows everything. While waiting, progress notifications go out at least every 10 seconds: current Claude Code aborts a tool call after 5 minutes without one (SSE keep-alives do not count). This was measured with the npm CLI 2.0.76 and the SDK's engine 2.1.330. Every open answer also gets an SSE keep-alive comment every 15 seconds (the SDK's `keepAliveMs`, set in the app; `RUNNER_MCP_KEEPALIVE_MS` and `RUNNER_MCP_SILENT_MAX_WAIT` shorten both for the tests), so no proxy or client (fetch gives up after 300 seconds without a byte) takes a quiet wait for a dead one. MCP and the public API accept OAuth bearer tokens scoped to their resource, or script tokens. OAuth discovery, dynamic client registration and consent are in `src/oauth.js`. The app stores credential hashes in SQLite, issues hour-long access tokens and rotates refresh tokens with a sliding 30-day expiry. Main-Owner password changes revoke both kinds of access. Script tokens, codes and grants keep the person who made or approved them (`created_by`): removing that person deletes them, and they work only while that person is an Owner (`makerMayUse` in `src/oauthStore.js`); older ones without a maker keep working, and the web version makes no new ones without a maker. Tests: `test/control-mcp.test.js`, `test/replies.test.js`.
- Backups (`src/backup.js`): `GET /api/backup?files=0|1` streams a ZIP with `manifest.json` (app version, desktop or web, whether project files are in it, and by name what was left out), `settings.json` (only `PORTABLE_SETTINGS`: every setting is listed as portable, secret or local, and a test fails for a new one that is not), `projects.json` (with the original ids), `memory/<id>.json` (the entries with their dates) and, with `files=1`, `files/<id>/...` (no `node_modules`, `.git` kept; links and files that cannot be read are left out and named in the manifest's `files_left_out`, in `GET /api/backup/info` and in the restore report; at most 2 GB and 200,000 ZIP entries together: the limits a restore checks; `RUNNER_BACKUP_FILES_LIMIT_MB` and `RUNNER_BACKUP_MAX_FILES` change them for tests). `POST /api/backup/import` takes the ZIP as the request body and streams it to `data/tmp`: Node's own time limit for a whole request is off (`requestTimeout = 0` in `listen()`; its 5 minutes would cut off a slow upload), the headers still have a minute, every other request body has those 5 minutes (the first `app.use` in `src/server.js`, also before sign-in; the backup route lifts it once it is signed in; `RUNNER_BODY_TIME_LIMIT_SECONDS` for tests), and an upload that stops arriving for 2 minutes is ended. Then it checks the whole ZIP before it changes anything: a path that leads outside its place (yauzl refuses `..` and absolute paths), a damaged file or too many bytes (the declared sizes, which yauzl verifies while reading) refuse it as a whole; names Windows cannot store are left out and reported. The lists (manifest, settings, projects, memory) may be 64 MB each and 256 MB together, with at most a million values each (counted before `JSON.parse`: many tiny values need far more memory than the file is large); only the memory of the projects in `projects.json` is read, and one project's at a time. Then it adds the projects: a name that was there before the restore is skipped (projects that share a name in the backup all come along, in folders of their own); an id is kept when it is above every id given out so far (`lastProjectNumber()`, from `sqlite_sequence`) and at most `MAX_PROJECT_NUMBER` (a billion, so that the ids after it can always be read back), and those go in first, lowest first; schedules off; folders from the route's `folderFor` (`newProjectFolder` and `validateFolder` in `src/server.js`); on Linux and a Mac a file that could be run stays runnable. Tests: `test/backup.test.js` (four real servers, one of them the web version).
- Sharing (`src/shareCopy.js`): the ZIP holds the app's own files (never `data`, `projects`, `runtime`, `node_modules`, `.git` or key files), a `START HERE.txt`, and on request `claudeapi.key` (imported at the copy's first start like any key file) and `copy-settings.json` (only `monthly_cap_usd`, applied once; `copy_settings_hash` remembers it).
- Agents out of usage or credit (`src/availability.js`): an agent whose accounts all rest after a usage limit, whose monthly cap is reached, or that has a credit hold (`agent_holds`, 6 hours, doubled to at most 24 hours when it happens again within a day) takes no new work. `plannedAgent` picks who does a project's next session: its own agent, the level's agent or backup, then the `stand_in_order` setting; the swap keeps the conversation (a hand-over prompt, `projects.home_agent`) and goes back home once the own agent has been available for 10 minutes and away for 30 (at once after `POST /api/agents/:agent/turn-on`): at a session start, or for an idle project by the watcher (`swapHomeIfIdle`; the next session sees that the conversation's last run had another agent and adds the hand-over). With no agent to take it, a queue item waits (`held_reason` starting with "Waiting for "). A watcher (`startAvailabilityWatcher`, every 60 seconds, `RUNNER_AVAILABILITY_TICK_MS`) writes `agent_events`, emits `agents-changed`, clears expired holds, rechecks OpenRouter's and OpenAI API's keys at most every 30 minutes, starts waiting messages of idle projects in order and gives idle projects back to their own agent. Tests: `test/stand-in.test.js`.
- Keep going (`src/keepGoing.js`, feat/idle-projects): `projects.keep_going` (with `keep_going_note` and `keep_going_since`). A sweep every 60 seconds (`RUNNER_KEEP_GOING_TICK_MS`), and at once on `project-idle` and `agents-changed`, starts `startRun(id, 'continue')` with the attribution "Keep going" for each project whose `keepGoingBlock` is empty. The checks, in order: a session runs; a message waits; since keep going was turned on, Stop, too many failures in a row, a stuck or looping session, a budget limit or 3 automatic sessions that changed nothing (these turn it off); plan done, only blocked, the starter plan or no plan; the agent is out; paid agents; monthly cap; sessions per day; minutes between sessions; sessions at the same time. Stop (the Stop button and the MCP `stop`) and an undo turn it off at once. The sessions per day count from midnight in the project's time zone (`dayStart`), also across turning it off and on. A session starts only on the agent the checks approved (`startRun`'s `onlyAgent`). After a restart, an interrupted `continue` session without a message in it is not resumed (`endAutomaticRun` in `src/runner.js`): the next look starts a fresh one, through all the checks. Sessions cut short by a usage or credit limit or a restart are no sign of "no progress". A `continue` prompt starts with `KEEP_GOING_LINE` (`src/prompt.js`). Tests: `test/keep-going.test.js`, and on the real server in `test/idle.test.js`.
- Activity history (`src/dailyStats.js`): once an hour, and 10 seconds after the start for the last 35 days (`RUNNER_HISTORY_DELAY_MS` changes the wait for the tests), the app sums each day into the `daily_stats` table: per project, agent and account (sessions, time in tools, tests, thinking and the model, steps, tokens, cost, waits in the queue, why sessions ended), per project (busy and idle time; a project counts when it worked that day or in the 7 days before, or has keep going on, from when it was turned on), and for the whole app (time it was running). A day is always computed again from `runs`, `run_steps` and `app_events`, so doing it twice gives the same rows; days before the step log existed are filled from `runs` alone. A day computed while one of its sessions was still running is computed again once that session has ended (at start-up, or within the hour for the last week). Before a project is deleted its days are saved (a day the history already holds complete is left as it is, and a day it does not hold yet gets only that project's rows), and they stay in the history: marked (`deleted`) and kept under the negative of its id, so a project that gets the same id back from a backup has rows of its own. A project row keeps its busy times (`busy_spans`), so a day computed again after the project was deleted is still as busy as it was. The report is `GET /api/activity` (the web app, with step labels), `GET /api/v1/activity` (no labels) and the MCP tool `activity`, for today, 7, 30 or 90 days. Its `availability` part (`agentOutages`) gives each agent's state now (`availabilityFacts`) and the hours it took no new work, from `agent_events`: a usage outage while every account it has now rested, a credit hold or the monthly cap, each ended early by `available_again` or `turned_on`. Tests: `test/daily-stats.test.js`.
- Default memory templates are in `src/templates.js`. The standing instructions are in `src/prompt.js`.
- Development: `npm install`, then `node src/launcher.js` (or `node src/server.js --port=4290`). Tests: `npm test`.
- CI (`.github/workflows/ci.yml`, on GitHub's machines): the tests on Linux and Windows, and the web version deployed as the handover describes it, on an x86-64 and an ARM64 machine: `deploy/run.sh`, `deploy/smoke-test.sh` directly and through `deploy/https.sh` (with a test certificate), `.github/container-checks.sh` (limits, read-only code, Kimi, Codex and Claude installed, whole chat runs inside the image with the test stand-ins for Kimi and Codex, Claude Code's tools, the automatic-update user), and an update that must keep the settings and the data. A change of `main` that passes all of that is deployed to Berk's server by the job "Deploy to the server". It connects with the key in the repository's `production` environment to the user `agent-runner-deploy`, which can only run `deploy/auto-deploy.sh` (installed as `/usr/local/sbin/agent-runner-deploy`). The helper runs `deploy/run.sh` and `deploy/smoke-test.sh` for the new commit and restores the previous version if either fails. Active agent work resumes after the app starts.
