// A small SMTP client for the web version's email (src/signinSettings.js): invite emails, reset and sign-in links and the
// owner's test email. It sends one plain-text message per connection, over STARTTLS (port 587, as Gmail asks) or TLS
// from the start (port 465), and signs in with AUTH PLAIN or LOGIN. Without TLS it talks only to this same machine, so a
// password never crosses the network unencrypted. Its errors carry the mail server's own words, but never the password
// or the AUTH strings it goes in (a server may repeat a command), nor the address the email is for.
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const TIMEOUT_MS = 20_000;
const TOTAL_MS = 60_000;
// A plain address such as name@example.com: printable ASCII, one @, a dot after it, nothing SMTP or a header would read.
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export class MailError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MailError';
  }
}

export const validMailAddress = (value) => typeof value === 'string' && value.length <= 254 && ADDRESS.test(value);

/** This same machine: the only place Subcrew talks to without TLS. */
export const isLoopbackHost = (host) => /^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i.test(String(host ?? ''));

/** Host names are checked against the certificate; an IP address has no name to send in the TLS hello. */
const tlsName = (host) => (net.isIP(String(host).replace(/^\[|\]$/g, '')) ? undefined : host);

const oneLine = (text) => String(text ?? '').replace(/[\r\n\t]+/g, ' ').trim();
const encodeHeader = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`);
const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');

/** The whole message: headers, then the text in base64 (so no line of it can end the message early). */
export function buildMessage({ from, fromName = 'Subcrew', to, subject, text, date = new Date() }) {
  const domain = from.split('@')[1];
  const body = base64(String(text ?? '').replace(/\r?\n/g, '\r\n')).replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${encodeHeader(oneLine(fromName))} <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(oneLine(subject))}`,
    `Date: ${date.toUTCString().replace(/GMT$/, '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}

/** Reads the server's replies: "250-…" lines continue a reply, "250 …" ends it. */
class Conversation {
  #buffer = '';
  #lines = [];
  #replies = [];
  #waiting = [];
  #failure = null;
  #socket = null;
  #hidden;

  /** `hidden`: texts the server's words must never carry into an error (see hideIn). */
  constructor(socket, hidden = []) {
    this.#hidden = hidden;
    this.attach(socket);
  }

  attach(socket) {
    this.detach();
    this.#buffer = '';
    this.#lines = [];
    this.#replies = [];
    this.#socket = socket;
    socket.on('data', this.#onData);
    socket.on('error', this.#onError);
    socket.on('close', this.#onClose);
  }

  detach() {
    const socket = this.#socket;
    if (!socket) return;
    socket.off('data', this.#onData);
    socket.off('error', this.#onError);
    socket.off('close', this.#onClose);
    // A late error of a socket nobody listens to any more must not end the app.
    socket.on('error', () => {});
    this.#socket = null;
  }

  #onData = (chunk) => {
    this.#buffer += chunk.toString('latin1');
    for (let end = this.#buffer.indexOf('\n'); end >= 0; end = this.#buffer.indexOf('\n')) {
      const line = this.#buffer.slice(0, end).replace(/\r$/, '');
      this.#buffer = this.#buffer.slice(end + 1);
      this.#lines.push(line);
      if (!/^\d{3}-/.test(line)) {
        const lines = this.#lines;
        this.#lines = [];
        this.#deliver({ code: Number(line.slice(0, 3)) || 0, lines: lines.map((text) => text.slice(4)) });
      }
    }
  };

  #onError = (error) => this.#fail(error);
  #onClose = () => this.#fail(new MailError('The mail server closed the connection.'));

  #fail(error) {
    this.#failure ??= error;
    for (const waiter of this.#waiting.splice(0)) waiter.reject(this.#failure);
  }

  #deliver(reply) {
    const waiter = this.#waiting.shift();
    if (waiter) waiter.resolve(reply);
    else this.#replies.push(reply);
  }

  /** True when nothing more was read than the replies already used. */
  get empty() {
    return !this.#buffer && !this.#lines.length && !this.#replies.length;
  }

  reply() {
    if (this.#replies.length) return Promise.resolve(this.#replies.shift());
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => this.#waiting.push({ resolve, reject }));
  }

  /** Sends one line and waits for the answer. A step whose answer is not one of `codes` fails with `what`. */
  async step(line, codes, what) {
    this.#socket.write(`${line}\r\n`);
    return expect(await this.reply(), codes, what, this.#hidden);
  }
}

const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `text` with each of `hidden` ([text, instead] pairs) replaced, in any case. An empty text is skipped. */
export function hideIn(text, hidden = []) {
  let words = String(text ?? '');
  for (const [secret, instead] of hidden) if (secret) words = words.replace(new RegExp(escapeRegExp(secret), 'gi'), instead);
  return words;
}

/** The server's own words, at most 300 characters. One that repeats an AUTH PLAIN command, even cut short, loses its string. */
const said = (reply, hidden) => hideIn(reply.lines.filter(Boolean).join(' '), hidden)
  .replace(/(AUTH\s+PLAIN\s+)[A-Za-z0-9+/]{8,}={0,2}/gi, '$1[hidden]')
  .replace(/\s+/g, ' ').trim().slice(0, 300);

function expect(reply, codes, what, hidden = []) {
  if (codes.includes(reply.code)) return reply;
  const words = said(reply, hidden);
  if (reply.code === 535 || reply.code === 534 || reply.code === 530) {
    throw new MailError(`The mail server did not accept the user name and password (${reply.code}${words ? ` ${words}` : ''}).`);
  }
  throw new MailError(`${what} failed: the mail server answered ${reply.code || 'something unexpected'}${words ? ` ${words}` : ''}.`);
}

function connectError(error, host, port) {
  if (error instanceof MailError) return error;
  const code = error?.code ?? '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new MailError(`The mail server ${host} was not found. Check its name.`);
  if (code === 'ECONNREFUSED') return new MailError(`The mail server ${host}:${port} refused the connection. Check the name and port.`);
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return new MailError(`The mail server ${host}:${port} could not be reached (${code}).`);
  }
  if (/CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|TLS/i.test(code)) return new MailError(`The certificate of the mail server ${host} could not be checked (${code}).`);
  return new MailError(`The mail server ${host}:${port} could not be reached: ${error?.message ?? error}`);
}

/** Waits for a socket to be ready (connected, or its TLS set up); too long a wait or an error rejects. */
function ready(socket, event, timeoutMs, slow) {
  return new Promise((resolve, reject) => {
    const fail = (error) => {
      socket.off('timeout', onTimeout);
      socket.on('error', () => {});
      socket.destroy();
      reject(error);
    };
    const onTimeout = () => fail(new MailError(slow));
    socket.setTimeout(timeoutMs);
    socket.once('timeout', onTimeout);
    socket.once('error', fail);
    socket.once(event, () => {
      socket.off('error', fail);
      socket.off('timeout', onTimeout);
      socket.setTimeout(0);
      resolve(socket);
    });
  });
}

/** Ends the conversation when the server stays silent too long. Returns the way to stop watching. */
function watch(socket, timeoutMs, host) {
  const onTimeout = () => socket.destroy(new MailError(`The mail server ${host} did not answer in time.`));
  socket.setTimeout(timeoutMs);
  socket.on('timeout', onTimeout);
  return () => {
    socket.setTimeout(0);
    socket.off('timeout', onTimeout);
  };
}

/** The address to connect to: "[::1]" is written with brackets, but connected to without them. */
const address = (host) => String(host).replace(/^\[(.*)\]$/, '$1');

function open({ host, port, secure, tlsOptions, timeoutMs }) {
  const socket = secure
    ? tls.connect({ host: address(host), port, servername: tlsName(host), minVersion: 'TLSv1.2', ...tlsOptions })
    : net.connect({ host: address(host), port });
  return ready(socket, secure ? 'secureConnect' : 'connect', timeoutMs, `The mail server ${host}:${port} did not answer in time.`);
}

/** STARTTLS: the same connection goes on encrypted, with the server's certificate checked against its name. */
function upgrade(plain, { host, tlsOptions, timeoutMs }) {
  const socket = tls.connect({ socket: plain, host: address(host), servername: tlsName(host), minVersion: 'TLSv1.2', ...tlsOptions });
  return ready(socket, 'secureConnect', timeoutMs, `The mail server ${host} did not finish the secure connection in time.`);
}

const extensionsOf = (reply) => reply.lines.slice(1).map((line) => line.trim().toUpperCase());

/**
 * Sends one message. `config` is { host, port, user, password, from }, `message` is { to, subject, text }. Resolves when
 * the server took the message; rejects with a MailError in plain words.
 */
export async function sendMail(config, message, {
  timeoutMs = TIMEOUT_MS, totalMs = TOTAL_MS, tlsOptions = {}, ehloName = 'localhost', trustLoopback = true,
} = {}) {
  const host = String(config.host ?? '').trim();
  const port = Number(config.port);
  const { user = '', password = '', from } = config;
  const { to } = message;
  if (!host) throw new MailError('Enter the mail server.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MailError('Enter a port from 1 to 65535.');
  if (!validMailAddress(from)) throw new MailError('Enter a From address such as name@example.com.');
  if (!validMailAddress(to)) throw new MailError('Subcrew sends email only to plain addresses such as name@example.com.');
  const helo = /^[A-Za-z0-9.-]{1,253}$/.test(ehloName) ? ehloName : 'localhost';
  const implicit = port === 465;
  // Never in an error, so never in a log: the password, the AUTH strings it is sent in, and whom the email is for.
  const plain = base64(`\0${user}\0${password}`);
  const hidden = [
    ...(user || password ? [[plain, '[hidden]'], [base64(password), '[hidden]'], [password, '[hidden]']] : []),
    [to, 'the recipient'],
  ];

  let socket;
  try {
    socket = await open({ host, port, secure: implicit, tlsOptions, timeoutMs });
  } catch (error) {
    throw connectError(error, host, port);
  }
  const talk = new Conversation(socket, hidden);
  let unwatch = watch(socket, timeoutMs, host);
  // A server that sends a little now and then never stays silent long enough for watch(): this ends the send anyway.
  const deadline = setTimeout(() => socket.destroy(new MailError(`The mail server ${host} took too long.`)), totalMs);
  try {
    expect(await talk.reply(), [220], 'Connecting', hidden);
    let hello = await talk.step(`EHLO ${helo}`, [250], 'Saying hello');
    if (!implicit) {
      if (extensionsOf(hello).includes('STARTTLS')) {
        await talk.step('STARTTLS', [220], 'Starting a secure connection');
        // Anything sent with this "220" could be someone in between, pretending to be the server after STARTTLS.
        if (!talk.empty) throw new MailError(`The mail server ${host} sent more than it should before the secure connection.`);
        talk.detach();
        unwatch();
        socket = await upgrade(socket, { host, tlsOptions, timeoutMs });
        talk.attach(socket);
        unwatch = watch(socket, timeoutMs, host);
        hello = await talk.step(`EHLO ${helo}`, [250], 'Saying hello');
      } else if (!(trustLoopback && isLoopbackHost(host))) {
        throw new MailError(`The mail server ${host} does not offer a secure connection (STARTTLS) on port ${port}. Subcrew sends no password without one.`);
      }
    }
    if (user || password) {
      const auth = extensionsOf(hello).find((line) => /^AUTH[ =]/.test(line))?.slice(5).split(/\s+/) ?? [];
      if (auth.includes('PLAIN')) {
        await talk.step(`AUTH PLAIN ${plain}`, [235], 'Signing in');
      } else if (auth.includes('LOGIN')) {
        await talk.step('AUTH LOGIN', [334], 'Signing in');
        await talk.step(base64(user), [334], 'Signing in');
        await talk.step(base64(password), [235], 'Signing in');
      } else {
        throw new MailError('The mail server offers no sign-in that Subcrew knows (AUTH PLAIN or LOGIN).');
      }
    }
    await talk.step(`MAIL FROM:<${from}>`, [250], 'Giving the sender');
    await talk.step(`RCPT TO:<${to}>`, [250, 251], 'Giving the recipient');
    await talk.step('DATA', [354], 'Starting the message');
    const data = buildMessage({ from, to, subject: message.subject, text: message.text }).replace(/^\./gm, '..');
    await talk.step(`${data}.`, [250], 'Sending the message');
    await talk.step('QUIT', [221], 'Saying goodbye').catch(() => {});
  } catch (error) {
    const failure = connectError(error, host, port);
    const words = hideIn(failure.message, hidden);
    throw words === failure.message ? failure : new MailError(words);
  } finally {
    clearTimeout(deadline);
    unwatch();
    talk.detach();
    socket.destroy();
  }
}
