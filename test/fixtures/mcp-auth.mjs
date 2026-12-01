import assert from 'node:assert/strict';

// Most MCP tests exercise the tools. Give those clients a script token through the desktop browser settings.
export async function desktopScriptAuth(base) {
  const page = await fetch(new URL('/', base));
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie').split(';')[0];
  await page.body.cancel();
  const response = await fetch(new URL('/api/access-tokens', base), {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test client' }),
  });
  assert.equal(response.status, 200);
  return { Authorization: `Bearer ${(await response.json()).token}` };
}
