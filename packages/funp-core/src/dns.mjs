/**
 * Minimal DNS wire-format codec + a mesh DNS resolver.
 *
 * Why this exists: a phone that joins a FREEWEB station's Wi-Fi has NO
 * internet of its own. Its `getaddrinfo`/DoT/DoH will fail unless *something*
 * resolves names for it. That something is this module:
 *
 *   phone ──UDP/53──▶ station (dns forwarder) ──FUNP REQ──▶ gateway
 *                                                        └─▶ real DNS (UDP/53 via station upstream)
 *
 * The gateway side (`gateway.dns`) performs the actual lookup with the same
 * SSRF / allow-list guard as `gateway.http` and returns a compact answer:
 *   { name, type, addresses: [{ address, family, ttl }] , cname? }
 *
 * This file has two halves:
 *   1. A small, dependency-free DNS *codec* (decodeQuery / encodeResponse /
 *      buildQuery / parseResponse) so a plain `net.createSocket('udp4')`
 *      forwarder can speak DNS to phones and to upstream resolvers.
 *   2. `MeshDnsResolver` — a TTL cache + failover-aware resolver that asks
 *      the best gateway (`mesh.request(gw, {service:'gateway.dns'})`).
 *
 * Honest scope: only A (1) and AAAA (28) and CNAME (5) records are handled.
 * That is what a phone needs to open `https://example.com` (and HTTPS/SVCB
 * "type 65" is optional; phones fall back to A/AAAA). PTR/MX/TXT are answered
 * with NODATA.
 */
import net from 'node:net';
import dgram from 'node:dgram';

export const DNS_TYPE = Object.freeze({ A: 1, CNAME: 5, AAAA: 28, HTTPS: 65, ANY: 255 });
export const DNS_CLASS = Object.freeze({ IN: 1 });
export const DNS_RCODE = Object.freeze({ NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 });

const NAME_MAX = 255;

/** RFC 1035 domain-name encoding (labels, no compression). */
export function encodeName(name) {
  const clean = String(name || '').trim().toLowerCase().replace(/\.$/, '');
  if (!clean) return Buffer.from([0]);
  const labels = clean.split('.');
  const parts = [];
  let total = 1;
  for (const label of labels) {
    const b = Buffer.from(label, 'ascii');
    if (!b.length || b.length > 63) throw new Error(`bad DNS label: ${label}`);
    parts.push(Buffer.from([b.length]), b);
    total += b.length + 1;
  }
  if (total > NAME_MAX) throw new Error('DNS name too long');
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * Parse a DNS query packet. Only the question section is returned — that is
 * all a forwarder needs.
 * @returns {{id:number, flags:number, rd:boolean, questions:Array<{name:string,type:number,class:number}>, raw:Buffer}}
 */
export function decodeQuery(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error('DNS packet too short');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdcount = buf.readUInt16BE(4);
  const questions = [];
  let off = 12;
  for (let i = 0; i < qdcount; i++) {
    const { name, next } = readName(buf, off);
    off = next;
    if (off + 4 > buf.length) throw new Error('truncated DNS question');
    const type = buf.readUInt16BE(off);
    const cls = buf.readUInt16BE(off + 2);
    off += 4;
    questions.push({ name, type, class: cls });
  }
  return { id, flags, rd: (flags & 0x0100) !== 0, questions, raw: buf };
}

function readName(buf, start) {
  const labels = [];
  let off = start;
  let jumped = false;
  let endOff = start;
  let guard = 0;
  for (;;) {
    if (off >= buf.length) throw new Error('truncated DNS name');
    if (guard++ > 128) throw new Error('DNS name loop');
    const len = buf[off];
    if (len === 0) {
      off += 1;
      if (!jumped) endOff = off;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      // compression pointer
      if (off + 1 >= buf.length) throw new Error('truncated DNS pointer');
      const ptr = ((len & 0x3f) << 8) | buf[off + 1];
      if (!jumped) endOff = off + 2;
      off = ptr;
      jumped = true;
      continue;
    }
    off += 1;
    if (off + len > buf.length) throw new Error('truncated DNS label');
    labels.push(buf.subarray(off, off + len).toString('ascii'));
    off += len;
  }
  return { name: labels.join('.'), next: endOff };
}

/** Build a DNS query (used by the station's upstream resolver and tests). */
export function buildQuery(name, type = DNS_TYPE.A, { id = (Math.random() * 65535) & 0xffff, rd = true } = {}) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id & 0xffff, 0);
  header.writeUInt16BE(rd ? 0x0100 : 0, 2);
  header.writeUInt16BE(1, 4); // qdcount
  const qname = encodeName(name);
  const q = Buffer.alloc(4);
  q.writeUInt16BE(type, 0);
  q.writeUInt16BE(DNS_CLASS.IN, 2);
  return Buffer.concat([header, qname, q]);
}

/**
 * Encode a DNS response from an answer list.
 * @param {{id:number, rd?:boolean, rcode?:number}} query
 * @param {Array<{name:string, type:'A'|'AAAA'|'CNAME', ttl?:number, address?:string, cname?:string}>} answers
 * @param {{question?: {name:string, type:number, class:number}}} [extra]
 */
export function encodeResponse(query, answers = [], { question = null } = {}) {
  const id = query.id;
  const rd = query.rd ? 0x0100 : 0;
  const rcode = query.rcode ?? DNS_RCODE.NOERROR;
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x8000 | 0x0400 | rd | (rcode & 0x0f), 2); // QR | AA | RD | rcode
  header.writeUInt16BE(question ? 1 : 0, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8); // ns
  header.writeUInt16BE(0, 10); // ar
  const parts = [header];
  if (question) {
    parts.push(encodeName(question.name));
    const q = Buffer.alloc(4);
    q.writeUInt16BE(question.type || DNS_TYPE.A, 0);
    q.writeUInt16BE(question.class || DNS_CLASS.IN, 2);
    parts.push(q);
  }
  for (const a of answers) {
    parts.push(encodeName(a.name));
    const fixed = Buffer.alloc(10);
    let rdata;
    if (a.type === 'A') {
      const addr = String(a.address || '').split('.').map(Number);
      if (addr.length !== 4 || addr.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) continue;
      fixed.writeUInt16BE(DNS_TYPE.A, 0);
      rdata = Buffer.from(addr);
    } else if (a.type === 'AAAA') {
      try {
        rdata = ipv6ToBytes(a.address);
      } catch {
        continue;
      }
      fixed.writeUInt16BE(DNS_TYPE.AAAA, 0);
    } else if (a.type === 'CNAME') {
      fixed.writeUInt16BE(DNS_TYPE.CNAME, 0);
      rdata = encodeName(a.cname || a.address);
    } else {
      continue;
    }
    fixed.writeUInt16BE(DNS_CLASS.IN, 2);
    fixed.writeUInt32BE(Math.max(0, Math.min(2 ** 31 - 1, Math.round(a.ttl ?? 60))), 4);
    fixed.writeUInt16BE(rdata.length, 8);
    parts.push(fixed, rdata);
  }
  return Buffer.concat(parts);
}

/**
 * Parse a DNS response (upstream resolver -> us). Returns answers + rcode.
 * Handles name compression pointers in the answer's owner name.
 */
export function parseResponse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error('DNS response too short');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const rcode = flags & 0x0f;
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  let off = 12;
  const questions = [];
  for (let i = 0; i < qd; i++) {
    const { name, next } = readName(buf, off);
    off = next;
    const type = buf.readUInt16BE(off);
    const cls = buf.readUInt16BE(off + 2);
    off += 4;
    questions.push({ name, type, class: cls });
  }
  const answers = [];
  for (let i = 0; i < an; i++) {
    const { name, next } = readName(buf, off);
    off = next;
    if (off + 10 > buf.length) break;
    const type = buf.readUInt16BE(off);
    const cls = buf.readUInt16BE(off + 2);
    const ttl = buf.readUInt32BE(off + 4);
    const rdlen = buf.readUInt16BE(off + 8);
    off += 10;
    if (off + rdlen > buf.length) break;
    const rdata = buf.subarray(off, off + rdlen);
    off += rdlen;
    if (type === DNS_TYPE.A && rdlen === 4) {
      answers.push({ name, type: 'A', ttl, address: [...rdata].join('.') });
    } else if (type === DNS_TYPE.AAAA && rdlen === 16) {
      answers.push({ name, type: 'AAAA', ttl, address: bytesToIpv6(rdata) });
    } else if (type === DNS_TYPE.CNAME) {
      try {
        const { name: cname } = readName(buf, off - rdlen);
        answers.push({ name, type: 'CNAME', ttl, cname });
      } catch {
        /* skip */
      }
    }
    // other record types are not represented
    void cls;
  }
  return { id, rcode, questions, answers };
}

function ipv6ToBytes(address) {
  if (net.isIPv4(address)) return Buffer.alloc(0);
  if (!net.isIPv6(address)) throw new Error('bad IPv6');
  const buf = Buffer.alloc(16);
  const [head, tail] = String(address).split('::');
  const parse = (s) => (s ? s.split(':').filter((x) => x.length).map((x) => parseInt(x, 16)) : []);
  const h = parse(head);
  const t = parse(tail);
  if (tail !== undefined) {
    for (let i = 0; i < h.length; i++) buf.writeUInt16BE(h[i], i * 2);
    for (let i = 0; i < t.length; i++) buf.writeUInt16BE(t[t.length - 1 - i], 14 - i * 2);
  } else {
    for (let i = 0; i < h.length; i++) buf.writeUInt16BE(h[i], i * 2);
  }
  return buf;
}

function bytesToIpv6(buf) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(buf.readUInt16BE(i).toString(16));
  return groups.join(':');
}

// ---------------------------------------------------------------------------
// Mesh DNS resolver: TTL cache + gateway failover
// ---------------------------------------------------------------------------

export const DNS_DEFAULT_TTL_MS = 60_000;

export class MeshDnsResolver {
  /**
   * @param {object} opts
   * @param {import('./engine.mjs').MeshNode} opts.node
   * @param {number} [opts.cacheTtlMs] max TTL cached (ms)
   * @param {number} [opts.maxEntries]
   * @param {number} [opts.timeoutMs] per-gateway DNS request timeout
   * @param {number} [opts.negTtlMs] TTL for NXDOMAIN negative cache (ms)
   */
  constructor({ node, cacheTtlMs = 300_000, maxEntries = 512, timeoutMs = 4000, negTtlMs = 15_000 } = {}) {
    this.node = node;
    this.cacheTtlMs = cacheTtlMs;
    this.maxEntries = maxEntries;
    this.timeoutMs = timeoutMs;
    this.negTtlMs = negTtlMs;
    /** @type {Map<string, {expiresAt:number, answers:Array, error?:string}>} */
    this.cache = new Map();
    this.stats = { hits: 0, misses: 0, errors: 0, queries: 0, failedOver: 0, negativeHits: 0 };
  }

  _cacheKey(name, type) {
    return `${type}:${name}`;
  }

  cached(name, type) {
    const k = this._cacheKey(name, type);
    const e = this.cache.get(k);
    if (!e) return null;
    if (e.expiresAt < Date.now()) {
      this.cache.delete(k);
      return null;
    }
    return e;
  }

  _store(name, type, entry) {
    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
    this.cache.set(this._cacheKey(name, type), entry);
  }

  /**
   * Resolve `name` (A / AAAA / CNAME). Tries gateways in `gatewayDescriptions()`
   * order, failing over on errors/timeouts.
   * @returns {Promise<{name:string, answers:Array, rcode:number, cached:boolean, via:string}>}
   */
  async resolve(name, type = 'A', { timeoutMs = this.timeoutMs } = {}) {
    const n = String(name || '').trim().toLowerCase().replace(/\.$/, '');
    const t = String(type || 'A').toUpperCase();
    this.stats.queries++;
    const hit = this.cached(n, t);
    if (hit) {
      if (hit.error) this.stats.negativeHits++;
      this.stats.hits++;
      return { name: n, answers: hit.answers || [], rcode: hit.rcode ?? (hit.error ? DNS_RCODE.SERVFAIL : DNS_RCODE.NOERROR), cached: true, via: hit.via || null, error: hit.error };
    }
    this.stats.misses++;
    if (!net.isIP(n) && !/^[a-z0-9_.-]+$/.test(n)) {
      return { name: n, answers: [], rcode: DNS_RCODE.FORMERR, cached: false, via: null, error: 'bad_name' };
    }
    const candidates = this.node.gatewayDescriptions().filter((g) => Number.isFinite(g.cost)).map((g) => g.nodeId);
    if (!candidates.length) {
      this.stats.errors++;
      return { name: n, answers: [], rcode: DNS_RCODE.SERVFAIL, cached: false, via: null, error: 'no gateway available' };
    }
    let lastErr = null;
    let triedAny = false;
    for (const gw of candidates.slice(0, 8)) {
      const health = this.node._gwHealth?.get(gw);
      if (health && health.failures >= 2 && Date.now() - (health.lastFailureAt || 0) < 15000) continue;
      triedAny = true;
      try {
        const res = await this.node.request(gw, { service: 'gateway.dns', payload: { name: n, type: t }, timeoutMs });
        const answers = Array.isArray(res?.answers) ? res.answers : [];
        const rcode = Number.isInteger(res?.rcode) ? res.rcode : answers.length ? DNS_RCODE.NOERROR : DNS_RCODE.NXDOMAIN;
        const ttlSec = Math.max(1, Math.min(...answers.map((a) => a.ttl ?? 60).concat([60])));
        const entry = { answers, rcode, via: gw, expiresAt: Date.now() + Math.min(this.cacheTtlMs, ttlSec * 1000) };
        if (!answers.length && rcode === DNS_RCODE.NXDOMAIN) {
          entry.expiresAt = Date.now() + this.negTtlMs;
        }
        this._store(n, t, entry);
        return { name: n, answers, rcode, cached: false, via: gw };
      } catch (err) {
        lastErr = err;
        this.stats.failedOver++;
        // Update health like fetchUrl does: policy errors are not transport errors
        const msg = String(err?.message || err);
        const isPolicy = /blocked_|host_not_allowed|bad_name|bad_domain/.test(msg);
        const h = this.node._gwHealth?.get(gw) || { lastOkAt: 0, failures: 0, latencyMs: 0, inflight: 0 };
        if (isPolicy) {
          h.lastOkAt = Date.now();
          h.failures = 0;
        } else {
          h.failures++;
          h.lastFailureAt = Date.now();
        }
        this.node._gwHealth?.set(gw, h);
      }
    }
    this.stats.errors++;
    const error = lastErr ? String(lastErr.message || lastErr) : triedAny ? 'all gateways unhealthy' : 'no gateway available';
    this._store(n, t, { answers: [], rcode: DNS_RCODE.SERVFAIL, error, via: null, expiresAt: Date.now() + this.negTtlMs });
    return { name: n, answers: [], rcode: DNS_RCODE.SERVFAIL, cached: false, via: null, error };
  }

  clear() {
    this.cache.clear();
  }
}

/**
 * A plain-UDP DNS forwarder for a station (listens on 127.0.0.1:port; the
 * station's dnsmasq/nftables points clients here).
 *
 *   dnsForwarder({ resolver, host='127.0.0.1', port=0 }) -> { port, close() }
 *
 * Only A/AAAA/HTTPS are answered; everything else gets NOERROR/NODATA.
 */
export async function startDnsForwarder({ resolver, host = '127.0.0.1', port = 0, logger = null } = {}) {
  if (!resolver) throw new Error('startDnsForwarder requires a resolver');
  const socket = dgram.createSocket('udp4');
  const stats = { queries: 0, answered: 0, errors: 0 };
  socket.on('message', (msg, rinfo) => {
    stats.queries++;
    handle().catch((err) => {
      stats.errors++;
      logger?.warn?.(`dns forwarder error: ${err.message}`);
    });
    async function handle() {
      let q;
      try {
        q = decodeQuery(msg);
      } catch {
        return; // malformed: ignore (UDP)
      }
      const question = q.questions[0];
      if (!question) return;
      const typeName = question.type === DNS_TYPE.A ? 'A' : question.type === DNS_TYPE.AAAA ? 'AAAA' : question.type === DNS_TYPE.CNAME ? 'CNAME' : question.type === DNS_TYPE.HTTPS ? 'HTTPS' : 'A';
      let resp;
      try {
        const r = await resolver.resolve(question.name, typeName === 'HTTPS' ? 'A' : typeName);
        const answers = (r.answers || []).map((a) => ({ name: a.name || question.name, type: a.type, ttl: a.ttl ?? 60, address: a.address, cname: a.cname }));
        resp = encodeResponse({ id: q.id, rd: q.rd, rcode: r.rcode ?? DNS_RCODE.NOERROR }, answers, { question });
      } catch (err) {
        resp = encodeResponse({ id: q.id, rd: q.rd, rcode: DNS_RCODE.SERVFAIL }, [], { question });
      }
      stats.answered++;
      socket.send(resp, rinfo.port, rinfo.address);
    }
  });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, host, resolve);
  });
  const addr = socket.address();
  return {
    socket,
    host: addr.address,
    port: addr.port,
    stats,
    close: () => new Promise((resolve) => socket.close(() => resolve())),
  };
}
