import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const control = process.env.FAKE_LOGIN_CONTROL;
export const fakeLoginReady = (home) => control && fs.existsSync(path.join(home, 'fake-logged-in'));

export async function fakeLogin(agent, home) {
  const args = process.argv.slice(2);
  const stdout = (text) => process.stdout.write(text);
  const stderr = (text) => process.stderr.write(text);
  const action = path.join(control, `${agent}.action`);
  if (agent === 'codex') {
    assert.ok(args.includes('--device-auth'));
    assert.ok(args.includes('cli_auth_credentials_store="file"'));
    assert.equal(process.env.OPENAI_API_KEY, undefined);
  }
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(control, `${agent}.json`), JSON.stringify({ home, pid: process.pid }));

  if (agent === 'codex') {
    stdout('\x1b[32m1. Open this link in your browser\x1b[0m\n   https://auth.openai.com/codex/device\n');
    stdout('2. Enter this one-time code (expires in 15 minutes)\n   AB');
    await delay(25);
    await new Promise((resolve, reject) => {
      process.stdout.write('CD-EFGH\n', (error) => error ? reject(error) : resolve());
    });
  } else {
    stderr('Opening browser for Kimi device login: https://www.kimi.ai/code/authorize_device?user_code=JKLM-NPQR\n');
    stderr('If the browser did not open, paste the URL above and enter code: JKLM-NPQR\n');
  }

  while (!fs.existsSync(action)) await delay(25);
  const result = fs.readFileSync(action, 'utf8');
  fs.rmSync(action);
  if (result === 'fail') {
    for (let i = 1; i <= 25; i++) stderr(`Diagnostic ${i}\n`);
    stderr('access_token=secret-credential\nAuthorization: Bearer fake-bearer-secret\n');
    stderr('https://auth.openai.com/redirect?code=secret-redirect\n');
    stderr('Device code: ABCD-EFGH\n\x1b[31mCould not connect to the provider.\x1b[0m\n');
    process.exitCode = 1;
  } else {
    fs.writeFileSync(path.join(home, 'fake-logged-in'), '');
    stdout(`Signed in as ${agent}@example.test\n`);
  }
}
