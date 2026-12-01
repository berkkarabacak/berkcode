import { pageRow, commandBox } from './settingsUi.js';

export function geminiSetupRows(info, serverMode) {
  if (info.installed || serverMode || !info.install_command) return '';
  return pageRow('gemini', 'agent-setup', {
    id: undefined,
    name: 'Install Gemini CLI',
    detail: commandBox(info.install_command),
  });
}
