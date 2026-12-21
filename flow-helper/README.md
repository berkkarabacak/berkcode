# Subcrew Flow helper

This program lets your laptop receive Google picture jobs from your own Subcrew. It needs a visible Chrome window and your own Google sign-in. **The included page driver is a placeholder.** Leave Flow helpers off until you have the working driver. With the placeholder, the laptop can connect and receive updates but cannot take a picture job.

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

4. Sign in to Google in the Chrome window. When you see Flow, close that window. The helper opens its own working window. Leave it open and keep the laptop plugged in. The helper asks Windows to stay awake while it runs. It cannot keep a closed laptop lid from putting the laptop to sleep.
5. Check **Settings → Picture jobs → Google Flow helper** in Subcrew. Once the live driver is installed and the helper says ready, enable Picture jobs and Allow Flow helpers. Allow Google is the separate Antigravity switch. Leave that off for Flow alone.

## Day to day

- Only use made-up faces or your own photos. Flow is unofficial and Google may limit fast or automated use. Start with one picture. Stop if Google asks for confirmation, payment or a challenge.
- If the laptop needs attention, look at its Chrome window. Sign in only in the plain sign-in window. Reports can include page text and a screenshot. Keep private tabs out of this profile.
- Close the helper window to stop. Use the Desktop shortcut to start again. New versions download from your Subcrew automatically.
- Files live in `%LOCALAPPDATA%\SubcrewFlowHelper`. Keep the whole folder private. It contains the owner key in `config.json`, the Chrome profile and rotating logs. Never share that folder.
- To remove access, delete this laptop's token under **Settings → Claude Code → Access tokens for scripts**. Close the helper, remove both shortcuts and delete its folder. Forgetting a helper on the server alone leaves its key valid.

See [how it works](../docs/FLOW-HELPER.md) for the protocol and driver contract.
