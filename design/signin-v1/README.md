# Sign-in and accounts, design V1

Approved by the owner on 8 December 2026.

- `renders/`: one picture per screen. S1 to S9 are the laptop screens (1366 × 768) and P1 to P3 the phone screens
  (390 × 844).
- `board.png`: the whole board with the notes.
- `board.html`: the same board, live. Open it from a local web server started in the repository's root folder, because it
  loads the app's own icons from `public/`. For example, run `python3 -m http.server` there and open `http://localhost:8000/design/signin-v1/board.html`.
  `board.js` holds every screen's markup and text, and `board.css` its look. Use them as the starting point when building
  the pages.
- `BUILD.md`: the build plan. It covers the rules, the four parts, the server's data and routes, and the tests.
- Figma: the file "Subcrew design", board node 1:2 (private to the owner).

| Screen | What it shows |
| --- | --- |
| S1, S2 | Sign in, dark and light. GitHub first, then Google, then email, plus the demo box |
| S3 | Password, after the email |
| S4 | Wrong password |
| S5 | Email only: a copy without GitHub or Google sign-in |
| S6 | Create account, only when sign-up is open |
| S7 | Joining from an invite link |
| S8 | Check your email, after "Forgot password?" |
| S9 | The view-only demo login |
| P1 to P3 | Phone: sign in, wrong password, demo |
