// Encrypted snapshot envelope, shared by the poller (Node 20+) and the dashboard (browser).
//
// The repository and its GitHub Pages site are public, so the snapshot is never published in the clear:
// the JSON is gzipped, then sealed with AES-256-GCM under a key derived (PBKDF2-SHA256) from the team
// passphrase, which lives only in the DASHBOARD_PASSPHRASE secret and in people's heads.
// The salt is fixed and public on purpose: it lets a browser derive the key once and reuse it for
// every refresh. That makes the passphrase the whole of the protection, so use a long random one.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const VERSION = 1;
export const ITERATIONS = 310000;
const SALT = enc.encode('call-connectivity/snapshot/v1');

const subtle = () => globalThis.crypto.subtle;

export async function deriveKey(passphrase, { extractable = false } = {}) {
  const base = await subtle().importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', salt: SALT, iterations: ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt'],
  );
}

export async function exportKey(key) {
  return toB64(new Uint8Array(await subtle().exportKey('raw', key)));
}

export async function importKey(b64) {
  return subtle().importKey('raw', fromB64(b64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function seal(key, value, at = new Date().toISOString()) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plain = await gzip(enc.encode(JSON.stringify(value)));
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, key, plain));
  // `at` (when the snapshot was made) is the only field in the clear, so the page can tell
  // whether anything changed without decrypting.
  return { v: VERSION, alg: 'A256GCM+PBKDF2-SHA256', iter: ITERATIONS, at, iv: toB64(iv), ct: toB64(ct) };
}

/** Throws if the key is wrong or the envelope was tampered with (GCM authentication). */
export async function open(key, envelope) {
  if (!envelope || envelope.v !== VERSION) throw new Error('Unsupported snapshot format');
  const plain = await subtle().decrypt({ name: 'AES-GCM', iv: fromB64(envelope.iv) }, key, fromB64(envelope.ct));
  return JSON.parse(dec.decode(await gunzip(new Uint8Array(plain))));
}

async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}
const gzip = (bytes) => pipe(bytes, new CompressionStream('gzip'));
const gunzip = (bytes) => pipe(bytes, new DecompressionStream('gzip'));

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
