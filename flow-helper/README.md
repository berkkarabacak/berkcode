# Subcrew Flow helper

This program receives Google picture jobs from your Subcrew and opens one Flow tab in your everyday Chrome. Keep Chrome open and sign in to Google there.

Chrome shows a debugging banner while Subcrew controls its own Flow tab. This is expected. The debugger permission is powerful. Install the extension only from your own trusted Subcrew and keep the helper folder private.

**Already using 1.1.1?** Let the helper update to 1.2.0. It creates the extension folder for you. Skip the installer and go straight to the one-time setup below.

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

## One-time Chrome setup

1. In your everyday Chrome, open `chrome://extensions` and switch on **Developer mode**. Leave it on for unpacked extension updates.
2. Click **Load unpacked** and choose `%LOCALAPPDATA%\SubcrewFlowHelper\extension` on Windows. The helper prints the folder path at startup.
3. Keep Chrome open and sign in to Google there. You can turn remote debugging off. The helper reconnects automatically after Chrome, the helper or the laptop restarts.
4. Check **Settings → Picture jobs → Google Flow helper** in Subcrew. Once the helper says ready and you want to test, enable Picture jobs and Allow Flow helpers. Automatic jobs try the paid OpenAI API and ChatGPT subscription before Flow. Select `google` for Flow alone.

## Day to day

- If Google asks you to sign in, do that in your normal Chrome. The helper checks again every minute.
- Leave the Flow tab for the helper. If you close it or click **Cancel** on the banner, debugging stops until the next task. To stop all work, close the helper or switch off the extension.
- Only use made-up faces or your own photos. Flow is unofficial and Google may limit fast or automated use. Start with one picture. Stop if Google asks for confirmation, payment or a challenge.
- If the laptop needs attention, check the note in Settings and look at its Chrome window. The helper checks again after ten minutes, or sooner if you change a Flow setting or restart it. Reports can include page text and a screenshot from the helper's Flow tab.
- Closing the helper window stops the helper and closes only its own tab. Use the Desktop shortcut to start again. New versions download from your Subcrew automatically.
- Files live in `%LOCALAPPDATA%\SubcrewFlowHelper`. Keep the whole folder private. It contains the owner key in `config.json`, a local pairing key and rotating logs. Never share that folder.
- To remove access, delete this laptop's token under **Settings → Claude Code → Access tokens for scripts**. Close the helper, remove the extension in Chrome, remove both shortcuts and delete its folder. Forgetting a helper on the server alone leaves its key valid.

See [how it works](../docs/FLOW-HELPER.md) for the protocol and driver contract.
