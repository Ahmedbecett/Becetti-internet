/**
 * BNS — Becetti Name System.
 *
 * A name like `blog.becetti` or `alice.freeweb` resolves to a node in the mesh
 * that hosts that site. There is no central registry and no DNS: the mapping
 * is a *signed record* published by the site owner:
 *
 *   {
 *     v: 1,
 *     name: "alice.becetti",          // lowercase, canonical form
 *     nodeId: "<base64url ed25519>",  // owner/host node
 *     site: "alice",                  // site id on that node (Becetti Web)
 *     services: ["web"],              // what the node offers under this name
 *     ts: <ms epoch>,
 *     seq: <integer>,                 // higher wins for the same name
 *     sig: "<base64url>"              // Ed25519(nodeId, "BNS-NAME-v1" || canonical)
 *   }
 *
 * The record is self-certifying: anyone can verify it against the nodeId it
 * carries, without trusting any third party. Names are first-come at the mesh
 * level: a node keeps the highest-seq valid record it has seen, and keeps
 * *both* if two different keys collide on the same name (conflict surfaced).
 *
 * In addition, every node has a deterministic self-certifying name derived
 * from its public key, always resolvable without any record:
 *
 *   <base32(nodeId)>.<tld>   e.g.  k3xq...4a.becetti
 *
 * TLDs: `.becetti` (primary), `.freeweb` and `.bns` (aliases).
 */
import { b64u, sha256 } from './crypto.mjs';
import { canonicalJSON, Identity, verifyByNodeId } from './identity.mjs';

export const BNS_TLDS = Object.freeze(['becetti', 'freeweb', 'bns']);
export const BNS_PRIMARY_TLD = 'becetti';
export const BNS_PREFIX = 'BNS-NAME-v1';

/** RFC 4648 base32 (lowercase, no padding) — used for self-certifying names. */
export function base32(buf) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Canonicalize a name: lowercase, strip leading/trailing dots, add the primary
 * TLD if none was given, validate the label and TLD.
 * @returns {{ok: true, name: string, label: string, tld: string} | {ok: false, error: string}}
 */
export function canonicalName(input) {
  let s = String(input ?? '').trim().toLowerCase();
  s = s.replace(/\/+$/g, '');
  s = s.replace(/^\.+|\.+$/g, '');
  if (!s) return { ok: false, error: 'empty name' };
  if (s.length > 253) return { ok: false, error: 'name too long' };
  if (s.includes('://')) {
    try {
      s = new URL(s).hostname;
    } catch {
      return { ok: false, error: 'not a valid name' };
    }
  }
  const parts = s.split('.');
  if (parts.length === 1) {
    parts.push(BNS_PRIMARY_TLD);
  }
  if (parts.length !== 2) return { ok: false, error: 'only single-label names under a BNS tld are supported' };
  const [label, tld] = parts;
  if (!BNS_TLDS.includes(tld)) return { ok: false, error: `unsupported tld .${tld}` };
  if (!LABEL_RE.test(label)) return { ok: false, error: 'invalid label' };
  return { ok: true, name: `${label}.${tld}`, label, tld };
}

/** The deterministic self-certifying name of a node: <base32(sha256(nodeId))>.<tld>. */
export function selfCertifyingName(nodeId, tld = BNS_PRIMARY_TLD) {
  if (!BNS_TLDS.includes(tld)) tld = BNS_PRIMARY_TLD;
  const digest = sha256(Buffer.from(String(nodeId), 'utf8'));
  return `${base32(digest.subarray(0, 20))}.${tld}`;
}

/** Stable short id of a label for conflict tie-breaking. */
function nameDigest(name) {
  return sha256(Buffer.from(name, 'utf8'));
}

/**
 * Sign a name record with the owner's identity.
 * @param {Identity} identity
 * @param {{name: string, site?: string, services?: string[], seq?: number, ts?: number}} spec
 * @returns {object} record
 */
export function createNameRecord(identity, spec) {
  const c = canonicalName(spec.name);
  if (!c.ok) throw new Error(`invalid name: ${c.error}`);
  const record = {
    v: 1,
    name: c.name,
    nodeId: identity.nodeId,
    site: String(spec.site || c.label),
    services: Array.isArray(spec.services) ? spec.services.filter((s) => typeof s === 'string').slice(0, 8) : ['web'],
    ts: Number.isFinite(spec.ts) ? spec.ts : Date.now(),
    seq: Number.isFinite(spec.seq) ? spec.seq : 1,
    sig: '',
  };
  record.sig = b64u.enc(identity.sign(signingBytes(record)));
  return record;
}

function signingBytes(record) {
  return Buffer.from(
    `${BNS_PREFIX}\n${canonicalJSON({ v: 1, name: record.name, nodeId: record.nodeId, site: record.site, services: record.services, ts: record.ts, seq: record.seq })}`,
    'utf8',
  );
}

/** Validate structure + signature. Never throws. */
export function validateNameRecord(record) {
  if (!record || typeof record !== 'object') return { ok: false, error: 'not an object' };
  if (record.v !== 1) return { ok: false, error: 'bad version' };
  const c = canonicalName(record.name);
  if (!c.ok || c.name !== record.name) return { ok: false, error: 'name is not canonical' };
  if (typeof record.nodeId !== 'string' || record.nodeId.length !== 43) return { ok: false, error: 'bad nodeId' };
  if (typeof record.site !== 'string' || !record.site || record.site.length > 64) return { ok: false, error: 'bad site' };
  if (!Array.isArray(record.services) || record.services.length > 8 || record.services.some((s) => typeof s !== 'string' || s.length > 24)) {
    return { ok: false, error: 'bad services' };
  }
  if (!Number.isInteger(record.seq) || record.seq < 0 || record.seq > 2 ** 31) return { ok: false, error: 'bad seq' };
  if (!Number.isFinite(record.ts) || record.ts <= 0) return { ok: false, error: 'bad ts' };
  if (typeof record.sig !== 'string') return { ok: false, error: 'missing sig' };
  let sig;
  try {
    sig = b64u.dec(record.sig);
  } catch {
    return { ok: false, error: 'bad sig encoding' };
  }
  if (!verifyByNodeId(record.nodeId, signingBytes(record), sig)) return { ok: false, error: 'bad signature' };
  return { ok: true };
}

/**
 * Local name registry. Keeps the best (highest seq) valid record per name, and
 * records conflicts when two different owners claim the same name with the
 * same sequence (both are kept, flagged).
 */
export class NameRegistry {
  constructor({ selfId = null, logger = null } = {}) {
    this.selfId = selfId;
    this.logger = logger;
    /** @type {Map<string, object>} canonical name -> best record */
    this.records = new Map();
    /** @type {Map<string, Set<string>>} canonical name -> set of conflicting nodeIds */
    this.conflicts = new Map();
  }

  /**
   * Add a record (validating it). Returns true if the registry changed.
   * @param {object} record
   * @param {number} [now]
   */
  put(record, _now = Date.now()) {
    const v = validateNameRecord(record);
    if (!v.ok) {
      this.logger?.debug?.(`reject name record ${record?.name}: ${v.error}`);
      return false;
    }
    const existing = this.records.get(record.name);
    if (!existing) {
      this.records.set(record.name, record);
      return true;
    }
    if (existing.nodeId === record.nodeId) {
      if (record.seq > existing.seq || (record.seq === existing.seq && record.ts > existing.ts)) {
        this.records.set(record.name, record);
        return true;
      }
      return false;
    }
    // Different owner claimed the same name.
    if (record.seq > existing.seq) {
      this.records.set(record.name, record);
      this.conflicts.set(record.name, new Set([existing.nodeId, record.nodeId]));
      return true;
    }
    if (record.seq === existing.seq) {
      // Tie: keep the record with the lower digest (deterministic), flag conflict.
      const a = nameDigest(existing.nodeId).compare(nameDigest(record.nodeId));
      this.conflicts.set(record.name, new Set([existing.nodeId, record.nodeId]));
      if (a > 0) {
        this.records.set(record.name, record);
        return true;
      }
    }
    return false;
  }

  get(name) {
    const c = canonicalName(name);
    if (!c.ok) return null;
    return this.records.get(c.name) || null;
  }

  isConflicted(name) {
    const c = canonicalName(name);
    return c.ok && this.conflicts.has(c.name);
  }

  all() {
    return [...this.records.values()];
  }

  search(query) {
    const q = String(query || '').toLowerCase().trim();
    if (!q) return this.all();
    return this.all().filter((r) => r.name.includes(q) || r.site.includes(q));
  }

  /**
   * Resolve a name to `{ nodeId, site, record }` or null.
   * Handles both friendly records and self-certifying names (no record needed).
   */
  resolve(name, { nodes = null } = {}) {
    const c = canonicalName(name);
    if (!c.ok) return null;
    const rec = this.records.get(c.name);
    if (rec) return { nodeId: rec.nodeId, site: rec.site, record: rec };
    // Self-certifying name: <base32>.<tld> -> we cannot invert the hash, so if
    // the caller supplies the set of known nodes, match by recomputing.
    if (nodes) {
      for (const nodeId of nodes) {
        for (const tld of BNS_TLDS) {
          if (selfCertifyingName(nodeId, tld) === c.name) {
            return { nodeId, site: null, record: null, self: true };
          }
        }
      }
    }
    return null;
  }
}
