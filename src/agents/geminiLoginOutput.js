import { stripVTControlCharacters } from 'node:util';

const recentLimit = 8192;
const googleFields = new Set(['access_type', 'client_id', 'code_challenge', 'code_challenge_method', 'prompt',
  'redirect_uri', 'response_type', 'scope', 'state']);
// Each alternative also matches a sequence interrupted by the end of the chunk.
const escapeSequence = /\x1b(?:\][\s\S]*?(\x07|\x1b\\|$)|\[[0-?]*[ -/]*([@-~]|$)|[ -/]*([0-~]|$))/g;
const cursorCommands = /[ABCDEFGHIZ\x60adefu]/;

function googleSignInLink(text) {
  let url;
  try { url = new URL(text); } catch { return; }
  if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com' || url.username || url.password ||
      url.port || url.hash || !/^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname)) return;
  for (const key of url.searchParams.keys()) {
    if (!googleFields.has(key)) return;
  }
  return url.href;
}

/** ConPTY can redraw across lines and split an escape sequence across writes. */
export function geminiLoginOutput() {
  let escapePrefix = '';
  let recent = '';
  let lastLink;
  let awaitingPrompt = false;

  return (chunk) => {
    const raw = escapePrefix + chunk;
    escapePrefix = '';
    const text = stripVTControlCharacters(raw.replace(escapeSequence, (sequence, oscEnd, csiEnd, escEnd) => {
      if (oscEnd === '') {
        // Keep only enough of an unfinished OSC to recognize its boundary in the next chunk.
        escapePrefix = sequence.endsWith('\x1b') ? '\x1b]\x1b' : '\x1b]';
        return '';
      }
      if (csiEnd === '' || escEnd === '') {
        escapePrefix = sequence.slice(0, 64);
        return '';
      }
      if (oscEnd || cursorCommands.test(csiEnd ?? '') || /^[DEM8]$/.test(escEnd ?? '')) return '\n';
      return sequence;
    }));

    const output = recent + text;
    let link;
    let linkEnd = 0;
    // Wait for a delimiter so a URL split across chunks is never published before it is complete.
    for (const match of output.matchAll(/https:\/\/[^\s<>"']+(?=[\s<>"'])/g)) {
      const candidate = googleSignInLink(match[0]);
      if (!candidate || candidate === lastLink) continue;
      link = lastLink = candidate;
      linkEnd = match.index + match[0].length;
      awaitingPrompt = true;
    }
    const afterLink = output.slice(linkEnd);
    const needsCode = awaitingPrompt && afterLink.replace(/\s+/g, '').toLowerCase().includes('entertheauthorizationcode:');
    if (needsCode) awaitingPrompt = false;
    recent = needsCode ? '' : afterLink.slice(-recentLimit);
    return { text, link, needsCode };
  };
}
