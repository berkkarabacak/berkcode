import { pageRow, commandBox } from './settingsUi.js';

export function geminiSetupRows(info, serverMode) {
  const install = !info.installed && !serverMode && info.install_command;
  return pageRow('gemini', 'agent-setup', {
    name: 'Sign in with Google',
    description: serverMode ? 'The server administrator runs this command for the Main account.' : 'Run this command in a terminal for the Main account.',
    detail: `${install ? `<p>Install Gemini CLI in a terminal.</p>${commandBox(info.install_command)}` : ''}
      ${info.login_command ? commandBox(info.login_command) : ''}
      <p>Choose <b>Sign in with Google</b> if asked. Open the link Gemini shows, paste the authorization code into the terminal and press <b>Check again</b>.</p>`,
  });
}
