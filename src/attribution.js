// Who asked for a run or made a project. The stable id keeps MCP tokens and browser sessions apart even when their
// display names change; a future vendor account can be added beside it without changing these names.
export const COMPUTER_ATTRIBUTION = Object.freeze({ kind: 'computer', name: 'This computer', id: null });
export const SCHEDULE_ATTRIBUTION = Object.freeze({ kind: 'schedule', name: 'Schedule', id: null });

const KINDS = new Set(['web', 'mcp', 'schedule', 'computer']);

/** A short browser and operating-system name, without keeping a full user agent on every run. */
export function browserLabel(userAgent) {
  const ua = String(userAgent ?? '');
  const browser = /Edg(?:e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
      : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua) ? 'Chrome'
          : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows NT/.test(ua) ? 'Windows'
    : /Android/.test(ua) ? 'Android'
      : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
        : /Macintosh|Mac OS X/.test(ua) ? 'macOS'
          : /Linux/.test(ua) ? 'Linux' : 'unknown OS';
  return `${browser} on ${os}`;
}

export function normalizeAttribution(value) {
  if (!value || !KINDS.has(value.kind)) return { kind: null, name: null, id: null };
  return {
    kind: value.kind,
    name: String(value.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || null,
    id: value.id == null || value.id === '' ? null : String(value.id).slice(0, 64),
  };
}

export function attributionFields(value, prefix = 'started_by') {
  const by = normalizeAttribution(value);
  return { [`${prefix}_kind`]: by.kind, [prefix]: by.name, [`${prefix}_id`]: by.id };
}

/** The signed-in browser or named MCP token behind a request; the desktop app without sign-in is "this computer". */
export function requestAttribution(req) {
  if (req?.accessToken) return { kind: 'mcp', name: req.accessToken.name, id: String(req.accessToken.id) };
  if (req?.oauthGrant) return { kind: 'mcp', name: req.oauthGrant.name, id: `oauth:${req.oauthGrant.id}` };
  if (req?.session) {
    if (req.session.user_id != null && req.session.name) {
      return { kind: 'web', name: req.session.name, id: `user:${req.session.user_id}` };
    }
    return {
      kind: 'web',
      name: `Web page · ${browserLabel(req.session.user_agent)}`,
      id: String(req.session.token_hash ?? '').slice(0, 8) || null,
    };
  }
  return COMPUTER_ATTRIBUTION;
}

export const defaultAttribution = (trigger) => (trigger === 'schedule' ? SCHEDULE_ATTRIBUTION : COMPUTER_ATTRIBUTION);

/** Attribution saved on a queued message, or null for one written before this feature existed. */
export function attributionFromRow(row, prefix = 'started_by') {
  if (!row || (row[`${prefix}_kind`] == null && row[prefix] == null && row[`${prefix}_id`] == null)) return null;
  return { kind: row[`${prefix}_kind`], name: row[prefix], id: row[`${prefix}_id`] };
}

/** The label shown everywhere, including a short browser hash so two otherwise identical browsers can be told apart. */
export function attributionText(row, prefix = 'started_by') {
  const name = row?.[prefix];
  const kind = row?.[`${prefix}_kind`];
  const id = row?.[`${prefix}_id`];
  if (!name) return 'Not recorded';
  return `${name}${kind === 'web' && id && !String(id).startsWith('user:') ? ` · #${id}` : ''}`;
}
