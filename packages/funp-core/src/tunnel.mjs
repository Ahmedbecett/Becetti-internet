/**
 * Mesh TCP tunnels — the missing piece for *real* browsing through FREEWEB.
 *
 * A gateway's `gateway.http` service fetches a URL and returns the whole
 * body. That is enough for an in-app browser, but an ordinary phone or laptop
 * browser opens `https://example.com` by doing a TCP connection to port 443
 * and speaking TLS end-to-end. The gateway must NOT terminate that TLS (that
 * would be a MITM and break certificate validation). So the mesh needs a
 * byte-stream tunnel:
 *
 *   client (station / phone)  ──FUNP REQ──▶ gateway.tunnel.open {host, port}
 *                             ◀─{tunnelId}──
 *      tunnel data  ──FUNP NOTIFY 'tunnel' {id, k:'d', seq, d:b64}──▶
 *      acks         ◀──FUNP NOTIFY 'tunnel' {id, k:'a', a:nextSeq}───
 *                             gateway ──TCP──▶ host:port  (bytes untouched)
 *
 * Properties:
 *   - End-to-end TLS stays between the user's device and the destination; the
 *     gateway sees only host:port and byte counts (documented in the threat model).
 *   - Per-tunnel window (chunkSize × window bytes in flight) gives backpressure
 *     without any TCP-over-TCP retransmission logic of our own.
 *   - The gateway enforces the same policy as gateway.http: allow/deny host
 *     lists, port allow-list, SSRF guard (no private/loopback destinations),
 *     per-client tunnel count, idle timeout and byte counters.
 *   - Tunnels are opt-in per gateway (`policy.allowTunnel`, default false).
 */
import net from 'node:net';
import dns from 'node:dns/promises';
import { Emitter, LRUMap, createLogger } from './util.mjs';
import { HttpFetchError, resolvePublic } from './httpfetch.mjs';
import { randomId, b64u } from './crypto.mjs';
import { PROTOCOL_VERSION } from './constants.mjs';

export const TUNNEL_TOPIC = 'tunnel';
export const DEFAULT_TUNNEL_CHUNK = 16 * 1024; // raw bytes per NOTIFY
export const DEFAULT_TUNNEL_WINDOW = 32; // chunks in flight (512 KiB)
const HIGH_WATER = 1024 * 1024; // bytes buffered before write() returns false

export const DEFAULT_TUNNEL_POLICY = Object.freeze({
  allowTunnel: false,
  tunnelPorts: ['443', '80'],
  tunnelMaxTunnelsPerNode: 8,
  tunnelMaxTunnels: 64,
  tunnelIdleTimeoutMs: 45000,
  tunnelConnectTimeoutMs: 10000,
  tunnelMaxBytesPerTunnel: 256 * 1024 * 1024,
});

/**
 * One side of a windowed byte stream carried over mesh NOTIFY messages.
 * Transport-agnostic: `send(payload)` delivers one control/data message to the
 * peer; `onMessage(msg)` feeds peer messages in.
 */
export class TunnelChannel extends Emitter {
  constructor({ send, chunkSize = DEFAULT_TUNNEL_CHUNK, window = DEFAULT_TUNNEL_WINDOW } = {}) {
    super();
    this.send = send;
    this.chunkSize = Math.max(1024, Math.min(chunkSize, 128 * 1024));
    this.window = Math.max(1, Math.min(window, 256));
    this.nextSeq = 0; // next sequence to assign
    this.nextExpected = 0; // next sequence expected from peer
    this.outstanding = new Map(); // seq -> Buffer chunk awaiting ack
    this.sendQueue = []; // Buffers waiting for window space
    this.recvBuffer = new Map(); // seq -> Buffer (out of order)
    this.sendQueuedBytes = 0;
    this.closed = false;
    this.stats = { chunksOut: 0, chunksIn: 0, bytesOut: 0, bytesIn: 0, acksSent: 0, dropped: 0 };
  }

  /** Queue bytes for the peer. Returns false when the caller should wait for 'drain'. */
  write(buf) {
    if (this.closed) return false;
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    for (let off = 0; off < data.length; off += this.chunkSize) {
      this.sendQueue.push(data.subarray(off, Math.min(data.length, off + this.chunkSize)));
      this.sendQueuedBytes += Math.min(this.chunkSize, data.length - off);
    }
    if (!data.length) this.sendQueuedBytes += 0;
    this._pump();
    return this.sendQueuedBytes < HIGH_WATER;
  }

  _pump() {
    while (!this.closed && this.outstanding.size < this.window && this.sendQueue.length) {
      const chunk = this.sendQueue.shift();
      this.sendQueuedBytes = Math.max(0, this.sendQueuedBytes - chunk.length);
      const seq = this.nextSeq++;
      this.outstanding.set(seq, chunk);
      this.stats.chunksOut++;
      this.stats.bytesOut += chunk.length;
      try {
        this.send({ k: 'd', seq, d: b64u.enc(chunk) });
      } catch (err) {
        this.emit('error', err);
        return;
      }
    }
    if (!this.sendQueue.length && this.outstanding.size === 0) this.emit('flush');
  }

  /** Feed one decoded peer message ({k:'d'|'a'|'c'|'e', ...}). */
  onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.k === 'd') {
      if (this.closed) return;
      const seq = Number(msg.seq);
      if (!Number.isInteger(seq) || seq < this.nextExpected) {
        this.stats.dropped++;
        return;
      }
      let chunk;
      try {
        chunk = b64u.dec(String(msg.d || ''));
      } catch {
        this.stats.dropped++;
        return;
      }
      if (chunk.length > this.chunkSize * 2) {
        this.stats.dropped++;
        return;
      }
      if (!this.recvBuffer.has(seq)) {
        this.recvBuffer.set(seq, chunk);
        this.stats.chunksIn++;
        this.stats.bytesIn += chunk.length;
      }
      // flush contiguous chunks in order
      let out = [];
      while (this.recvBuffer.has(this.nextExpected)) {
        out.push(this.recvBuffer.get(this.nextExpected));
        this.recvBuffer.delete(this.nextExpected);
        this.nextExpected++;
      }
      if (out.length) this.emit('data', Buffer.concat(out));
      this._sendAck();
      return;
    }
    if (msg.k === 'a') {
      const ack = Number(msg.a);
      if (!Number.isInteger(ack)) return;
      for (const seq of [...this.outstanding.keys()]) {
        if (seq < ack) this.outstanding.delete(seq);
      }
      this._pump();
      this.emit('drain');
      return;
    }
    if (msg.k === 'c') {
      this._peerClosed(msg.reason || 'peer closed');
      return;
    }
    if (msg.k === 'e') {
      this.emit('error', new Error(String(msg.error || 'tunnel error')));
      this._peerClosed(String(msg.error || 'tunnel error'));
    }
  }

  _sendAck() {
    if (this.closed) return;
    this.stats.acksSent++;
    try {
      this.send({ k: 'a', a: this.nextExpected });
    } catch {
      /* ignore */
    }
  }

  _peerClosed(reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', { reason });
  }

  /** Close gracefully (peer is told) or abort (peer is not). */
  close(reason = 'closed', { notifyPeer = true } = {}) {
    if (this.closed) return;
    this.closed = true;
    if (notifyPeer) {
      try {
        this.send({ k: 'c', reason });
      } catch {
        /* ignore */
      }
    }
    this.emit('close', { reason });
  }
}

/**
 * Client-side tunnel: a duplex byte stream to `host:port` via one gateway.
 * Events: 'connect', 'data' (Buffer), 'drain', 'close', 'error'.
 */
export class MeshTunnel extends TunnelChannel {
  constructor({ node, gatewayId, tunnelId, chunkSize, window, timeoutMs = 30000 }) {
    let channel = null;
    super({
      chunkSize,
      window,
      send: (payload) => {
        // Fire-and-forget NOTIFY to the gateway; route is cached after open.
        node
          .notify(gatewayId, { topic: TUNNEL_TOPIC, payload: { id: tunnelId, ...payload }, ttl: 16 })
          .catch((err) => {
            if (channel && !channel.closed) {
              channel.emit('error', err);
              channel.close('route_lost', { notifyPeer: false });
            }
          });
      },
    });
    channel = this;
    this.node = node;
    this.gatewayId = gatewayId;
    this.tunnelId = tunnelId;
    this.timeoutMs = timeoutMs;
    this.openedAt = Date.now();
    this.connected = true;
    /** @type {((msg:object)=>void)|null} */
    this._dispatch = (msg) => this.onMessage(msg);
  }

  write(buf) {
    return super.write(buf);
  }

  end() {
    // Half-close: tell the gateway to FIN upstream; keep reading until it closes.
    if (this.closed) return;
    try {
      this.send({ k: 'c', reason: 'eof' });
    } catch {
      /* ignore */
    }
    // do not mark closed: responses can still arrive
  }

  destroy(reason = 'client closed') {
    this.close(reason);
  }
}

/**
 * Open a tunnel through the mesh. Tries gateways in score order and fails over
 * when a gateway cannot connect (policy refusal is NOT retried on others:
 * policy is per-gateway, so it is retried — another gateway may allow it).
 *
 * @param {import('./engine.mjs').MeshNode} node
 * @param {string} host
 * @param {number|string} port
 * @param {{timeoutMs?:number, gatewayNodeId?:string, chunkSize?:number, window?:number}} [opts]
 * @returns {Promise<MeshTunnel>}
 */
export async function openTunnel(node, host, port, opts = {}) {
  const gatewayId = opts.gatewayNodeId || null;
  const timeoutMs = opts.timeoutMs ?? 10000;
  const list = gatewayId ? [gatewayId] : node.gatewayDescriptions().filter((g) => Number.isFinite(g.cost)).map((g) => g.nodeId);
  if (!list.length) {
    const err = new Error('no gateway available in the mesh');
    err.code = 'no_gateway';
    throw err;
  }
  const errors = [];
  for (const gw of list.slice(0, 8)) {
    const health = node._gwHealth?.get(gw);
    if (!gatewayId && health && health.failures >= 2 && Date.now() - (health.lastFailureAt || 0) < 15000) continue;
    try {
      const startedAt = Date.now();
      const res = await node.request(gw, {
        service: 'gateway.tunnel.open',
        payload: { host: String(host), port: Number(port) },
        timeoutMs,
      });
      if (!res || !res.ok || !res.tunnelId) throw new Error(res?.error || 'tunnel refused');
      const h = node._gwHealth?.get(gw) || { lastOkAt: 0, failures: 0, latencyMs: 0, inflight: 0 };
      h.lastOkAt = Date.now();
      h.failures = 0;
      h.latencyMs = h.latencyMs ? h.latencyMs * 0.7 + (Date.now() - startedAt) * 0.3 : Date.now() - startedAt;
      node._gwHealth?.set(gw, h);
      const t = new MeshTunnel({
        node,
        gatewayId: gw,
        tunnelId: res.tunnelId,
        chunkSize: opts.chunkSize ?? res.chunkSize ?? DEFAULT_TUNNEL_CHUNK,
        window: opts.window ?? DEFAULT_TUNNEL_WINDOW,
        timeoutMs: opts.sessionTimeoutMs ?? 30000,
      });
      // Register so inbound NOTIFYs reach this tunnel.
      node._tunnelHandlers.set(res.tunnelId, t._dispatch);
      // Unregister on close.
      t.on('close', () => {
        if (node._tunnelHandlers.get(res.tunnelId) === t._dispatch) node._tunnelHandlers.delete(res.tunnelId);
      });
      t.via = gw;
      t.remote = { host: String(host), port: Number(port) };
      return t;
    } catch (err) {
      const msg = String(err?.message || err);
      errors.push(`${gw.slice(0, 8)}: ${msg}`);
      const isPolicy = /blocked_|host_not_allowed|port_not_allowed|bad_url|bad_host|tunnel_disabled|too_many/.test(msg);
      const h = node._gwHealth?.get(gw) || { lastOkAt: 0, failures: 0, latencyMs: 0, inflight: 0 };
      if (isPolicy) {
        h.lastOkAt = Date.now();
        h.failures = 0;
      } else {
        h.failures++;
        h.lastFailureAt = Date.now();
      }
      node._gwHealth?.set(gw, h);
    }
  }
  const err = new Error(`tunnel failed: ${errors.join('; ') || 'no gateway tried'}`);
  err.code = 'tunnel_failed';
  throw err;
}

// ---------------------------------------------------------------------------
// Gateway side
// ---------------------------------------------------------------------------

/**
 * Gateway tunnel manager. Instantiated by Gateway when `policy.allowTunnel` is
 * true; registers `gateway.tunnel.open` and dispatches 'tunnel' NOTIFYs.
 */
export class GatewayTunnels {
  /**
   * @param {object} opts
   * @param {import('./gateway.mjs').Gateway} opts.gateway
   * @param {object} [opts.lookup] test seam (defaults to dns.lookup)
   */
  constructor({ gateway, lookup = dns.lookup }) {
    this.gw = gateway;
    this.lookup = lookup;
    this.node = gateway.node;
    this.policy = gateway.policy;
    this.logger = gateway.node.logger || createLogger('gw-tunnel', { level: 'warn' });
    /** @type {Map<string, object>} tunnelId -> record */
    this.tunnels = new Map();
    /** @type {Map<string, number>} nodeId -> active tunnel count */
    this._perNode = new Map();
    this.stats = { opened: 0, refused: 0, active: 0, bytesUp: 0, bytesDown: 0, closed: 0 };
    this._offNotify = this.node.onNotify(TUNNEL_TOPIC, (msg) => this._onNotify(msg));
    this._offReq = this.node.onRequest('gateway.tunnel.open', (ctx) => this._handleOpen(ctx));
  }

  get active() {
    return this.tunnels.size;
  }

  async _handleOpen({ from, payload, fail }) {
    const p = payload || {};
    const host = String(p.host || '').trim().toLowerCase();
    const port = Number(p.port);
    const refused = (code, message) => {
      this.stats.refused++;
      return fail(`${code}: ${message}`);
    };
    if (!this.policy.allowTunnel) return refused('tunnel_disabled', 'tunnels are disabled by this gateway policy');
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return refused('bad_url', 'host and port are required');
    if (!this.policy.tunnelPorts.map(String).includes(String(port))) {
      return refused('port_not_allowed', `port ${port} is not in the tunnel allow-list (${this.policy.tunnelPorts.join(',')})`);
    }
    if (this.policy.blockedHosts.some((b) => host === b.toLowerCase() || host.endsWith('.' + b.toLowerCase()))) {
      return refused('blocked_host', `host ${host} is blocked by gateway policy`);
    }
    if (this.policy.allowedHosts.length && !this.policy.allowedHosts.some((a) => host === a.toLowerCase() || host.endsWith('.' + a.toLowerCase()))) {
      return refused('host_not_allowed', `host ${host} is not in the gateway allow-list`);
    }
    const activeForNode = this._perNode.get(from) || 0;
    if (activeForNode >= (this.policy.tunnelMaxTunnelsPerNode ?? 8)) return refused('too_many_tunnels', 'too many open tunnels for this client');
    if (this.tunnels.size >= (this.policy.tunnelMaxTunnels ?? 64)) return refused('too_many_tunnels', 'gateway tunnel limit reached');

    let address;
    let family;
    try {
      const r = await resolvePublic(host, { lookup: this.lookup, allowPrivate: this.gw.fetchOpts?.allowPrivate ?? false });
      address = r.address;
      family = r.family;
    } catch (err) {
      const code = err instanceof HttpFetchError ? err.code : 'dns_error';
      return refused(code, err.message);
    }

    return await new Promise((resolve) => {
      const socket = net.connect({ host: address, port, family });
      let settled = false;
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(refused('connect_timeout', `connect to ${host}:${port} timed out`));
      }, this.policy.tunnelConnectTimeoutMs ?? 10000);
      if (connectTimer.unref) connectTimer.unref();
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        const tunnelId = randomId('t');
        const channel = new TunnelChannel({
          send: (msg) => {
            this.node.notify(from, { topic: TUNNEL_TOPIC, payload: { id: tunnelId, ...msg }, ttl: 16 }).catch(() => {});
          },
        });
        const rec = {
          id: tunnelId,
          peer: from,
          host,
          port,
          socket,
          channel,
          createdAt: Date.now(),
          lastActivity: Date.now(),
          bytesUp: 0,
          bytesDown: 0,
          closed: false,
        };
        this.tunnels.set(tunnelId, rec);
        this._perNode.set(from, activeForNode + 1);
        this.stats.opened++;
        this._wire(rec);
        resolve({
          ok: true,
          tunnelId,
          chunkSize: channel.chunkSize,
          window: channel.window,
          via: this.node.nodeId,
          protocol: PROTOCOL_VERSION,
        });
      });
      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        resolve(refused('connect_failed', err.message));
      });
    });
  }

  _wire(rec) {
    const { socket, channel } = rec;
    socket.setNoDelay?.(true);
    socket.on('data', (buf) => {
      rec.lastActivity = Date.now();
      rec.bytesDown += buf.length;
      channel.write(buf);
    });
    socket.on('close', () => {
      this._close(rec, 'upstream closed', { notifyPeer: true });
    });
    socket.on('error', (err) => {
      this._close(rec, `upstream error: ${err.message}`, { notifyPeer: true });
    });
    channel.on('data', (buf) => {
      rec.lastActivity = Date.now();
      rec.bytesUp += buf.length;
      if (rec.closed) return;
      try {
        socket.write(buf);
      } catch {
        /* socket closed; close handler cleans up */
      }
    });
    channel.on('close', ({ reason }) => {
      this._close(rec, `client closed: ${reason}`, { notifyPeer: false });
    });
    channel.on('error', () => {
      this._close(rec, 'channel error', { notifyPeer: false });
    });
  }

  _onNotify({ from, payload }) {
    const msg = payload || {};
    const rec = this.tunnels.get(msg.id);
    if (!rec) return;
    if (rec.peer !== from) return; // only the opener may use a tunnel
    rec.lastActivity = Date.now();
    rec.channel.onMessage(msg);
  }

  _close(rec, reason, { notifyPeer = true } = {}) {
    if (rec.closed) return;
    rec.closed = true;
    this.tunnels.delete(rec.id);
    const c = this._perNode.get(rec.peer) || 1;
    if (c <= 1) this._perNode.delete(rec.peer);
    else this._perNode.set(rec.peer, c - 1);
    this.stats.closed++;
    this.stats.bytesUp += rec.bytesUp;
    this.stats.bytesDown += rec.bytesDown;
    this.stats.active = this.tunnels.size;
    rec.channel.close(reason, { notifyPeer });
    try {
      rec.socket.destroy();
    } catch {
      /* ignore */
    }
  }

  /** Reap idle / over-budget tunnels (called periodically by the gateway). */
  sweep(now = Date.now()) {
    const idleMs = this.policy.tunnelIdleTimeoutMs ?? 45000;
    const maxBytes = this.policy.tunnelMaxBytesPerTunnel ?? 256 * 1024 * 1024;
    for (const rec of [...this.tunnels.values()]) {
      if (now - rec.lastActivity > idleMs) this._close(rec, 'idle timeout');
      else if (rec.bytesUp + rec.bytesDown > maxBytes) this._close(rec, 'byte budget exceeded');
    }
  }

  snapshot() {
    return [...this.tunnels.values()].map((r) => ({
      id: r.id,
      peer: r.peer,
      host: r.host,
      port: r.port,
      ageMs: Date.now() - r.createdAt,
      bytesUp: r.bytesUp,
      bytesDown: r.bytesDown,
    }));
  }

  closeAll(reason = 'gateway stopping') {
    for (const rec of [...this.tunnels.values()]) this._close(rec, reason);
  }

  stop() {
    this._offNotify?.();
    this._offReq?.();
    this.closeAll('gateway stopping');
  }
}

export { LRUMap };
