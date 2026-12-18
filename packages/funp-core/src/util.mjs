/**
 * Small shared utilities.
 */

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function nowMs() {
  return Date.now();
}

/** Exponentially weighted moving average. */
export class EWMA {
  constructor(alpha = 0.25, initial = 0) {
    this.alpha = alpha;
    this.value = initial;
    this.samples = 0;
  }
  push(x) {
    this.samples++;
    this.value = this.samples === 1 ? x : this.alpha * x + (1 - this.alpha) * this.value;
    return this.value;
  }
}

/** Minimal LRU set/map built on Map iteration order. */
export class LRUMap {
  constructor(maxSize = 1024) {
    this.maxSize = maxSize;
    this.map = new Map();
  }
  has(key) {
    return this.map.has(key);
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const v = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return this;
  }
  delete(key) {
    return this.map.delete(key);
  }
  get size() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
}

/** Tiny event emitter (sync listeners, errors isolated). */
export class Emitter {
  constructor() {
    this._listeners = new Map();
  }
  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }
  once(event, fn) {
    const off = this.on(event, (...args) => {
      off();
      fn(...args);
    });
    return off;
  }
  off(event, fn) {
    this._listeners.get(event)?.delete(fn);
  }
  emit(event, ...args) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(...args);
      } catch (err) {
        // never let a listener crash the engine
        if (this.logger) this.logger.error(`listener error on ${event}: ${err.message}`);
      }
    }
  }
  removeAllListeners() {
    this._listeners.clear();
  }
}

/** Simple timestamped logger. */
export function createLogger(scope, { level = 'info', sink = null } = {}) {
  const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
  const threshold = levels[level] ?? 20;
  const log = (lvl, msg, extra) => {
    if (levels[lvl] < threshold) return;
    const line = `${new Date().toISOString()} [${lvl.toUpperCase()}] [${scope}] ${msg}${extra ? ' ' + safeJSON(extra) : ''}`;
    if (sink) sink(lvl, msg, extra, line);
    else if (lvl === 'error' || lvl === 'warn') console.error(line);
    else console.log(line);
  };
  return {
    scope,
    debug: (m, e) => log('debug', m, e),
    info: (m, e) => log('info', m, e),
    warn: (m, e) => log('warn', m, e),
    error: (m, e) => log('error', m, e),
    child: (sub) => createLogger(`${scope}:${sub}`, { level, sink }),
  };
}

export function safeJSON(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MiB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

/** Check whether an IPv4/IPv6 literal or hostname resolves to a private / loopback / link-local target. */
export function isPrivateHost(hostname) {
  let host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  // IPv4
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (host.includes(':')) {
    // IPv6: loopback, link-local, unique local, IPv4-mapped private
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('fe80') || host.startsWith('fc') || host.startsWith('fd')) return true;
    if (host.startsWith('::ffff:')) return isPrivateHost(host.slice(7));
    return false;
  }
  // Single-label hostnames (e.g. "intranet") are treated as internal
  if (!host.includes('.')) return true;
  return false;
}

/** Deterministic 53-bit hash for choosing among routes (no crypto need). */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
