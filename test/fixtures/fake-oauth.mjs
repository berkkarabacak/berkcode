// A fake GitHub and Google for the sign-in tests, on this machine only: the browser step (authorize), the token exchange
// with its PKCE check, and the profile and email endpoints. The app reaches it through RUNNER_TEST_SIGNIN_PROVIDERS.
// A test chooses who signs in next with setProfile(); a profile of null makes the person cancel at the provider.
import crypto from 'node:crypto';
import http from 'node:http';

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});
const challengeOf = (verifier) => crypto.createHash('sha256').update(verifier).digest('base64url');

export async function startFakeOAuth(clients) {
  const profiles = { github: null, google: null };
  const codes = new Map();
  const tokens = new Map();
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const [, provider, step] = url.pathname.split('/');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), userAgent: req.headers['user-agent'] });
    if (!Object.hasOwn(profiles, provider)) return json(404, { error: 'not_found' });
    if (step === 'authorize' && req.method === 'GET') {
      const query = url.searchParams;
      if (query.get('client_id') !== clients[provider].id) return json(400, { error: 'unknown client' });
      const back = new URL(query.get('redirect_uri'));
      back.searchParams.set('state', query.get('state') ?? '');
      if (profiles[provider] === null) {
        back.searchParams.set('error', 'access_denied');
      } else {
        const code = crypto.randomBytes(16).toString('hex');
        codes.set(code, {
          provider, redirectUri: query.get('redirect_uri'), challenge: query.get('code_challenge'),
          method: query.get('code_challenge_method'), profile: profiles[provider],
        });
        back.searchParams.set('code', code);
      }
      res.writeHead(302, { Location: back.href });
      return res.end();
    }
    if (step === 'token' && req.method === 'POST') {
      const body = new URLSearchParams(await readBody(req));
      const code = body.get('code');
      const grant = codes.get(code);
      codes.delete(code);
      const fine = grant && grant.provider === provider && grant.method === 'S256'
        && body.get('client_id') === clients[provider].id && body.get('client_secret') === clients[provider].secret
        && body.get('redirect_uri') === grant.redirectUri && challengeOf(body.get('code_verifier') ?? '') === grant.challenge;
      // GitHub answers a bad code with 200 and an error; Google with 400.
      if (!fine) return provider === 'github' ? json(200, { error: 'bad_verification_code' }) : json(400, { error: 'invalid_grant' });
      const token = `fake-access-${crypto.randomBytes(12).toString('hex')}`;
      tokens.set(token, { provider, profile: grant.profile });
      return json(200, { access_token: token, token_type: 'bearer', ...(provider === 'google' ? { expires_in: 3599 } : { scope: 'read:user,user:email' }) });
    }
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const grant = bearer ? tokens.get(bearer) : null;
    if (!grant || grant.provider !== provider) return json(401, { message: 'Bad credentials' });
    const profile = grant.profile;
    if (provider === 'github' && step === 'user') return json(200, { id: 7, login: profile.login ?? 'octocat', name: profile.name ?? null });
    if (provider === 'github' && step === 'emails') return json(200, profile.emails ?? []);
    if (provider === 'google' && step === 'userinfo') {
      return json(200, { sub: '42', email: profile.email, email_verified: profile.email_verified, name: profile.name });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    seen,
    setProfile(provider, profile) {
      profiles[provider] = profile;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
