/**
 * FUNP Gateway: a mesh node that has real internet access and serves HTTP
 * requests from mesh users through the `gateway.http` service.
 *
 * A gateway is *consensual infrastructure*: the operator decides who may use
 * it (policy), what may be fetched (host allow/deny lists), and how much
 * (rate limits, byte caps). Nothing here bypasses an ISP's network: the
 * gateway's own connection is a normal, paid internet connection of the
 * operator (community hotspot, university, NGO, enterprise, ...).
 *
 * Services exposed by default:
 *   - gateway.http      fetch an http(s) URL
 *   - gateway.info      gateway capabilities & policy
 *   - gateway.stats     usage counters (no per-user browsing history kept)
 */
import { MeshNode } from './engine.mjs';
import { fetchUrl, HttpFetchError, isPublicAddress } from './httpfetch.mjs';
import { PROTOCOL_VERSION, PacketType } from './constants.mjs';
import { sendHttpResponse } from './http-server.mjs';
import { LRUMap } from './util.mjs';
import { sha256 } from './crypto.mjs';
import { GatewayTunnels } from './tunnel.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_GATEWAY_POLICY = Object.freeze({
  /** If non-empty, only these hosts (and subdomains) may be fetched. */
  allowedHosts: [],
  /** Hosts that are never fetched (in addition to SSRF protection). */
  blockedHosts: [],
  /** Per-node request rate limit (requests per minute). */
  rateLimitPerMinute: 120,
  /** Max concurrent requests per requesting node. */
  maxConcurrentPerNode: 8,
  /** Max bytes returned per response. */
  maxResponseBytes: 2 * 1024 * 1024,
  /** Upstream request timeout. */
  requestTimeoutMs: 20000,
  /** Allowed HTTP methods (subset). */
  allowedMethods: ['GET', 'HEAD', 'POST'],
  /** Whether to keep an anonymous aggregate counter of documents fetched. */
  logRequests: false,
  /**
   * Response cache: 0 disables it. Otherwise the gateway keeps up to `cacheMaxEntries`
   * GET responses (max `cacheMaxEntryBytes` each) for `cacheTtlMs`. This is the
   * main *data-saving* feature of a gateway: several mesh users asking for the
   * same document share one upstream fetch.
   */
  cacheMaxEntries: 64,
  cacheMaxEntryBytes: 256 * 1024,
  cacheTtlMs: 60000,
  /** Background uplink self-check interval (ms). 0 disables it. */
  probeIntervalMs: 30000,
  /**
   * TCP tunnels (CONNECT-style byte streams so a device behind a station can
   * do end-to-end TLS). OFF by default: opening tunnels is a bigger trust
   * decision than fetching a URL, so the operator must opt in explicitly.
   */
  allowTunnel: false,
  /** Ports a tunnel may connect to. */
  tunnelPorts: ['443', '80'],
  /** Max simultaneous tunnels per requesting node. */
  tunnelMaxTunnelsPerNode: 8,
  /** Max simultaneous tunnels in total. */
  tunnelMaxTunnels: 64,
  /** Close a tunnel after this much silence (ms). */
  tunnelIdleTimeoutMs: 45000,
  /** TCP connect timeout for a tunnel destination (ms). */
  tunnelConnectTimeoutMs: 10000,
  /** Hard byte budget per tunnel (up + down). */
  tunnelMaxBytesPerTunnel: 256 * 1024 * 1024,
  /** DNS service: allow `gateway.dns` lookups (uses the same host allow-list). */
  allowDns: true,
  /** Tunnel / DNS sweep interval (ms). 0 disables the sweeper (tests). */
  tunnelSweepIntervalMs: 5000,
});

/** Public-address check used by the DNS handler (mirrors httpfetch SSRF rules). */
function isPublicAddressLoose(address) {
  return isPublicAddress(address);
}

export class Gateway {
  /**
   * @param {object} opts
   * @param {import('./identity.mjs').Identity} opts.identity
   * @param {object} [opts.network]
   * @param {string} [opts.name]
   * @param {string} [opts.operator]
   * @param {string} [opts.policyNote]
   * @param {object} [opts.policy]
   * @param {object} [opts.options] MeshNode options
   * @param {object} [opts.logger]
   */
  constructor({ identity, network = null, name = 'gateway', operator = '', policyNote = '', policy = {}, options = {}, logger = null, fetchOpts = {}, dnsLookup = null, offlineCacheFile = null }) {
    this.policy = { ...DEFAULT_GATEWAY_POLICY, ...policy };
    // `fetchOpts` is a TEST seam ({ lookup, allowPrivate }). It must never be
    // set in production: the defaults enforce SSRF protection.
    this.fetchOpts = fetchOpts;
    /** TEST seam: custom lookup for `gateway.dns` (defaults to dns.lookup). */
    this.dnsLookup = dnsLookup;
    this.operator = operator;
    this.policyNote = policyNote;
    this.logger = logger;
    this._rate = new Map(); // nodeId -> {windowStart, count}
    this._concurrent = new Map(); // nodeId -> count
    /** GET response cache: key -> {status, headers, body(Buffer), storedAt} */
    this._cache = new LRUMap(Math.max(0, this.policy.cacheMaxEntries || 0));
    /**
     * Offline ("satellite") cache: LAST-KNOWN-GOOD GET responses persisted to
     * disk, served when the uplink is down (quota exhausted / no internet).
     * Keys are full URLs; TTL is ignored here — a cached page is always better
     * than an error when the station has no uplink. Entries carry `savedAt` so
     * the reply can say how old the copy is (`stale: true`, `ageMs`).
     */
    this.offlineCacheFile = offlineCacheFile || null;
    this.offlineMode = policy.offlineMode === true;
    this._offline = new Map(); // url -> {status, headers, body(Buffer), finalUrl, savedAt}
    this.offlineMaxBytes = this.policy.offlineCacheMaxBytes ?? 64 * 1024 * 1024;
    this._offlineBytes = 0;
    this._offlineDirty = false;
    this._offlineLoaded = false;
    this._offlineSaveTimer = null;
    this.usage = {
      requests: 0,
      ok: 0,
      errors: 0,
      blocked: 0,
      bytesOut: 0,
      bytesIn: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheSavedBytes: 0,
      offlineHits: 0,
      offlineStored: 0,
      upstreamRequests: 0,
      uniqueClients: 0,
      startedAt: Date.now(),
    };
    this._clients = new Set();
    const gatewayRef = this;
    /**
     * Live uplink health. `health` flips to false when the last upstream
     * request failed with a transport error (DNS/TCP/timeout) and back to true
     * on the next success; `latencyMs` is an EWMA of observed upstream fetch
     * time; `load` is the number of in-flight gateway.http requests. These are
     * announced to the mesh (ANNOUNCE.gwHealth) so clients prefer healthy,
     * idle gateways.
     */
    this.health = true;
    this.latencyMs = 0;
    this.load = 0;
    this._lastProbeAt = 0;
    this.node = new MeshNode({
      identity,
      network,
      name,
      options,
      logger,
      gateway: {
        name,
        info: {
          name,
          services: this.policy.allowTunnel
            ? ['gateway.http', 'gateway.info', 'gateway.stats', 'gateway.tunnel', 'gateway.dns']
            : ['gateway.http', 'gateway.info', 'gateway.stats', 'gateway.dns'],
          operator,
          policyNote,
          allowedHostsPattern: this.policy.allowedHosts.length ? this.policy.allowedHosts.join(',') : '*',
          maxBandwidthKbps: 0,
        },
        // Live getters: the node's ANNOUNCE reads these on every beacon, so
        // the mesh always sees the gateway's current health/latency/load.
        get health() {
          return gatewayRef.health;
        },
        get latencyMs() {
          return gatewayRef.latencyMs;
        },
        get load() {
          return gatewayRef.load;
        },
      },
    });
    this.node.onRequest('gateway.http', (ctx) => this._handleHttp(ctx));
    this.node.onRequest('gateway.info', () => ({
      protocol: PROTOCOL_VERSION,
      name,
      operator,
      policyNote,
      policy: {
        allowedHosts: this.policy.allowedHosts,
        blockedHosts: this.policy.blockedHosts,
        allowedMethods: this.policy.allowedMethods,
        maxResponseBytes: this.policy.maxResponseBytes,
        rateLimitPerMinute: this.policy.rateLimitPerMinute,
        cacheEnabled: this._cache.maxSize > 0,
        cacheTtlMs: this.policy.cacheTtlMs,
        offlineCache: this.offlineStats(),
      },
      usage: this.usage,
      health: this.health,
      latencyMs: Math.round(this.latencyMs || 0),
      load: this.load,
    }));
    this.node.onRequest('gateway.stats', () => ({ ...this.usage, uniqueClients: this._clients.size, health: this.health, latencyMs: Math.round(this.latencyMs || 0), load: this.load }));
    // --- Mesh DNS (`gateway.dns`): lets a station/phone resolve names through the mesh ---
    this._dnsLookup = null; // test seam set via opts.dnsLookup
    if (this.policy.allowDns !== false) {
      this.node.onRequest('gateway.dns', (ctx) => this._handleDns(ctx));
    }
    // --- Mesh tunnels (`gateway.tunnel.open` + 'tunnel' NOTIFY stream) ---
    this.tunnels = null;
    if (this.policy.allowTunnel) {
      // tunnel.mjs does not import gateway.mjs, so a static import has no cycle.
      this.tunnels = new GatewayTunnels({ gateway: this, lookup: this.dnsLookup || undefined });
      const sweepMs = this.policy.tunnelSweepIntervalMs;
      if (Number.isFinite(sweepMs) && sweepMs > 0) {
        this._tunnelSweepTimer = setInterval(() => this.tunnels?.sweep(), sweepMs);
        if (this._tunnelSweepTimer.unref) this._tunnelSweepTimer.unref();
      }
    }
  }

  /**
   * `gateway.dns` handler: resolve a name for a mesh client.
   * Enforces the same allow/deny host policy as gateway.http and refuses
   * private/loopback answers unless the caller is a test seam.
   */
  async _handleDns({ from, payload, fail }) {
    const p = payload || {};
    const name = String(p.name || '').trim().toLowerCase().replace(/\.$/, '');
    const type = String(p.type || 'A').toUpperCase();
    if (!name || !/^[a-z0-9_.-]+$/.test(name)) return fail('bad_name: invalid DNS name');
    if (!['A', 'AAAA', 'CNAME'].includes(type)) return fail(`bad_type: unsupported record type ${type}`);
    const blockedHosts = this.policy.blockedHosts || [];
    if (blockedHosts.some((b) => name === b.toLowerCase() || name.endsWith('.' + b.toLowerCase()))) {
      return fail(`blocked_host: host ${name} is blocked by gateway policy`);
    }
    const allowedHosts = this.policy.allowedHosts || [];
    if (allowedHosts.length && !allowedHosts.some((a) => name === a.toLowerCase() || name.endsWith('.' + a.toLowerCase()))) {
      return fail(`host_not_allowed: host ${name} is not in the gateway allow-list`);
    }
    this.usage.dnsQueries = (this.usage.dnsQueries || 0) + 1;
    try {
      const { resolvePublic } = await import('./httpfetch.mjs');
      // resolvePublic checks every address is public and (with the test seam)
      // honours allowPrivate; we only need the first answer for A/AAAA.
      const r = await resolvePublic(name, { lookup: this.dnsLookup || undefined, allowPrivate: this.fetchOpts?.allowPrivate ?? false });
      const ttl = 60;
      if (type === 'A' && r.family === 4) return { name, type, rcode: 0, answers: [{ name, type: 'A', ttl, address: r.address }] };
      if (type === 'AAAA' && r.family === 6) return { name, type, rcode: 0, answers: [{ name, type: 'AAAA', ttl, address: r.address }] };
      // Try the requested family explicitly when the first answer was the other one.
      const dnsMod = await import('node:dns/promises');
      const lookup = this.dnsLookup || dnsMod.default.lookup;
      let list;
      try {
        list = await lookup(name, { all: true, verbatim: true });
      } catch (err) {
        return { name, type, rcode: 3, answers: [], error: err.code || err.message };
      }
      if (!Array.isArray(list)) list = [list];
      const wantFamily = type === 'AAAA' ? 6 : 4;
      const allowed = list.filter((a) => a && a.address && (this.fetchOpts?.allowPrivate === true || isPublicAddressLoose(a.address)));
      const match = allowed.filter((a) => (a.family || (a.address.includes(':') ? 6 : 4)) === wantFamily);
      if (!match.length) return { name, type, rcode: allowed.length ? 0 : 3, answers: [] };
      return {
        name,
        type,
        rcode: 0,
        answers: match.map((a) => ({ name, type, ttl, address: a.address })),
      };
    } catch (err) {
      const msg = String(err?.message || err);
      if (/blocked_|host_not_allowed/.test(msg)) return fail(msg);
      // "no such name" must be NXDOMAIN (3) so phones/browsers fail fast
      // instead of retrying SERVFAIL against every resolver.
      if (/ENOTFOUND|dns lookup failed|no addresses|EAI_NONAME/i.test(msg)) {
        return { name, type, rcode: 3, answers: [], error: msg };
      }
      return { name, type, rcode: 2, answers: [], error: msg };
    }
  }

  get nodeId() {
    return this.node.nodeId;
  }

  /** The TCP port this gateway's mesh node is listening on. */
  get port() {
    return this.node.listeningPort;
  }

  async start(listen = { host: '0.0.0.0', port: 0 }) {
    await this.node.start(listen);
    // Periodic uplink probe (self-check). It probes one allow-listed host with
    // a HEAD request; if the policy has no allow-list we probe nothing (we do
    // not make unsolicited outbound connections on the operator's behalf).
    const probeMs = this.policy.probeIntervalMs;
    if (Number.isFinite(probeMs) && probeMs > 0) {
      this._probeTimer = setInterval(() => this._probeOnce().catch(() => {}), probeMs);
      if (this._probeTimer.unref) this._probeTimer.unref();
    }
    return this;
  }

  async stop() {
    this._stoppedStart = true;
    try {
      if (this.offlineCacheFile && this._offline.size) await this.saveOfflineCache();
    } catch (err) {
      this.logger?.warn?.(`offline cache save: ${err.message}`);
    }
    if (this._probeTimer) clearInterval(this._probeTimer);
    this._probeTimer = null;
    if (this._tunnelSweepTimer) clearInterval(this._tunnelSweepTimer);
    this._tunnelSweepTimer = null;
    this.tunnels?.stop();
    // also stop any standalone HTTP endpoint if started
    await this.httpServer?.close();
    await this.node.stop();
  }

  /**
   * One self-check: HEAD the first allow-listed host (a bare host becomes
   * `https://host/`). Updates `health`/`latencyMs`. Never throws.
   */
  async _probeOnce() {
    const host = (this.policy.allowedHosts || []).find((h) => typeof h === 'string' && h && !h.startsWith('127.') && h !== 'localhost');
    if (!host) return;
    const url = /^https?:\/\//i.test(host) ? host : `https://${host}/`;
    const startedAt = Date.now();
    try {
      await fetchUrl(url, {
        method: 'HEAD',
        timeoutMs: Math.min(this.policy.requestTimeoutMs, 5000),
        maxBytes: 4096,
        allowedHosts: this.policy.allowedHosts.length ? this.policy.allowedHosts : null,
        blockedHosts: this.policy.blockedHosts,
        ...this.fetchOpts,
      });
      const rtt = Date.now() - startedAt;
      this.latencyMs = this.latencyMs ? this.latencyMs * 0.7 + rtt * 0.3 : rtt;
      this.health = true;
      this._lastProbeAt = Date.now();
    } catch (err) {
      // A policy/SSRF refusal still proves the uplink is reachable; only a
      // network error marks the gateway unhealthy.
      if (err instanceof HttpFetchError && ['blocked_address', 'blocked_host', 'host_not_allowed', 'blocked_port'].includes(err.code)) {
        this.health = true;
      } else {
        this.health = false;
      }
      this._lastProbeAt = Date.now();
    }
  }

  /**
   * Optional: expose the same gateway to ordinary browsers as an HTTP proxy
   * (http://host:port with absolute-form request target). Off by default.
   */
  async startHttpProxy({ host = '0.0.0.0', port = 8080 } = {}) {
    const { startProxyServer } = await import('./http-server.mjs');
    this.httpServer = await startProxyServer({ host, port, gateway: this });
    return this.httpServer.address();
  }

  // -------------------------------------------------------------------------
  // Offline cache ("when the data plan runs out"): store every successful GET,
  // serve it when the uplink is down. Persisted across restarts.
  // -------------------------------------------------------------------------

  /** True while the gateway should answer from the offline cache instead of dialling. */
  get _offlineUp() {
    return this.offlineMode === true;
  }

  /**
   * Enable/disable offline mode. When enabled the gateway stops dialling the
   * internet and answers cached URLs (with `offline:true`); unknown URLs fail
   * fast with `offline_miss`.
   */
  setOfflineMode(on = true) {
    this.offlineMode = !!on;
    return this.offlineMode;
  }

  storeOffline(url, { status, headers, body, finalUrl }) {
    const existing = this._offline.get(url);
    if (existing) this._offlineBytes -= existing.body.length;
    this._offline.set(url, { status, headers, body, finalUrl, savedAt: Date.now() });
    this._offlineBytes += body.length;
    this.usage.offlineStored++;
    // Evict oldest until under the budget.
    while (this._offlineBytes > this.offlineMaxBytes && this._offline.size > 1) {
      const oldestUrl = this._offline.keys().next().value;
      const old = this._offline.get(oldestUrl);
      this._offline.delete(oldestUrl);
      this._offlineBytes -= old.body.length;
    }
    this._offlineDirty = true;

  }

  offlineStats() {
    return { entries: this._offline.size, bytes: this._offlineBytes, maxBytes: this.offlineMaxBytes, file: this.offlineCacheFile || null, offlineMode: !!this.offlineMode };
  }

  /** Load the persisted offline cache (idempotent). */
  loadOfflineCache() {
    if (this._offlineLoaded) return this._offlineLoaded;
    this._offlineLoaded = true;
    if (!this.offlineCacheFile) return true;
    try {
      const raw = fs.readFileSync(this.offlineCacheFile, 'utf8');
      const doc = JSON.parse(raw);
      for (const [url, e] of Object.entries(doc.entries || {})) {
        const body = Buffer.from(e.body || '', 'base64');
        this._offline.set(url, { status: e.status || 200, headers: e.headers || {}, body, finalUrl: e.finalUrl || url, savedAt: e.savedAt || Date.now() });
        this._offlineBytes += body.length;
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        this.logger?.warn?.(`offline cache: ${err.message}`);
      }
    }
    return true;
  }

  /** Persist the offline cache atomically (tmp + rename). */
  async saveOfflineCache() {
    if (!this.offlineCacheFile) return;
    const entries = {};
    for (const [url, e] of this._offline) {
      entries[url] = { status: e.status, headers: e.headers, finalUrl: e.finalUrl, savedAt: e.savedAt, body: e.body.toString('base64') };
    }
    const out = JSON.stringify({ version: 1, savedAt: Date.now(), entries });
    fs.mkdirSync(path.dirname(this.offlineCacheFile), { recursive: true });
    const tmp = `${this.offlineCacheFile}.tmp`;
    fs.writeFileSync(tmp, out);
    fs.renameSync(tmp, this.offlineCacheFile);
    this._offlineDirty = false;
  }

  _rateCheck(nodeId) {
    const now = Date.now();
    let r = this._rate.get(nodeId);
    if (!r || now - r.windowStart > 60000) {
      r = { windowStart: now, count: 0 };
      this._rate.set(nodeId, r);
      if (this._rate.size > 10000) this._rate.clear();
    }
    r.count++;
    return r.count <= this.policy.rateLimitPerMinute;
  }

  _concurrencyCheck(nodeId) {
    const c = this._concurrent.get(nodeId) || 0;
    if (c >= this.policy.maxConcurrentPerNode) return false;
    this._concurrent.set(nodeId, c + 1);
    return true;
  }

  _releaseConcurrency(nodeId) {
    const c = this._concurrent.get(nodeId) || 1;
    if (c <= 1) this._concurrent.delete(nodeId);
    else this._concurrent.set(nodeId, c - 1);
  }

  async _handleHttp({ from, payload, reply, fail }) {
    const p = payload || {};
    this.usage.requests++;
    if (!this._clients.has(from)) {
      this._clients.add(from);
      this.usage.uniqueClients = this._clients.size;
    }
    if (!this._rateCheck(from)) {
      this.usage.blocked++;
      return fail('rate_limited: rate limit exceeded');
    }
    if (!this._concurrencyCheck(from)) {
      this.usage.blocked++;
      return fail('busy: too many concurrent requests');
    }
    this.load++;
    const reqStartedAt = Date.now();
    try {
      const method = String(p.method || 'GET').toUpperCase();
      if (!this.policy.allowedMethods.includes(method)) {
        this.usage.blocked++;
        return fail(`method_not_allowed: method ${method} not allowed by gateway policy`);
      }
      if (p.body && Buffer.byteLength(p.body, 'base64') > 256 * 1024) {
        this.usage.blocked++;
        return fail('body_too_large: request body too large');
      }
      // --- response cache (GET only, successful responses only) ---
      const cacheable = method === 'GET' && this._cache.maxSize > 0 && String(p.url || '').startsWith('http');
      const maxBytesWanted = Math.min(this.policy.maxResponseBytes, p.maxBytes || this.policy.maxResponseBytes);
      const cacheKey = cacheable ? sha256(`${p.url}`).toString('hex') : null;
      this.loadOfflineCache();
      if (method === 'GET' && this._offlineUp && this._offline.size && typeof p.url === 'string') {
        const hit = this._offline.get(p.url);
        if (hit) {
          this.usage.offlineHits++;
          this.usage.ok++;
          this.usage.bytesOut += hit.body.length;
          this.usage.cacheSavedBytes += hit.body.length;
          return {
            status: hit.status,
            headers: hit.headers,
            body: hit.body.toString('base64'),
            truncated: hit.body.length > maxBytesWanted,
            finalUrl: hit.finalUrl || p.url,
            redirects: 0,
            via: this.node.nodeId,
            offline: true,
            stale: true,
            ageMs: Date.now() - hit.savedAt,
          };
        }
      }
      if (this._offlineUp && method === 'GET' && typeof p.url === 'string') {
        // Offline mode: never dial the internet; missing URL -> clear miss.
        this.usage.cacheMisses++;
        return fail(`offline_miss: ${p.url} is not in the offline cache (gateway is in offline/offline-cache mode)`);
      }
      if (cacheable) {
        const hit = this._cache.get(cacheKey);
        if (hit && Date.now() - hit.storedAt < this.policy.cacheTtlMs) {
          this.usage.cacheHits++;
          this.usage.ok++;
          this.usage.bytesOut += hit.body.length;
          this.usage.cacheSavedBytes += hit.body.length;
          void reply;
          return {
            status: hit.status,
            headers: hit.headers,
            body: hit.body.toString('base64'),
            truncated: hit.body.length > maxBytesWanted,
            finalUrl: hit.finalUrl,
            redirects: 0,
            via: this.node.nodeId,
            cached: true,
          };
        }
        this.usage.cacheMisses++;
      }

      this.usage.upstreamRequests++;
      const res = await fetchUrl(p.url, {
        method,
        headers: p.headers || {},
        body: p.body ? Buffer.from(p.body, 'base64') : null,
        timeoutMs: Math.min(this.policy.requestTimeoutMs, p.timeoutMs || this.policy.requestTimeoutMs),
        maxBytes: maxBytesWanted,
        allowedHosts: this.policy.allowedHosts.length ? this.policy.allowedHosts : null,
        blockedHosts: this.policy.blockedHosts,
        ...this.fetchOpts,
      });
      this.usage.ok++;
      this.usage.bytesOut += res.body.length;
      {
        const rtt = Date.now() - reqStartedAt;
        this.latencyMs = this.latencyMs ? this.latencyMs * 0.8 + rtt * 0.2 : rtt;
        this.health = true;
      }
      if (cacheable && !res.truncated && res.status === 200 && res.body.length <= (this.policy.cacheMaxEntryBytes || 0)) {
        this._cache.set(cacheKey, {
          status: res.status,
          headers: res.headers,
          body: res.body,
          storedAt: Date.now(),
          finalUrl: res.finalUrl,
        });
      }
      if (method === 'GET' && !res.truncated && res.status === 200 && typeof p.url === 'string' && res.body.length <= (this.policy.cacheMaxEntryBytes || 0)) {
        this.storeOffline(p.url, { status: res.status, headers: res.headers, body: res.body, finalUrl: res.finalUrl });
      }
      void reply;
      return {
        status: res.status,
        headers: res.headers,
        body: res.body.toString('base64'),
        truncated: res.truncated,
        finalUrl: res.finalUrl,
        redirects: res.redirects,
        via: this.node.nodeId,
      };
    } catch (err) {
      if (err instanceof HttpFetchError) {
        if (err.code === 'blocked_address' || err.code === 'blocked_host' || err.code === 'host_not_allowed' || err.code === 'blocked_port' || err.code === 'bad_scheme') {
          this.usage.blocked++;
          this.health = true; // the uplink answered (with a policy refusal)
        } else {
          this.usage.errors++;
          this.health = false; // DNS/timeout/connection failure
        }
        return fail(`${err.code}: ${err.message}`);
      }
      this.usage.errors++;
      this.health = false;
      return fail(`gateway_error: ${err.message}`);
    } finally {
      this.load = Math.max(0, this.load - 1);
      this._releaseConcurrency(from);
    }
  }
}

/**
 * Convenience: start a standalone gateway process in-memory (used by tests).
 */
export async function createGateway(opts) {
  const gw = new Gateway(opts);
  await gw.start(opts.listen ?? { host: '0.0.0.0', port: 0 });
  return gw;
}

/** Static helper to answer an HTTP-proxy-style request through a gateway (for http-server.mjs). */
export async function proxyThroughGateway(gateway, req, res) {
  return sendHttpResponse(gateway, req, res);
}
