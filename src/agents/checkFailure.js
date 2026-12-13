// Only return fixed descriptions. Provider messages can contain account details.
export function temporaryFailure(error) {
  return /timed? ?out|timeout|did not answer .*in time|overload|capacity|busy|temporar|try again later|high demand|\b(?:429|5\d\d)\b|rate.limit|network|fetch failed|connection|socket|dns|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|sending request|stream disconnected/i.test(error?.message ?? error);
}

export function modelRefused(error) {
  const text = String(error?.message ?? error);
  return !temporaryFailure(text) && /model[_ ](?:not_found|not_supported)|(?:unknown|unsupported|invalid|unavailable) model|model\b.{0,120}(?:not (?:supported|available|found|allowed|permitted|included|enabled)|does not exist|unsupported|no access|refused|denied|is restricted)|(?:cannot|could not|can’t|may not) use (?:the |this )?model|(?:do not|don't|does not) have access to (?:the |this )?model/i.test(text);
}

export function checkFailure(error, handshake = false) {
  const text = String(error?.message ?? error);
  if (temporaryFailure(text)) return 'temporary';
  if (/ENOENT|EACCES|not installed|could not start|failed to spawn/i.test(text)) return 'program could not start';
  if (/unknown (?:key|argument|option|flag|config)|unexpected argument|unrecognized (?:option|argument)|invalid (?:argument|config|option)|--config|config(?:uration)? error|failed to (?:load|parse).*config/i.test(text)) return 'configuration rejected';
  if (modelRefused(text)) return 'model refused';
  if (/invalid (?:json|events?)|malformed (?:json|events?)|could not parse (?:json|events?)/i.test(text)) return 'unreadable events';
  return handshake ? 'ACP handshake failed' : 'inconclusive';
}
