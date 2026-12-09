// The SMTP client of the web version's email (src/mail.js), against a fake mail server on this machine. No real network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { MailError, buildMessage, isLoopbackHost, sendMail, validMailAddress } from '../src/mail.js';
import { startFakeSmtp } from './fixtures/fake-smtp.mjs';
import { selfSignedCertificate } from './fixtures/test-cert.mjs';

const { cert, key } = selfSignedCertificate();
const servers = [];
after(async () => {
  for (const server of servers) await server.close();
});
async function fake(options) {
  const server = await startFakeSmtp(options);
  servers.push(server);
  return server;
}
const config = (server, extra = {}) => ({
  host: '127.0.0.1', port: server.port, user: 'mailer@example.com', password: 'abcdefghijklmnop', from: 'mailer@example.com', ...extra,
});
const message = { to: 'alex@example.com', subject: 'Hello', text: 'One line.\n.A line that starts with a dot.\n' };

test('STARTTLS: the certificate is checked, the password goes only over TLS and the message arrives intact', async () => {
  const server = await fake({ cert, key });
  await sendMail(config(server), { ...message, subject: 'Subcrew’s test — ok' }, { tlsOptions: { ca: cert } });
  assert.equal(server.messages.length, 1);
  const [sent] = server.messages;
  assert.equal(sent.secure, true, 'the message went over TLS');
  assert.equal(sent.user, 'mailer@example.com');
  assert.equal(sent.from, 'mailer@example.com');
  assert.deepEqual(sent.to, ['alex@example.com']);
  assert.equal(sent.subject, 'Subcrew’s test — ok');
  assert.equal(sent.text, 'One line.\r\n.A line that starts with a dot.\r\n');
  assert.match(sent.headers.from, /^Subcrew <mailer@example\.com>$/);
  assert.match(sent.headers['message-id'], /^<[0-9a-f-]+@example\.com>$/);
  // EHLO is said again after STARTTLS, and AUTH comes only after it.
  assert.deepEqual(server.commands.slice(0, 4), ['EHLO', 'STARTTLS', 'EHLO', 'AUTH']);
});

test('an untrusted certificate stops the email before any password is sent', async () => {
  const server = await fake({ cert, key });
  await assert.rejects(sendMail(config(server), message), (error) => error instanceof MailError && /certificate .* could not be checked/.test(error.message));
  assert.equal(server.messages.length, 0);
  assert.ok(!server.commands.includes('AUTH'));
});

test('without STARTTLS no password is sent, except to this same machine', async () => {
  const server = await fake();
  await assert.rejects(sendMail(config(server), message, { trustLoopback: false }),
    /does not offer a secure connection \(STARTTLS\) on port \d+\. Subcrew sends no password without one\./);
  assert.ok(!server.commands.includes('AUTH'));
  await sendMail(config(server), message);
  assert.equal(server.messages.length, 1);
  assert.equal(server.messages[0].secure, false);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('smtp.gmail.com'), false);
});

test('a wrong app password and a refused address give plain words, never the password', async () => {
  const server = await fake({ rejectRcpt: 'nobody@example.com' });
  await assert.rejects(sendMail(config(server, { password: 'wrong-app-password' }), message), (error) => {
    assert.match(error.message, /did not accept the user name and password \(535/);
    assert.doesNotMatch(error.message, /wrong-app-password/);
    return true;
  });
  await assert.rejects(sendMail(config(server), { ...message, to: 'nobody@example.com' }), (error) => {
    assert.equal(error.message, 'Giving the recipient failed: the mail server answered 550 5.1.1 The email account that you tried to reach does not exist.');
    return true;
  });
  assert.equal(server.messages.length, 0);
});

test('a server that repeats what it was sent: the error holds neither the AUTH string, the password nor the address', async () => {
  const wrong = 'wrong-app-password';
  const plain = Buffer.from(`\0mailer@example.com\0${wrong}`).toString('base64');
  const notIn = (error, ...texts) => {
    for (const text of texts) assert.ok(!error.message.toLowerCase().includes(text.toLowerCase()), `${error.message} holds ${text}`);
    return true;
  };
  const echoing = await fake({ rejectRcpt: 'nobody@example.com', echo: true });
  await assert.rejects(sendMail(config(echoing, { password: wrong }), message), (error) => {
    assert.equal(error.message, 'The mail server did not accept the user name and password (535 5.7.8 Username and Password not accepted for AUTH PLAIN [hidden]).');
    return notIn(error, plain, wrong);
  });
  await assert.rejects(sendMail(config(echoing), { ...message, to: 'nobody@example.com' }), (error) => {
    assert.equal(error.message, 'Giving the recipient failed: the mail server answered 550 5.1.1 <the recipient>: Recipient address rejected: User unknown.');
    return notIn(error, 'nobody@example.com');
  });
  // AUTH LOGIN sends the password on a line of its own, in base64.
  const login = await fake({ auth: ['LOGIN'], echo: true });
  await assert.rejects(sendMail(config(login, { password: wrong }), message), (error) => {
    assert.equal(error.message, 'The mail server did not accept the user name and password (535 5.7.8 Username and Password not accepted for [hidden]).');
    return notIn(error, Buffer.from(wrong).toString('base64'), wrong);
  });
  // Repeated cut short, the AUTH string still goes; so does the address in another case.
  const cut = await rawServer({
    onLine(line, socket) {
      if (line.startsWith('EHLO')) socket.write('250-raw.example.test\r\n250 AUTH PLAIN\r\n');
      else if (line.startsWith('AUTH')) socket.write(`535 5.7.8 Cannot use ${line.slice(0, 24)}\r\n`);
      else socket.write('500 Unexpected\r\n');
    },
  });
  await assert.rejects(sendMail(config(cut), message), (error) => {
    assert.equal(error.message, 'The mail server did not accept the user name and password (535 5.7.8 Cannot use AUTH PLAIN [hidden]).');
    return notIn(error, Buffer.from('\0mailer@example.com\0abcdefghijklmnop').toString('base64').slice(0, 13));
  });
  const shouting = await rawServer({
    onLine(line, socket) {
      const command = line.split(/[ :]/)[0].toUpperCase();
      if (command === 'RCPT') socket.write(`550 5.1.1 ${line.slice(8).toUpperCase()} is unknown here\r\n`);
      else socket.write({ EHLO: '250-raw.example.test\r\n250 AUTH PLAIN\r\n', AUTH: '235 2.7.0 Accepted\r\n', MAIL: '250 OK\r\n' }[command] ?? '500 Unexpected\r\n');
    },
  });
  await assert.rejects(sendMail(config(shouting), message), (error) => {
    assert.equal(error.message, 'Giving the recipient failed: the mail server answered 550 5.1.1 <the recipient> is unknown here.');
    return notIn(error, 'alex@example.com');
  });
});

test('AUTH LOGIN is used when the server does not offer PLAIN', async () => {
  const server = await fake({ auth: ['LOGIN'] });
  await sendMail(config(server), message);
  assert.equal(server.messages[0].user, 'mailer@example.com');
});

test('a closed port and bad addresses are refused before anything is sent', async () => {
  const server = await fake();
  const port = server.port;
  await server.close();
  servers.splice(servers.indexOf(server), 1);
  await assert.rejects(sendMail(config({ port }), message), /refused the connection/);
  await assert.rejects(sendMail(config({ port }, { from: 'not an address' }), message), /Enter a From address/);
  await assert.rejects(sendMail(config({ port }), { ...message, to: 'alex@example.com>\r\nRCPT TO:<eve@example.com' }), /plain addresses/);
  assert.equal(validMailAddress('alex@example.com'), true);
  assert.equal(validMailAddress('alex@example'), false);
  assert.equal(validMailAddress('a b@example.com'), false);
});

test('the message has one short header line each and a base64 body', () => {
  const text = buildMessage({ from: 'a@example.com', to: 'b@example.com', subject: 'Line\r\nBcc: eve@example.com', text: 'é'.repeat(200) });
  const [head, body] = text.split('\r\n\r\n');
  assert.doesNotMatch(head, /^Bcc:/m, 'a subject cannot add a header');
  assert.match(head, /^Subject: Line Bcc: eve@example\.com$/m);
  assert.match(head, /^Content-Transfer-Encoding: base64$/m);
  for (const line of body.split('\r\n')) assert.ok(line.length <= 76, line);
  assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), 'é'.repeat(200));
});


/**
 * A bare mail server for the cases the fake can't play: `onLine(line, socket, state)` answers each command line, and
 * `onConnect(socket)` replaces the greeting. Listens on `host` (127.0.0.1 unless given).
 */
async function rawServer({ onLine = () => {}, onConnect = (socket) => socket.write('220 raw.example.test ready\r\n'), host = '127.0.0.1' } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const state = { data: false };
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        onLine(line, socket, state);
      }
    });
    onConnect(socket);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const close = () => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  servers.push({ close });
  return { port: server.address().port };
}

test('a reply slipped in with the STARTTLS answer stops the email before the secure connection and any password', async () => {
  const seen = [];
  const server = await rawServer({
    onLine(line, socket) {
      seen.push(line.split(' ')[0]);
      if (line.startsWith('EHLO')) socket.write('250-raw.example.test\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n');
      // Someone in between adds a reply that the client would otherwise read as the first one over TLS.
      else if (line === 'STARTTLS') socket.write('220 Go ahead\r\n250 2.7.0 Slipped in before TLS\r\n');
      else socket.write('500 Unexpected\r\n');
    },
  });
  await assert.rejects(sendMail(config(server), message, { tlsOptions: { ca: cert } }),
    /The mail server 127\.0\.0\.1 sent more than it should before the secure connection\./);
  assert.deepEqual(seen, ['EHLO', 'STARTTLS'], 'nothing after it, no password');
});

test('a mail server that sends a little now and then, but never a whole answer, is given up on', async () => {
  const server = await rawServer({
    onConnect(socket) {
      const timer = setInterval(() => socket.write('220-still getting ready\r\n'), 40);
      socket.on('close', () => clearInterval(timer));
    },
  });
  const started = Date.now();
  await assert.rejects(sendMail(config(server), message, { timeoutMs: 5000, totalMs: 400 }),
    (error) => error instanceof MailError && error.message === 'The mail server 127.0.0.1 took too long.');
  assert.ok(Date.now() - started < 4000, 'long before the silence limit');
});

test('a mail server written as [::1] is reached at that address', async (t) => {
  let server;
  const commands = [];
  try {
    server = await rawServer({
      host: '::1',
      onLine(line, socket, state) {
        if (state.data) {
          if (line === '.') {
            state.data = false;
            socket.write('250 2.0.0 Taken\r\n');
          }
          return;
        }
        const command = line.split(/[ :]/)[0].toUpperCase();
        commands.push(command);
        socket.write({ EHLO: '250 raw.example.test\r\n', MAIL: '250 OK\r\n', RCPT: '250 OK\r\n', DATA: '354 Go on\r\n', QUIT: '221 Bye\r\n' }[command] ?? '500 Unexpected\r\n');
        if (command === 'DATA') state.data = true;
      },
    });
  } catch {
    t.skip('this machine has no IPv6 loopback');
    return;
  }
  await sendMail({ host: '[::1]', port: server.port, from: 'mailer@example.com' }, message);
  assert.deepEqual(commands, ['EHLO', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
  assert.equal(isLoopbackHost('[::1]'), true);
});
