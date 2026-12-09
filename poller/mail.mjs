// Minimal SMTP sender for the alert e-mail: no dependencies, works with Gmail / Google Workspace,
// Outlook, Zoho or any provider that offers SMTP with a password (for Gmail, an app password).
// Port 465 = TLS from the start; any other port = plain connection upgraded with STARTTLS.
// Errors never include the password, the username or the recipients (the repository and its logs are public).

import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const wrap76 = (s) => s.replace(/.{1,76}/g, '$&\r\n');
const encodeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const clean = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

/** A complete RFC 5322 message: plain text plus an HTML alternative, both base64 (no dot-stuffing issues). */
export function buildMessage({ from, fromName = 'Caller number monitor', to, subject, text, html, date = new Date() }) {
  const boundary = `cc_${randomUUID().replace(/-/g, '')}`;
  const domain = clean(from).split('@')[1] || 'localhost';
  const head = [
    `From: ${encodeWord(fromName)} <${clean(from)}>`,
    `To: ${to.map(clean).join(', ')}`,
    `Subject: ${encodeWord(clean(subject))}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type, body) => [
    `--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', wrap76(b64(body)),
  ].join('\r\n');
  return [...head, '', part('text/plain', text || ''), part('text/html', html || `<pre>${text || ''}</pre>`), `--${boundary}--`, ''].join('\r\n');
}

/** Reads SMTP replies (multi-line aware) from a socket that can be swapped for its TLS upgrade. */
function replies(timeoutMs) {
  let buf = '', lines = [], waiter = null, failure = null, sock = null;
  const settle = () => {
    if (!waiter) return;
    if (failure) { const w = waiter; waiter = null; w.reject(failure); return; }
    const end = lines.findIndex((l) => /^\d{3}(?: |$)/.test(l));
    if (end < 0) return;
    const got = lines.splice(0, end + 1);
    const w = waiter; waiter = null;
    clearTimeout(w.timer);
    w.resolve({ code: Number(got[end].slice(0, 3)), text: got.join(' | ') });
  };
  const onData = (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    settle();
  };
  const onError = (e) => { failure = e; settle(); };
  const onClose = () => { failure ||= new Error('connection closed by the mail server'); settle(); };
  return {
    attach(s) {
      if (sock) { sock.removeListener('data', onData); sock.removeListener('error', onError); sock.removeListener('close', onClose); }
      sock = s;
      s.on('data', onData); s.on('error', onError); s.on('close', onClose);
    },
    next() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiter = null; reject(new Error('mail server timed out')); }, timeoutMs);
        waiter = { resolve, reject, timer };
        settle();
      });
    },
    get socket() { return sock; },
  };
}

/**
 * Send one message. opts: host, port (465), user, pass, from (defaults to user), to (array), subject,
 * text, html. Test-only: secure / starttls override the port-based defaults.
 */
export async function sendMail(opts) {
  const { host, port = 465, user, pass, subject, text, html, timeoutMs = 30_000 } = opts;
  const from = opts.from || user;
  const to = (Array.isArray(opts.to) ? opts.to : String(opts.to || '').split(',')).map((s) => s.trim()).filter(Boolean);
  if (!host || !from || !to.length) throw new Error('mail settings incomplete (host, sender and at least one recipient are needed)');
  const secure = opts.secure ?? port === 465;
  const starttls = opts.starttls ?? !secure;
  const secrets = [pass, user, from, ...to].filter(Boolean);
  const redact = (s) => secrets.reduce((acc, x) => acc.split(x).join('***'), String(s)).slice(0, 200);

  const r = replies(timeoutMs);
  const raw = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
  r.attach(raw);
  const send = (line) => r.socket.write(`${line}\r\n`);
  const expect = async (step, ok) => {
    const res = await r.next();
    if (!ok.includes(res.code)) throw new Error(`mail server refused ${step}: ${redact(res.text)}`);
    return res;
  };

  try {
    if (secure) await once(raw, 'secureConnect');
    await expect('the connection', [220]);
    send('EHLO call-connectivity');
    let ehlo = await expect('EHLO', [250]);
    if (starttls) {
      if (!/STARTTLS/i.test(ehlo.text)) throw new Error('mail server does not offer STARTTLS on this port; use port 465');
      send('STARTTLS');
      await expect('STARTTLS', [220]);
      const secured = tls.connect({ socket: raw, servername: host });
      r.attach(secured);
      await once(secured, 'secureConnect');
      send('EHLO call-connectivity');
      ehlo = await expect('EHLO', [250]);
    }
    if (user) {
      send(`AUTH PLAIN ${b64(`\0${user}\0${pass || ''}`)}`);
      await expect('the login (check SMTP_USER / SMTP_PASS; Gmail needs an app password)', [235]);
    }
    send(`MAIL FROM:<${clean(from)}>`);
    await expect('the sender', [250]);
    for (const rcpt of to) { send(`RCPT TO:<${clean(rcpt)}>`); await expect('a recipient', [250, 251]); }
    send('DATA');
    await expect('DATA', [354]);
    const msg = buildMessage({ from, to, subject, text, html }).replace(/\r\n\./g, '\r\n..');
    r.socket.write(`${msg}\r\n.\r\n`);
    await expect('the message', [250]);
    send('QUIT');
    await r.next().catch(() => {});
    return { recipients: to.length };
  } finally {
    r.socket.destroy();
  }
}
