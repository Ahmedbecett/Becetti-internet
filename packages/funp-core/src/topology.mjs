/**
 * Mesh topology & path computation.
 *
 * Each node keeps a view of the mesh graph, built from:
 *   - its own live links (neighbours) with measured RTT,
 *   - link-state ANNOUNCE packets flooded by every node (neighbour list,
 *     gateway flag, sequence number, timestamp).
 *
 * Paths are computed with Dijkstra over the graph. Edge weights:
 *   - local edges (our own links): 1 + rttMs/20 (so a 20ms link weighs 2)
 *   - remote edges (learned from announcements): 1.5 (unknown cost, slightly
 *     biased against long unverified paths)
 * Ties are broken deterministically by node id.
 *
 * The resulting path is used as an explicit source route in packets.
 */

const DEFAULT_ANNOUNCE_TTL_MS = 45000;

export class Topology {
  constructor({ selfId, maxAgeMs = DEFAULT_ANNOUNCE_TTL_MS, maxEntries = 512, logger = null }) {
    this.selfId = selfId;
    this.maxAgeMs = maxAgeMs;
    this.maxEntries = maxEntries;
    this.logger = logger;
    /** @type {Map<string, object>} nodeId -> topology entry */
    this.nodes = new Map();
    /** @type {Map<string, {nodeId:string, rttMs:number}>} */
    this.localLinks = new Map();
  }

  // --- local link management ------------------------------------------------

  setLocalLink(nodeId, rttMs) {
    this.localLinks.set(nodeId, { nodeId, rttMs: Math.max(0, rttMs || 0) });
  }

  removeLocalLink(nodeId) {
    this.localLinks.delete(nodeId);
  }

  // --- announcements ---------------------------------------------------------

  /**
   * Apply an ANNOUNCE from `origin`.
   * @param {object} ann
   * @param {string} ann.origin
   * @param {number} ann.seq
   * @param {string[]} ann.neighbors
   * @param {boolean} [ann.gateway]
   * @param {object} [ann.gatewayInfo]
   * @param {number} [ann.ts]
   * @param {number} [ann.ttl]
   * @returns {boolean} true if the view changed
   */
  applyAnnounce(ann, now = Date.now()) {
    if (!ann || typeof ann !== 'object') return false;
    const { origin, seq, neighbors = [], gateway = false, gatewayInfo = null } = ann;
    if (typeof origin !== 'string' || !origin) return false;
    if (origin === this.selfId) return false;
    if (!Number.isFinite(seq)) return false;
    if (!Array.isArray(neighbors) || neighbors.length > 256) return false;

    const existing = this.nodes.get(origin);
    const ttl = Number.isFinite(ann.ttl) ? Math.min(Math.max(ann.ttl, 1), 60) : 2;
    const gwHealth = gateway ? sanitizeGatewayHealth(ann.gwHealth) : null;
    if (existing) {
      // Ignore stale or duplicate sequence numbers (with wrap-around tolerance)
      if (seq <= existing.seq && !(existing.seq - seq > 2 ** 31)) {
        // same seq but fresher data (e.g. gateway flag changed) still refreshes timestamp
        if (seq < existing.seq) return false;
        // Same seq: still refresh the observed gateway health, which changes
        // without a new sequence number (latency/load/ok move constantly).
        if (existing.gateway && gateway && gwHealth) existing.gwHealth = gwHealth;
        if (existing.gateway === gateway && seq === existing.seq) {
          existing.lastSeen = now;
          return false;
        }
      }
    }
    const entry = {
      nodeId: origin,
      seq,
      neighbors: neighbors.filter((n) => typeof n === 'string' && n !== origin).slice(0, 256),
      gateway: !!gateway,
      gatewayInfo: gateway ? sanitizeGatewayInfo(gatewayInfo) : null,
      gwHealth,
      hops: Number.isFinite(ann.hops) ? Math.min(Math.max(ann.hops, 1), 32) : ttl,
      ts: Number.isFinite(ann.ts) ? ann.ts : now,
      lastSeen: now,
    };
    this.nodes.set(origin, entry);
    if (this.nodes.size > this.maxEntries) {
      // evict the oldest
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, v] of this.nodes) {
        if (v.lastSeen < oldestTs) {
          oldestTs = v.lastSeen;
          oldestKey = k;
        }
      }
      if (oldestKey) this.nodes.delete(oldestKey);
    }
    return true;
  }

  /** Remove entries that were not refreshed in time. */
  prune(now = Date.now()) {
    let removed = 0;
    const limit = now - this.maxAgeMs;
    for (const [id, entry] of this.nodes) {
      if (entry.lastSeen < limit) {
        this.nodes.delete(id);
        removed++;
      }
    }
    return removed;
  }

  // --- graph -----------------------------------------------------------------

  /**
   * Build adjacency list of the whole known graph.
   * @returns {Map<string, Array<{to:string, weight:number}>>}
   */
  adjacency() {
    const adj = new Map();
    const add = (a, b, w) => {
      if (!adj.has(a)) adj.set(a, []);
      adj.get(a).push({ to: b, weight: w });
    };
    const ensure = (a) => {
      if (!adj.has(a)) adj.set(a, []);
    };
    ensure(this.selfId);

    // local edges (bidirectional: if we have a link with X, X can reach us)
    const localWeight = (rtt) => 1 + Math.min(9, Math.max(0, rtt) / 20);
    for (const [id, link] of this.localLinks) {
      const w = localWeight(link.rttMs);
      add(this.selfId, id, w);
      add(id, this.selfId, w);
    }
    // announced edges — *directed*: a node is authoritative only for its own
    // links. Adding the reverse edge here would let a dead node (whose entry
    // has not aged out yet) remain reachable through a neighbour that already
    // dropped it. Each side announces its own neighbours, so after convergence
    // both directions exist; during transients the graph is honestly asymmetric.
    for (const [origin, entry] of this.nodes) {
      ensure(origin);
      for (const nb of entry.neighbors) {
        if (nb === origin) continue;
        if (nb === this.selfId) continue; // handled by local links with real RTT
        add(origin, nb, 1.5);
      }
    }
    // deterministic order
    for (const edges of adj.values()) {
      edges.sort((x, y) => (x.weight - y.weight) || (x.to < y.to ? -1 : x.to > y.to ? 1 : 0));
    }
    return adj;
  }

  /**
   * Dijkstra shortest paths from self.
   * @returns {{dist: Map<string, number>, prev: Map<string, string|null>}}
   */
  shortestPaths() {
    const adj = this.adjacency();
    const dist = new Map();
    const prev = new Map();
    const visited = new Set();
    dist.set(this.selfId, 0);

    // Tiny graph -> simple O(V^2) Dijkstra is more than fast enough.
    for (;;) {
      let u = null;
      let best = Infinity;
      for (const [node, d] of dist) {
        if (visited.has(node)) continue;
        if (d < best || (d === best && u !== null && node < u)) {
          best = d;
          u = node;
        }
      }
      if (u === null) break;
      visited.add(u);
      const edges = adj.get(u) || [];
      for (const e of edges) {
        if (visited.has(e.to)) continue;
        const nd = best + e.weight;
        const cur = dist.get(e.to);
        if (cur === undefined || nd < cur - 1e-9 || (Math.abs(nd - cur) < 1e-9 && (prev.get(e.to) || '') > u)) {
          dist.set(e.to, nd);
          prev.set(e.to, u);
        }
      }
    }
    return { dist, prev };
  }

  /**
   * Compute a path (list of node ids, excluding self, ending at target) to a
   * target. Returns null if unreachable.
   */
  pathTo(target) {
    if (target === this.selfId) return [];
    const { dist, prev } = this.shortestPaths();
    if (!dist.has(target)) return null;
    const path = [];
    let cur = target;
    let guard = 0;
    while (cur !== this.selfId && guard++ < 64) {
      path.unshift(cur);
      cur = prev.get(cur);
      if (cur === undefined) return null;
    }
    return path;
  }

  /** All nodes currently known to be gateways, sorted by path cost. */
  gatewayNodes() {
    const { dist } = this.shortestPaths();
    const out = [];
    for (const [id, entry] of this.nodes) {
      if (entry.gateway) out.push({ nodeId: id, gatewayInfo: entry.gatewayInfo, gwHealth: entry.gwHealth || null, cost: dist.get(id) ?? Infinity });
    }
    out.sort((a, b) => (a.cost - b.cost) || (a.nodeId < b.nodeId ? -1 : 1));
    return out;
  }

  /** Snapshot for status/debug UIs. */
  snapshot() {
    const { dist } = this.shortestPaths();
    return {
      self: this.selfId,
      nodes: [...this.nodes.values()].map((n) => ({
        nodeId: n.nodeId,
        gateway: n.gateway,
        gwHealth: n.gwHealth || null,
        neighbors: n.neighbors.length,
        hops: n.hops,
        ageMs: Date.now() - n.lastSeen,
        cost: dist.get(n.nodeId) ?? null,
      })),
      localLinks: [...this.localLinks.values()],
    };
  }
}

/** Live gateway health as carried in ANNOUNCE.gwHealth. */
export function sanitizeGatewayHealth(h) {
  if (!h || typeof h !== 'object') return null;
  const out = { ok: h.ok !== false };
  if (Number.isFinite(h.latencyMs) && h.latencyMs >= 0) out.latencyMs = Math.min(h.latencyMs, 600000);
  if (Number.isFinite(h.load) && h.load >= 0) out.load = Math.min(Math.round(h.load), 1000000);
  return out;
}

export function sanitizeGatewayInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const out = {};
  if (info.name && typeof info.name === 'string') out.name = info.name.slice(0, 64);
  if (Array.isArray(info.services)) {
    out.services = info.services.filter((s) => typeof s === 'string').slice(0, 16);
  }
  if (info.maxBandwidthKbps && Number.isFinite(info.maxBandwidthKbps)) out.maxBandwidthKbps = info.maxBandwidthKbps;
  if (info.allowedHostsPattern && typeof info.allowedHostsPattern === 'string') out.allowedHostsPattern = info.allowedHostsPattern.slice(0, 128);
  if (info.operator && typeof info.operator === 'string') out.operator = info.operator.slice(0, 64);
  if (info.policyNote && typeof info.policyNote === 'string') out.policyNote = info.policyNote.slice(0, 200);
  return out;
}
