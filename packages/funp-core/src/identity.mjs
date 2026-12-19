/**
 * Node identity: Ed25519 signing key (authenticates announcements, requests, ...).
 *
 * An identity file stores the Ed25519 seed (32 bytes) and the X25519 static
 * key used by Noise (generated on first run, or derived from the seed via
 * SHA-256 → clamped scalar so the same seed can be reused on many devices).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  b64u,
  edPublicFromPrivate,
  genEd25519,
  genX25519,
  randomBytes,
  sha256,
  sign,
  verify,
  x25519Public,
} from './crypto.mjs';

export class Identity {
  /**
   * @param {Buffer} edPriv 32-byte Ed25519 seed
   * @param {{priv:Buffer, pub:Buffer}} x25519 static key pair for Noise
   * @param {string} [label]
   */
  constructor(edPriv, x25519, label = '') {
    this.edPriv = Buffer.from(edPriv);
    this.edPub = edPublicFromPrivate(this.edPriv);
    this.x25519 = x25519;
    this.label = label;
    /** Stable node id: base64url of the Ed25519 public key (43 chars). */
    this.nodeId = b64u.enc(this.edPub);
  }

  static generate(label = '') {
    const ed = genEd25519();
    const x = genX25519();
    return new Identity(ed.priv, x, label);
  }

  /**
   * Deterministically derive an identity from a 32-byte seed.
   * X25519 private scalar = first 32 bytes of SHA-256(seed || "x25519").
   */
  static fromSeed(seed, label = '') {
    const s = Buffer.from(seed);
    if (s.length !== 32) throw new Error('seed must be 32 bytes');
    const xPriv = sha256(Buffer.concat([s, Buffer.from('becetti-x25519-v1')]));
    return new Identity(s, { priv: xPriv, pub: x25519Public(xPriv) }, label);
  }

  static random(label = '') {
    return Identity.fromSeed(randomBytes(32), label);
  }

  sign(data) {
    return sign(this.edPriv, data);
  }

  verify(data, signature) {
    return verify(this.edPub, data, signature);
  }

  toJSON() {
    return {
      version: 1,
      label: this.label,
      nodeId: this.nodeId,
      edPriv: b64u.enc(this.edPriv),
      edPub: b64u.enc(this.edPub),
      x25519Priv: b64u.enc(this.x25519.priv),
      x25519Pub: b64u.enc(this.x25519.pub),
    };
  }

  static fromJSON(obj) {
    const id = new Identity(b64u.dec(obj.edPriv), {
      priv: b64u.dec(obj.x25519Priv),
      pub: b64u.dec(obj.x25519Pub),
    }, obj.label || '');
    if (b64u.enc(id.edPub) !== obj.edPub) throw new Error('identity file corrupted: edPub mismatch');
    return id;
  }

  /**
   * Load identity from file; create and persist a new random one if missing.
   * @param {string} file
   * @param {string} [label]
   */
  static loadOrCreate(file, label = '') {
    try {
      if (fs.existsSync(file)) {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Identity.fromJSON(data);
      }
    } catch (err) {
      throw new Error(`failed to read identity ${file}: ${err.message}`);
    }
    const id = Identity.random(label);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(id.toJSON(), null, 2), { mode: 0o600 });
    return id;
  }
}

/** Verify a detached Ed25519 signature against a base64url node id. */
export function verifyByNodeId(nodeId, data, signature) {
  try {
    return verify(b64u.dec(nodeId), data, signature);
  } catch {
    return false;
  }
}

/**
 * Canonical JSON: sorted keys, no whitespace. Used to hash/sign payloads
 * deterministically.
 */
export function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJSON).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.filter((k) => value[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonicalJSON(value[k])).join(',') + '}';
}
