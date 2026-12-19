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
import { fetchUrl, HttpFetchError } from './httpfetch.mjs';
import { PROTOCOL_VERSION, PacketType } from './constants.mjs';
import { sendHttpResponse } from './http-server.mjs';
import { LRUMap } from './util.mjs';
import { sha256 } from './crypto.mjs';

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
});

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
  constructor({ identity, network = null, name = 'gateway', operator = '', policyNote = '', policy = {}, options = {}, logger = null, fetchOpts = {} }) {
    this.policy = { ...DEFAULT_GATEWAY_POLICY, ...policy };
    // `fetchOpts` is a TEST seam ({ lookup, allowPrivate }). It must never be
    // set in production: the defaults enforce SSRF protection.
    this.fetchOpts = fetchOpts;
    this.operator = operator;
    this.policyNote = policyNote;
    this._rate = new Map(); // nodeId -> {windowStart, count}
    this._concurrent = new Map(); // nodeId -> count
    /** GET response cache: key -> {status, headers, body(Buffer), storedAt} */
    this._cache = new LRUMap(Math.max(0, this.policy.cacheMaxEntries || 0));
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
      upstreamRequests: 0,
      uniqueClients: 0,
      startedAt: Date.now(),
    };
    this._clients = new Set();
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
          services: ['gateway.http', 'gateway.info', 'gateway.stats'],
          operator,
          policyNote,
          allowedHostsPattern: this.policy.allowedHosts.length ? this.policy.allowedHosts.join(',') : '*',
          maxBandwidthKbps: 0,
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
      },
      usage: this.usage,
    }));
    this.node.onRequest('gateway.stats', () => ({ ...this.usage, uniqueClients: this._clients.size }));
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
    return this;
  }

  async stop() {
    // also stop any standalone HTTP endpoint if started
    await this.httpServer?.close();
    await this.node.stop();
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
      if (cacheable && !res.truncated && res.status === 200 && res.body.length <= (this.policy.cacheMaxEntryBytes || 0)) {
        this._cache.set(cacheKey, {
          status: res.status,
          headers: res.headers,
          body: res.body,
          storedAt: Date.now(),
          finalUrl: res.finalUrl,
        });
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
        } else {
          this.usage.errors++;
        }
        return fail(`${err.code}: ${err.message}`);
      }
      this.usage.errors++;
      return fail(`gateway_error: ${err.message}`);
    } finally {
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
