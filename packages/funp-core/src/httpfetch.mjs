/**
 * SSRF-safe HTTP client for the gateway.
 *
 * The gateway is a node inside the mesh that happens to have real internet
 * access. Requests from mesh users must not be able to make the gateway talk
 * to internal services (loopback, RFC1918, link-local, cloud metadata, ...).
 *
 * Defences:
 *   1. only http: and https: URLs
 *   2. credentials in the URL are rejected
 *   3. DNS resolution happens here, before connecting; every resolved address
 *      must be public. The validated address is then pinned via a custom
 *      `lookup` so a second resolution (DNS rebinding) cannot swap it.
 *   4. redirects are followed manually, each hop re-validated (max 5)
 *   5. hard limits on response size, header count and time
 *   6. hop-by-hop and credential headers are stripped before sending
 */
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivateHost } from './util.mjs';

/** Standard web ports a gateway is willing to connect to (SSRF hardening). */
export const DEFAULT_ALLOWED_PORTS = Object.freeze(['80', '443', '8080', '8443']);

export class HttpFetchError extends Error {
  constructor(message, code = 'fetch_error') {
    super(message);
    this.code = code;
  }
}

const BLOCKED_REQUEST_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'proxy-connection',
  'proxy-authorization', 'te', 'trailer', 'keep-alive', 'expect',
  'cookie', 'authorization', 'set-cookie', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'x-real-ip', 'forwarded', 'via', 'origin', 'referer',
]);

const BLOCKED_RESPONSE_HEADERS = new Set([
  'set-cookie', 'set-cookie2', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'content-encoding',
  'content-length', 'alt-svc', 'strict-transport-security', 'public-key-pins',
]);

export function isPublicAddress(address) {
  if (net.isIPv4(address)) return !isPrivateHost(address);
  if (net.isIPv6(address)) {
    const low = address.toLowerCase();
    if (low === '::' || low === '::1') return false;
    if (low.startsWith('fe80') || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('ff')) return false;
    // IPv4-mapped IPv6 (::ffff:127.0.0.1)
    const m = low.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return !isPrivateHost(m[1]);
    return true;
  }
  return false;
}

/**
 * Resolve hostname and verify all addresses are public.
 * @returns {Promise<{address:string, family:number}>}
 */
function addressAllowed(address, allowPrivate) {
  if (allowPrivate === true) return true;
  if (typeof allowPrivate === 'function') {
    try {
      if (allowPrivate(address)) return true;
    } catch {
      /* ignore */
    }
  }
  return isPublicAddress(address);
}

export async function resolvePublic(hostname, { lookup = dns.lookup, allowPrivate = false } = {}) {
  if (!hostname) throw new HttpFetchError('missing hostname', 'bad_url');
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (!addressAllowed(host, allowPrivate)) throw new HttpFetchError(`blocked destination address: ${host}`, 'blocked_address');
    return { address: host, family: net.isIP(host) };
  }
  // Fast path: clearly-internal names are rejected without a DNS query.
  // (Skipped when a test supplies explicit allowPrivate rules.)
  if (!allowPrivate && isPrivateHost(host)) throw new HttpFetchError(`blocked destination host: ${host}`, 'blocked_host');
  let results;
  try {
    results = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new HttpFetchError(`dns lookup failed for ${host}: ${err.code || err.message}`, 'dns_error');
  }
  if (!Array.isArray(results)) results = [results];
  const addrs = results.filter((r) => r && r.address);
  if (!addrs.length) throw new HttpFetchError(`no addresses for ${host}`, 'dns_error');
  for (const r of addrs) {
    if (!addressAllowed(r.address, allowPrivate)) {
      throw new HttpFetchError(`blocked destination address for ${host}: ${r.address}`, 'blocked_address');
    }
  }
  return { address: addrs[0].address, family: addrs[0].family || net.isIP(addrs[0].address) };
}

/**
 * Fetch a URL with SSRF protection and hard limits.
 *
 * @param {string} inputUrl
 * @param {object} [opts]
 * @param {string} [opts.method]
 * @param {Record<string,string>} [opts.headers]
 * @param {Buffer|string|null} [opts.body]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.maxRedirects]
 * @param {string[]} [opts.allowedHosts] if set, only these hosts (suffix match) are allowed
 * @param {string[]} [opts.blockedHosts]
 * @returns {Promise<{status:number, headers:Record<string,string>, body:Buffer, truncated:boolean, finalUrl:string, redirects:number}>}
 */
export async function fetchUrl(inputUrl, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 20000,
    maxBytes = 2 * 1024 * 1024,
    maxRedirects = 4,
    allowedHosts = null,
    blockedHosts = [],
    lookup = undefined, // test seam; production uses system DNS
    allowPrivate = false, // test seam; production must keep SSRF protection on
    allowedPorts = DEFAULT_ALLOWED_PORTS, // test seam; production keeps standard web ports
  } = opts;

  const cleanMethod = String(method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'].includes(cleanMethod)) {
    throw new HttpFetchError(`method not allowed: ${cleanMethod}`, 'bad_method');
  }
  let current = String(inputUrl || '').trim();
  let currentMethod = cleanMethod;
  let currentBody = body;
  let redirects = 0;
  let redirectsLeft = Math.max(0, Math.min(maxRedirects, 8));

  for (;;) {
    let u;
    try {
      u = new URL(current);
    } catch {
      throw new HttpFetchError('invalid url', 'bad_url');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new HttpFetchError(`unsupported scheme: ${u.protocol}`, 'bad_scheme');
    }
    if (u.username || u.password) throw new HttpFetchError('credentials in URL are not allowed', 'bad_url');
    if (u.port && !allowedPorts.includes(String(u.port))) {
      // keep it simple: only standard web ports (also protects against port scanning)
      throw new HttpFetchError(`port not allowed: ${u.port}`, 'blocked_port');
    }
    const host = u.hostname.toLowerCase();
    if (blockedHosts.some((b) => host === b.toLowerCase() || host.endsWith('.' + b.toLowerCase()))) {
      throw new HttpFetchError(`blocked host: ${host}`, 'blocked_host');
    }
    if (allowedHosts && allowedHosts.length && !allowedHosts.some((a) => host === a.toLowerCase() || host.endsWith('.' + a.toLowerCase()))) {
      throw new HttpFetchError(`host not in gateway allowlist: ${host}`, 'host_not_allowed');
    }
    const { address, family } = await resolvePublic(host, { lookup: lookup || dns.lookup, allowPrivate });

    const reqHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      if (typeof v !== 'string' && typeof v !== 'number') continue;
      if (BLOCKED_REQUEST_HEADERS.has(k.toLowerCase())) continue;
      if (!/^[a-zA-Z0-9\-_]+$/.test(k)) continue;
      reqHeaders[k] = String(v);
    }
    reqHeaders['User-Agent'] = reqHeaders['User-Agent'] || 'BecettiInternet-Gateway/0.1';
    reqHeaders['Accept'] = reqHeaders['Accept'] || '*/*';
    reqHeaders['Accept-Encoding'] = 'identity';
    reqHeaders['Connection'] = 'close';
    if (currentBody && (currentMethod === 'POST' || currentMethod === 'PUT')) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(currentBody));
    }

    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const port = u.port ? Number(u.port) : isHttps ? 443 : 80;

    const result = await new Promise((resolve, reject) => {
      let done = false;
      const fail = (err) => {
        if (done) return;
        done = true;
        reject(err instanceof HttpFetchError ? err : new HttpFetchError(err.message, 'network_error'));
      };
      const req = mod.request(
        {
          host: address,
          port,
          path: u.pathname + u.search,
          method: currentMethod,
          headers: { ...reqHeaders, Host: u.host },
          servername: net.isIP(host) ? undefined : host,
          // pin the validated address; never re-resolve
          lookup: (_hostname, _o, cb) => process.nextTick(() => cb(null, address, family)),
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode || 0;
          if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
            res.resume();
            if (done) return;
            done = true;
            let next;
            try {
              next = new URL(res.headers.location, current).toString();
            } catch {
              reject(new HttpFetchError('bad redirect location', 'bad_redirect'));
              return;
            }
            resolve({ redirect: next, status });
            return;
          }
          if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0 && redirectsLeft <= 0) {
            // Redirect budget exhausted: surface a clear error instead of looping.
            res.resume();
            if (done) return;
            done = true;
            reject(new HttpFetchError(`too many redirects (>${maxRedirects})`, 'too_many_redirects'));
            return;
          }
          const chunks = [];
          let total = 0;
          let truncated = false;
          const limit = Math.max(0, Math.min(maxBytes, 8 * 1024 * 1024));
          // Resolve only once the response has fully ended (or was destroyed
          // on truncation), so the body and headers of the *first* upstream
          // response are always the ones returned to the caller.
          res.on('data', (chunk) => {
            if (total + chunk.length > limit) {
              truncated = true;
              chunks.push(chunk.subarray(0, Math.max(0, limit - total)));
              total = limit;
              res.destroy();
              return;
            }
            chunks.push(chunk);
            total += chunk.length;
          });
          res.on('end', () => {
            if (done) return;
            done = true;
            resolve({ status, headers: sanitizeResponseHeaders(res.headers), body: Buffer.concat(chunks), truncated });
          });
          res.on('close', () => {
            if (done) return;
            done = true;
            resolve({ status, headers: sanitizeResponseHeaders(res.headers), body: Buffer.concat(chunks), truncated });
          });
          res.on('error', (err) => {
            if (done) return;
            done = true;
            if (truncated) resolve({ status, headers: sanitizeResponseHeaders(res.headers), body: Buffer.concat(chunks), truncated: true });
            else fail(err);
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new HttpFetchError(`upstream timeout after ${timeoutMs}ms`, 'timeout'));
      });
      req.on('error', fail);
      if (currentBody && (currentMethod === 'POST' || currentMethod === 'PUT')) req.write(currentBody);
      req.end();
    });

    if (result.redirect) {
      redirects++;
      redirectsLeft--;
      current = result.redirect;
      // 303 and 301/302 on POST -> GET without body
      if (result.status === 303 || ((result.status === 301 || result.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = null;
      }
      continue;
    }
    return {
      status: result.status,
      headers: result.headers,
      body: result.body,
      truncated: result.truncated,
      finalUrl: current,
      redirects,
    };
  }
}

function sanitizeResponseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = k.toLowerCase();
    if (BLOCKED_RESPONSE_HEADERS.has(lk)) continue;
    if (v === undefined) continue;
    out[lk] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}
