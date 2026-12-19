/**
 * LAN discovery for FUNP nodes.
 *
 * A node that listens on a normal port can be found automatically by other
 * nodes on the same local network — no manual peer addresses needed. This is
 * the first piece of "zero-configuration" mesh networking.
 *
 * How it works:
 *   - Every node joins the administrative multicast group 239.255.66.66:46656
 *     (UDP, IPv4) and, once per interval, sends a small discovery beacon:
 *
 *       FUNP-DISCOVER/1 {"nodeId":"...","port":46656,"name":"...","proto":1,"flood":false}
 *
 *   - Receivers ignore beacons from themselves and from nodes they are already
 *     linked to, and call `onPeer({ nodeId, host, port, name })`. The engine
 *     turns that into a peering attempt (pinned to the announced nodeId so an
 *     imposter at the same address cannot hijack the link).
 *
 *   - When a node receives a beacon from someone it is NOT connected to, it
 *     replies with a *unicast* beacon directly to the sender (so discovery
 *     works even when multicast is filtered in one direction, which is common
 *     on Wi-Fi).
 *
 * `FUNP-DISCOVER_TRANSPORT` may be set to `"udp4"` to fake discovery over
 * loopback for tests (see `DiscoveryTransport`).
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { Emitter, createLogger, isPrivateHost } from './util.mjs';

export const DISCOVERY_MAGIC = 'FUNP-DISCOVER/1';
export const DISCOVERY_GROUP = '239.255.66.66';
export const DISCOVERY_PORT = 46656;

export class LanDiscovery extends Emitter {
  /**
   * @param {object} opts
   * @param {string} opts.nodeId
   * @param {string} opts.name
   * @param {() => number} opts.getPort  current listening TCP port
   * @param {(peer:{nodeId:string, host:string, port:number, name:string}) => void} [opts.onPeer]
   * @param {(nodeId:string) => boolean} [opts.isLinked]  true if already linked to nodeId
   * @param {string} [opts.group]
   * @param {number} [opts.port]
   * @param {number} [opts.intervalMs]
   * @param {string} [opts.interface]  bind address (default 0.0.0.0)
   * @param {boolean} [opts.loopback]  also deliver beacons locally (tests)
   * @param {object} [opts.logger]
   */
  constructor({
    nodeId,
    name = '',
    getPort,
    onPeer = null,
    isLinked = () => false,
    group = DISCOVERY_GROUP,
    port = DISCOVERY_PORT,
    intervalMs = 5000,
    interface: bindAddr = '0.0.0.0',
    loopback = false,
    logger = null,
  }) {
    super();
    if (!nodeId) throw new Error('LanDiscovery requires nodeId');
    if (typeof getPort !== 'function') throw new Error('LanDiscovery requires getPort');
    this.nodeId = nodeId;
    this.name = name;
    this.getPort = getPort;
    this.onPeer = onPeer;
    this.isLinked = isLinked;
    this.group = group;
    this.port = port;
    this.intervalMs = intervalMs;
    this.bindAddr = bindAddr;
    this.loopback = loopback;
    this.logger = logger || createLogger('discovery', { level: 'warn' });
    this.socket = null;
    this.timer = null;
    this.started = false;
    this.counters = { sent: 0, received: 0, ignoredSelf: 0, ignoredKnown: 0, peersFound: 0, replies: 0, bad: 0 };
    this._seen = new Map(); // nodeId -> last beacon time
  }

  /** Interface addresses that can carry multicast (for info/debug). */
  static localMulticastInterfaces() {
    const out = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        out.push({ name, address: a.address, netmask: a.netmask });
      }
    }
    return out;
  }

  _beacon(extra = {}) {
    const payload = {
      nodeId: this.nodeId,
      name: this.name,
      proto: 1,
      port: extra.port || this.getPort(),
      reply: !!extra.reply,
    };
    return Buffer.from(JSON.stringify(payload), 'utf8');
  }

  _packet(extra) {
    const body = this._beacon(extra);
    const magic = Buffer.from(DISCOVERY_MAGIC + ' ', 'utf8');
    return Buffer.concat([magic, body]);
  }

  async start() {
    if (this.started) return this;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;
    socket.on('error', (err) => this.logger.warn(`discovery socket error: ${err.message}`));
    socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(this.port, this.bindAddr, () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
    // Join on every usable interface; ignore failures on interfaces without multicast
    for (const iface of LanDiscovery.localMulticastInterfaces()) {
      try {
        socket.addMembership(this.group, iface.address);
      } catch {
        /* not all interfaces support multicast */
      }
    }
    try {
      if (LanDiscovery.localMulticastInterfaces().length === 0) socket.addMembership(this.group, '127.0.0.1');
    } catch {
      /* loopback-only environments */
    }
    try {
      socket.setMulticastTTL(1);
      socket.setMulticastLoopback(true);
      socket.setBroadcast(true);
    } catch {
      /* some kernels restrict this */
    }
    this.started = true;
    this._sendBeacon(true);
    this.timer = setInterval(() => this._sendBeacon(true), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.emit('started', { port: this.port, group: this.group });
    return this;
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      this.socket?.close();
    } catch {}
    this.socket = null;
    this.emit('stopped', {});
  }

  _sendBeacon(multicast) {
    if (!this.socket || !this.started) return;
    const pkt = this._packet({});
    this.counters.sent++;
    try {
      if (multicast && LanDiscovery.localMulticastInterfaces().length > 0) {
        this.socket.send(pkt, this.port, this.group, (err) => {
          if (err) this.logger.debug(`multicast send failed: ${err.message}`);
        });
      }
      // In tests (or when multicast is unavailable) deliver to ourselves on loopback.
      if (this.loopback) {
        this.socket.send(pkt, this.port, '127.0.0.1', () => {});
      }
    } catch (err) {
      this.logger.debug(`discovery send error: ${err.message}`);
    }
  }

  _replyTo(rinfo) {
    if (!this.socket) return;
    const pkt = this._packet({ reply: true });
    this.counters.replies++;
    try {
      this.socket.send(pkt, rinfo.port, rinfo.address, () => {});
    } catch {
      /* ignore */
    }
  }

  _onMessage(msg, rinfo) {
    const magicLen = DISCOVERY_MAGIC.length + 1;
    if (msg.length < magicLen + 2) {
      this.counters.bad++;
      return;
    }
    if (msg.subarray(0, magicLen - 1).toString('utf8') !== DISCOVERY_MAGIC) {
      this.counters.bad++;
      return;
    }
    let beacon;
    try {
      beacon = JSON.parse(msg.subarray(magicLen).toString('utf8'));
    } catch {
      this.counters.bad++;
      return;
    }
    this.counters.received++;
    if (!beacon || typeof beacon.nodeId !== 'string' || typeof beacon.port !== 'number') {
      this.counters.bad++;
      return;
    }
    if (beacon.nodeId === this.nodeId) {
      this.counters.ignoredSelf++;
      return;
    }
    // Ignore beacons that claim an implausible port
    if (!Number.isInteger(beacon.port) || beacon.port <= 0 || beacon.port > 65535) {
      this.counters.bad++;
      return;
    }
    // Only accept peers from private/local addresses (LAN discovery is local-only)
    const host = rinfo.address;
    if (!isPrivateHost(host) && host !== '127.0.0.1' && !host.startsWith('169.254.')) {
      this.counters.bad++;
      return;
    }
    const now = Date.now();
    this._seen.set(beacon.nodeId, now);
    if (this.isLinked(beacon.nodeId)) {
      this.counters.ignoredKnown++;
      return;
    }
    this.counters.peersFound++;
    const peer = { nodeId: beacon.nodeId, host, port: beacon.port, name: String(beacon.name || '').slice(0, 64) };
    this.emit('peer', peer);
    try {
      this.onPeer?.(peer);
    } catch (err) {
      this.logger.warn(`onPeer handler failed: ${err.message}`);
    }
    if (!beacon.reply) this._replyTo(rinfo);
  }
}
