import { getSetting } from './settings.js';

const GITHUB_PATTERN = /(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g;
const KEY_PATTERN = /sk-ant-[A-Za-z0-9_\-]*/g;

export function redactOpenRouter(text) {
  const key = getSetting('openrouter_key');
  const value = key ? String(text).replaceAll(key, '[REDACTED]') : String(text);
  return value.replace(/sk-or-[A-Za-z0-9_-]+/gi, '[REDACTED]');
}

/** Removes the app's configured keys and common token formats from text. */
export function redact(text, githubToken = getSetting('github_token')) {
  if (text == null) return text;
  let out = redactOpenRouter(text).replace(KEY_PATTERN, 'sk-ant-[REDACTED]');
  const key = getSetting('api_key');
  if (key && key.length > 8 && out.includes(key)) out = out.split(key).join('[REDACTED]');
  if (githubToken) {
    const basic = Buffer.from('x-access-token:' + githubToken).toString('base64');
    out = out.split(githubToken).join('[REDACTED]').split(basic).join('[REDACTED]');
  }
  return out.replace(GITHUB_PATTERN, '[REDACTED]');
}
