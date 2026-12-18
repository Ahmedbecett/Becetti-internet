/**
 * FUNP link layer: an encrypted, authenticated channel between two nodes over a
 * WebSocket (TCP).
 *
 * Handshake: Noise_XX_25519_ChaChaPoly_SHA256 (mutual authentication, forward
 * secrecy). Before that, each side's X25519 static key is bound to its Ed25519
 * node identity: nodeId = base64url(ed25519_pub) and
 *   sig = Ed25519(ed_priv, "FUNP-BIND-v1" || x25519_static_pub || nodeId)
 * The peer verifies sig using the nodeId public key, guaranteeing that the
 * Noise-authenticated X25519 key belongs to the claimed nodeId.
 *
 * After the handshake, every WebSocket binary message carries exactly one
 * encrypted+authenticated FUNP frame (see frame.mjs for frame layout).
 */
import { EventEmitter } from 'node:events';
import { HandshakeState, NoiseError } from './noise.mjs';
import { encodeFrame, FrameDecoder, FrameError } from './frame.mjs';
import { b64u, sha256 } from './crypto.mjs';
import { FrameType } from './constants.mjs';
import { verifyByNodeId } from './identity.mjs';
import { EWMA } from './util.mjs';

export const BIND_PREFIX = 'FUNP-BIND-v1';

/** Binding signature payload. */
export function bindingMessage(x25519Pub, nodeId) {
  return Buffer.concat([Buffer.from(BIND_PREFIX), Buffer.from([0]), x25519Pub, Buffer.from(nodeId, 'utf8')]);
}

export function makeBinding(identity) {
  const msg = bindingMessage(identity.x25519.pub, identity.nodeId);
  return {
    v: 1,
    nodeId: identity.nodeId,
    x25519: b64u.enc(identity.x25519.pub),
    sig: b64u.enc(identity.sign(msg)),
  };
}

export function verifyBinding(binding, remoteX25519Pub, expectedNodeId = null) {
  if (!binding || typeof binding !== 'object') return { ok: false, error: 'missing binding' };
  const { nodeId, sig, x25519 } = binding;
  if (typeof nodeId !== 'string' || typeof sig !== 'string') return { ok: false, error: 'malformed binding' };
  if (expectedNodeId && nodeId !== expectedNodeId) return { ok: false, error: 'nodeId mismatch' };
  let xpub;
  try {
    xpub = b64u.dec(x25519);
  } catch {
    return { ok: false, error: 'bad x25519 encoding' };
  }
  if (!xpub.equals(remoteX25519Pub)) return { ok: false, error: 'x25519 key does not match handshake' };
  const msg = bindingMessage(remoteX25519Pub, nodeId);
  if (!verifyByNodeId(nodeId, msg, b64u.dec(sig))) return { ok: false, error: 'bad binding signature' };
  return { ok: true, nodeId };
}

export class LinkError extends Error {}

const EMPTY = Buffer.alloc(0);

/**
 * Secure link over a WebSocket-like object.
 * Compatible with the `ws` package WebSocket API (browser-style event handlers).
 */
export class SecureLink extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.socket  connected ws socket (client or server side)
   * @param {boolean} opts.initiator  true if we dialled
   * @param {import('./identity.mjs').Identity} opts.identity
   * @param {string} [opts.expectedNodeId]  pin peer identity (optional)
   * @param {string} [opts.remoteAddr]
   * @param {number} [opts.handshakeTimeoutMs]
   * @param {object} [opts.logger]
   */
  constructor({ socket, initiator, identity, expectedNodeId = null, remoteAddr = '', handshakeTimeoutMs = 8000, logger = null }) {
    super();
    this.socket = socket;
    this.initiator = initiator;
    this.identity = identity;
    this.expectedNodeId = expectedNodeId;
    this.remoteAddr = remoteAddr || socket?._socket?.remoteAddress || '';
    this.logger = logger;
    this.state = 'handshake';
    this.peerNodeId = null;
    this.peerX25519 = null;
    this.peerStatic = null;
    this.rtt = new EWMA(0.3, 0);
    this.lastSeen = Date.now();
    this.lastPong = Date.now();
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.framesIn = 0;
    this.framesOut = 0;
    this.createdAt = Date.now();
    this.readyAt = 0;
    this._decoder = new FrameDecoder();
    this._hs = new HandshakeState({ initiator, s: identity.x25519 });
    this._tx = null;
    this._rx = null;
    this._closed = false;
    this._handshakeTimer = setTimeout(() => {
      if (this.state === 'handshake') this.destroy(new LinkError('handshake timeout'));
    }, handshakeTimeoutMs);
    if (this._handshakeTimer.unref) this._handshakeTimer.unref();

    this._onMessage = (data) => this._handleMessage(data);
    this._onClose = () => this._handleClose();

    const isNodeSocket = typeof socket.on === 'function';
    if (isNodeSocket) {
      socket.on('message', this._onMessage);
      socket.on('close', this._onClose);
      socket.on('error', (err) => this._safeError(err));
    } else {
      socket.addEventListener?.('message', (ev) => this._onMessage(ev.data));
      socket.addEventListener?.('close', this._onClose);
      socket.addEventListener?.('error', (ev) => this._safeError(ev?.error || new LinkError('socket error')));
    }

    if (initiator) {
      // M1: -> e
      const m1 = this._hs.writeMessage(this._jsonPayload(makeBinding(identity)));
      this._rawSend(m1);
    }
  }

  get isReady() {
    return this.state === 'ready';
  }

  _safeError(err) {
    if (this._closed) return;
    this.emit('link_error', err);
  }

  _rawSend(buf) {
    if (this._closed) return;
    try {
      this.socket.send(buf, { binary: true });
      this.bytesOut += buf.length;
    } catch (err) {
      this.destroy(new LinkError(`send failed: ${err.message}`));
    }
  }

  _handleMessage(data) {
    if (this._closed) return;
    let buf;
    try {
      if (Buffer.isBuffer(data)) buf = data;
      else if (Array.isArray(data)) buf = Buffer.concat(data);
      else if (data instanceof ArrayBuffer) buf = Buffer.from(data);
      else if (ArrayBuffer.isView(data)) buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      else buf = Buffer.from(data);
    } catch {
      return this.destroy(new LinkError('non-binary link message'));
    }
    this.bytesIn += buf.length;
    this.lastSeen = Date.now();

    if (this.state === 'handshake') return this._handleHandshake(buf);

    try {
      const plain = this._rx.decryptWithAd(EMPTY, buf);
      const frames = this._decoder.push(plain);
      for (const frame of frames) {
        this.framesIn++;
        this._handleFrame(frame);
      }
    } catch (err) {
      // Authentication failure: tampering or nonce desync -> drop the link.
      this.destroy(new LinkError(`decrypt/frame error: ${err.message}`));
    }
  }

  _handleHandshake(buf) {
    try {
      if (this.initiator) {
        // we already sent M1; expect M2
        const payload = this._hs.readMessage(buf, true);
        const binding = this._parseBinding(payload);
        if (!binding.ok) throw new LinkError(`peer binding invalid: ${binding.error}`);
        this._setPeer(binding.nodeId, this._hs.getRemoteStatic());
        const m3 = this._hs.writeMessage(this._jsonPayload(makeBinding(this.identity)));
        this._rawSend(m3);
        this._finishHandshake();
      } else {
        const before = this._hs.msgIndex;
        const payload = this._hs.readMessage(buf, true);
        if (before === 0) {
          // M1 received; send M2
          void payload;
          const m2 = this._hs.writeMessage(this._jsonPayload(makeBinding(this.identity)));
          this._rawSend(m2);
        } else if (before === 2) {
          // M3 received: initiator's binding must verify
          const binding = this._parseBinding(payload);
          if (!binding.ok) throw new LinkError(`peer binding invalid: ${binding.error}`);
          this._setPeer(binding.nodeId, this._hs.getRemoteStatic());
          this._finishHandshake();
        } else {
          throw new LinkError('unexpected handshake message');
        }
      }
    } catch (err) {
      this.emit('handshake_error', err);
      this.destroy(err instanceof NoiseError || err instanceof LinkError ? err : new LinkError(`handshake failed: ${err.message}`));
    }
  }

  _jsonPayload(obj) {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    if (buf.length > 65535) throw new LinkError('handshake payload too large');
    return buf;
  }

  _parseBinding(payload) {
    let obj;
    try {
      obj = JSON.parse(payload.toString('utf8'));
    } catch {
      return { ok: false, error: 'payload not JSON' };
    }
    return verifyBinding(obj, this._hs.getRemoteStatic(), this.expectedNodeId);
  }

  _setPeer(nodeId, x25519Pub) {
    if (nodeId === this.identity.nodeId) throw new LinkError('connected to self');
    this.peerNodeId = nodeId;
    this.peerX25519 = x25519Pub;
  }

  _finishHandshake() {
    if (!this._hs.complete) throw new LinkError('handshake incomplete');
    const { tx, rx, handshakeHash } = this._hs.split();
    this._tx = tx;
    this._rx = rx;
    this.handshakeHash = handshakeHash;
    // Both ends derive the same session id from the Noise handshake hash
    // (which commits to both ephemerals and both static keys).
    this.sessionId = b64u.enc(sha256(Buffer.concat([handshakeHash, Buffer.from('funp-session')])).subarray(0, 8));
    clearTimeout(this._handshakeTimer);
    this.state = 'ready';
    this.readyAt = Date.now();
    this.emit('ready', {
      nodeId: this.peerNodeId,
      x25519: this.peerX25519,
      sessionId: this.sessionId,
      initiator: this.initiator,
      remoteAddr: this.remoteAddr,
    });
  }

  _handleFrame(frame) {
    if (frame.type === FrameType.DATA) {
      this.emit('data', frame.payload);
    } else if (frame.type === FrameType.PING) {
      this.emit('ping', frame.payload);
    } else if (frame.type === FrameType.PONG) {
      this.emit('pong', frame.payload);
    } else if (frame.type === FrameType.CLOSE) {
      this.destroy(new LinkError('peer closed link'), true);
    } else if (frame.type === FrameType.TOPO) {
      this.emit('topo', frame.payload);
    } else {
      this.emit('unknown_frame', frame);
    }
  }

  /**
   * Send a FUNP frame over the encrypted link.
   * @returns {boolean} true if queued
   */
  sendFrame(type, payload, { gzip = false } = {}) {
    if (this.state !== 'ready' || this._closed) return false;
    let frame;
    try {
      frame = encodeFrame(type, payload, { gzip });
    } catch (err) {
      this.emit('link_error', err);
      return false;
    }
    const ct = this._tx.encryptWithAd(EMPTY, frame);
    this.framesOut++;
    this._rawSend(ct);
    return true;
  }

  /** Send a mesh packet (FrameType.DATA). */
  sendData(packet) {
    return this.sendFrame(FrameType.DATA, packet, { gzip: true });
  }

  close(reason = 'normal') {
    if (this._closed) return;
    try {
      this.sendFrame(FrameType.CLOSE, { reason });
    } catch {
      /* ignore */
    }
    this.destroy(new LinkError(`closed: ${reason}`), true);
  }

  destroy(err = null, _sent = false) {
    if (this._closed) return;
    this._closed = true;
    clearTimeout(this._handshakeTimer);
    this.state = 'closed';
    try {
      this.socket.close?.();
      this.socket.terminate?.();
    } catch {
      /* ignore */
    }
    this.emit('closed', { nodeId: this.peerNodeId, error: err, sent: _sent });
  }

  _handleClose() {
    this.destroy(new LinkError('socket closed'), true);
  }
}
