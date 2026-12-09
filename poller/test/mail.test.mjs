import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { sendMail, buildMessage } from '../mail.mjs';

/** A tiny scripted SMTP server (no TLS) that records what the client sends. */
function fakeServer({ authOk = true } = {}) {
  const seen = [];
  const server = net.createServer((sock) => {
    let buf = '', inData = false, data = '';
    sock.write('220 fake.test ESMTP ready\r\n');
    sock.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; seen.push({ data }); sock.write('250 2.0.0 queued\r\n'); } else data += `${line}\r\n`;
          continue;
        }
        seen.push(line);
        if (/^EHLO/.test(line)) sock.write('250-fake.test\r\n250-SIZE 1000000\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH PLAIN/.test(line)) sock.write(authOk ? '235 2.7.0 Accepted\r\n' : '535-5.7.8 Username and Password not accepted for me@x.test\r\n535 5.7.8 see help\r\n');
        else if (/^MAIL FROM/.test(line) || /^RCPT TO/.test(line)) sock.write('250 OK\r\n');
        else if (line === 'DATA') { inData = true; sock.write('354 go ahead\r\n'); }
        else if (line === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('502 unknown\r\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

test('sendMail speaks SMTP: EHLO, AUTH PLAIN, envelope, DATA, QUIT', async () => {
  const { server, seen, port } = await fakeServer();
  try {
    const r = await sendMail({
      host: '127.0.0.1', port, secure: false, starttls: false, user: 'me@x.test', pass: 's3cret',
      to: 'a@x.test, b@x.test', subject: '2 numbers moved to spam risk — IS', text: 'hello\n.dot line', html: '<p>hi</p>',
    });
    assert.equal(r.recipients, 2);
    assert.equal(seen[0], 'EHLO call-connectivity');
    assert.equal(seen[1], `AUTH PLAIN ${Buffer.from('\0me@x.test\0s3cret').toString('base64')}`);
    assert.equal(seen[2], 'MAIL FROM:<me@x.test>');
    assert.deepEqual(seen.slice(3, 5), ['RCPT TO:<a@x.test>', 'RCPT TO:<b@x.test>']);
    assert.equal(seen[5], 'DATA');
    const { data } = seen[6];
    assert.match(data, /^From: Caller number monitor <me@x\.test>\r\n/);
    assert.match(data, /\r\nTo: a@x\.test, b@x\.test\r\n/);
    assert.match(data, /\r\nSubject: =\?UTF-8\?B\?/);
    const parts = [...data.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n(?:\r\n)?--/g)].map((m) => Buffer.from(m[1].replace(/\r\n/g, ''), 'base64').toString());
    assert.deepEqual(parts, ['hello\n.dot line', '<p>hi</p>']);
    assert.equal(seen[7], 'QUIT');
  } finally {
    server.close();
  }
});

test('a refused login names the step but never the password, user or recipients', async () => {
  const { server, port } = await fakeServer({ authOk: false });
  try {
    await assert.rejects(
      sendMail({ host: '127.0.0.1', port, secure: false, starttls: false, user: 'me@x.test', pass: 's3cret', to: ['boss@x.test'], subject: 's', text: 't' }),
      (e) => {
        assert.match(e.message, /refused the login/);
        assert.ok(!e.message.includes('s3cret'));
        assert.ok(!e.message.includes('me@x.test'));
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test('missing settings fail fast', async () => {
  await assert.rejects(sendMail({ host: 'x', user: '', to: [] }), /incomplete/);
});

test('buildMessage strips header injection attempts', () => {
  const m = buildMessage({ from: 'me@x.test', to: ['a@x.test\r\nBcc: evil@x.test'], subject: 'hi\r\nBcc: evil@x.test', text: 't' });
  assert.ok(!/\r\nBcc:/i.test(m));
});
