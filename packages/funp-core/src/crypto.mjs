/**
 * Cryptographic primitives for FUNP, built on Node's audited OpenSSL bindings.
 *
 *  - X25519 key agreement      (node:crypto DiffieHellman, Curve25519)
 *  - Ed25519 signatures        (node:crypto sign/verify, null digest)
 *  - ChaCha20-Poly1305 AEAD    (node:crypto, RFC 8439)
 *  - SHA-256 / HMAC-SHA-256 / HKDF (RFC 5869)
 *
 * Nothing here is home-grown crypto: we only wire standard primitives together
 * following the Noise Protocol Framework (see noise.mjs).
 */
import crypto from 'node:crypto';

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

export const b64u = {
  enc: (buf) => Buffer.from(buf).toString('base64url'),
  dec: (str) => Buffer.from(str, 'base64url'),
};
export const hex = {
  enc: (buf) => Buffer.from(buf).toString('hex'),
  dec: (str) => Buffer.from(str, 'hex'),
};

export function toU8(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return Buffer.from(String(input), 'utf8');
}

// ---------------------------------------------------------------------------
// Hashing / KDF
// ---------------------------------------------------------------------------

/**
 * @param {Buffer} a
 * @param {Buffer} b
 * @param {string|Buffer} info
 * @param {number} length
 * @returns {Buffer}
 */
export function hkdf(a, b, info, length) {
  return Buffer.from(crypto.hkdfSync('sha256', a, b, info, length));
}

export const sha256 = (data) => crypto.createHash('sha256').update(toU8(data)).digest();
export const hmacSha256 = (key, data) =>
  crypto.createHmac('sha256', toU8(key)).update(toU8(data)).digest();

/** Cryptographically secure random bytes. */
export const randomBytes = (n) => crypto.randomBytes(n);

/** Random 128-bit id encoded as base64url (22 chars). */
export function randomId(prefix = '') {
  return prefix + crypto.randomBytes(9).toString('base64url');
}

// ---------------------------------------------------------------------------
// X25519
// ---------------------------------------------------------------------------

/**
 * Create an X25519 key pair.
 * @returns {{priv: Buffer, pub: Buffer}}
 */
export function genX25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const priv = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  return { priv, pub };
}

/**
 * X25519 Diffie-Hellman.
 * @param {Buffer} priv 32-byte private scalar
 * @param {Buffer} pub 32-byte peer public key
 * @returns {Buffer} 32-byte shared secret
 */
export function dh(priv, pub) {
  if (!Buffer.isBuffer(priv) || priv.length !== 32) throw new Error('x25519: bad private key');
  if (!Buffer.isBuffer(pub) || pub.length !== 32) throw new Error('x25519: bad public key');
  const privateKey = crypto.createPrivateKey({
    key: { kty: 'OKP', crv: 'X25519', d: b64u.enc(priv), x: b64u.enc(x25519PubFromPriv(priv)) },
    format: 'jwk',
  });
  const publicKey = crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'X25519', x: b64u.enc(pub) },
    format: 'jwk',
  });
  return crypto.diffieHellman({ privateKey, publicKey });
}

// Cache public keys derived from private scalars (needed to build a JWK private key).
const pubCache = new Map();
function x25519PubFromPriv(priv) {
  const key = priv.toString('hex');
  let pub = pubCache.get(key);
  if (!pub) {
    // PKCS#8 DER for X25519 private key: fixed prefix || 32-byte scalar
    const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
    const k = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, priv]), format: 'der', type: 'pkcs8' });
    pub = Buffer.from(crypto.createPublicKey(k).export({ format: 'jwk' }).x, 'base64url');
    if (pubCache.size > 256) pubCache.clear();
    pubCache.set(key, pub);
  }
  return pub;
}

/** Derive the 32-byte X25519 public key from a private scalar. */
export function x25519Public(priv) {
  return x25519PubFromPriv(priv);
}

// ---------------------------------------------------------------------------
// Ed25519
// ---------------------------------------------------------------------------

/**
 * Create an Ed25519 signing key pair.
 * @returns {{priv: Buffer, pub: Buffer}}
 */
export function genEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const priv = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  return { priv, pub };
}

const ED_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function edPrivateKeyObject(priv) {
  return crypto.createPrivateKey({ key: Buffer.concat([ED_PKCS8_PREFIX, priv]), format: 'der', type: 'pkcs8' });
}
function edPublicKeyObject(pub) {
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u.enc(pub) }, format: 'jwk' });
}

export function edPublicFromPrivate(priv) {
  return Buffer.from(crypto.createPublicKey(edPrivateKeyObject(priv)).export({ format: 'jwk' }).x, 'base64url');
}

/**
 * Sign a message with Ed25519.
 * @param {Buffer} priv 32-byte seed
 * @param {Buffer|string} message
 * @returns {Buffer} 64-byte signature
 */
export function sign(priv, message) {
  return crypto.sign(null, toU8(message), edPrivateKeyObject(priv));
}

/**
 * Verify an Ed25519 signature. Never throws.
 */
export function verify(pub, message, signature) {
  try {
    if (!pub || pub.length !== 32 || !signature || signature.length !== 64) return false;
    return crypto.verify(null, toU8(message), edPublicKeyObject(pub), toU8(signature));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// ChaCha20-Poly1305 AEAD
// ---------------------------------------------------------------------------

const AEAD_TAG = 16;

/**
 * @param {Buffer} key 32 bytes
 * @param {number} nonce 64-bit Noise nonce counter
 * @param {Buffer} plaintext
 * @returns {Buffer} ciphertext || 16-byte tag
 */
export function aeadEncrypt(key, nonce, plaintext) {
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, noiseNonce(nonce), { authTagLength: AEAD_TAG });
  const out = Buffer.concat([cipher.update(toU8(plaintext)), cipher.final()]);
  return Buffer.concat([out, cipher.getAuthTag()]);
}

/**
 * @param {Buffer} key 32 bytes
 * @param {number} nonce 64-bit Noise nonce counter
 * @param {Buffer} ciphertext
 * @returns {Buffer} plaintext (throws on authentication failure)
 */
export function aeadDecrypt(key, nonce, ciphertext) {
  if (ciphertext.length < AEAD_TAG) throw new Error('aead: ciphertext too short');
  const body = ciphertext.subarray(0, ciphertext.length - AEAD_TAG);
  const tag = ciphertext.subarray(ciphertext.length - AEAD_TAG);
  const decipher = crypto.createDecipheriv('chacha20-poly1305', key, noiseNonce(nonce), { authTagLength: AEAD_TAG });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/** Noise nonce: 4 zero bytes || 64-bit little-endian counter (RFC 8439 96-bit nonce). */
function noiseNonce(n) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(BigInt(n), 4);
  return nonce;
}
