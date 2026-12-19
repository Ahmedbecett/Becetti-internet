/**
 * MeshNode — the FUNP engine.
 *
 * Responsibilities:
 *   - accept/dial encrypted links (Noise XX over WebSocket/TCP)
 *   - keep links alive (PING/PONG, RTT measurement, reconnect with backoff)
 *   - exchange signed link-state ANNOUNCEs and maintain the topology graph
 *   - compute source routes (Dijkstra over topology + on-demand ROUTE_REQ)
 *   - forward packets hop-by-hop with per-hop authentication
 *   - carry application requests/responses (REQ/RES) and notifications
 *   - discover gateways and route requests to them
 *   - expose metrics, events and a JSON status snapshot
 */
import os from 'node:os';
import { Emitter, EWMA, LRUMap, createLogger, sleep } from './util.mjs';
import { Identity } from './identity.mjs';
import { SecureLink } from './link.mjs';
import {
  FrameType,
  PacketType,
  BROADCAST,
  DEFAULTS,
  NodeEvent,
  PROTOCOL_VERSION,
  MAX_HOPS,
} from './constants.mjs';
import {
  createPacket,
  forwardPacket,
  validatePacket,
  verifyOrigin,
  verifySenderSignature,
  PacketError,
} from './packet.mjs';
import { Topology } from './topology.mjs';
import { WsNetwork, normalizeWsUrl } from './network.mjs';
import { randomId, randomBytes, b64u } from './crypto.mjs';
import { NameRegistry, validateNameRecord } from './names.mjs';

export class NoRouteError extends Error {}
export class RequestTimeoutError extends Error {}

export class MeshNode extends Emitter {
  /**
   * @param {object} opts
   * @param {Identity} opts.identity
   * @param {object} [opts.network] WsNetwork / BrowserNetwork (defaults to WsNetwork)
   * @param {string} [opts.name]
   * @param {object} [opts.options] overrides for DEFAULTS
   * @param {object} [opts.logger]
   * @param {object} [opts.gateway] gateway descriptor if this node is a gateway
   */
  constructor({ identity, network = null, name = '', options = {}, logger = null, gateway = null }) {
    super();
    if (!identity) throw new Error('MeshNode requires an identity');
    this.identity = identity;
    this.nodeId = identity.nodeId;
    this.name = name || identity.label || this.nodeId.slice(0, 8);
    this.options = { ...DEFAULTS, ...options };
    const base = logger || createLogger(`node:${this.name}`, { level: process.env.FUNP_LOG || 'info' });
    this.logger = typeof base.child === 'function' && base.scope !== this.name ? base.child(this.name) : base;
    this._log = this.logger;
    this.network = network || new WsNetwork({ logger: this._log });
    this.gateway = gateway; // null or descriptor { name, services, ... }
    this.topology = new Topology({
      selfId: this.nodeId,
      maxAgeMs: this.options.topoMaxAgeMs,
      maxEntries: this.options.maxTopologyEntries,
      logger: this._log,
    });
    /** BNS name registry (signed name records published on the mesh). */
    this.names = new NameRegistry({ selfId: this.nodeId, logger: this._log });
    /** @type {Map<string, object>} nodeId -> link record */
    this.links = new Map();
    /** @type {Map<string, object>} address -> {address, failures, timer, dialing, pinnedNodeId} */
    this.peers = new Map();
    /** @type {Map<string, {path:string[], expiresAt:number, cost:number, via:string}>} */
    this.routes = new Map();
    /** @type {Map<string, object>} pending requests by packet id */
    this.pending = new Map();
    /**
     * Observed health of each gateway (updated from gateway.info beacons and
     * from real fetch outcomes). `load` is the gateway's in-flight request
     * count as last announced; `inflight` is what *we* have in flight to it.
     * @type {Map<string, {lastOkAt:number, failures:number, latencyMs:number, load:number, inflight:number}>}
     */
    this._gwHealth = new Map();
    this._gwRr = new Map();
    this.requestHandlers = new Map();
    /** topic -> Set<fn({from, payload, packet})> registered via onNotify() */
    this.notifyHandlers = new Map();
    /** tunnelId -> dispatch fn for client-side mesh tunnels */
    this._tunnelHandlers = new Map();
    this.seen = new LRUMap(this.options.seenCacheSize);
    this.seenAnnounce = new LRUMap(this.options.seenCacheSize);
    this.seenRouteReq = new LRUMap(this.options.seenCacheSize);
    this.pendingPings = new Map();
    /** agentId -> timestamp of last flood we relayed for it (flood gate) */
    this._floodGate = new Map();
    this._announceSeq = 0;
    this._announceTickCount = 0;
    this._timers = [];
    this._started = false;
    this._stopped = false;
    this._listening = null;
    this._stats = {
      startedAt: 0,
      linksUp: 0,
      linksDown: 0,
      handshakeFailures: 0,
      packetsSent: 0,
      packetsReceived: 0,
      packetsForwarded: 0,
      packetsDropped: {
        invalid: 0,
        badOriginSig: 0,
        badHopSig: 0,
        duplicate: 0,
        ttl: 0,
        noRoute: 0,
        misrouted: 0,
        overload: 0,
      },
      bytesSent: 0,
      bytesReceived: 0,
      requestsSent: 0,
      requestsOk: 0,
      requestsFailed: 0,
      requestsTimedOut: 0,
      announcesSent: 0,
      announcesReceived: 0,
      dialAttempts: 0,
      routeDiscoveries: 0,
      reconnectAttempts: 0,
      rttMs: new EWMA(0.25, 0),
    };
    // Make Emitter listener errors log through our logger
    this.logger = this._log;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  get listeningPort() {
    return this._listening ? this._listening.port : null;
  }

  get started() {
    return this._started;
  }

  /**
   * Start the node.
   * @param {{host?: string, port?: number}|false} [listen] false disables listening (dial-only node)
   */
  async start(listen = false) {
    if (this._started) return this;
    this._started = true;
    this._stopped = false;
    this._stats.startedAt = Date.now();
    if (listen) {
      const info = await this.network.listen(listen, (socket, connInfo) => {
        this._acceptSocket(socket, connInfo);
      });
      this._listening = info;
      this._log.info(`listening on ${info.host}:${info.port}`);
    }
    // periodic tasks
    this._interval(this.options.pingIntervalMs, () => this._pingTick());
    this._interval(this.options.announceIntervalMs, () => this._announceTick());
    this._interval(Math.max(2000, Math.floor(this.options.topoMaxAgeMs / 3)), () => this._pruneTick());
    this.emit(NodeEvent.STARTED, { nodeId: this.nodeId, port: this.listeningPort });
    return this;
  }

  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    for (const t of this._timers) clearInterval(t);
    this._timers = [];
    for (const peer of this.peers.values()) {
      if (peer.timer) clearTimeout(peer.timer);
      peer.timer = null;
    }
    for (const [, rec] of this.links) {
      try {
        rec.link.close('shutdown');
      } catch {}
    }
    this.links.clear();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new Error('node stopped'));
    }
    try {
      await this.network.close();
    } catch {}
    this.emit(NodeEvent.STOPPED, { nodeId: this.nodeId });
  }

  _interval(ms, fn) {
    const t = setInterval(() => {
      try {
        fn();
      } catch (err) {
        this._log.error(`timer error: ${err.stack || err.message}`);
      }
    }, ms);
    if (t.unref) t.unref();
    this._timers.push(t);
    return t;
  }

  // -------------------------------------------------------------------------
  // Peers & links
  // -------------------------------------------------------------------------

  /**
   * Configure an outbound peer and keep trying to connect to it.
   * @param {string} address "host:port" or "ws://host:port"
   * @param {{pinNodeId?: string, autoReconnect?: boolean}} [opts]
   */
  addPeer(address, { pinNodeId = null, autoReconnect = true } = {}) {
    const key = normalizeWsUrl(address);
    let peer = this.peers.get(key);
    if (!peer) {
      peer = { address: key, failures: 0, timer: null, dialing: false, autoReconnect, pinNodeId, connected: false, everConnected: false };
      this.peers.set(key, peer);
    } else {
      peer.autoReconnect = autoReconnect;
      if (pinNodeId) peer.pinNodeId = pinNodeId;
    }
    this._dialPeer(peer);
    return peer;
  }

  removePeer(address) {
    const key = normalizeWsUrl(address);
    const peer = this.peers.get(key);
    if (!peer) return;
    peer.autoReconnect = false;
    if (peer.timer) clearTimeout(peer.timer);
    this.peers.delete(key);
    // close link if it belongs to this address
    for (const [nodeId, rec] of this.links) {
      if (rec.address === key) {
        rec.link.close('peer removed');
        this.links.delete(nodeId);
      }
    }
  }

  async _dialPeer(peer) {
    if (peer.dialing || this._stopped) return;
    peer.dialing = true;
    if (peer.failures > 0 || peer.everConnected) this._stats.reconnectAttempts++;
    this._stats.dialAttempts++;
    let socket;
    try {
      socket = await this.network.dial(peer.address, { timeoutMs: 6000 });
    } catch (err) {
      peer.dialing = false;
      peer.failures++;
      this._log.debug(`dial ${peer.address} failed: ${err.message}`);
      this._scheduleReconnect(peer);
      return;
    }
    peer.dialing = false;
    if (this._stopped) {
      try {
        socket.close();
      } catch {}
      return;
    }
    const link = new SecureLink({
      socket,
      initiator: true,
      identity: this.identity,
      expectedNodeId: peer.pinNodeId,
      remoteAddr: peer.address,
      handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      logger: this._log,
    });
    this._attachLink(link, { direction: 'out', address: peer.address, peer });
  }

  _scheduleReconnect(peer) {
    if (!peer.autoReconnect || this._stopped) return;
    if (peer.timer) return;
    const delay = Math.min(this.options.reconnectMaxMs, this.options.reconnectBaseMs * 2 ** Math.min(peer.failures, 6));
    const jitter = Math.floor(delay * 0.2 * Math.random());
    peer.timer = setTimeout(() => {
      peer.timer = null;
      this._dialPeer(peer);
    }, delay + jitter);
    if (peer.timer.unref) peer.timer.unref();
  }

  _acceptSocket(socket, connInfo = {}) {
    if (this._stopped) {
      try {
        socket.close();
      } catch {}
      return;
    }
    const link = new SecureLink({
      socket,
      initiator: false,
      identity: this.identity,
      remoteAddr: connInfo.remoteAddr || socket._remoteAddr || '',
      handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      logger: this._log,
    });
    this._attachLink(link, { direction: 'in', address: `in:${connInfo.remoteAddr || 'unknown'}`, peer: null });
  }

  _attachLink(link, { direction, address, peer }) {
    link.on('ready', (info) => this._onLinkReady(link, info, { direction, address, peer }));
    link.on('closed', (info) => this._onLinkClosed(link, info));
    link.on('link_error', (err) => this._log.debug(`link error: ${err.message}`));
    link.on('handshake_error', (err) => this._log.warn(`handshake error (${direction}): ${err.message}`));
    link.on('data', (packet) => {
      try {
        this._onPacket(packet, link);
      } catch (err) {
        this._log.error(`packet handler error: ${err.stack || err.message}`);
      }
    });
    link.on('ping', (payload) => {
      link.sendFrame(FrameType.PONG, payload ?? {});
    });
    link.on('pong', (payload) => {
      const sent = this.pendingPings.get(payload?.n);
      if (sent) {
        this.pendingPings.delete(payload.n);
        const rtt = Date.now() - sent;
        link.rtt.push(rtt);
        link.lastPong = Date.now();
        const rec = this.links.get(link.peerNodeId);
        if (rec && rec.link === link) this.topology.setLocalLink(link.peerNodeId, rtt);
        this._stats.rttMs.push(rtt);
      }
    });
  }

  _onLinkReady(link, info, { direction, address, peer }) {
    const nodeId = info.nodeId;
    if (this._stopped) {
      link.close('shutdown');
      return;
    }
    const existing = this.links.get(nodeId);
    if (existing) {
      if (existing.link === link) return;
      // Duplicate simultaneous link. Keep the older ready link, drop the new one.
      this._log.debug(`duplicate link to ${nodeId.slice(0, 8)}; closing ${direction}`);
      link.close('duplicate link');
      return;
    }
    const record = {
      nodeId,
      link,
      direction,
      address,
      peer,
      createdAt: Date.now(),
      rttMs: 0,
    };
    this.links.set(nodeId, record);
    if (peer) {
      peer.connected = true;
      peer.everConnected = true;
      peer.failures = 0;
      peer.timer = null;
    }
    this.topology.setLocalLink(nodeId, link.rtt.samples ? link.rtt.value : 50);
    this._stats.linksUp++;
    this._log.info(`link up with ${nodeId.slice(0, 8)} (${direction}${address ? ' ' + address : ''})`);
    this.emit(NodeEvent.LINK_UP, { nodeId, direction, address, sessionId: info.sessionId });
    // Link-state behaviour: our neighbour list just changed, so originate a
    // fresh ANNOUNCE and flood it (full TTL) — this both advertises us to the
    // whole mesh and advertises the new adjacency, giving fast convergence.
    this._originateAnnounce();
  }

  _onLinkClosed(link, info) {
    const nodeId = link.peerNodeId;
    if (nodeId) {
      const rec = this.links.get(nodeId);
      if (rec && rec.link === link) {
        this.links.delete(nodeId);
        this.topology.removeLocalLink(nodeId);
        this._stats.linksDown++;
        this._log.info(`link down with ${nodeId.slice(0, 8)} (${info.error ? info.error.message : 'closed'})`);
        // Fail fast: pending requests whose resolved path used this neighbour
        // will never get an answer through it. Reject them now (with a code
        // the failover logic recognises as transport failure) instead of
        // letting the caller sit on the full request timeout.
        this._failPendingVia(nodeId);
        this.emit(NodeEvent.LINK_DOWN, { nodeId, error: info.error?.message || 'closed' });
        // Topology changed: advertise the removed adjacency straight away.
        this._invalidateRoutes();
        if (!this._stopped) this._originateAnnounce();
        if (rec.peer) {
          rec.peer.connected = false;
          this._scheduleReconnect(rec.peer);
        }
      }
    }
    this._stats.handshakeFailures += link.state === 'closed' && !link.readyAt ? 1 : 0;
  }

  /**
   * Reject pending requests whose first hop (next neighbour towards dst) is
   * `neighborId` and which now have no usable path.
   */
  _failPendingVia(neighborId) {
    if (!this.pending.size) return;
    for (const [reqId, entry] of [...this.pending.entries()]) {
      if (!entry.path || !entry.path.length) continue;
      if (entry.path[0] !== neighborId) continue;
      // The first hop of this request just went down. If the destination is
      // still reachable through another neighbour we could retry, but the
      // request may already have reached the destination and its response may
      // be in flight — simplest correct behaviour is to fail fast with a code
      // the caller can retry on, rather than wait for the full timeout.
      clearTimeout(entry.timer);
      this.pending.delete(reqId);
      this._stats.requestsFailed++;
      const err = new Error(`path to ${String(entry.dst).slice(0, 8)} lost (neighbour ${neighborId.slice(0, 8)} went down)`);
      err.code = 'path_lost';
      entry.reject(err);
    }
  }

  // -------------------------------------------------------------------------
  // Heartbeat / announcements / pruning
  // -------------------------------------------------------------------------

  _pingTick() {
    const now = Date.now();
    for (const [nodeId, rec] of this.links) {
      const link = rec.link;
      if (!link.isReady) continue;
      if (now - link.lastSeen > this.options.linkIdleTimeoutMs) {
        this._log.warn(`link ${nodeId.slice(0, 8)} dead (no traffic for ${now - link.lastSeen}ms)`);
        link.destroy(new Error('idle timeout'));
        continue;
      }
      const n = randomId('p');
      this.pendingPings.set(n, now);
      link.sendFrame(FrameType.PING, { n });
      // keep pendingPings bounded
      if (this.pendingPings.size > 4096) {
        const first = this.pendingPings.keys().next().value;
        this.pendingPings.delete(first);
      }
    }
  }

  _announceTick() {
    if (!this.links.size) return;
    this._announceTickCount++;
    // Two tiers so topology stays fresh everywhere without flooding constantly:
    //  1. every tick: neighbour-local announce (TTL 1, no relaying) — cheap
    //     keep-alive for directly adjacent entries;
    //  2. every `announceFloodIntervalMs` (default 3 ticks): full flooded
    //     announce so entries that are several hops away are refreshed before
    //     they age out (link up/down still originates an immediate flood).
    const floodEvery = Math.max(1, Math.round(this.options.announceFloodIntervalMs / this.options.announceIntervalMs));
    if (this._announceTickCount % floodEvery === 0) {
      this._originateAnnounce();
      return;
    }
    const body = this._announceBody();
    const packet = createPacket(this.identity, {
      type: PacketType.ANNOUNCE,
      src: this.nodeId,
      dst: BROADCAST,
      body,
      route: [],
      ttl: 1,
    });
    this._stats.announcesSent++;
    this.seen.set(packet.id, Date.now());
    this.seenAnnounce.set(`${this.nodeId}:${body.seq}`, Date.now());
    for (const rec of this.links.values()) {
      if (rec.link.isReady) this._sendDirect(packet, rec.link);
    }
  }

  _pruneTick() {
    const removed = this.topology.prune();
    if (removed) this._log.debug(`pruned ${removed} stale topology entries`);
    const now = Date.now();
    for (const [dst, r] of this.routes) {
      if (r.expiresAt < now) this.routes.delete(dst);
    }
    this.emit(NodeEvent.ROUTE_CHANGE, { reason: 'prune' });
  }

  /** Drop cached routes that are no longer usable (called on link up/down). */
  _invalidateRoutes() {
    for (const [dst, r] of this.routes) {
      if (!this._pathUsable(r.path)) this.routes.delete(dst);
    }
  }

  _neighbors() {
    return [...this.links.keys()];
  }

  /** Build the ANNOUNCE body for this node (caller signs it). */
  _announceBody() {
    this._announceSeq++;
    return {
      origin: this.nodeId,
      seq: this._announceSeq,
      neighbors: this._neighbors(),
      gateway: !!this.gateway,
      gatewayInfo: this.gateway ? this.gateway.info || null : null,
      // live health of our own uplink, so mesh clients can pick a healthy gateway
      gwHealth: this.gateway
        ? {
            ok: this.gateway.health !== false,
            latencyMs: Number.isFinite(this.gateway.latencyMs) ? Math.round(this.gateway.latencyMs) : null,
            load: this.gateway.load ?? 0,
          }
        : null,
      ts: Date.now(),
      hops: 0,
      protocol: PROTOCOL_VERSION,
      name: this.name,
    };
  }

  _originateAnnounce() {
    const body = this._announceBody();
    const floodId = randomId('f');
    body.flood = floodId;
    const packet = createPacket(this.identity, {
      type: PacketType.ANNOUNCE,
      src: this.nodeId,
      dst: BROADCAST,
      body,
      route: [],
      ttl: this.options.announceTtl ?? 8,
    });
    this._stats.announcesSent++;
    this.seen.set(packet.id, Date.now());
    this.seenAnnounce.set(`${this.nodeId}:${body.seq}`, Date.now());
    this._flood(packet, null);
  }

  /**
   * Flood gate: allow relaying a broadcast flood from `origin` for a given
   * `floodId` at most once per (origin, window). Prevents broadcast storms in
   * dense meshes (the same origin re-floods (announceIntervalMs * 2) later
   * with a new floodId, which passes the gate again).
   */
  _floodAllowed(origin, floodId) {
    const now = Date.now();
    const windowMs = Math.max(2000, this.options.announceIntervalMs * 2);
    const entries = this._floodGate.get(origin) || new Map();
    const last = entries.get(floodId);
    if (last !== undefined && now - last < windowMs) return false;
    entries.set(floodId, now);
    // Bound memory: at most 16 flood ids per origin, at most 256 origins
    if (entries.size > 16) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
    }
    this._floodGate.set(origin, entries);
    if (this._floodGate.size > 256) {
      const oldestOrigin = this._floodGate.keys().next().value;
      this._floodGate.delete(oldestOrigin);
    }
    return true;
  }

  _sendAnnounceTo(nodeId) {
    const rec = this.links.get(nodeId);
    if (!rec) return;
    const body = this._announceBody();
    const packet = createPacket(this.identity, {
      type: PacketType.ANNOUNCE,
      src: this.nodeId,
      dst: BROADCAST,
      body,
      route: [],
      ttl: 1, // direct to neighbour only
    });
    this._stats.announcesSent++;
    this.seen.set(packet.id, Date.now());
    this.seenAnnounce.set(`${this.nodeId}:${body.seq}`, Date.now());
    this._sendDirect(packet, rec.link);
  }

  /**
   * Flood a broadcast packet to all neighbours except `exceptLink`.
   * Re-signs per-hop with our identity and records ourselves in `hops`.
   */
  _flood(packet, exceptLink, ttlOverride = null) {
    const ttl = ttlOverride !== null ? ttlOverride : packet.ttl;
    let forwarded = null;
    for (const rec of this.links.values()) {
      if (rec.link === exceptLink || !rec.link.isReady) continue;
      if (!forwarded) {
        forwarded = forwardPacket(this.identity, packet, { route: [], ttl, recordHop: true });
        this._stats.packetsForwarded++;
      }
      this._sendDirect(forwarded, rec.link);
    }
    return forwarded;
  }

  _sendDirect(packet, link) {
    if (!link || !link.isReady) return false;
    const ok = link.sendData(packet);
    if (ok) {
      this._stats.packetsSent++;
      this._stats.bytesSent += packetByteSize(packet);
      this.emit(NodeEvent.PACKET_OUT, { id: packet.id, type: packet.type, dst: packet.dst });
    }
    return ok;
  }

  // -------------------------------------------------------------------------
  // Packet handling
  // -------------------------------------------------------------------------

  _onPacket(packet, link) {
    this._stats.packetsReceived++;
    this._stats.bytesReceived += packetByteSize(packet);
    const senderNodeId = link.peerNodeId;
    const v = validatePacket(packet);
    if (!v.ok) {
      this._stats.packetsDropped.invalid++;
      this._log.debug(`drop invalid packet: ${v.error}`);
      return;
    }
    if (!verifyOrigin(packet)) {
      this._stats.packetsDropped.badOriginSig++;
      this._log.warn(`drop packet ${packet.id}: bad origin signature from ${packet.src.slice(0, 8)}`);
      return;
    }
    if (!verifySenderSignature(packet, senderNodeId)) {
      this._stats.packetsDropped.badHopSig++;
      this._log.warn(`drop packet ${packet.id}: bad sender signature (claimed sender ${senderNodeId.slice(0, 8)})`);
      return;
    }

    const isBroadcast = packet.dst === BROADCAST;

    // Dedup: announcements are deduped by (origin, seq) so they can be
    // re-flooded after topology changes; everything else by packet id.
    if (isBroadcast) {
      if (packet.type === PacketType.ANNOUNCE) {
        if (packet.src === this.nodeId) return; // our own announce came back
        const body = packet.body || {};
        const key = `${packet.src}:${body.seq}`;
        if (this.seenAnnounce.has(key)) {
          this._stats.packetsDropped.duplicate++;
          return;
        }
      } else if (packet.type === PacketType.ROUTE_REQ) {
        if (this.seenRouteReq.has(`${packet.src}:${packet.id}`)) {
          this._stats.packetsDropped.duplicate++;
          return;
        }
      } else {
        if (this.seen.has(packet.id)) {
          this._stats.packetsDropped.duplicate++;
          return;
        }
        this.seen.set(packet.id, Date.now());
      }
      this._handleBroadcast(packet, senderNodeId, link);
      return;
    }

    // ---- unicast (or unicast-typed) packet ----
    if (this.seen.has(packet.id)) {
      this._stats.packetsDropped.duplicate++;
      return;
    }
    this.seen.set(packet.id, Date.now());

    let route = packet.route;
    let arrivedAtDestination = packet.dst === this.nodeId && route.length === 0;

    if (route.length > 0) {
      // Explicit source route: we must be the next hop.
      if (route[0] !== this.nodeId) {
        this._stats.packetsDropped.misrouted++;
        this._log.debug(`drop misrouted packet ${packet.id}: next hop ${route[0].slice(0, 8)} != self`);
        return;
      }
      route = route.slice(1);
      arrivedAtDestination = route.length === 0 && packet.dst === this.nodeId;
    }

    if (arrivedAtDestination) {
      this._deliverLocal(packet, senderNodeId);
      return;
    }

    if (route.length === 0) {
      // Not for us and no route left: undeliverable.
      this._stats.packetsDropped.misrouted++;
      this._sendRouteError(packet, senderNodeId, 'no_route', null);
      return;
    }

    // Transit forwarding.
    if (packet.ttl <= 1) {
      this._stats.packetsDropped.ttl++;
      return;
    }
    const nextHop = route[0];
    const rec = this.links.get(nextHop);
    if (!rec || !rec.link.isReady) {
      this._stats.packetsDropped.noRoute++;
      this._log.debug(`broken route for ${packet.id}: no link to ${nextHop.slice(0, 8)}`);
      this._sendRouteError(packet, senderNodeId, 'link_down', nextHop);
      return;
    }
    const fwd = forwardPacket(this.identity, packet, { route, ttl: packet.ttl - 1, recordHop: true });
    if (this._sendDirect(fwd, rec.link)) {
      this._stats.packetsForwarded++;
      this.emit(NodeEvent.PACKET_OUT, { id: packet.id, type: packet.type, dst: packet.dst, forwarded: true });
    }
  }

  _handleBroadcast(packet, senderNodeId, link) {
    if (packet.type === PacketType.ANNOUNCE) {
      const body = packet.body || {};
      const key = `${packet.src}:${body.seq}`;
      this.seenAnnounce.set(key, Date.now());
      this._stats.announcesReceived++;
      const changed = this.topology.applyAnnounce({ ...body, hops: packet.hops.length + 1 });
      this._log.debug(`announce from ${packet.src.slice(0, 8)} seq=${body.seq} neighbors=${(body.neighbors || []).length} gw=${!!body.gateway}`);
      if (changed) this.emit(NodeEvent.ROUTE_CHANGE, { reason: 'announce', origin: packet.src });
      this.emit(NodeEvent.PEER_ANNOUNCE, { origin: packet.src, seq: body.seq, gateway: !!body.gateway });
      // Flood onwards with TTL decremented (only if TTL allows and the flood
      // gate permits: at most once per (origin, floodId) per node-window).
      const floodId = body.flood || packet.id;
      if (packet.ttl > 1 && this._floodAllowed(packet.src, floodId)) {
        this._flood(packet, link, packet.ttl - 1);
      }
      return;
    }

    if (packet.type === PacketType.ROUTE_REQ) {
      this._handleRouteReq(packet, senderNodeId, link);
      return;
    }

    if (packet.type === PacketType.ROUTE_ERR) {
      // A route error for a request we originated
      this._handleRouteErr(packet);
      return;
    }

    if (packet.type === PacketType.NOTIFY) {
      // Broadcast notifications are delivered locally and flooded once.
      this._applyNotifySideEffects(packet);
      this._dispatchNotify(packet, true);
      this.emit(NodeEvent.NOTIFY, { from: packet.src, topic: packet.body?.topic || null, payload: packet.body?.payload ?? null, id: packet.id, broadcast: true });
      if (packet.ttl > 1 && this._floodAllowed(packet.src, packet.id)) this._flood(packet, link, packet.ttl - 1);
      return;
    }

    // Unknown broadcast type: flood if TTL permits so extensions can propagate.
    if (packet.ttl > 1) this._flood(packet, link, packet.ttl - 1);
  }

  /** A packet addressed to us. */
  _deliverLocal(packet, senderNodeId) {
    const type = packet.type;
    if (type === PacketType.REQ) {
      this._handleRequest(packet);
    } else if (type === PacketType.RES) {
      this._handleResponse(packet);
    } else if (type === PacketType.ROUTE_REP) {
      this._handleRouteRep(packet);
    } else if (type === PacketType.ROUTE_ERR) {
      this._handleRouteErr(packet);
    } else if (type === PacketType.NOTIFY) {
      this._applyNotifySideEffects(packet);
      this._dispatchNotify(packet, false);
      this.emit(NodeEvent.NOTIFY, { from: packet.src, topic: packet.body?.topic || null, payload: packet.body?.payload ?? null, id: packet.id, broadcast: false });
    } else if (type === PacketType.ANNOUNCE) {
      // unicast announce (direct neighbour exchange)
      const body = packet.body || {};
      const key = `${packet.src}:${body.seq}`;
      if (!this.seenAnnounce.has(key)) {
        this.seenAnnounce.set(key, Date.now());
        this._stats.announcesReceived++;
        const changed = this.topology.applyAnnounce({ ...body });
        if (changed) this.emit(NodeEvent.ROUTE_CHANGE, { reason: 'announce', origin: packet.src });
        this.emit(NodeEvent.PEER_ANNOUNCE, { origin: packet.src, seq: body.seq, gateway: !!body.gateway });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Route discovery (on-demand, DSR-like)
  // -------------------------------------------------------------------------

  /**
   * Flood a ROUTE_REQ looking for `target`.
   * Resolves with a path (array of node ids) or null on timeout.
   */
  discoverRoute(target, { timeoutMs = this.options.routeDiscoveryTimeoutMs, ttl = this.options.routeReqTtl ?? DEFAULTS.routeReqTtl ?? 8 } = {}) {
    if (this.links.has(target)) return Promise.resolve([target]);
    const maxTtl = Math.min(this.options.routeReqMaxTtl ?? 8, 16);
    const packet = createPacket(this.identity, {
      type: PacketType.ROUTE_REQ,
      src: this.nodeId,
      dst: BROADCAST,
      body: { target },
      route: [],
      ttl: Math.min(ttl, maxTtl),
    });
    this._stats.routeDiscoveries++;
    this.seen.set(packet.id, Date.now());
    const routeKey = `disc:${packet.id}`;
    return new Promise((resolve) => {
      const entry = {
        target,
        resolve,
        timer: setTimeout(() => {
          this.pending.delete(routeKey);
          resolve(null);
        }, timeoutMs),
      };
      if (entry.timer.unref) entry.timer.unref();
      this.pending.set(routeKey, entry);
      this._flood(packet, null);
    });
  }

  _handleRouteReq(packet, senderNodeId, link) {
    const body = packet.body || {};
    const target = body.target;
    if (!target) return;
    const reqKey = `${packet.src}:${packet.id}`;
    if (!this.seenRouteReq.has(reqKey)) {
      this.seenRouteReq.set(reqKey, Date.now());
      // path from origin to us = packet.hops (in order)
      const pathFromOrigin = [...packet.hops];
      if (target === this.nodeId) {
        // We are the target: reply along the reverse path.
        this._sendRouteRep(packet, pathFromOrigin, [this.nodeId]);
        return;
      }
      // Do we know a route to the target? Answer on behalf of it.
      const known = this.topology.pathTo(target);
      if (known && known.length) {
        this._sendRouteRep(packet, pathFromOrigin, [this.nodeId, ...known]);
        // Continue flooding too (target may send a fresher/optimal reply).
      }
    }
    if (packet.ttl > 1 && this._floodAllowed(packet.src, packet.id)) this._flood(packet, link, packet.ttl - 1);
  }

  _sendRouteRep(reqPacket, pathFromOrigin, pathFromResponder) {
    // Reply route: reverse of the path the request took, excluding the origin
    // (which is the final destination of the reply).
    const replyRoute = [...pathFromOrigin].reverse();
    const fullPath = pathFromOrigin.length ? [...pathFromOrigin, ...pathFromResponder] : [...pathFromResponder];
    const rep = createPacket(this.identity, {
      type: PacketType.ROUTE_REP,
      src: this.nodeId,
      dst: reqPacket.src,
      route: replyRoute,
      ttl: replyRoute.length + 2,
      body: { re: reqPacket.id, target: reqPacket.body?.target, path: fullPath },
    });
    if (replyRoute.length === 0) {
      // Origin should always be present in `hops`, but stay defensive: if it is
      // a direct neighbour, send the reply straight over that link.
      const direct = this.links.get(reqPacket.src);
      if (!direct) return;
      const signed = forwardPacket(this.identity, rep, { route: [], ttl: rep.ttl, recordHop: false });
      this._sendDirect(signed, direct.link);
      return;
    }
    const firstHop = replyRoute[0];
    const rec = this.links.get(firstHop);
    if (!rec) return;
    // Record that we are sending from ourselves: forwardPacket style signature
    const fwd = forwardPacket(this.identity, rep, { route: replyRoute, ttl: replyRoute.length + 1, recordHop: false });
    this._sendDirect(fwd, rec.link);
  }

  _handleRouteRep(packet) {
    const body = packet.body || {};
    let found = Array.isArray(body.path) ? body.path.filter((x) => typeof x === 'string') : null;
    if (!found || found.length < 2) return;
    const target = body.target || found[found.length - 1];
    if (found[found.length - 1] !== target) return;
    // Security: the discovered path must start with us (the requester), end at
    // the target, and include the node that signed/answered the ROUTE_REP.
    if (found[0] !== this.nodeId) return;
    if (!found.includes(packet.src)) return;
    // Store as a route usable by us: drop our own id, drop consecutive duplicates.
    const routePath = found.slice(1).filter((x, i, arr) => i === 0 || x !== arr[i - 1]);
    if (!routePath.length || routePath[routePath.length - 1] !== target) return;
    found = [this.nodeId, ...routePath];
    this._installRoute(target, routePath, { via: 'discovered', ttlMs: this.options.routeCacheTtlMs, cost: routePath.length });
    const key = `disc:${body.re}`;
    const pending = this.pending.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(key);
      pending.resolve(routePath);
    }
    this.emit(NodeEvent.ROUTE_CHANGE, { reason: 'route_rep', target, path: found });
  }

  _installRoute(dst, path, { via = 'topo', ttlMs = this.options.routeCacheTtlMs, cost = path.length } = {}) {
    if (!Array.isArray(path) || !path.length || path[path.length - 1] !== dst) return;
    const clean = path.filter((x, i) => i === 0 || x !== path[i - 1]);
    this.routes.set(dst, { path: clean, expiresAt: Date.now() + ttlMs, cost, via });
  }

  _sendRouteError(packet, senderNodeId, reason, failedHop) {
    if (packet.type === PacketType.ROUTE_ERR || packet.type === PacketType.ROUTE_REP) return;
    if (!this.links.has(packet.src) && !this.topology.pathTo(packet.src)) return;
    const path = this.topology.pathTo(packet.src);
    if (!path || !path.length) return;
    const err = createPacket(this.identity, {
      type: PacketType.ROUTE_ERR,
      src: this.nodeId,
      dst: packet.src,
      route: path,
      ttl: path.length + 2,
      body: { ref: packet.id, reason, failedHop, originalSrc: packet.src },
    });
    this._sendAlong(path, err);
    void senderNodeId;
  }

  _handleRouteErr(packet) {
    const body = packet.body || {};
    const ref = body.ref;
    if (!ref) return;
    // If the error refers to an in-flight request, fail fast so the caller can retry.
    const pending = this.pending.get(ref);
    if (pending) {
      pending.lastError = body.reason;
      if (pending.onRouteError) pending.onRouteError(body);
      return;
    }
    this.emit(NodeEvent.ROUTE_CHANGE, { reason: 'route_err', ref, failedHop: body.failedHop, from: packet.src });
  }

  // -------------------------------------------------------------------------
  // Routing
  // -------------------------------------------------------------------------

  /**
   * Resolve a route to `dst`: direct link > cached route > topology path >
   * on-demand discovery.
   * @returns {Promise<string[]>} list of node ids (first hop first), ends with dst
   */
  async resolveRoute(dst) {
    if (dst === this.nodeId) return [];
    if (this.links.has(dst)) return [dst];
    const cached = this.routes.get(dst);
    if (cached && cached.expiresAt > Date.now() && this._pathUsable(cached.path)) {
      return cached.path;
    }
    const topo = this.topology.pathTo(dst);
    if (topo && topo.length) {
      this._installRoute(dst, topo, { via: 'topo', ttlMs: Math.min(this.options.routeCacheTtlMs, 30000), cost: topo.length });
      return topo;
    }
    this.routes.delete(dst);
    const discovered = await this.discoverRoute(dst);
    if (discovered && discovered.length) return discovered;
    throw new NoRouteError(`no route to ${dst.slice(0, 12)}`);
  }

  _pathUsable(path) {
    if (!path.length) return false;
    if (!this.links.has(path[0])) return false;
    // If there are intermediate hops, verify they're still known (and not expired
    // from topology) when path length > 1.
    if (path.length > 1) {
      for (let i = 0; i < path.length - 1; i++) {
        const hop = path[i];
        if (i === 0) continue;
        if (!this.topology.nodes.has(hop) && !this.links.has(hop)) return false;
      }
    }
    return true;
  }

  _sendAlong(path, packet) {
    // path excludes self, ends with dst
    const firstHop = path[0];
    const rec = this.links.get(firstHop);
    if (!rec || !rec.link.isReady) throw new NoRouteError(`no link to first hop ${firstHop.slice(0, 8)}`);
    const framed = { ...packet, route: path };
    // Sign with our identity for the immediate sender and record ourselves in
    // `hops` so the destination can reply along the reverse path.
    const signed = forwardPacket(this.identity, framed, { route: path, ttl: packet.ttl, recordHop: true });
    const ok = this._sendDirect(signed, rec.link);
    if (!ok) throw new NoRouteError('link send failed');
    return signed;
  }

  /**
   * Send a packet to dst, resolving and retrying routes as needed.
   * @returns {Promise<object>} the signed packet actually sent
   */
  async sendPacketTo(dst, buildPacket, { retries = 2 } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let path;
      try {
        path = await this.resolveRoute(dst);
      } catch (err) {
        lastErr = err;
        if (attempt < retries) {
          await sleep(150 * (attempt + 1));
          continue;
        }
        throw err;
      }
      if (!path.length) {
        // dst is self: deliver locally
        const p = buildPacket([]);
        this._deliverLocal(p, this.nodeId);
        return p;
      }
      try {
        const packet = buildPacket(path);
        const sent = this._sendAlong(path, packet);
        return sent;
      } catch (err) {
        lastErr = err;
        // Route went stale — drop cache and retry with a fresh one.
        this.routes.delete(dst);
        if (attempt < retries) await sleep(150 * (attempt + 1));
      }
    }
    throw lastErr || new NoRouteError(`no route to ${dst.slice(0, 12)}`);
  }

  // -------------------------------------------------------------------------
  // Application API: request / response / notify
  // -------------------------------------------------------------------------

  /** Register a handler for inbound requests on a service name. */
  onRequest(service, handler) {
    // handler({ from, service, payload, reply, packet }) => Promise<any> | any
    this.requestHandlers.set(service, handler);
    return () => this.requestHandlers.delete(service);
  }

  /**
   * Register a handler for inbound NOTIFY messages carrying `topic` (unicast
   * or broadcast). Used by the gateway-side tunnel manager (`topic:'tunnel'`).
   * handler({ from, payload, packet })
   */
  onNotify(topic, handler) {
    if (!this.notifyHandlers.has(topic)) this.notifyHandlers.set(topic, new Set());
    this.notifyHandlers.get(topic).add(handler);
    return () => this.notifyHandlers.get(topic)?.delete(handler);
  }

  /** Dispatch an inbound NOTIFY to registered topic handlers + tunnel data. */
  _dispatchNotify(packet, broadcast) {
    const body = packet.body || {};
    const topic = body.topic || null;
    const payload = body.payload ?? null;
    if (topic === 'tunnel' && payload && typeof payload === 'object' && payload.id) {
      const dispatch = this._tunnelHandlers.get(payload.id);
      if (dispatch) {
        try {
          dispatch(payload);
        } catch (err) {
          this._log.debug(`tunnel dispatch error: ${err.message}`);
        }
      }
    }
    const set = topic ? this.notifyHandlers.get(topic) : null;
    if (set) {
      for (const fn of [...set]) {
        try {
          fn({ from: packet.src, payload, topic, broadcast, packet });
        } catch (err) {
          this._log.debug(`notify handler error (${topic}): ${err.message}`);
        }
      }
    }
  }

  /**
   * Send a request to dst and await the response.
   * @param {string} dst
   * @param {{service: string, payload: any, timeoutMs?: number, ttl?: number}} opts
   */
  async request(dst, { service, payload = null, timeoutMs = this.options.requestTimeoutMs, ttl = this.options.defaultTtl ?? 12 }) {
    if (dst === this.nodeId) throw new Error('request to self is not supported');
    this._stats.requestsSent++;
    const reqId = b64u.enc(randomBytes(9));
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        this._stats.requestsTimedOut++;
        reject(new RequestTimeoutError(`request ${service} to ${dst.slice(0, 8)} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      const entry = { resolve, reject, timer, dst, service, reqId, path: null };
      // A ROUTE_ERR about this request means the path broke mid-flight: reject
      // immediately so the caller (e.g. gateway failover) can try another path.
      entry.onRouteError = (info = {}) => {
        if (!this.pending.has(reqId)) return;
        clearTimeout(timer);
        this.pending.delete(reqId);
        this._stats.requestsFailed++;
        const err = new Error(`route error: ${info.reason || 'route failed'}`);
        err.code = 'route_err';
        reject(err);
      };
      this.pending.set(reqId, entry);
    });
    // If the send path throws early (no route), we never await responsePromise:
    // make sure its later timeout rejection is not an unhandled rejection.
    responsePromise.catch(() => {});

    try {
      const self = this;
      await (async function sendWithTtl() {
        // Route length is only known after resolution; TTL must cover the full
        // path, so we resolve first, then build the packet with the right TTL.
        const path = await self.resolveRoute(dst);
        if (!path.length) throw new NoRouteError('destination is self');
        const pend = self.pending.get(reqId);
        if (pend) pend.path = path;
        const packet = createPacket(self.identity, {
          type: PacketType.REQ,
          id: reqId,
          src: self.nodeId,
          dst,
          route: path,
          ttl: Math.max(ttl, path.length + 2),
          body: { service, payload },
        });
        self._sendAlong(path, packet);
      })();
    } catch (err) {
      const p = this.pending.get(reqId);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(reqId);
      }
      this._stats.requestsFailed++;
      throw err;
    }

    try {
      const res = await responsePromise;
      this._stats.requestsOk++;
      return res;
    } catch (err) {
      this._stats.requestsFailed++;
      throw err;
    }
  }

  /**
   * Send a one-way notification to dst.
   * Broadcast: pass dst = '*' to flood.
   */
  async notify(dst, { topic = null, payload = null, ttl = this.options.defaultTtl ?? 12 } = {}) {
    if (dst === BROADCAST) {
      const packet = createPacket(this.identity, {
        type: PacketType.NOTIFY,
        src: this.nodeId,
        dst: BROADCAST,
        route: [],
        ttl,
        body: { topic, payload },
      });
      this.seen.set(packet.id, Date.now());
      this._flood(packet, null);
      return packet.id;
    }
    // Resolve first so TTL covers the full path length.
    const path = await this.resolveRoute(dst);
    if (!path.length) throw new NoRouteError('destination is self');
    const packet = createPacket(this.identity, {
      type: PacketType.NOTIFY,
      src: this.nodeId,
      dst,
      route: path,
      ttl: Math.max(ttl, path.length + 2),
      body: { topic, payload },
    });
    this._sendAlong(path, packet);
    return packet.id;
  }

  _handleRequest(packet) {
    const { service, payload } = packet.body || {};
    const from = packet.src;
    const reqId = packet.id;
    this.emit(NodeEvent.REQUEST, { from, service, payload, id: reqId });

    const sendResponse = async (ok, payloadOut, error = null) => {
      // Response routes back along the reverse of the path the request took.
      const reversePath = [...packet.hops].reverse();
      const replyPacket = (path, body) =>
        createPacket(this.identity, {
          type: PacketType.RES,
          id: b64u.enc(randomBytes(9)),
          src: this.nodeId,
          dst: from,
          route: path,
          ttl: path.length + 3,
          body: { re: reqId, ...body },
        });

      // Responses larger than MAX_RES_CHUNK_CHARS are split into several RES
      // packets carrying string parts of the JSON-encoded payload; the
      // requester reassembles them (see _handleResponse).
      let bodies;
      const json = JSON.stringify(payloadOut ?? null);
      if (json.length <= this.options.maxResponseChunkChars) {
        bodies = [{ ok, payload: payloadOut ?? null, error }];
      } else {
        const total = Math.ceil(json.length / this.options.maxResponseChunkChars);
        bodies = [];
        for (let i = 0; i < total; i++) {
          bodies.push({ ok, chunk: i, total, part: json.slice(i * this.options.maxResponseChunkChars, (i + 1) * this.options.maxResponseChunkChars), error });
        }
      }

      for (const body of bodies) {
        if (reversePath.length === 0) {
          // requester is a direct neighbour
          const p = replyPacket([], body);
          this._deliverLocal(p, this.nodeId);
          continue;
        }
        try {
          const rec = this.links.get(reversePath[0]);
          if (!rec) throw new NoRouteError('reply path broken');
          const p = replyPacket(reversePath, body);
          const signed = forwardPacket(this.identity, p, { route: reversePath, ttl: reversePath.length + 3, recordHop: false });
          this._sendDirect(signed, rec.link);
        } catch (err) {
          // Fall back to topology routing
          try {
            await this.sendPacketTo(from, (path) => replyPacket(path, body));
          } catch (err2) {
            this._log.debug(`could not send response to ${from.slice(0, 8)}: ${err2.message}`);
            return;
          }
        }
      }
    };

    const handler = this.requestHandlers.get(service);
    if (!handler) {
      // Built-in: "ping" service
      if (service === 'ping') {
        sendResponse(true, { pong: true, nodeId: this.nodeId, name: this.name, time: Date.now(), echo: payload });
        return;
      }
      if (service === 'identify') {
        sendResponse(true, {
          nodeId: this.nodeId,
          name: this.name,
          protocol: PROTOCOL_VERSION,
          gateway: !!this.gateway,
          gatewayInfo: this.gateway?.info || null,
          neighbors: this._neighbors(),
          names: this.names.all().map((r) => ({ name: r.name, site: r.site, services: r.services })),
          uptimeMs: Date.now() - this._stats.startedAt,
        });
        return;
      }
      if (service === 'names.list') {
        // Return this node's local name view (records it has signed or accepted).
        sendResponse(true, { records: this.names.all() });
        return;
      }
      sendResponse(false, null, `unknown service: ${service}`);
      return;
    }
    Promise.resolve()
      .then(() => handler({ from, service, payload, reply: (out) => sendResponse(true, out), fail: (err) => sendResponse(false, null, String(err?.message || err)), packet }))
      .then((result) => {
        // If the handler returned a value and did not call reply() explicitly, reply with it.
        if (result !== undefined && !result?.__handled) sendResponse(true, result ?? null);
      })
      .catch((err) => {
        sendResponse(false, null, String(err?.message || err));
      });
  }

  _handleResponse(packet) {
    const body = packet.body || {};
    const re = body.re;
    if (!re) return;
    const pending = this.pending.get(re);
    if (!pending) return;

    if (Number.isInteger(body.total) && body.total > 1) {
      // Chunked response: collect parts, resolve when complete.
      if (body.total > 128) {
        // A peer should never send more than ~128 chunks (16 MiB) for one response.
        clearTimeout(pending.timer);
        this.pending.delete(re);
        pending.reject(new Error('chunked response too large'));
        return;
      }
      if (!pending.chunks) pending.chunks = new Array(body.total).fill(undefined);
      const idx = body.chunk;
      if (!Number.isInteger(idx) || idx < 0 || idx >= pending.chunks.length) return;
      if (typeof body.part !== 'string' || body.part.length > 256 * 1024) return;
      pending.chunks[idx] = body.part;
      pending.chunksReceived = (pending.chunksReceived || 0) + 1;
      if (pending.chunksReceived < body.total) return;
      // All parts arrived
      const json = pending.chunks.join('');
      clearTimeout(pending.timer);
      this.pending.delete(re);
      if (!body.ok) {
        pending.reject(new Error(body.error || 'remote error'));
        return;
      }
      try {
        pending.resolve(JSON.parse(json));
      } catch (err) {
        pending.reject(new Error(`malformed chunked response: ${err.message}`));
      }
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(re);
    if (body.ok) pending.resolve(body.payload ?? null);
    else pending.reject(new Error(body.error || 'remote error'));
  }

  /** Side effects of NOTIFY packets (BNS name records, ...). */
  _applyNotifySideEffects(packet) {
    const body = packet.body || {};
    if (body.topic === 'bns.name' && body.payload) {
      const rec = body.payload;
      // The packet's origin must be the record's owner: prevents anyone from
      // publishing a record on behalf of another node.
      if (rec.nodeId !== packet.src) return;
      const changed = this.names.put(rec);
      if (changed) {
        this.emit(NodeEvent.PEER_ANNOUNCE, { origin: packet.src, type: 'bns.name', name: rec.name });
        this._log.debug(`accepted BNS record ${rec.name} -> ${rec.nodeId.slice(0, 8)} (site ${rec.site})`);
      }
    }
  }

  /**
   * Publish a name record from this node (signed by this node's identity).
   * The record is delivered to all nodes (broadcast NOTIFY) and also to each
   * direct neighbour as a unicast NOTIFY (so a lossy flood still converges).
   * Uses NOTIFY carrying the record; origin signature already authenticates it.
   */
  async publishName(record) {
    if (record.nodeId !== this.nodeId) throw new Error('cannot publish a name record owned by another node');
    const v = validateNameRecord(record);
    if (!v.ok) throw new Error(`invalid name record: ${v.error}`);
    this.names.put(record);
    // unicast to direct neighbours (reliable), then broadcast for the mesh
    for (const rec of this.links.values()) {
      if (!rec.link.isReady) continue;
      const p = createPacket(this.identity, {
        type: PacketType.NOTIFY,
        src: this.nodeId,
        dst: rec.nodeId,
        route: [rec.nodeId],
        ttl: 3,
        body: { topic: 'bns.name', payload: record },
      });
      this._sendDirect(p, rec.link);
    }
    await this.notify(BROADCAST, { topic: 'bns.name', payload: record, ttl: 8 });
    return record;
  }

  /**
   * Browse a site hosted on another node (Becetti Web, service `web.get`).
   * @param {string} nodeId host node
   * @param {{site: string, path?: string, timeoutMs?: number}} opts
   * @returns {Promise<{status:number, contentType:string, body:Buffer, size:number, title?:string}>}
   */
  async webGet(nodeId, { site, path: p = '/', timeoutMs = this.options.requestTimeoutMs } = {}) {
    const res = await this.request(nodeId, { service: 'web.get', payload: { site, path: p }, timeoutMs });
    if (!res || typeof res !== 'object') throw new Error('malformed web.get response');
    return {
      status: res.status,
      contentType: res.contentType || 'application/octet-stream',
      body: res.body ? Buffer.from(res.body, 'base64') : Buffer.alloc(0),
      size: res.size ?? 0,
      title: res.title,
      site: res.site,
      path: res.path,
    };
  }

  /** List sites hosted on a node. */
  async webList(nodeId, { timeoutMs = this.options.requestTimeoutMs } = {}) {
    const res = await this.request(nodeId, { service: 'web.list', payload: null, timeoutMs });
    return Array.isArray(res?.sites) ? res.sites : [];
  }

  /**
   * Fetch a URL through the mesh. Supports:
   *   - http(s):// URLs  -> through a gateway (gateway.http)
   *   - <name>.becetti / .freeweb / .bns  -> BNS resolution + Becetti Web (`web.get`)
   *     e.g.  "alice.becetti", "becetti://alice.becetti/blog/index.html"
   *   - <self-certifying-name>.<tld>      -> resolved by matching known nodes
   *
   * @param {string} url
   * @param {object} [opts]
   */
  async fetchAny(url, opts = {}) {
    const s = String(url || '').trim();
    const c = parseBecettiUrl(s);
    if (c) return await this._fetchBecettiUrl(c, opts);
    return await this.fetchUrl(s, opts);
  }

  async _fetchBecettiUrl({ name, path: p }, opts = {}) {
    const canonical = name;
    let resolved = this.names.resolve(canonical);
    if (!resolved) {
      // Try self-certifying name against all known nodes.
      const known = [...this.topology.nodes.keys(), ...this.links.keys(), this.nodeId];
      resolved = this.names.resolve(canonical, { nodes: known });
      if (!resolved) {
        // As a last resort, ask the mesh (nearest neighbours) for records we miss.
        await this.syncNames().catch(() => {});
        resolved = this.names.resolve(canonical, { nodes: [...new Set([...this.topology.nodes.keys(), ...this.links.keys(), this.nodeId])] });
      }
    }
    if (!resolved) throw new NoRouteError(`unknown name: ${canonical}`);
    const nodeId = resolved.nodeId;
    const site = resolved.site || /^[^.]+/.exec(canonical)[0];
    const res = await this.webGet(nodeId, { site, path: p, timeoutMs: opts.timeoutMs || this.options.requestTimeoutMs });
    if (opts.returnEnvelope) return { ...res, nodeId, name: canonical };
    return {
      status: res.status,
      headers: { 'content-type': res.contentType, 'x-becetti-site': `${site}.${canonical.split('.').pop()}`, 'x-becetti-host': nodeId, 'x-becetti-via': nodeId },
      body: res.body,
      truncated: false,
      via: nodeId,
      name: canonical,
    };
  }

  /**
   * Ask neighbours for name records we do not have (best-effort, bounded).
   * Used lazily when resolving an unknown name.
   */
  async syncNames({ timeoutMs = 1500 } = {}) {
    const asked = [...this.links.keys()].slice(0, 4);
    if (!asked.length) return 0;
    const before = this.names.records.size;
    await Promise.all(
      asked.map(async (nodeId) => {
        try {
          const res = await this.request(nodeId, { service: 'names.list', payload: null, timeoutMs });
          for (const rec of res?.records || []) {
            if (rec && rec.nodeId !== this.nodeId) this.names.put(rec);
          }
        } catch {
          /* ignore */
        }
      }),
    );
    return this.names.records.size - before;
  }

  // -------------------------------------------------------------------------
  // Mesh tunnels (CONNECT-style TCP streams) + mesh DNS
  // -------------------------------------------------------------------------

  /**
   * Open a TCP byte-stream tunnel to host:port through a gateway.
   * @param {string} host
   * @param {number} port
   * @param {{timeoutMs?:number, gatewayNodeId?:string, chunkSize?:number, window?:number}} [opts]
   * @returns {Promise<import('./tunnel.mjs').MeshTunnel>}
   */
  async openTunnel(host, port, opts = {}) {
    const { openTunnel } = await import('./tunnel.mjs');
    return await openTunnel(this, host, port, opts);
  }

  /** Resolve a DNS name through a gateway (`gateway.dns`), with local cache. */
  async resolveDns(name, type = 'A', opts = {}) {
    if (!this._dnsResolver) {
      const { MeshDnsResolver } = await import('./dns.mjs');
      this._dnsResolver = new MeshDnsResolver({ node: this, timeoutMs: opts.timeoutMs || 4000 });
    }
    return await this._dnsResolver.resolve(name, type, opts);
  }

  // -------------------------------------------------------------------------
  // Gateways & HTTP
  // -------------------------------------------------------------------------

  /** List gateways known to the mesh (closest first). */
  gateways() {
    return this.topology.gatewayNodes();
  }

  /**
   * All known gateways, enriched with *our own* observations
   * (in-flight requests, last success, failures) and their announced
   * health/load. Sorted by a score that combines path cost, whether the
   * gateway reports itself healthy, its latency and its load.
   */
  gatewayDescriptions() {
    const now = Date.now();
    const out = this.gateways().map((g) => {
      const obs = this._gwHealth.get(g.nodeId) || { inflight: 0, failures: 0, lastOkAt: 0 };
      const announced = g.gwHealth || null;
      const healthy = announced ? announced.ok !== false : true;
      const latencyMs = announced && Number.isFinite(announced.latencyMs) ? announced.latencyMs : null;
      const load = announced && Number.isFinite(announced.load) ? announced.load : 0;
      const cost = Number.isFinite(g.cost) ? g.cost : Infinity;
      // Lower score is better. Path cost dominates; health and load add small
      // penalties so a dead or overloaded gateway is avoided before failure.
      const score =
        cost +
        (healthy ? 0 : 1000) +
        (latencyMs != null ? Math.min(latencyMs, 5000) / 1000 : 0) +
        Math.min(load, 50) * 0.05 +
        Math.min(obs.inflight, 50) * 0.2 +
        Math.min(obs.failures, 10) * 0.5;
      return {
        nodeId: g.nodeId,
        cost,
        score,
        info: g.gatewayInfo,
        health: {
          ok: healthy,
          latencyMs,
          load,
          inflight: obs.inflight,
          failures: obs.failures,
          lastOkAgeMs: obs.lastOkAt ? now - obs.lastOkAt : null,
        },
      };
    });
    out.sort((a, b) => a.score - b.score || (a.nodeId < b.nodeId ? -1 : 1));
    return out;
  }

  /** Pick the best gateway (by gatewayDescriptions score). */
  pickGateway() {
    const list = this.gatewayDescriptions().filter((g) => Number.isFinite(g.cost));
    return list.length ? list[0] : null;
  }

  /**
   * Fetch an http(s) URL through the mesh via a gateway node.
   * @param {string} url
   * @param {{method?: string, headers?: Record<string,string>, body?: string|Buffer, timeoutMs?: number, maxBytes?: number, gatewayNodeId?: string}} [opts]
   */
  async fetchUrl(url, opts = {}) {
    const payload = {
      url,
      method: (opts.method || 'GET').toUpperCase(),
      headers: opts.headers || {},
      body: opts.body ? Buffer.from(opts.body).toString('base64') : null,
      maxBytes: opts.maxBytes ?? 2 * 1024 * 1024,
    };
    // Candidate gateways: the explicitly requested one, else ALL known gateways
    // ordered by gatewayDescriptions() score (path cost + announced health +
    // load + our own failures). A gateway that just failed is tried last for a
    // short cool-down period, and any gateway is skipped while it reports
    // itself unhealthy for longer than the health staleness window.
    let candidates;
    if (opts.gatewayNodeId) candidates = [opts.gatewayNodeId];
    else candidates = this.gatewayDescriptions().filter((g) => Number.isFinite(g.cost)).map((g) => g.nodeId);
    if (!candidates.length) throw new NoRouteError('no gateway available in the mesh');
    const maxTries = Math.max(1, opts.maxGateways ?? Math.min(candidates.length, 8));

    const errors = [];
    let policyError = null;
    let attempts = 0;
    let skippedUnhealthy = 0;
    const tried = new Set();
    for (const gw of candidates) {
      if (attempts >= maxTries) break;
      if (tried.has(gw)) continue;
      tried.add(gw);
      const health = this._gwHealth.get(gw) || { lastOkAt: 0, failures: 0, latencyMs: 0, inflight: 0 };
      // Cool-down: after 2 consecutive failures, put this gateway behind the rest.
      if (health.failures >= 2 && Date.now() - (health.lastFailureAt || 0) < (opts.failureCooldownMs ?? 15000)) {
        skippedUnhealthy++;
        continue;
      }
      attempts++;
      health.inflight++;
      this._gwHealth.set(gw, health);
      const startedAt = Date.now();
      try {
        const res = await this.request(gw, {
          service: 'gateway.http',
          payload,
          timeoutMs: opts.timeoutMs ?? 30000,
        });
        health.inflight = Math.max(0, health.inflight - 1);
        if (!res || typeof res !== 'object') throw new Error('malformed gateway response');
        const bodyBuf = res.body ? Buffer.from(res.body, 'base64') : Buffer.alloc(0);
        health.lastOkAt = Date.now();
        health.latencyMs = startedAt ? health.latencyMs * 0.7 + (Date.now() - startedAt) * 0.3 : 0;
        health.failures = 0;
        return {
          status: res.status,
          headers: res.headers || {},
          body: bodyBuf,
          truncated: !!res.truncated,
          via: gw,
          cached: !!res.cached,
          // Offline ("quota ran out") answers from a station's on-disk cache.
          offline: !!res.offline,
          stale: !!res.stale,
          ageMs: typeof res.ageMs === 'number' ? res.ageMs : undefined,
          gatewayLatencyMs: Date.now() - startedAt,
          attempts,
        };
      } catch (err) {
        health.inflight = Math.max(0, health.inflight - 1);
        const msg = String(err?.message || err);
        const isPolicy = /blocked_|host_not_allowed|method_not_allowed|bad_url|bad_scheme|blocked_port/.test(msg);
        if (isPolicy) {
          // The gateway itself answered: it is alive. Not a transport failure.
          health.lastOkAt = Date.now();
          health.failures = 0;
          if (!policyError) policyError = err;
        } else {
          health.failures++;
          health.lastFailureAt = Date.now();
        }
        errors.push(`${gw.slice(0, 8)}: ${msg}`);
      }
    }
    if (policyError) throw policyError;
    if (skippedUnhealthy && attempts === 0) {
      throw new Error(`all gateways are unhealthy right now (${skippedUnhealthy} skipped)`);
    }
    throw new Error(`all gateways failed: ${errors.join('; ')}`);
  }

  /**
   * Probe every gateway with a `gateway.info` request and record the observed
   * round-trip latency. Returns one row per gateway (never throws for a dead
   * gateway: it is reported as `ok: false` with the error).
   * @param {{timeoutMs?: number}} [opts]
   */
  async probeGateways({ timeoutMs = 4000 } = {}) {
    const list = this.gateways().filter((g) => Number.isFinite(g.cost));
    const results = await Promise.all(
      list.map(async (g) => {
        const startedAt = Date.now();
        try {
          const info = await this.request(g.nodeId, { service: 'gateway.info', payload: null, timeoutMs });
          const rttMs = Date.now() - startedAt;
          const health = this._gwHealth.get(g.nodeId) || { failures: 0, inflight: 0, latencyMs: 0, lastOkAt: 0 };
          health.latencyMs = health.latencyMs ? health.latencyMs * 0.7 + rttMs * 0.3 : rttMs;
          health.lastOkAt = Date.now();
          health.failures = 0;
          this._gwHealth.set(g.nodeId, health);
          return {
            nodeId: g.nodeId,
            ok: true,
            rttMs,
            name: info?.name || g.gatewayInfo?.name || '',
            usage: info?.usage || null,
            policy: info?.policy || null,
          };
        } catch (err) {
          const health = this._gwHealth.get(g.nodeId) || { failures: 0, inflight: 0, latencyMs: 0, lastOkAt: 0 };
          health.failures++;
          health.lastFailureAt = Date.now();
          this._gwHealth.set(g.nodeId, health);
          return { nodeId: g.nodeId, ok: false, rttMs: null, error: String(err?.message || err), name: g.gatewayInfo?.name || '' };
        }
      }),
    );
    results.sort((a, b) => (b.ok ? 1 : 0) - (a.ok ? 1 : 0) || (a.rttMs ?? 1e9) - (b.rttMs ?? 1e9) || (a.nodeId < b.nodeId ? -1 : 1));
    return results;
  }

  /** Convenience: GET a URL as text. */
  async fetchText(url, opts = {}) {
    const res = await this.fetchUrl(url, opts);
    return { status: res.status, headers: res.headers, text: res.body.toString('utf8'), via: res.via, truncated: res.truncated };
  }

  // -------------------------------------------------------------------------
  // Status / metrics
  // -------------------------------------------------------------------------

  stats() {
    return {
      nodeId: this.nodeId,
      name: this.name,
      uptimeMs: Date.now() - this._stats.startedAt,
      links: this.links.size,
      ...this._stats,
      rttMs: this._stats.rttMs.value,
    };
  }

  status() {
    return {
      nodeId: this.nodeId,
      name: this.name,
      listening: this._listening ? `${this._listening.host}:${this._listening.port}` : null,
      gateway: !!this.gateway,
      links: [...this.links.values()].map((r) => ({
        nodeId: r.nodeId,
        direction: r.direction,
        address: r.address,
        rttMs: Math.round(r.link.rtt.samples ? r.link.rtt.value : 0),
        bytesIn: r.link.bytesIn,
        bytesOut: r.link.bytesOut,
        framesIn: r.link.framesIn,
        framesOut: r.link.framesOut,
        sessionId: r.link.sessionId,
      })),
      topology: this.topology.snapshot(),
      gateways: this.gatewayDescriptions().map((g) => ({ nodeId: g.nodeId, cost: Number.isFinite(g.cost) ? Math.round(g.cost * 10) / 10 : null, score: Number.isFinite(g.score) ? Math.round(g.score * 100) / 100 : null, info: g.info, health: g.health })),
      names: this.names.all().map((r) => ({ name: r.name, nodeId: r.nodeId, site: r.site, services: r.services, seq: r.seq })),
      routes: [...this.routes.entries()].map(([dst, r]) => ({ dst, hops: r.path.length, via: r.via, expiresInMs: r.expiresAt - Date.now() })),
      stats: this.stats(),
    };
  }
}

function packetByteSize(p) {
  try {
    return Buffer.byteLength(JSON.stringify(p), 'utf8');
  } catch {
    return 0;
  }
}

/**
 * Parse a "Becetti URL": `name.becetti[/path]`, `becetti://name.becetti/path`,
 * or a bare `alice` (assumed to be `alice.becetti`). Returns null when the
 * string is not a BNS-style name (e.g. it is an http(s) URL).
 */
export function parseBecettiUrl(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return null;
  if (/^becetti:\/\//i.test(s)) {
    const rest = s.replace(/^becetti:\/\//i, '');
    const slash = rest.indexOf('/');
    const name = slash === -1 ? rest : rest.slice(0, slash);
    const p = slash === -1 ? '/' : rest.slice(slash);
    const c = parseNameForUrl(name);
    return c ? { name: c, path: p || '/' } : null;
  }
  // bare host/path form
  const slash = s.indexOf('/');
  const hostPart = slash === -1 ? s : s.slice(0, slash);
  const p = slash === -1 ? '/' : s.slice(slash);
  const c = parseNameForUrl(hostPart);
  if (!c) return null;
  return { name: c, path: p || '/' };
}

function parseNameForUrl(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h) return null;
  // Only BNS tlds or bare single-label names
  const parts = h.split('.');
  if (parts.length === 1) return `${parts[0]}.becetti`;
  if (parts.length === 2 && ['becetti', 'freeweb', 'bns'].includes(parts[1])) return h;
  return null;
}

/** Local non-loopback IPv4 addresses of this machine (best effort). */
export function localAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) out.push({ name, address: addr.address });
    }
  }
  return out;
}
