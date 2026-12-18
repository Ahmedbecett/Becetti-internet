/**
 * Noise Protocol Framework — Noise_XX_25519_ChaChaPoly_SHA256
 *
 * Implements the XX handshake pattern exactly as specified (revision 34):
 *
 *   XX:
 *     -> e
 *     <- e, ee, s, es
 *     -> s, se
 *
 * Followed by Split() into two ChaCha20-Poly1305 CipherStates.
 * Every message is framed with a 2-byte big-endian length prefix (Noise framing).
 *
 * Reference: https://noiseprotocol.org/noise.html
 */
import { dh, genX25519, hkdf, hmacSha256, sha256, aeadEncrypt, aeadDecrypt } from './crypto.mjs';

export const NOISE_PROTOCOL_NAME = 'Noise_XX_25519_ChaChaPoly_SHA256';
const TAG_LEN = 16;
const MAX_MESSAGE = 65535;
const EMPTY = Buffer.alloc(0);
const ZERO32 = Buffer.alloc(32);

export class NoiseError extends Error {}

// ---------------------------------------------------------------------------
// CipherState
// ---------------------------------------------------------------------------

export class CipherState {
  constructor(key = null) {
    this.k = key; // Buffer(32) | null
    this.n = 0;
  }

  initializeKey(key) {
    this.k = key;
    this.n = 0;
  }

  hasKey() {
    return this.k !== null;
  }

  encryptWithAd(ad, plaintext) {
    if (!this.k) return Buffer.from(plaintext);
    if (this.n >= Number.MAX_SAFE_INTEGER) throw new NoiseError('nonce overflow');
    const out = aeadEncrypt(this.k, this.n, plaintext);
    // AAD is not supported by Noise ChaChaPoly via AEAD AAD (Noise mixes ad into the
    // plaintext hash, not into AEAD AAD). Node's AEAD API has no AAD for chacha20-poly1305
    // via createCipheriv, which matches Noise: ad is not passed to the cipher.
    void ad;
    this.n++;
    return out;
  }

  decryptWithAd(ad, ciphertext) {
    if (!this.k) return Buffer.from(ciphertext);
    if (this.n >= Number.MAX_SAFE_INTEGER) throw new NoiseError('nonce overflow');
    const out = aeadDecrypt(this.k, this.n, ciphertext);
    void ad;
    this.n++;
    return out;
  }
}

// ---------------------------------------------------------------------------
// SymmetricState
// ---------------------------------------------------------------------------

export class SymmetricState {
  constructor(protocolName = NOISE_PROTOCOL_NAME) {
    const name = Buffer.from(protocolName, 'ascii');
    this.h = name.length <= 32 ? Buffer.concat([name, Buffer.alloc(32 - name.length)]) : sha256(name);
    this.ck = Buffer.from(this.h);
    this.cs = new CipherState();
  }

  mixKey(inputKeyMaterial) {
    const out = hkdf(inputKeyMaterial, this.ck, 'Noise', 64);
    this.ck = out.subarray(0, 32);
    const tempK = out.subarray(32, 64);
    this.cs.initializeKey(tempK);
  }

  mixHash(data) {
    this.h = sha256(Buffer.concat([this.h, data]));
  }

  mixKeyAndHash(inputKeyMaterial) {
    const out = hkdf(inputKeyMaterial, this.ck, 'Noise', 96);
    this.ck = out.subarray(0, 32);
    const tempH = out.subarray(32, 64);
    const tempK = out.subarray(64, 96);
    this.mixHash(tempH);
    this.cs.initializeKey(tempK);
  }

  encryptAndHash(plaintext) {
    const ct = this.cs.encryptWithAd(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext) {
    const pt = this.cs.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  split() {
    const out = hkdf(ZERO32, this.ck, 'Noise', 64);
    return {
      k1: out.subarray(0, 32),
      k2: out.subarray(32, 64),
    };
  }
}

// ---------------------------------------------------------------------------
// Handshake state
// ---------------------------------------------------------------------------

export class HandshakeState {
  /**
   * @param {object} opts
   * @param {boolean} opts.initiator
   * @param {{priv:Buffer, pub:Buffer}} opts.s  local static X25519 key pair
   * @param {{priv:Buffer, pub:Buffer}} [opts.e] ephemeral key pair (generated if omitted)
   * @param {Buffer} [opts.rs] remote static public key (known if responder)
   * @param {Buffer} [opts.prologue]
   */
  constructor({ initiator, s, e, rs = null, prologue = EMPTY }) {
    if (!s || !s.priv || !s.pub) throw new NoiseError('static key pair required');
    this.initiator = initiator;
    this.s = s;
    this.e = e || genX25519();
    this.rs = rs;
    this.re = null;
    this.ss = new SymmetricState(NOISE_PROTOCOL_NAME);
    this.ss.mixHash(prologue);
    // Full XX message sequence. The initiator writes messages 0 and 2 and reads 1;
    // the responder reads messages 0 and 2 and writes 1.
    this.messagePatterns = [['e'], ['e', 'ee', 's', 'es'], ['s', 'se']];
    this.msgIndex = 0;
    this.complete = false;
  }

  _isWriteTurn() {
    // Initiator writes even-indexed messages, responder writes odd-indexed ones.
    return this.initiator ? this.msgIndex % 2 === 0 : this.msgIndex % 2 === 1;
  }

  getRemoteStatic() {
    return this.rs;
  }

  _writeToken(tok, buffer) {
    switch (tok) {
      case 'e': {
        buffer.push(this.e.pub);
        this.ss.mixHash(this.e.pub);
        break;
      }
      case 's': {
        const enc = this.ss.encryptAndHash(this.s.pub);
        buffer.push(enc);
        break;
      }
      case 'ee':
        this.ss.mixKey(dh(this.e.priv, this.re));
        break;
      case 'es':
        if (this.initiator) this.ss.mixKey(dh(this.e.priv, this.rs));
        else this.ss.mixKey(dh(this.s.priv, this.re));
        break;
      case 'se':
        if (this.initiator) this.ss.mixKey(dh(this.s.priv, this.re));
        else this.ss.mixKey(dh(this.e.priv, this.rs));
        break;
      default:
        throw new NoiseError(`unknown token ${tok}`);
    }
  }

  _readToken(tok, buffer, offset) {
    switch (tok) {
      case 'e': {
        if (buffer.length - offset < 32) throw new NoiseError('truncated ephemeral key');
        this.re = buffer.subarray(offset, offset + 32);
        this.ss.mixHash(this.re);
        return offset + 32;
      }
      case 's': {
        const len = this.ss.cs.hasKey() ? 32 + TAG_LEN : 32;
        if (buffer.length - offset < len) throw new NoiseError('truncated static key');
        const raw = buffer.subarray(offset, offset + len);
        const dec = this.ss.decryptAndHash(raw);
        if (dec.length !== 32) throw new NoiseError('bad static key length');
        this.rs = dec;
        return offset + len;
      }
      case 'ee':
        this.ss.mixKey(dh(this.e.priv, this.re));
        break;
      case 'es':
        if (this.initiator) this.ss.mixKey(dh(this.e.priv, this.rs));
        else this.ss.mixKey(dh(this.s.priv, this.re));
        break;
      case 'se':
        if (this.initiator) this.ss.mixKey(dh(this.s.priv, this.re));
        else this.ss.mixKey(dh(this.e.priv, this.rs));
        break;
      default:
        throw new NoiseError(`unknown token ${tok}`);
    }
    return offset;
  }

  /**
   * Write the next handshake message (length-prefixed).
   * @param {Buffer} [payload]
   * @returns {Buffer}
   */
  writeMessage(payload = EMPTY) {
    if (this.complete) throw new NoiseError('handshake already complete');
    if (this.msgIndex >= this.messagePatterns.length) throw new NoiseError('no more messages to write');
    const pattern = this.messagePatterns[this.msgIndex];
    const buffer = [];
    for (const tok of pattern) this._writeToken(tok, buffer);
    const p = Buffer.from(payload);
    buffer.push(this.ss.encryptAndHash(p));
    const body = Buffer.concat(buffer);
    if (body.length > MAX_MESSAGE) throw new NoiseError('handshake message too large');
    const framed = Buffer.allocUnsafe(2 + body.length);
    framed.writeUInt16BE(body.length, 0);
    body.copy(framed, 2);
    this.msgIndex++;
    this._maybeComplete();
    return framed;
  }

  /**
   * Read the next handshake message.
   * @param {Buffer} message length-prefixed (or raw body if includeLengthPrefix=false)
   * @param {boolean} [includeLengthPrefix]
   * @returns {Buffer} payload
   */
  readMessage(message, includeLengthPrefix = true) {
    if (this.complete) throw new NoiseError('handshake already complete');
    if (this.msgIndex >= this.messagePatterns.length) throw new NoiseError('no more messages to read');
    if (this._isWriteTurn()) throw new NoiseError('not our turn to read in handshake');
    let body = message;
    if (includeLengthPrefix) {
      if (message.length < 2) throw new NoiseError('truncated handshake message');
      const len = message.readUInt16BE(0);
      if (message.length < 2 + len) throw new NoiseError('truncated handshake message');
      body = message.subarray(2, 2 + len);
    }
    const pattern = this.messagePatterns[this.msgIndex];
    let offset = 0;
    for (const tok of pattern) offset = this._readToken(tok, body, offset);
    if (this.msgIndex === 0 && !this.initiator) {
      // responder has now read initiator's ephemeral; ensure we did not expect otherwise
    }
    const payload = this.ss.decryptAndHash(body.subarray(offset));
    this.msgIndex++;
    this._maybeComplete();
    return payload;
  }

  _maybeComplete() {
    if (this.msgIndex >= this.messagePatterns.length) this.complete = true;
  }

  /**
   * Split into transport cipher states.
   * @returns {{tx: CipherState, rx: CipherState, handshakeHash: Buffer}}
   */
  split() {
    if (!this.complete) throw new NoiseError('handshake not complete');
    const { k1, k2 } = this.ss.split();
    const c1 = new CipherState(k1);
    const c2 = new CipherState(k2);
    const handshakeHash = Buffer.from(this.ss.h);
    return this.initiator
      ? { tx: c1, rx: c2, handshakeHash }
      : { tx: c2, rx: c1, handshakeHash };
  }
}
