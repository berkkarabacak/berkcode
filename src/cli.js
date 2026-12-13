// Administration commands for the web version, run on the server, for example:
//   docker exec -it agent-runner node src/cli.js set-password   asks for a new sign-in password (typing stays hidden)
//   docker exec agent-runner node src/cli.js new-password       makes a new easy-to-say password and saves it in
//                                                               data/initial-password.txt (never printed)
// Both set the main owner's password and sign everybody out. The running app reads the password from the shared database.
//   docker exec agent-runner node src/cli.js people                lists accounts, never password hashes
//   docker exec agent-runner node src/cli.js make-owner <email>    makes an existing account an owner
//   docker exec agent-runner node src/cli.js busy               how many agent sessions are working right now, plus 1
//                                                               while a backup is restored
import { getSetting, pauseNewWork, resumeNewWork } from './settings.js';
import fs from 'node:fs';
import readline from 'node:readline';
import { ensureOwner, setPassword, newPassword, normalizeEmail, userByEmail, MIN_PASSWORD_LENGTH } from './auth.js';
import { db } from './db.js';
import { RESTORE_MARK, RUNTIME_INFO } from './paths.js';

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (text) => {
      if (text.includes(question)) rl.output.write(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.replace(/\r?\n$/, '');
}

/** True while the app (another process) restores a backup: its mark holds the number of a process that still runs. */
function liveProcess(file) {
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { pid } = info;
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); } catch (error) {
      if (error.code !== 'EPERM') return null;
    }
    return info;
  } catch (err) {
    return null;
  }
}

async function main() {
  const command = process.argv[2];
  if (['new-password', 'set-password', 'people', 'make-owner'].includes(command)) ensureOwner();
  if (command === 'new-password') {
    const file = newPassword();
    console.log(`A new sign-in password was saved in ${file}. Everybody has been signed out.`);
    return 0;
  }
  if (command === 'set-password') {
    let password;
    if (process.stdin.isTTY) {
      password = await askHidden(`New sign-in password (at least ${MIN_PASSWORD_LENGTH} characters): `);
      if ((await askHidden('The same password again: ')) !== password) {
        console.error('The two passwords are different. Nothing was changed.');
        return 1;
      }
    } else {
      password = await readStdin();
    }
    setPassword(password);
    console.log('The sign-in password was changed. Everybody has been signed out.');
    return 0;
  }
  if (command === 'people') {
    for (const person of db.prepare('SELECT id, role, email, last_sign_in_at FROM users ORDER BY id').all()) {
      console.log(`${person.id}\t${person.role}\t${person.email ?? 'no email yet'}\t${person.last_sign_in_at ?? 'never signed in'}`);
    }
    return 0;
  }
  if (command === 'make-owner') {
    const email = normalizeEmail(process.argv[3]);
    const person = userByEmail(email);
    if (!email || !person) {
      console.error('No account has that email address.');
      return 1;
    }
    db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(person.id);
    console.log(`${email} is now an owner.`);
    return 0;
  }
  if (command === 'pause-new-work' || command === 'resume-new-work') {
    if (command === 'pause-new-work') pauseNewWork(Date.now(), Number(process.argv[3]));
    else resumeNewWork();
    return 0;
  }
  if (command === 'agent-check') {
    db.exec('PRAGMA query_only = ON');
    const { checkAgents } = await import('./agentCheck.js');
    return checkAgents(process.argv.slice(3));
  }
  if (command === 'busy') {
    const app = liveProcess(RUNTIME_INFO);
    const age = Date.now() - Date.parse(getSetting('heartbeat'));
    const alive = app || (age >= 0 && age < 120_000);
    const count = alive ? db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status = 'running' AND started_at >= ?").get(app?.startedAt ?? '').n : 0;
    console.log(count + (liveProcess(RESTORE_MARK) ? 1 : 0));
    return 0;
  }
  console.log('Usage: node src/cli.js set-password | new-password | people | make-owner <email> | busy | pause-new-work | resume-new-work | agent-check [--changed] [agent ...]');
  return command ? 1 : 0;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error(err.message);
} finally {
  db.close();
}
process.exit(code);
