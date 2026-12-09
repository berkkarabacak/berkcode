import path from 'node:path';
import { APP_ROOT } from './paths.js';

const PAGE_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'strict-origin' };

/** The token pages share the sign-in shell; their browser code reads the token from the address, never from markup. */
export function mountSignInPages(app) {
  const page = (req, res) => {
    res.set(PAGE_HEADERS);
    res.sendFile(path.join(APP_ROOT, 'public', 'login.html'));
  };
  app.get('/signup', page);
  app.get('/invite/:token', page);
  app.get('/reset/:token', page);
  // Part 4: the page an emailed sign-in link opens. It signs in only with its button (POST /api/login/link/:token).
  app.get('/login/link/:token', page);
}
