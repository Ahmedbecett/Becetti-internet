/**
 * FUNP over satellite links (FREEWEB SAT).
 *
 * A satellite terminal (VSAT, Starlink, Iridium Certus, Thuraya, 4G NTN, …)
 * gives an IP path with two awkward properties:
 *
 *   1. **Latency** — 500–700 ms RTT on GEO, 30–80 ms on LEO (plus jitter).
 *      The default engine timers (3 s PING, 4 s route discovery, 15 s request
 *      timeout) are tuned for LAN/mesh and are too tight for GEO.
 *   2. **Cost per byte** — satellite data is metered. Chatty link-state
 *      flooding wastes money, so the SAT profile stretches announces and pings.
 *
 * This module provides:
 *   - `SAT_PROFILES` / `satProfile(name)` — MeshNode option presets tuned for
 *     GEO (`geo`) and LEO (`leo`) satellites.
 *   - `LineNetwork` — a FUNP link transport over a *length-prefixed TCP
 *     stream* (4-byte big-endian length + payload). This is what a satellite
 *     modem's serial→TCP bridge, a DVB-S2 return-channel shim, or an Iridium
 *     dial-up adapter exposes; it avoids WebSocket's HTTP upgrade round-trip
 *     and per-frame masking overhead, saving satellite airtime.
 *   - `HybridNetwork` — listen on a `LineNetwork` (satellite clients dial in)
 *     while dialling ordinary peers over WebSocket (the uplink side of the
 *     satellite hub). Used by `becetti sat-relay`.
 *
 * Honest scope: this is *FUNP carried over an IP link that a satellite
 * terminal provides*. It does not (and cannot) create bandwidth — the
 * satellite operator's subscription is the authorised uplink. A one-way
 * DVB-S2 broadcast feed is different (no return channel) and is described in
 * docs/satellite.md as a design study, not implemented here.
 */
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { encodeLP, LPDecoder } from './frame.mjs';
import { WsNetwork, normalizeWsUrl } from './network.mjs';

export const SAT_PROFILES = Object.freeze({
  /**
   * GEO satellite — ~600 ms RTT (Hughes/Eutelsat/SES VSAT, Tooway, …).
   * One TLS handshake costs ~2 RTT = 1.2 s *before* the first byte.
   */
  geo: Object.freeze({
    label: 'GEO (~600 ms RTT)',
    rttMs: 600,
    options: Object.freeze({
      handshakeTimeoutMs: 25000,
      requestTimeoutMs: 45000,
      routeDiscoveryTimeoutMs: 15000,
      pingIntervalMs: 10000,
      linkIdleTimeoutMs: 45000,
      announceIntervalMs: 30000,
      announceFloodIntervalMs: 90000,
      topoMaxAgeMs: 180000,
      routeCacheTtlMs: 180000,
      reconnectBaseMs: 2000,
      reconnectMaxMs: 30000,
    }),
  }),
  /** LEO satellite — ~40 ms RTT (Starlink, OneWeb, Iridium Certus). */
  leo: Object.freeze({
    label: 'LEO (~40 ms RTT)',
    rttMs: 40,
    options: Object.freeze({
      handshakeTimeoutMs: 12000,
      requestTimeoutMs: 25000,
      routeDiscoveryTimeoutMs: 6000,
      pingIntervalMs: 4000,
      linkIdleTimeoutMs: 20000,
      announceIntervalMs: 15000,
      announceFloodIntervalMs: 45000,
      topoMaxAgeMs: 90000,
      routeCacheTtlMs: 90000,
      reconnectBaseMs: 800,
      reconnectMaxMs: 10000,
    }),
  }),
});

/** Return the MeshNode options for a named satellite profile ('geo' | 'leo'). */
export function satProfile(name) {
  const p = SAT_PROFILES[String(name || '').toLowerCase()];
  if (!p) throw new Error(`unknown satellite profile: ${name} (use geo|leo)`);
  return { ...p.options };
}

/**
 * A socket-like object over a length-prefixed TCP byte stream.
 * Emits 'message' (Buffer), 'close' and 'error' — the same surface `ws` has,
 * so the FUNP SecureLink can run on top of it unchanged.
 */
class LineSocket extends EventEmitter {
  constructor(socket, remoteAddr = '') {
    super();
    this._socket = socket;
    this.remoteAddr = remoteAddr;
    this._decoder = new LPDecoder();
    this._closed = false;
    socket.on('data', (chunk) => {
      let messages;
      try {
        messages = this._decoder.push(chunk);
      } catch (err) {
        this.emit('error', err);
        this._destroy();
        return;
      }
      for (const m of messages) this.emit('message', m);
    });
    const onEnd = () => {
      if (!this._closed) {
        this._closed = true;
        this.emit('close', 1000, 'line closed');
      }
    };
    socket.on('close', onEnd);
    socket.on('end', onEnd);
    socket.on('error', (err) => {
      this.emit('error', err);
    });
  }

  send(buf) {
    if (this._closed || this._socket.destroyed) return;
    try {
      this._socket.write(encodeLP(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)));
    } catch (err) {
      this.emit('error', err);
    }
  }

  close() {
    this._destroy();
  }

  terminate() {
    this._destroy();
  }

  _destroy() {
    if (this._closed) return;
    this._closed = true;
    try {
      this._socket.destroy();
    } catch {}
  }
}

function parseLineAddress(address) {
  const s = String(address).replace(/^line:\/\//i, '').replace(/^ws:\/\//i, '');
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: 46656 };
  return { host: s.slice(0, i), port: Number(s.slice(i + 1)) || 46656 };
}

/**
 * FUNP link transport over a length-prefixed TCP stream (satellite modem
 * serial→TCP bridge, VSAT return channel, Iridium adapter, …).
 * Drop-in for WsNetwork: same `listen` / `dial` / `close` interface.
 */
export class LineNetwork {
  constructor({ logger = null } = {}) {
    this.logger = logger;
    this.server = null;
    this.port = null;
    this.host = null;
  }

  async listen({ host = '0.0.0.0', port = 0 } = {}, onConnection) {
    if (this.server) throw new Error('LineNetwork already listening');
    const server = net.createServer((sock) => {
      sock.setNoDelay(true);
      const ls = new LineSocket(sock, `${sock.remoteAddress || ''}:${sock.remotePort || 0}`);
      onConnection(ls, { remoteAddr: ls.remoteAddr });
    });
    this.server = server;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    const addr = server.address();
    this.port = addr.port;
    this.host = addr.address;
    return { port: this.port, host: this.host, address: addr };
  }

  async dial(address, { timeoutMs = 20000 } = {}) {
    const { host, port } = parseLineAddress(normalizeWsUrl(address));
    return await new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.connect({ host, port });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          sock.destroy();
        } catch {}
        reject(new Error(`line dial timeout: ${host}:${port}`));
      }, timeoutMs);
      sock.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.setNoDelay(true);
        const ls = new LineSocket(sock, `${host}:${port}`);
        resolve(ls);
      });
      sock.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`line dial failed: ${host}:${port} ${err.message}`));
      });
    });
  }

  async close() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

/**
 * Listen on one transport and dial on another. `becetti sat-relay` uses
 * `new HybridNetwork({ listen: new LineNetwork(), dial: new WsNetwork() })`
 * so satellite clients connect over the line protocol while the hub's uplink
 * to gateways is an ordinary WebSocket mesh link.
 */
export class HybridNetwork {
  constructor({ listen, dial }) {
    this.listenNet = listen;
    this.dialNet = dial;
  }

  async listen(opts, onConnection) {
    return await this.listenNet.listen(opts, onConnection);
  }

  async dial(address, opts) {
    return await this.dialNet.dial(address, opts);
  }

  async close() {
    try {
      await this.listenNet.close();
    } catch {}
    try {
      await this.dialNet.close();
    } catch {}
  }
}

/** Convenience: a node-side network that dials over length-prefixed lines. */
export function createLineNetwork() {
  return new LineNetwork();
}

/** Hybrid network used by the satellite hub: line in, WebSocket out. */
export function createSatHubNetwork() {
  return new HybridNetwork({ listen: new LineNetwork(), dial: new WsNetwork() });
}

/** Default WebSocket port for the satellite hub (local stations / phones). */
export const SAT_HUB_WS_PORT = 46663;

/**
 * Satellite hub network (`becetti sat-relay`):
 *
 *   - **line port** (whatever `listen({port})` is given, default 46656) —
 *     length-prefixed TCP for satellite clients: a VSAT/LEO modem's
 *     serial→TCP bridge, an Iridium/Thuraya adapter, or a DVB-S2 return
 *     channel shim. No WebSocket upgrade, no per-frame masking: less airtime.
 *   - **ws port** (default 46663) — ordinary FUNP WebSocket links, so local
 *     stations/phones on the hub's Wi-Fi can attach to the same node.
 *   - **dial** — always WebSocket (the hub's own uplink to gateways/relays).
 */
export class HubNetwork {
  constructor({ wsPort = SAT_HUB_WS_PORT, logger = null } = {}) {
    this.logger = logger;
    this.line = new LineNetwork({ logger });
    this.ws = new WsNetwork({ logger });
    this.wsPortWanted = wsPort;
    this.wsPort = null;
  }

  /** Engine entry point: `port` is the line (satellite) port. */
  async listen({ host = '0.0.0.0', port = 0 } = {}, onConnection) {
    const lineInfo = await this.line.listen({ host, port }, onConnection);
    try {
      const wsInfo = await this.ws.listen({ host, port: this.wsPortWanted }, onConnection);
      this.wsPort = wsInfo.port;
    } catch (err) {
      this.wsPort = null;
      this.logger?.warn?.(`sat hub: WebSocket listener unavailable on ${this.wsPortWanted} (${err.message}) — line only`);
    }
    return lineInfo;
  }

  async dial(address, opts) {
    return await this.ws.dial(address, opts);
  }

  async close() {
    try {
      await this.line.close();
    } catch {}
    try {
      await this.ws.close();
    } catch {}
  }
}

/** Convenience factory for the hub network. */
export function createHubNetwork(opts = {}) {
  return new HubNetwork(opts);
}
