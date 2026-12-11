# Settings → Sign-in and email, design V2 (simpler)

Approved by the owner on 11 December 2026. The page they found too complicated becomes four plain rows, with every setup
detail behind "Change setup" as numbered steps, and "Prove your email" becomes "Confirm your email".

- `renders/`: one picture per screen. D1 to D11 are laptop screens (1366 × 768), P1 is the phone (390 × 844).
- `board.png`: the whole board with the notes.
- `board.html`: the same board, live. It loads the app's own `public/style.css` and icons, so open it from a local web
  server started in the repository's root folder, for example `python3 -m http.server`, then
  `http://localhost:8000/design/signin-settings-v2/board.html`. `board.js` holds every screen's markup and wording;
  `board.css` holds the few new styles.
- `BUILD.md`: what to build: the page, the states, the confirm-email steps, the setup dialogs, two small server additions
  and the tests.
- Figma: the file "Subcrew design", page node 2:2 (private to the owner).

| Screen | What it shows |
| --- | --- |
| D1 | The page with the "Confirm your email" card (the main owner, email not confirmed yet) |
| D2, D3 | Confirm your email: the password step, then "Check your email" |
| D4 | The card after the link was sent |
| D5 | The page the emailed link opens |
| D6 | The same link opened on a phone or in another browser |
| D7 | The page every day after that |
| P1 | Phone |
| D8, D9, D10 | Change setup: GitHub, Google, email |
| D11 | A new Subcrew with nothing set up |
