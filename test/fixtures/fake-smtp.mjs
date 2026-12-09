// A fake mail server for the tests, on this machine only: SMTP with STARTTLS when it has a certificate, AUTH PLAIN and
// LOGIN, and every message it took, decoded. Nothing leaves the machine.
import net from 'node:net';
import tls from 'node:tls';

function decode({ from, to, lines, secure, user }) {
  const raw = lines.join('\r\n');
  const split = raw.indexOf('\r\n\r\n');
  const headers = {};
  for (const line of raw.slice(0, split).split('\r\n')) {
    const colon = line.indexOf(':');
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  const body = raw.slice(split + 4);
  const subject = String(headers.subject ?? '').replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (all, text) => Buffer.from(text, 'base64').toString('utf8'));
  const text = /base64/i.test(headers['content-transfer-encoding'] ?? '')
    ? Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') : body;
  return { from, to, headers, subject, text, raw, secure, user };
}

/**
 * Starts the server. `user` and `pass` are the only account it takes; `cert` and `key` turn on STARTTLS; `auth` lists the
 * sign-in methods it offers; `rejectRcpt` is an address it refuses. With `echo` its refusals repeat what was sent, as
 * some servers do: the AUTH string, the password line or the address.
 */
export async function startFakeSmtp({ user = 'mailer@example.com', pass = 'abcdefghijklmnop', cert = null, key = null, auth = ['PLAIN', 'LOGIN'], rejectRcpt = null, echo = false } = {}) {
  const messages = [];
  const commands = [];
  const sockets = new Set();
  const context = cert ? tls.createSecureContext({ cert, key }) : null;
  const server = net.createServer((plain) => {
    sockets.add(plain);
    plain.on('close', () => sockets.delete(plain));
    let socket = plain;
    let buffer = '';
    let mode = 'command';
    let message = null;
    let signedIn = '';
    let secure = false;
    let loginUser = '';
    const send = (line) => socket.write(`${line}\r\n`);
    const accept = (name, password, said) => {
      signedIn = name === user && password === pass ? name : '';
      send(signedIn ? '235 2.7.0 Accepted' : `535 5.7.8 Username and Password not accepted${echo ? ` for ${said}` : ''}`);
    };
    function handle(line) {
      if (mode === 'login-user') {
        loginUser = Buffer.from(line, 'base64').toString('utf8');
        mode = 'login-pass';
        return send('334 UGFzc3dvcmQ6');
      }
      if (mode === 'login-pass') {
        mode = 'command';
        return accept(loginUser, Buffer.from(line, 'base64').toString('utf8'), line);
      }
      const [verb, ...rest] = line.split(' ');
      const argument = rest.join(' ');
      commands.push(verb.toUpperCase());
      switch (verb.toUpperCase()) {
        case 'EHLO':
          return socket.write(`250-fake.example.test\r\n${context && !secure ? '250-STARTTLS\r\n' : ''}${auth.length ? `250-AUTH ${auth.join(' ')}\r\n` : ''}250 8BITMIME\r\n`);
        case 'STARTTLS': {
          if (!context || secure) return send('454 4.7.0 TLS not available');
          send('220 2.0.0 Ready to start TLS');
          socket.off('data', onData);
          const secured = new tls.TLSSocket(socket, { isServer: true, secureContext: context });
          secured.on('data', onData);
          secured.on('error', () => {});
          socket = secured;
          secure = true;
          buffer = '';
          return undefined;
        }
        case 'AUTH': {
          const [method, initial] = argument.split(' ');
          if (method.toUpperCase() === 'PLAIN' && auth.includes('PLAIN')) {
            const [, name, password] = Buffer.from(initial ?? '', 'base64').toString('utf8').split('\0');
            return accept(name, password, line);
          }
          if (method.toUpperCase() === 'LOGIN' && auth.includes('LOGIN')) {
            mode = 'login-user';
            return send('334 VXNlcm5hbWU6');
          }
          return send('504 5.5.4 Unrecognized authentication type');
        }
        case 'MAIL':
          if (!signedIn) return send('530 5.7.0 Authentication Required');
          message = { from: /<(.*)>/.exec(argument)?.[1], to: [], lines: [], secure, user: signedIn };
          return send('250 2.1.0 OK');
        case 'RCPT': {
          const to = /<(.*)>/.exec(argument)?.[1];
          if (to === rejectRcpt) {
            return send(echo ? `550 5.1.1 <${to}>: Recipient address rejected: User unknown` : '550 5.1.1 The email account that you tried to reach does not exist');
          }
          message.to.push(to);
          return send('250 2.1.5 OK');
        }
        case 'DATA':
          mode = 'data';
          return send('354 Go ahead');
        case 'QUIT':
          send('221 2.0.0 Bye');
          return socket.end();
        default:
          return send('502 5.5.1 Unrecognized command');
      }
    }
    function onData(chunk) {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (mode !== 'data') {
          handle(line);
          continue;
        }
        if (line === '.') {
          mode = 'command';
          messages.push(decode(message));
          message = null;
          send('250 2.0.0 OK queued');
        } else {
          message.lines.push(line.startsWith('..') ? line.slice(1) : line);
        }
      }
    }
    plain.on('data', onData);
    plain.on('error', () => {});
    send('220 fake.example.test ESMTP ready');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    messages,
    commands,
    /** Waits until the server has `count` messages (the app sends some emails after it answered). */
    async waitFor(count, timeoutMs = 10_000) {
      const until = Date.now() + timeoutMs;
      while (messages.length < count) {
        if (Date.now() > until) throw new Error(`Only ${messages.length} of ${count} emails arrived.`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return messages[count - 1];
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
