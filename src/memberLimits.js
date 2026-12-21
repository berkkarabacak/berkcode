import { OWNER_REFUSAL, sessionOf } from './auth.js';

const patternFor = (pattern) => new RegExp(`^${pattern.split('/').map((part) => part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/')}/?$`, 'i');
const writeTable = (entries) => new Map(entries.map((entry) => {
  const [method, path] = entry.split(' ');
  return [entry, { method, test: patternFor(path) }];
}));

/** The only write routes a Member may use. Project deletion has an additional ownership check in src/server.js. */
export const MEMBER_WRITE_ROUTES = writeTable([
  'POST /api/login',
  'POST /api/logout',
  // Links by email (part 4): a browser with a Member signed in can still ask for one and use one, like POST /api/login.
  'POST /api/login/email-link',
  'POST /api/login/link/:token',
  'PATCH /api/me',
  'POST /api/me/password',
  'POST /api/projects',
  'PUT /api/projects/:id',
  'DELETE /api/projects/:id',
  'POST /api/projects/:id/run',
  'POST /api/projects/:id/chat',
  'POST /api/projects/:id/stop',
  'POST /api/projects/:id/enabled',
  'POST /api/projects/:id/fresh-session',
  'DELETE /api/projects/:id/queue',
  'DELETE /api/projects/:id/queue/:qid',
  'POST /api/projects/:id/queue/send',
  'POST /api/projects/:id/queue/:qid/send',
  'PUT /api/projects/:id/conversations/:cid',
  'DELETE /api/projects/:id/conversations/:cid',
  'POST /api/projects/:id/conversations/:cid/restore',
  'PUT /api/projects/:id/memory',
  'POST /api/projects/:id/memory/delete',
  'POST /api/projects/:id/memory/export',
  'POST /api/projects/:id/memory/import',
  'POST /api/projects/:id/memory/restore',
  'POST /api/runs/:id/restore',
  'POST /api/schedule/preview',
  'PUT /api/order/projects',
  'PUT /api/order/sidebar-folders',
  'PUT /api/order/projects/:id/conversations',
  'POST /api/sidebar-folders',
  'PUT /api/sidebar-folders/:id',
  'DELETE /api/sidebar-folders/:id',
  'POST /api/voice/session',
  'POST /api/voice/usage',
  'POST /api/voice/tool',
]);

/** Every other signed-in write route must be named here; the route-list test fails on anything missing. */
export const OWNER_ONLY_WRITE_ROUTES = writeTable([
  'POST /api/password',
  'POST /api/access-tokens',
  'DELETE /api/access-tokens/:id',
  'POST /api/guest-login',
  'DELETE /api/guest-login',
  'POST /api/invites',
  'DELETE /api/invites/:id',
  'PATCH /api/people/:id',
  'DELETE /api/people/:id',
  'POST /api/people/:id/reset-link',
  'PUT /api/signup',
  'POST /api/v1/images/references',
  'DELETE /api/v1/images/references/:id',
  'POST /api/v1/images/jobs',
  'POST /api/v1/images/jobs/:id/cancel',
  'POST /api/v1/images/jobs/:id/retry',
  'DELETE /api/v1/images/jobs/:id',
  'POST /api/v1/images/workers/poll',
  'POST /api/v1/images/workers/tasks/:id/heartbeat',
  'POST /api/v1/images/workers/tasks/:id/result',
  'POST /api/v1/images/workers/tasks/:id/fail',
  'POST /api/v1/images/workers/:worker/reports',
  'POST /api/v1/images/workers/:worker/command',
  'DELETE /api/v1/images/workers/:worker',
  'POST /api/settings/picture-jobs/:id/cancel',
  'DELETE /api/settings/picture-jobs/:id',
  'PUT /api/settings/web-address',
  'PUT /api/settings/sign-in/github',
  'DELETE /api/settings/sign-in/github',
  'PUT /api/settings/sign-in/google',
  'DELETE /api/settings/sign-in/google',
  'PUT /api/settings/mail',
  'DELETE /api/settings/mail',
  'POST /api/settings/mail/test',
  'POST /api/settings/mail/test-link',
  'PUT /api/settings/github',
  'DELETE /api/settings/github',
  'PUT /api/settings/openrouter',
  'DELETE /api/settings/openrouter',
  'PUT /api/settings/openai',
  'DELETE /api/settings/openai',
  'PUT /api/settings',
  'POST /api/settings/test-key',
  'POST /api/budget/resume',
  'POST /api/agents/kimi/setup',
  'POST /api/agents/codex/setup',
  'POST /api/agents/:agent/turn-on',
  'POST /api/agents/:agent/accounts',
  'PUT /api/agents/:agent/accounts/order',
  'DELETE /api/agents/:agent/accounts/:id',
  'POST /api/agents/:agent/accounts/:id/check',
  'POST /api/agents/:agent/accounts/:id/login',
  'POST /api/agents/:agent/accounts/:id/login/code',
  'DELETE /api/agents/:agent/accounts/:id/login',
  'POST /api/open',
  'POST /api/shutdown',
  'POST /api/restart',
  'POST /api/validate-folder',
  'POST /api/pick-folder',
  'POST /api/projects/:id/move-into-app',
  'POST /api/projects/:id/open',
  'POST /api/share-copy',
  'POST /api/share-copy/show',
  'POST /api/backup/import',
  'POST /oauth/consent',
  '_ALL /oauth/authorize',
  'DELETE /api/connected-apps/:id',
  'POST /api/mcp',
  'DELETE /api/mcp',
]);

/** Existing open routes, plus the new invite, reset and open-sign-up routes. They are audited separately. */
export const PUBLIC_WRITE_ROUTES = writeTable([
  'POST /oauth/register',
  'POST /oauth/token',
  'POST /oauth/revoke',
  'POST /api/invites/:token/accept',
  'POST /api/reset/:token',
  'POST /api/signup',
  'POST /api/login/email-link',
  'POST /api/login/link/:token',
  'POST /mcp/:token',
  'DELETE /mcp/:token',
]);

const MEMBER_HIDDEN = [
  /^\/api\/backup(?:\/|$)/i,
  /^\/api\/access-tokens(?:\/|$)/i,
  /^\/api\/diagnostics(?:\/|$)/i,
  /^\/api\/connected-apps(?:\/|$)/i,
  /^\/api\/agents\/[^/]+\/accounts(?:\/|$)/i,
  /^\/api\/guest-login(?:\/|$)/i,
  /^\/api\/people(?:\/|$)/i,
  /^\/api\/invites(?:\/|$)/i,
  /^\/api\/signup(?:\/|$)/i,
  /^\/api\/settings\/(?:sign-in|mail)(?:\/|$)/i,
  /^\/oauth(?:\/|$)/i,
  /^\/mcp(?:\/|$)/i,
  /^\/api\/mcp(?:\/|$)/i,
  // feat/agent-credits: the owner's fuel gauge (what each agent has left).
  /^\/api\/credits(?:\/|$)/i,
];

export function routeIn(table, method, requestPath) {
  const verb = String(method).toUpperCase();
  const path = String(requestPath).replace(/\/+$/, '') || '/';
  for (const route of table.values()) if (route.method === verb && route.test.test(path)) return true;
  return false;
}

const refusal = (res) => res.status(403).json({ error: OWNER_REFUSAL, owner_only: true });

/** Server-side Member permissions. Requests with a valid access token or app grant follow that token's own permissions. */
export function mountMemberLimits(app) {
  app.use((req, res, next) => {
    // Only a token that src/auth.js mountResourceAuth accepted skips these limits. Any other Authorization header
    // changes nothing: the session cookie decides, so adding a header cannot get past them.
    if (req.accessToken || req.oauthGrant) return next();
    const session = req.session ?? sessionOf(req);
    if (session?.role !== 'member') return next();
    req.session = session;
    if (MEMBER_HIDDEN.some((pattern) => pattern.test(req.path))) return refusal(res);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase()) && !routeIn(MEMBER_WRITE_ROUTES, req.method, req.path)) {
      return refusal(res);
    }
    next();
  });
}
