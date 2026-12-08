import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveKey, exportKey, importKey, seal, open } from '../../web/lib/crypto.js';

test('sealed snapshot opens with the same passphrase', async () => {
  const key = await deriveKey('correct horse battery staple');
  const value = { numbers: [{ exo_phone: '08000000101', status: 'HEALTHY' }], note: 'ünïcødé ✓' };
  const env = await seal(key, value, '2026-12-08T06:00:00.000Z');
  assert.equal(env.v, 1);
  assert.equal(env.at, '2026-12-08T06:00:00.000Z');
  assert.ok(!JSON.stringify(env).includes('08000000101'), 'number must not appear in the clear');
  assert.deepEqual(await open(key, env), value);
});

test('wrong passphrase is rejected', async () => {
  const env = await seal(await deriveKey('right'), { a: 1 });
  await assert.rejects(open(await deriveKey('wrong'), env));
});

test('tampered ciphertext is rejected', async () => {
  const key = await deriveKey('p');
  const env = await seal(key, { a: 1 });
  const bytes = Buffer.from(env.ct, 'base64');
  bytes[0] ^= 1;
  await assert.rejects(open(key, { ...env, ct: bytes.toString('base64') }));
});

test('exported key (remember on this device) opens the snapshot', async () => {
  const key = await deriveKey('p', { extractable: true });
  const env = await seal(key, { big: 'x'.repeat(200_000) });
  const again = await importKey(await exportKey(key));
  assert.equal((await open(again, env)).big.length, 200_000);
});
