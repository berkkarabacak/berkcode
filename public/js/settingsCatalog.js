import { AGENTS } from './agents.js';
import { LEVELS, LEVEL_LABELS, MEANINGS } from './taskLevels.js';

const row = (id, name, description = '', options = {}) => ({ id, name, description, ...options });
const desktop = { mode: 'desktop' };
const web = { mode: 'web' };
const tray = { mode: 'desktop', tray: true };
const subscriptionRows = [
  row('installed-version', 'Installed version', '', { keywords: 'cli install path' }),
  row('sign-in', 'Sign-in status', '', { keywords: 'login plan ready account authentication' }),
  // feat/agent-stand-in
  row('availability', 'Availability', 'Whether new work can use this agent now.', { keywords: 'usage limit resting out of usage turn back on' }),
  row('default-model', 'Default model', 'Used for projects without their own model.'),
  row('agent-setup', 'Set up the agent', '', { keywords: 'install login sign-in command terminal' }),
  row('accounts', 'Accounts', 'Ready, signed out and resting accounts.'),
  row('add-account', 'Add account', 'Set up another subscription account.'),
];

export const SETTINGS_PAGES = {
  general: {
    title: 'General', icon: 'settings', subtitle: 'Choose how the app behaves.',
    rows: [
      row('appearance', 'Appearance', 'Choose the colour scheme for this browser.', { keywords: 'theme dark light system' }),
      row('switch-accounts', 'Switch accounts at usage limits', 'Continue on the next signed-in account of the same agent.'),
      row('catch-up', 'Catch up missed runs', 'Run once at startup if a scheduled run was missed while the app was closed.'),
      row('start-with-windows', 'Start with Windows', 'Start the app in the background when you sign in to Windows.', desktop),
      row('tray-icon', 'Icon next to the clock', 'A blue dot means the app is working. A red dot means it needs your attention.', { ...tray, keywords: 'system tray' }),
      row('port', 'Port', 'Takes effect after restarting the app.', { ...desktop, keywords: 'network address' }),
    ],
  },
  limits: {
    title: 'Runs and limits', icon: 'gauge', subtitle: 'Set run limits, stuck-run checks, the size of restore points and keep going.',
    rows: [
      row('step-limit', 'Step limit', 'Maximum steps per run. 0 means no limit.', { keywords: 'turns' }),
      row('time-limit', 'Time limit', 'Maximum minutes per run. 0 means no limit.', { keywords: 'duration timeout' }),
      row('stuck-minutes', 'Minutes without any sign of work', 'Stop a run that goes quiet for this long. 0 turns the check off.', { keywords: 'stuck idle hang' }),
      row('loop-repeats', 'Same step this many times in a row', 'Stop a run repeating the same step with the same result. 0 turns the check off.', { keywords: 'stuck loop repeats' }),
      row('restore-size', 'Restore point size limit', 'Folders above this size are skipped when the app makes ZIP restore points.', { keywords: 'backup size limit MB' }),
      // feat/idle-projects: the limits of "keep going" (src/keepGoing.js); a project turns it on in its Setup tab.
      row('keep-going-sessions', 'Keep going: sessions per project and day', 'Keep going starts at most this many sessions a day in one project.', { keywords: 'keep going continue plan automatic idle per day' }),
      row('keep-going-gap', 'Keep going: minutes between sessions', 'Wait this long after a session ends before keep going starts the next one.', { keywords: 'keep going continue plan automatic idle pause gap' }),
      row('keep-going-failures', 'Keep going: failed sessions in a row', 'Keep going turns itself off after this many failed sessions in a row.', { keywords: 'keep going continue plan automatic idle failed errors' }),
      row('keep-going-parallel', 'Keep going: sessions at the same time', 'Keep going runs at most this many sessions at once, across all projects.', { keywords: 'keep going continue plan automatic idle parallel' }),
      row('keep-going-paid', 'Keep going: let paid agents keep going', 'May use Claude, OpenRouter and OpenAI API. These agents cost money. When off, keep going uses only ChatGPT, Kimi and Antigravity.', { keywords: 'keep going continue plan automatic idle paid cost money claude openrouter openai' }),
    ],
  },
  'task-levels': {
    title: 'Task levels', icon: 'levels',
    subtitle: 'Choose which agent does hard, medium and easy work. Claude Code and New project use these choices.',
    rows: [
      ...LEVELS.map((level) => row(level, LEVEL_LABELS[level], MEANINGS[level], { keywords: 'level routing which agent model thinking effort' })),
      ...LEVELS.map((level) => row(`backup-${level}`, `Backup for ${level} work`,
        'Used when the chosen agent is not ready: signed out, out of usage, or over its monthly cap.',
        { keywords: 'level routing which agent fallback' })),
      // feat/agent-stand-in
      row('auto-stand-in', "When an agent runs out or can't take work, let another agent take its new work",
        'Its projects go back to it by itself when it can work again.', { keywords: 'out of usage credit limit take over replace' }),
      row('stand-in-order', 'Try these agents, in this order',
        'The first one that is signed in and has usage left takes the work. A project made for a task level tries that level’s agent and backup first.',
        { keywords: 'out of usage credit take over order paid' }),
    ],
  },
  ...Object.fromEntries(AGENTS.filter((agent) => agent.subscription).map((agent) =>
    [agent.page, { title: agent.label, subtitle: agent.description, agent: agent.id, rows: subscriptionRows }]
  )),
  claude: {
    title: 'Claude', subtitle: 'Manage your Anthropic API key and spending limits.', agent: 'claude',
    rows: [
      row('api-key', 'Claude API key', 'Manage the key that pays for Claude runs.', { keywords: 'anthropic console test replace' }),
      row('default-model', 'Default model', 'Used for projects without their own model.'),
      row('run-budget', 'Budget per run', '0 means no per-run limit. The monthly cap still applies.', { keywords: 'USD cost' }),
      // feat/agent-stand-in
      row('availability', 'Availability', 'Whether new work can use this agent now.', { keywords: 'credit cap out of credit turn back on' }),
      row('monthly-cap', 'Monthly cap', 'At this amount Claude takes no new work until next month: its projects run on another agent or wait (Task levels). With that off, Claude schedules pause.', { keywords: 'USD budget spending' }),
      row('spending', 'Spent this month', '', { keywords: 'resume schedules cost usage' }),
    ],
  },
  openai: {
    title: 'OpenAI API', subtitle: 'Manage your OpenAI platform key and spending limits.', agent: 'openai',
    rows: [
      row('api-key', 'OpenAI API key', 'Pay per use from your OpenAI platform credits.', { keywords: 'key check replace remove credit codex' }),
      row('run-budget', 'Budget per run', '0 means no per-run limit. The monthly cap still applies.', { keywords: 'USD cost' }),
      row('availability', 'Availability', 'Whether new work can use this agent now.', { keywords: 'credit cap out of credit turn back on' }),
      row('monthly-cap', 'Monthly cap', 'At this amount OpenAI API takes no new work until next month: its projects run on another agent or wait (Task levels). With that off, its sessions pause.', { keywords: 'USD budget spending' }),
      row('voice-minutes', 'Voice minutes per day', 'How long the voice assistant may listen and speak each day. 0 turns voice off; typed assistant messages use the same allowance.', { keywords: 'voice assistant microphone realtime minutes daily limit' }),
      row('spending', 'Spent this month', 'Estimated from Codex and Realtime token usage and public model prices.', { keywords: 'cost usage credit estimate voice' }),
    ],
  },
  openrouter: {
    title: 'OpenRouter', subtitle: 'Manage your OpenRouter key and spending limits.', agent: 'openrouter',
    rows: [
      row('api-key', 'OpenRouter API key', 'Pay per use from your OpenRouter credits.', { keywords: 'key check replace remove balance credit' }),
      row('run-budget', 'Budget per run', '0 means no per-run limit. The monthly cap still applies.', { keywords: 'USD cost' }),
      // feat/agent-stand-in
      row('availability', 'Availability', 'Whether new work can use this agent now.', { keywords: 'credit cap out of credit turn back on' }),
      row('monthly-cap', 'Monthly cap', 'At this amount OpenRouter takes no new work until next month: its projects run on another agent or wait (Task levels). With that off, its sessions pause.', { keywords: 'USD budget spending' }),
      row('spending', 'Spent this month', '', { keywords: 'cost usage credit' }),
    ],
  },
  'picture-jobs': {
    title: 'Picture jobs', icon: 'picture', ownerOrDesktop: true,
    subtitle: 'Let connected apps make pictures with your API credits or subscriptions.',
    rows: [
      row('jobs', 'Picture jobs', 'Turn off to stop active jobs and block new requests.'),
      row('api', 'Use the OpenAI API first (paid)', 'Uses your saved OpenAI key. Pictures and coding share the OpenAI monthly cap.'),
      row('api_model', 'Image model', 'Sunburst prioritizes precise edits. Flare prioritizes speed.'),
      row('api_quality', 'Image quality', 'Higher quality uses more credits.'),
      row('api_parallel', 'API pictures at once', 'From 1 to 10. Dependent pictures wait for their references.'),
      row('api_daily_usd', 'Picture budget per day', 'For the paid API only. Resets at midnight UTC. Set 0 to block paid pictures.'),
      row('flow', 'Allow Flow helpers', 'Last option for automatic jobs. Chrome is slow and best for small batches.'),
      row('flow_rights', "Agree to Flow's upload notice", "When a reference picture is uploaded, Flow asks to confirm that you have the rights to it and follow Google's rules. On: the helper presses I agree for you. Off: frames with reference pictures wait for you."),
      row('flow_daily', 'Flow pictures in 24 hours', 'Across all helpers, in addition to the overall daily limit. The weekly reserve does not apply.'),
      row('flow_gap', 'Wait between hand-outs', 'Leave time between pictures, even with multiple laptops.'),
      row('flow_model', 'Flow model', 'Use the exact model name shown in Flow.'),
      row('reserve', 'Keep in reserve', 'Jobs stop if the remaining allowance falls below this percentage or cannot be checked. Set 0 to allow unknown usage.'),
      row('daily', 'Pictures per day', 'ChatGPT subscription and Flow only. The count resets at midnight UTC.'),
      row('batch', 'Pictures per session', 'From 1 to 8, in frame order.'),
      row('parallel', 'Sessions at once', 'From 1 to 3 per provider.'),
      row('days', 'Keep pictures for', 'After a job finishes. Uploaded references last 7 days after their last use.'),
      row('recent', 'Recent jobs', 'Check progress, cancel work or delete pictures.'),
    ],
  },
  github: {
    title: 'GitHub', icon: 'github', subtitle: 'Connect GitHub to work on repositories from the app.',
    rows: [row('github-token', 'GitHub token', 'Use a token with permission to read and write contents and pull requests.', { keywords: 'repositories permissions account' })],
  },
  'claude-code': {
    title: 'Claude Code', icon: 'terminal', subtitle: 'Use Claude Code to give the agents work and check their results.',
    rows: [
      row('connection', 'Connection command', 'Connect Claude Code to the app from a terminal.', { keywords: 'MCP copy' }),
      row('connected-apps', 'Connected apps', 'Review or disconnect apps you have approved.', { keywords: 'OAuth revoke consent' }),
      row('access-tokens', 'Access tokens for scripts', 'Manage bearer tokens for scripts.'),
      row('agent-link', 'Agent link', 'Anyone with the link has full owner access. Remove its script token to end access.', { keywords: 'MCP make link copy' }),
      row('make-token', 'Make an access token', 'Give the token a name so you can identify its sessions in Usage.'),
    ],
  },
  // Sign-in and accounts, part 3. People is for owners; Your account for everyone with an account (a Member sees only
  // that page). The sign-in password and the demo login were on the Access page (MOVED_SETTINGS keeps those links).
  people: {
    title: 'People', icon: 'users', mode: 'web', owner: true, subtitle: 'Invite people and choose what each of them may do.',
    rows: [
      row('people', 'People', 'Everyone with an account here.', { keywords: 'users members owners accounts roles remove reset password link signed in' }),
      row('invite', 'Invite someone', 'Make a link for one email address and send it yourself.', { keywords: 'invite add person member owner link email' }),
      row('invites', 'Open invites', 'Invite links nobody has used yet.', { keywords: 'invite pending links remove' }),
      row('signup', 'Who may join', 'Who can make a new account here.', { keywords: 'sign up signup join open invite only closed nobody new' }),
      row('guest-login', 'Guest demo login', 'A second password for investors and visitors: they see everything but cannot change, download or see secrets.', { keywords: 'investor demo view only read-only visitor guest password' }),
    ],
  },
  account: {
    title: 'Your account', icon: 'user', mode: 'web', person: true, member: true, subtitle: 'Your name, email and password.',
    rows: [
      row('role', 'Role', '', { keywords: 'owner member' }),
      row('name', 'Name', 'Shown on the projects and runs you start.', { keywords: 'account profile' }),
      row('email', 'Email', 'You sign in with it.', { keywords: 'account address sign-in' }),
      row('password', 'Sign-in password', 'Changing it signs you out on every other browser.', { keywords: 'change password' }),
      row('sign-out', 'Sign out', 'Sign out on this browser.', { keywords: 'log out logout' }),
      // Members cannot open General, so their colour scheme choice is here.
      row('appearance', 'Appearance', 'Choose the colour scheme for this browser.', { keywords: 'theme dark light system', forRole: 'member' }),
    ],
  },
  // Sign-in and accounts, part 4: GitHub and Google sign-in and the mail server (owners only).
  'sign-in': {
    title: 'Sign-in and email', icon: 'mail', mode: 'web', owner: true,
    subtitle: 'How people get into Subcrew, and the emails it sends.',
    rows: [
      row('github-signin', 'Sign in with GitHub', 'Adds a “Continue with GitHub” button to the sign-in page.', { keywords: 'github oauth login client id secret callback url' }),
      row('google-signin', 'Sign in with Google', 'Adds a “Continue with Google” button to the sign-in page.', { keywords: 'google oauth login client id secret callback url gmail' }),
      row('mail', 'Send emails', 'Sends invites and “Forgot password?” links by email. Until you set this up, you copy each link and send it yourself.',
        { keywords: 'email mail smtp gmail app password from address forgot password test' }),
    ],
  },
  'web-address': {
    title: 'Web address', icon: 'globe', mode: 'web', subtitle: 'The main address people and apps use to reach this Subcrew.',
    rows: [
      row('web-address', 'Web address', 'Leave empty to use the server’s configured address.', { keywords: 'domain URL origin access' }),
    ],
  },
  share: {
    title: 'Share the app', icon: 'share', subtitle: 'Give family or friends access to the app.',
    rows: [
      row('app-address', 'App address', 'The address people open to use Subcrew.', { ...web, keywords: 'share link URL copy invite' }),
      row('include-key', 'Include my Claude API key', 'Claude runs on their computer are billed to your Anthropic account.', desktop),
      row('share-cap', 'Monthly Claude limit', 'They can change this on their computer. Leave it empty for the usual $100.', { ...desktop, keywords: 'cap USD budget' }),
      row('share-zip', 'Create the ZIP file', 'Make a copy of the app for another computer.', desktop),
    ],
  },
  backup: {
    title: 'Backup and restore', icon: 'archive', subtitle: 'Save your projects and settings in a ZIP file or restore them from one.',
    rows: [
      row('backup-files', 'Include project files', 'Leaves out node_modules folders. The agent can install those again.'),
      row('download', 'Download backup', 'The ZIP holds your settings, project setup, schedules and memory.'),
      row('restore-folder', 'Project folders', 'Each restored project gets a new folder named after it.', desktop),
      row('restore', 'Restore from a backup', 'Add projects from a backup and apply its settings.', { keywords: 'import upload zip' }),
    ],
  },
  move: {
    title: 'Move to another computer', icon: 'laptop', mode: 'desktop', subtitle: 'Copy the app and its projects to another Windows computer.',
    rows: [
      row('shut-down', 'Shut down the app', 'Save the app data before copying the folder.'),
      row('app-folder', 'Copy the app folder', 'Copy the entire folder to the other computer.'),
      row('start', 'Start the app on the other computer', 'Double-click start.bat in the copied folder.'),
      row('outside-folders', 'Project folders outside the app', 'Move these into the app folder or copy them separately.'),
    ],
  },
  help: {
    title: 'Help and troubleshooting', icon: 'life-buoy', subtitle: 'Check the app’s status and manage the running app.',
    rows: [
      row('app-version', 'App version'),
      row('claude-engine', 'Claude engine'),
      row('node-version', 'Node.js'),
      row('git-version', 'Git'),
      row('platform', 'Operating system', '', { keywords: 'windows platform linux' }),
      row('disk-space', 'Free disk space'),
      row('app-folder', 'App folder'),
      row('data-folder', 'Data folder'),
      row('logs', 'Open log folder', '', desktop),
      row('open-data', 'Open data folder', '', desktop),
      row('restart', 'Restart app', 'Stops active runs and starts the app again in a few seconds.', { restart: true }),
      row('shutdown', 'Shut down app', 'Stops active runs and schedules until you open the app again.', desktop),
    ],
  },
};

const agentPages = (subscription) => AGENTS.filter((agent) => agent.subscription === subscription).map((agent) => agent.page);

export const SETTINGS_GROUPS = [
  { title: 'App', pages: ['general', 'limits', 'task-levels'] },
  { title: 'Subscription agents', pages: agentPages(true) },
  { title: 'Pay-per-use agents', pages: agentPages(false) },
  { title: 'Integrations', pages: ['github', 'claude-code', 'picture-jobs'] },
  { title: 'Access', pages: ['people', 'account', 'sign-in', 'web-address', 'share'] },
  { title: 'Data and help', pages: ['backup', 'move', 'help'] },
];

/** Settings addresses from before Settings → People: the old page (and row) → where it is now. */
export const MOVED_SETTINGS = {
  password: ['account', 'password'],
  'password/web-address': ['web-address', 'web-address'],
  'password/password': ['account', 'password'],
  'password/guest-login': ['people', 'guest-login'],
  'sign-in/test-mail': ['sign-in', 'mail'],
};

// The web version's roles (state.me.role): People needs an owner, Your account a person (not a guest), and a Member
// sees only the pages marked member. The server refuses the rest anyway.
const roleAllows = (page, role) => (!page.owner || role === 'owner') && (!page.person || Boolean(role)) &&
  (role !== 'member' || Boolean(page.member));

export function settingsAvailable(entry, flags = {}) {
  return (!entry.ownerOrDesktop || !flags.serverMode || flags.me?.role === 'owner') &&
    (entry.mode !== 'desktop' || !flags.serverMode) &&
    (entry.mode !== 'web' || Boolean(flags.serverMode)) &&
    (!entry.tray || Boolean(flags.trayAvailable)) && (!entry.restart || Boolean(flags.canRestart)) &&
    (!entry.forRole || (Boolean(flags.serverMode) && flags.me?.role === entry.forRole)) &&
    (!entry.rows || roleAllows(entry, flags.serverMode ? flags.me?.role : null));
}

/** The page Settings shows when the address asks for one that is not there for this person: General, or Your account for a Member. */
export const firstSettingsPage = (flags) =>
  SETTINGS_GROUPS.flatMap(({ pages }) => pages).find((page) => settingsAvailable(SETTINGS_PAGES[page], flags)) ?? 'general';

export function searchSettings(query, flags) {
  const wordsIn = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const words = wordsIn(query);
  if (!words.length) return [];
  const matches = (text) => {
    const terms = wordsIn(text);
    return words.every((word) => terms.some((term) => term.startsWith(word)));
  };
  return SETTINGS_GROUPS.flatMap((group) => group.pages.flatMap((page) => {
    const entry = SETTINGS_PAGES[page];
    if (!settingsAvailable(entry, flags)) return [];
    const results = matches(entry.title) ? [{ page, title: entry.title, rank: 0 }] : [];
    for (const { id, name, description, keywords, ...availability } of entry.rows) {
      if (settingsAvailable(availability, flags) && matches([entry.title, name, description, keywords].join(' '))) {
        results.push({ page, row: id, title: name, rank: matches(name) ? 0 : 1 });
      }
    }
    return results;
  })).sort((a, b) => a.rank - b.rank).map(({ rank, ...result }) => result);
}
