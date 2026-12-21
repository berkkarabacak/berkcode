# Subcrew Flow helper

This program receives Google picture jobs from your Subcrew and opens one Flow tab in your everyday Chrome. Keep Chrome open and sign in to Google there.

**Any program you click Allow for can control your whole Chrome browser**, including other signed-in tabs. Only approve a prompt you expect from the helper. Turn remote debugging off at `chrome://inspect/#remote-debugging` when you are done making pictures.

## Install on your Windows laptop

1. Install Google Chrome. Use a normal PowerShell window on a computer only you control.
2. Get a separate [Agent link](../docs/AGENT-LINKS.md) for this laptop. Anyone with the link has full owner access. Keep it out of chat, screenshots and shared command histories.
3. Replace both placeholders below. Use your own trusted HTTPS Subcrew address. The second line runs a script from that address.

```powershell
$env:SUBCREW_LINK='<agent link>'
irm https://<your-subcrew-address>/flow-helper/install.ps1 | iex
```

To keep the link out of PowerShell history, you can instead copy it to the clipboard, run `$env:SUBCREW_LINK = Get-Clipboard`, clear the clipboard and run the second line.

The installer checks for Node.js 20 or newer and tries to install Node.js LTS for your user with winget if needed. It adds **Subcrew Flow helper** to the Desktop and Startup folder and starts it. Close the helper before rerunning the installer to repair it.

4. In your normal Chrome, open `chrome://inspect/#remote-debugging` and tick **Allow remote debugging for this browser instance**.
5. When the helper says **Click Allow in Chrome**, approve Chrome's remote debugging prompt. Chrome asks again each time the helper connects.
6. Check **Settings → Picture jobs → Google Flow helper** in Subcrew. Once the helper says ready and you want to test, enable Picture jobs and Allow Flow helpers. Allow Google is the separate Antigravity switch. Leave that off for Flow alone.

## Day to day

- If you decline or miss the prompt, the helper waits five minutes before asking again. Restart it to try sooner. If Google asks you to sign in, do that in your normal Chrome. The helper checks again every minute.
- Leave the Flow tab for the helper. If you close it, the helper opens another one when the next task arrives. If you quit Chrome, the helper waits for you to reopen it.
- Only use made-up faces or your own photos. Flow is unofficial and Google may limit fast or automated use. Start with one picture. Stop if Google asks for confirmation, payment or a challenge.
- If the laptop needs attention, check the note in Settings and look at its Chrome window. The helper checks again after ten minutes, or sooner if you change a Flow setting or restart it. Reports can include page text and a screenshot from the helper's Flow tab.
- Closing the helper window stops the helper and closes only its own tab. Use the Desktop shortcut to start again. New versions download from your Subcrew automatically.
- Files live in `%LOCALAPPDATA%\SubcrewFlowHelper`. Keep the whole folder private. It contains the owner key in `config.json`, and rotating logs. Never share that folder.
- To remove access, delete this laptop's token under **Settings → Claude Code → Access tokens for scripts**. Close the helper, remove both shortcuts and delete its folder. Forgetting a helper on the server alone leaves its key valid.

See [how it works](../docs/FLOW-HELPER.md) for the protocol and driver contract.
