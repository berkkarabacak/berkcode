import { getSetting } from './settings.js';

const GITHUB_PATTERN = /(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g;
const KEY_PATTERN = /sk-ant-[A-Za-z0-9_\-]*/g;
const OPENAI_PATTERN = /\bsk-(?!ant-|or-)[A-Za-z0-9_-]{6,}/gi;

// Cover pasted URLs as well as a raw Agent link token used as a bearer.
export const redactAgentLinks = text => String(text)
  .replace(/(\/connect\/)[^/?#\s"'<>]+/gi, '$1[REDACTED]')
  .replace(/arc_link_[\w-]{43}/g, '[REDACTED]');

// Strip accidentally pasted keys before tools or project requests can persist them.
export const hideAgentLinkKey = (_, value) => typeof value === 'string' && value.includes('arc_link_')
  ? value.replace(/arc_link_[\w-]{43}/g, '[REDACTED]') : value;

export function redactOpenAI(text) {
  const key = getSetting('openai_key');
  const value = key ? String(text).replaceAll(key, '[REDACTED]') : String(text);
  return redactAgentLinks(value).replace(OPENAI_PATTERN, '[REDACTED]');
}

export function redactOpenRouter(text) {
  const key = getSetting('openrouter_key');
  const value = key ? redactOpenAI(text).replaceAll(key, '[REDACTED]') : redactOpenAI(text);
  return value.replace(/sk-or-[A-Za-z0-9_-]+/gi, '[REDACTED]');
}

/** Removes the app's configured keys and common token formats from text. */
export function redact(text, githubToken = getSetting('github_token')) {
  if (text == null) return text;
  let out = redactOpenRouter(text).replace(KEY_PATTERN, 'sk-ant-[REDACTED]');
  const key = getSetting('api_key');
  if (key && key.length > 8 && out.includes(key)) out = out.split(key).join('[REDACTED]');
  // The sign-in and mail secrets of Settings → Sign-in and email (web version).
  for (const name of ['github_client_secret', 'google_client_secret', 'smtp_password']) {
    const secret = getSetting(name);
    if (secret && secret.length >= 8 && out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  if (githubToken) {
    const basic = Buffer.from('x-access-token:' + githubToken).toString('base64');
    out = out.split(githubToken).join('[REDACTED]').split(basic).join('[REDACTED]');
  }
  return out.replace(GITHUB_PATTERN, '[REDACTED]');
}
