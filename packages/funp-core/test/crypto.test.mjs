import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  aeadDecrypt,
  aeadEncrypt,
  b64u,
  dh,
  edPublicFromPrivate,
  genEd25519,
  genX25519,
  hkdf,
  hmacSha256,
  sha256,
  sign,
  verify,
  x25519Public,
} from '../src/crypto.mjs';
import { Identity, canonicalJSON, verifyByNodeId } from '../src/identity.mjs';

test('ed25519 sign / verify roundtrip and tamper detection', () => {
  const { priv, pub } = genEd25519();
  const msg = Buffer.from('becetti');
  const sig = sign(priv, msg);
  assert.equal(sig.length, 64);
  assert.equal(verify(pub, msg, sig), true);
  assert.equal(verify(pub, Buffer.from('becetti!'), sig), false);
  const badSig = Buffer.from(sig);
  badSig[0] ^= 1;
  assert.equal(verify(pub, msg, badSig), false);
  assert.equal(verify(Buffer.alloc(32, 9), msg, sig), false);
  assert.equal(verify(pub, msg, Buffer.alloc(10)), false);
  assert.equal(edPublicFromPrivate(priv).equals(pub), true);
});

test('x25519 diffie-hellman is symmetric and derives public from private', () => {
  const a = genX25519();
  const b = genX25519();
  assert.equal(x25519Public(a.priv).equals(a.pub), true);
  assert.equal(dh(a.priv, b.pub).equals(dh(b.priv, a.pub)), true);
  const c = genX25519();
  assert.equal(dh(a.priv, b.pub).equals(dh(a.priv, c.pub)), false);
});

test('chacha20-poly1305 aead encrypt/decrypt and authentication failure', () => {
  const key = Buffer.alloc(32, 7);
  const ct = aeadEncrypt(key, 0, Buffer.from('hello'));
  assert.equal(aeadDecrypt(key, 0, ct).toString(), 'hello');
  // wrong nonce
  assert.throws(() => aeadDecrypt(key, 1, ct));
  // wrong key
  assert.throws(() => aeadDecrypt(Buffer.alloc(32, 8), 0, ct));
  // tampered ciphertext
  const tampered = Buffer.from(ct);
  tampered[0] ^= 0xff;
  assert.throws(() => aeadDecrypt(key, 0, tampered));
  // truncated
  assert.throws(() => aeadDecrypt(key, 0, ct.subarray(0, 4)));
});

test('hkdf / hmac / sha256 basics', () => {
  const out = hkdf(Buffer.from('ikm'), Buffer.from('salt'), 'info', 64);
  assert.equal(out.length, 64);
  assert.equal(hkdf(Buffer.from('ikm'), Buffer.from('salt'), 'info', 64).equals(out), true);
  assert.equal(hkdf(Buffer.from('ikm2'), Buffer.from('salt'), 'info', 64).equals(out), false);
  assert.equal(hmacSha256('k', 'm').length, 32);
  assert.equal(sha256('abc').toString('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('identity: deterministic from seed, sign/verify, json roundtrip', () => {
  const identity = Identity.fromSeed(Buffer.alloc(32, 42), 'alice');
  const identity2 = Identity.fromSeed(Buffer.alloc(32, 42), 'alice');
  assert.equal(identity.nodeId, identity2.nodeId);
  assert.equal(identity.x25519.pub.equals(identity2.x25519.pub), true);
  assert.equal(identity.nodeId.length, 43);
  const sig = identity.sign(Buffer.from('data'));
  assert.equal(identity.verify(Buffer.from('data'), sig), true);
  assert.equal(verifyByNodeId(identity.nodeId, Buffer.from('data'), sig), true);
  assert.equal(verifyByNodeId(identity.nodeId, Buffer.from('other'), sig), false);

  const json = JSON.parse(JSON.stringify(identity.toJSON()));
  const restored = Identity.fromJSON(json);
  assert.equal(restored.nodeId, identity.nodeId);
  assert.equal(b64u.enc(restored.x25519.priv), b64u.enc(identity.x25519.priv));
});

test('canonical JSON is key-order independent', () => {
  assert.equal(canonicalJSON({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }), canonicalJSON({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }));
});
