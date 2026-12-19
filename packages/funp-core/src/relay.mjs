/**
 * NAT traversal helpers: rendezvous (hole punching) + optional relay.
 *
 * Problem: most nodes sit behind NAT and cannot accept inbound connections.
 * Two of them still want to become *direct* neighbours (so their traffic does
 * not have to be forwarded by someone else).
 *
 * Rendezvous ("hole punching", no relay node needed):
 *   Both peers are already linked to a mutual contact C (they can talk to C).
 *   A asks C to coordinate: "tell B to connect to the address you see for me,
 *   and give me B's address". C observes each peer's *public* address (the
 *   TCP endpoint of the link) and forwards `peer.offer` messages. A and B then
 *   dial each other's observed address at the same time. The first dial that
 *   completes becomes a direct Noise link; the duplicate is dropped by the
 *   engine's duplicate-link handling.
 *
 * Relay (fallback when both peers are behind symmetric NAT and punching
 * fails): the same contact C forwards DATA frames between two peers it is
 * linked to, at the application/frame level (`relay.send` request service).
 * A node can be configured with `relayNodes: [...]`; the engine then dials
 * the relay and authenticates any inbound link. Traffic through a relay is
 * double-encrypted (peer<->relay and relay<->peer links are separate Noise
 * sessions), so the relay cannot read it.
 *
 * NOTE: this is coordination/relay at the FUNP layer. The direct-punch path
 * depends on the NATs involved (works for most consumer NATs; symmetric NATs
 * often need the relay fallback).
 */
import { BROADCAST } from './constants.mjs';
import { randomId } from './crypto.mjs';

export const RENDEZVOUS_SERVICE = 'rendezvous.offer';
export const RELAY_SERVICE = 'relay.send';

/**
 * Rendezvous helper attached to a MeshNode.
 */
export class Rendezvous {
  /**
   * @param {import('./engine.mjs').MeshNode} node
   * @param {object} [opts]
   * @param {number} [opts.punchWindowMs]
   * @param {number} [opts.pendingTtlMs]
   */
  constructor(node, { punchWindowMs = 6000, pendingTtlMs = 20000, logger = null } = {}) {
    this.node = node;
    this.punchWindowMs = punchWindowMs;
    this.pendingTtlMs = pendingTtlMs;
    this.logger = logger || node._log;
    /** token -> {target, resolve, timer, startedAt} */
    this.pending = new Map();
    this._offers = new Map(); // dedupe by offer id

    node.onRequest('rendezvous', ({ from, payload }) => this._handleRequest(from, payload));

    node.on(NodeEvent.NOTIFY, (ev) => {
      if (ev?.topic === 'rendezvous.offer' && ev.payload) {
        this._resolvePending(ev.payload);
        this._handleIncomingOffer(ev.payload);
      }
    });
  }

  /**
   * Ask `mediator` (a node linked to both us and `target`) to introduce us to
   * `target` and coordinate a simultaneous dial.
   * @param {string} mediator nodeId
   * @param {string} target nodeId
   */
  async punch(mediator, target, { timeoutMs = 8000 } = {}) {
    const token = randomId('rv');
    const offerId = randomId('ro');
    // Start listening for the mediator's answer *before* asking, but do NOT
    // await it yet: the answer only arrives after the request below is sent.
    let entry;
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(token);
        reject(new Error('rendezvous timeout'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      entry = { target, mediator, offerId, resolve, reject, timer, startedAt: Date.now() };
      this.pending.set(token, entry);
    });
    answer.catch(() => {}); // avoid unhandled rejection if we throw before awaiting

    try {
      await this.node.request(mediator, {
        service: 'rendezvous',
        payload: { op: 'offer', target, token, offerId },
        timeoutMs: Math.min(timeoutMs, 5000),
      });
    } catch (err) {
      clearTimeout(entry.timer);
      this.pending.delete(token);
      throw err;
    }
    return await answer;
  }

  /**
   * Mediator side. The mediator sees, for each direct neighbour, the TCP
   * endpoint it is talking to (`link.address` = "ip:port"). It hands those
   * endpoint hints to both sides; each side then dials the other.
   */
  async _handleRequest(from, payload) {
    const p = payload || {};
    if (p.op !== 'offer') throw new Error('unknown rendezvous op');
    const target = String(p.target || '');
    if (!target) throw new Error('missing target');
    if (target === from) throw new Error('target is the requester');
    if (!this.node.links.has(target)) throw new Error('target is not a direct neighbour of the mediator');

    const addrFrom = this.node.links.get(from)?.address || null; // observed endpoint of requester
    const addrTarget = this.node.links.get(target)?.address || null; // observed endpoint of target
    const base = { id: p.offerId, token: p.token, mediator: this.node.nodeId, ts: Date.now() };

    // 1) tell the target: "the requester is at addrFrom, dial it"
    await this.node
      .notify(target, { topic: 'rendezvous.offer', payload: { ...base, kind: 'dial', from, to: target, peerAddr: addrFrom }, ttl: 4 })
      .catch(() => {});
    // 2) tell the requester: "the target is at addrTarget, dial it"
    await this.node
      .notify(from, { topic: 'rendezvous.offer', payload: { ...base, kind: 'peer', from: target, to: from, peerAddr: addrTarget }, ttl: 4 })
      .catch(() => {});
    return { accepted: true, targetAddr: addrTarget, mediator: this.node.nodeId };
  }

  /** Requester side: an offer carrying the target's observed address arrived. */
  _resolvePending(o) {
    if (!o || o.kind !== 'peer' || o.to !== this.node.nodeId) return;
    const entry = [...this.pending.entries()].find(([, p]) => p.target === o.from);
    if (!entry) return;
    const [token, p] = entry;
    clearTimeout(p.timer);
    this.pending.delete(token);
    if (o.peerAddr) {
      this.node.addPeer(o.peerAddr, { pinNodeId: o.from, autoReconnect: false });
      this.node._log.info(`rendezvous: dialling ${o.from.slice(0, 8)} at ${o.peerAddr}`);
    }
    p.resolve({ accepted: true, targetAddr: o.peerAddr, mediator: o.mediator || p.mediator });
  }

  /** Target side: someone wants a direct link to us; dial the address we were given. */
  _handleIncomingOffer(o) {
    if (!o || o.kind !== 'dial' || o.to !== this.node.nodeId) return;
    if (this._offers.has(o.id)) return;
    this._offers.set(o.id, Date.now());
    if (this._offers.size > 256) this._offers.delete(this._offers.keys().next().value);
    if (o.peerAddr && !this.node.links.has(o.from)) {
      this.node.addPeer(o.peerAddr, { pinNodeId: o.from, autoReconnect: false });
      this.node._log.info(`rendezvous: dialling ${o.from.slice(0, 8)} at ${o.peerAddr}`);
    }
  }
}

/**
 * Relay helper for nodes that can act as a relay (`relay.send` service).
 * The relay forwards an opaque payload to a target node over its own mesh
 * path; the payload is already encrypted by the outer links so the relay
 * cannot read it (it only sees source, target and size).
 */
export class Relay {
  constructor(node) {
    this.node = node;
    this.forwarded = 0;
    this.bytes = 0;
    node.onRequest('relay.send', async ({ from, payload }) => {
      const p = payload || {};
      const target = String(p.to || '');
      if (!target || target === from) throw new Error('bad relay target');
      if (!this.node.topology.pathTo(target) && !this.node.links.has(target)) throw new Error('unknown relay target');
      this.forwarded++;
      this.bytes += JSON.stringify(p.data || '').length;
      await this.node.notify(target, { topic: 'relay.deliver', payload: { from, data: p.data, id: p.id || null }, ttl: 8 });
      return { relayed: true, nodes: [this.node.nodeId] };
    });
    node.on(NodeEvent.NOTIFY, (ev) => {
      if (ev?.topic === 'relay.deliver') {
        this.node.emit('relay_deliver', ev.payload);
      }
    });
  }
}

// Local import for NodeEvent (kept at the bottom to avoid a circular import at
// module load time: constants.mjs has no dependency on this file).
import { NodeEvent } from './constants.mjs';
