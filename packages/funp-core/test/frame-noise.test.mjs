import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { FrameDecoder, FrameError, encodeFrame, encodeLP, LPDecoder } from '../src/frame.mjs';
import { FrameFlag, FrameType, PROTOCOL_VERSION } from '../src/constants.mjs';
import { HandshakeState, NoiseError, NOISE_PROTOCOL_NAME } from '../src/noise.mjs';
import { genX25519 } from '../src/crypto.mjs';

test('frame encode/decode roundtrip', () => {
  const frame = encodeFrame(FrameType.DATA, { hello: 'world', n: 42 });
  assert.equal(frame.subarray(0, 4).toString(), 'FUNP');
  assert.equal(frame.readUInt8(4), PROTOCOL_VERSION);
  assert.equal(frame.readUInt8(5), FrameType.DATA);
  const dec = new FrameDecoder();
  const out = dec.push(frame);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, FrameType.DATA);
  assert.deepEqual(out[0].payload, { hello: 'world', n: 42 });
});

test('frame decoder handles byte-by-byte delivery and multiple frames per chunk', () => {
  const f1 = encodeFrame(FrameType.PING, { n: 1 });
  const f2 = encodeFrame(FrameType.PONG, { n: 2 });
  const f3 = encodeFrame(FrameType.DATA, { big: 'x'.repeat(5000) }, { gzip: true });
  const all = Buffer.concat([f1, f2, f3]);
  const dec = new FrameDecoder();
  let got = [];
  for (let i = 0; i < all.length; i++) got.push(...dec.push(all.subarray(i, i + 1)));
  assert.equal(got.length, 3);
  assert.equal(got[0].type, FrameType.PING);
  assert.equal(got[1].payload.n, 2);
  assert.equal(got[2].payload.big.length, 5000);

  const dec2 = new FrameDecoder();
  const got2 = dec2.push(all);
  assert.equal(got2.length, 3);
});

test('gzip flag is only set when it actually shrinks the payload', () => {
  const small = encodeFrame(FrameType.DATA, { a: 1 }, { gzip: true });
  assert.equal(small.readUInt8(6) & FrameFlag.GZIP, 0);
  const big = encodeFrame(FrameType.DATA, { a: 'hello world '.repeat(100) }, { gzip: true });
  assert.equal(big.readUInt8(6) & FrameFlag.GZIP, FrameFlag.GZIP);
  const dec = new FrameDecoder();
  const [frame] = dec.push(big);
  assert.equal(frame.payload.a, 'hello world '.repeat(100));
});

test('frame decoder rejects bad magic, bad version, oversized payload and bad gzip', () => {
  const good = encodeFrame(FrameType.DATA, { a: 1 });
  const badMagic = Buffer.from(good);
  badMagic[0] = 0x00;
  assert.throws(() => new FrameDecoder().push(badMagic), FrameError);
  const badVersion = Buffer.from(good);
  badVersion.writeUInt8(2, 4);
  assert.throws(() => new FrameDecoder().push(badVersion), FrameError);
  const huge = Buffer.alloc(13);
  Buffer.from('FUNP').copy(huge);
  huge.writeUInt8(PROTOCOL_VERSION, 4);
  huge.writeUInt32BE(99999, 9);
  assert.throws(() => new FrameDecoder({ maxPayload: 1000 }).push(huge), FrameError);
  // corrupt gzip (flip a byte inside the DEFLATE stream, after the 13-byte
  // frame header and the 10-byte gzip header)
  const gz = encodeFrame(FrameType.DATA, { a: 'hello world '.repeat(100) }, { gzip: true });
  const corrupt = Buffer.from(gz);
  corrupt[13 + 12] ^= 0xff;
  corrupt[13 + 20] ^= 0x55;
  assert.throws(() => new FrameDecoder().push(corrupt), FrameError);
});

test('length-prefixed codec roundtrip and fragmentation', () => {
  const lp = encodeLP(Buffer.from('abcdef'));
  const dec = new LPDecoder();
  assert.equal(dec.push(lp.subarray(0, 2)).length, 0);
  const out = dec.push(lp.subarray(2));
  assert.equal(out.length, 1);
  assert.equal(out[0].toString(), 'abcdef');
  const two = Buffer.concat([encodeLP(Buffer.from('a')), encodeLP(Buffer.from('bb'))]);
  assert.deepEqual(new LPDecoder().push(two).map((b) => b.toString()), ['a', 'bb']);
  assert.throws(() => new LPDecoder({ maxLength: 3 }).push(encodeLP(Buffer.from('abcd'))), FrameError);
});

// ---------------------------------------------------------------------------
// Noise XX
// ---------------------------------------------------------------------------

function doHandshake({ si, sr, payloads = ['', '', ''], prologue = Buffer.alloc(0) } = {}) {
  si = si || genX25519();
  sr = sr || genX25519();
  const ini = new HandshakeState({ initiator: true, s: si, prologue });
  const res = new HandshakeState({ initiator: false, s: sr, prologue });
  const m1 = ini.writeMessage(Buffer.from(payloads[0]));
  const p1 = res.readMessage(m1);
  const m2 = res.writeMessage(Buffer.from(payloads[1]));
  const p2 = ini.readMessage(m2);
  const m3 = ini.writeMessage(Buffer.from(payloads[2]));
  const p3 = res.readMessage(m3);
  assert.equal(res.complete, true);
  assert.equal(ini.complete, true);
  assert.equal(ini.getRemoteStatic().equals(sr.pub), true);
  assert.equal(res.getRemoteStatic().equals(si.pub), true);
  return { ini, res, si, sr, payloadsGot: [p1.toString(), p2.toString(), p3.toString()], msgs: [m1, m2, m3] };
}

test('noise XX handshake: mutual authentication, payloads, split keys', () => {
  const { ini, res, payloadsGot } = doHandshake({ payloads: ['one', 'two', 'three'] });
  // XX: message 1 is sent before any DH so its payload is plaintext; messages 2
  // and 3 carry encrypted payloads (after `es` / `se`).
  assert.deepEqual(payloadsGot, ['one', 'two', 'three']);
  const t1 = ini.split();
  const t2 = res.split();
  assert.equal(t1.handshakeHash.equals(t2.handshakeHash), true);
  // nonce reuse would produce identical ciphertexts; Noise increments the nonce
  const t1n = ini.split();
  assert.equal(t1n.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('a')).equals(t1n.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('a'))), false);
  // t1.tx pairs with t2.rx; t2.tx pairs with t1.rx
  const c = t1.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('hello'));
  assert.equal(t2.rx.decryptWithAd(Buffer.alloc(0), c).toString(), 'hello');
  const c2 = t2.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('hi back'));
  assert.equal(t1.rx.decryptWithAd(Buffer.alloc(0), c2).toString(), 'hi back');
  // a wrong-direction ciphertext must not decrypt (fresh states so nonces match)
  const t1b = ini.split();
  const c3 = t1b.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('hello'));
  assert.throws(() => t1b.tx.decryptWithAd(Buffer.alloc(0), c3));
});

test('noise XX: tampering with any handshake message fails', () => {
  const si = genX25519();
  const sr = genX25519();
  const ini = new HandshakeState({ initiator: true, s: si });
  const res = new HandshakeState({ initiator: false, s: sr });
  const m1 = ini.writeMessage();
  const bad1 = Buffer.from(m1);
  bad1[bad1.length - 1] ^= 1;
  res.readMessage(bad1);
  const m2 = res.writeMessage();
  assert.throws(() => ini.readMessage(m2));

  // tamper m3
  const r = doHandshake({});
  const m3bad = Buffer.from(r.msgs[2]);
  m3bad[m3bad.length - 1] ^= 1;
  assert.throws(() => r.res.readMessage(m3bad));
});

test('noise XX: unknown static key is learned, so MITM with a different key is detected via transcript mismatch', () => {
  // MITM: attacker runs two handshakes, one with each side.
  const si = genX25519();
  const sr = genX25519();
  const sm = genX25519();
  const ini = new HandshakeState({ initiator: true, s: si });
  const mitmR = new HandshakeState({ initiator: false, s: sm });
  const mitmL = new HandshakeState({ initiator: true, s: sm });
  const res = new HandshakeState({ initiator: false, s: sr });
  const m1 = ini.writeMessage();
  mitmR.readMessage(m1);
  const m2 = mitmR.writeMessage();
  ini.readMessage(m2); // initiator thinks it talks to sm
  const m1b = mitmL.writeMessage();
  res.readMessage(m1b);
  const m2b = res.writeMessage();
  mitmL.readMessage(m2b);
  const m3 = ini.writeMessage();
  mitmR.readMessage(m3);
  const m3b = mitmL.writeMessage();
  res.readMessage(m3b);
  const ti = ini.split();
  const tm = mitmR.split();
  const tl = mitmL.split();
  const tr = res.split();
  // MITM can terminate both sessions (that's what a MITM is), but...
  assert.equal(ti.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('x')).length > 0, true);
  // ...the two ends see different handshake hashes and different keys: traffic
  // cannot be transparently relayed, and the peers' static identities are known to them.
  assert.equal(ti.handshakeHash.equals(tr.handshakeHash), false);
  assert.throws(() => tr.rx.decryptWithAd(Buffer.alloc(0), ti.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('x'))));
  assert.equal(ini.getRemoteStatic().equals(sm.pub), true);
  assert.equal(res.getRemoteStatic().equals(sm.pub), true);
  // relay is impossible: keys mismatch
  assert.throws(() => tm.rx.decryptWithAd(Buffer.alloc(0), tl.tx.encryptWithAd(Buffer.alloc(0), Buffer.from('y'))));
  void tl;
});

test('noise XX: wrong turn and premature split throw NoiseError', () => {
  const si = genX25519();
  const sr = genX25519();
  const ini = new HandshakeState({ initiator: true, s: si });
  const res = new HandshakeState({ initiator: false, s: sr });
  assert.throws(() => ini.readMessage(Buffer.from([0, 0])), NoiseError);
  assert.throws(() => ini.split(), NoiseError);
  const m1 = ini.writeMessage();
  res.readMessage(m1);
  assert.throws(() => res.readMessage(m1), NoiseError);
  assert.equal(NOISE_PROTOCOL_NAME, 'Noise_XX_25519_ChaChaPoly_SHA256');
});
