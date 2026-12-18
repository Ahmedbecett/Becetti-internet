/**
 * FUNP mesh packets.
 *
 * A mesh packet is the unit that is forwarded hop-by-hop inside encrypted
 * links. It uses *source routing*: the origin knows the path and writes it in
 * `route`; every hop pops itself and forwards to the next entry.
 *
 *   packet = {
 *     v: 1,
 *     id: <random>,            // packet id (dedup, request/response correlation)
 *     type: PacketType,
 *     src: <nodeId>, dst: <nodeId | '*'>,
 *     ts: <ms epoch>,
 *     ttl: <hops remaining>,   // decremented at every hop, 0 => drop
 *     route: [nodeId, ...],    // remaining path; route[0] is the next hop
 *     hops: [nodeId, ...],     // nodes that already forwarded this packet
 *     body: {...},
 *     osig: <sig>,             // Ed25519(src, H(originBody)) — immutable core
 *     sig:  <sig>,             // Ed25519(sender, H(hopBody))  — immediate sender
 *   }
 *
 * Security model (v1):
 *   - `osig` authenticates the payload end-to-end: no node can alter
 *     type/src/dst/ts/body without invalidating it.
 *   - `sig` authenticates the *immediate* sender of this exact packet state.
 *     A receiver always verifies it against the node id authenticated by the
 *     Noise handshake on the link the packet arrived on, so an outsider or a
 *     malicious neighbour cannot forge packets attributed to another node.
 *   - `route`, `ttl` and `hops` are mutable forwarding metadata by design; a
 *     forwarding node may only shorten `route` and decrement `ttl`, and the
 *     next hop re-verifies the sender signature.
 *
 *   Not covered in v1 (documented in the spec): full cryptographic
 *   verification of the intermediate `hops` chain. `hops` is an auditable
 *   trail, but the signatures of intermediate forwarders are not retained.
 */
import { b64u, randomBytes, sha256 } from './crypto.mjs';
import { canonicalJSON, verifyByNodeId } from './identity.mjs';
import { BROADCAST, MAX_HOPS, PacketType } from './constants.mjs';

export class PacketError extends Error {}

export const MAX_PACKET_BYTES = 512 * 1024;

function originBody(p) {
  return {
    v: p.v,
    id: p.id,
    type: p.type,
    src: p.src,
    dst: p.dst,
    ts: p.ts,
    body: p.body,
  };
}

function hopBody(p) {
  return {
    v: p.v,
    id: p.id,
    type: p.type,
    src: p.src,
    dst: p.dst,
    ts: p.ts,
    ttl: p.ttl,
    route: p.route,
    hops: p.hops,
    body: p.body,
    osig: p.osig,
  };
}

export function originDigest(p) {
  return sha256(Buffer.from(canonicalJSON(originBody(p)), 'utf8'));
}

export function hopDigest(p) {
  return sha256(Buffer.from(canonicalJSON(hopBody(p)), 'utf8'));
}

/**
 * Create and sign a new packet.
 * @param {import('./identity.mjs').Identity} identity
 */
export function createPacket(identity, { type, src, dst, body = null, route = [], ttl = 12, ts = Date.now(), id = null }) {
  if (!Object.values(PacketType).includes(type)) throw new PacketError(`unknown packet type: ${type}`);
  if (!src) throw new PacketError('src required');
  if (!dst) throw new PacketError('dst required');
  route = route.map(String);
  if (route.length > MAX_HOPS) throw new PacketError(`route too long (${route.length} > ${MAX_HOPS})`);
  const p = {
    v: 1,
    id: id || b64u.enc(randomBytes(9)),
    type,
    src,
    dst,
    ts,
    ttl,
    route,
    hops: [],
    body,
    osig: '',
    sig: '',
  };
  p.osig = b64u.enc(identity.sign(originDigest(p)));
  // The origin is also the first sender: sign the hop body so every receiver
  // can verify the immediate sender uniformly.
  p.sig = b64u.enc(identity.sign(hopDigest(p)));
  return p;
}

/** Verify the end-to-end origin signature. Never throws. */
export function verifyOrigin(p) {
  try {
    if (!p || typeof p !== 'object') return false;
    if (typeof p.osig !== 'string' || typeof p.sig !== 'string') return false;
    if (!Array.isArray(p.route) || !Array.isArray(p.hops)) return false;
    if (p.route.length > MAX_HOPS || p.hops.length > MAX_HOPS * 2) return false;
    return verifyByNodeId(p.src, originDigest(p), b64u.dec(p.osig));
  } catch {
    return false;
  }
}

/**
 * Verify the signature of the immediate sender.
 * The first hop (origin) is signed with the same key as `osig` but over the
 * hop body (which includes route/ttl/hops).
 */
export function verifySenderSignature(p, senderNodeId) {
  try {
    if (!p || typeof p !== 'object' || typeof p.sig !== 'string' || !senderNodeId) return false;
    return verifyByNodeId(senderNodeId, hopDigest(p), b64u.dec(p.sig));
  } catch {
    return false;
  }
}

/**
 * Build the packet as forwarded by `identity` to the next hop, after popping
 * `identity` from the route.
 *
 * @param {import('./identity.mjs').Identity} identity
 * @param {object} p incoming packet (already verified, route[0] === identity.nodeId or broadcast)
 * @param {object} opts
 * @param {string[]} opts.route remaining route after this hop
 * @param {number} [opts.ttl]
 * @param {boolean} [opts.recordHop] append our node id to hops (true for transit/broadcast)
 */
export function forwardPacket(identity, p, { route, ttl = p.ttl - 1, recordHop = true }) {
  if (ttl < 0) throw new PacketError('ttl exhausted');
  const next = {
    ...p,
    ttl,
    route: route.map(String),
    hops: recordHop ? [...p.hops, identity.nodeId] : [...p.hops],
    sig: '',
  };
  if (next.route.length > MAX_HOPS) throw new PacketError('route too long');
  next.sig = b64u.enc(identity.sign(hopDigest(next)));
  return next;
}

export function packetSize(p) {
  return Buffer.byteLength(JSON.stringify(p), 'utf8');
}

/** Validate structural invariants; returns {ok, error}. */
export function validatePacket(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'not an object' };
  if (p.v !== 1) return { ok: false, error: 'bad version' };
  if (typeof p.id !== 'string' || p.id.length < 8 || p.id.length > 64) return { ok: false, error: 'bad id' };
  if (!Object.values(PacketType).includes(p.type)) return { ok: false, error: 'bad type' };
  if (typeof p.src !== 'string' || typeof p.dst !== 'string') return { ok: false, error: 'bad src/dst' };
  if (!Number.isInteger(p.ttl) || p.ttl < 0 || p.ttl > 64) return { ok: false, error: 'bad ttl' };
  if (!Array.isArray(p.route) || !Array.isArray(p.hops)) return { ok: false, error: 'bad route/hops' };
  if (p.route.some((x) => typeof x !== 'string') || p.hops.some((x) => typeof x !== 'string')) {
    return { ok: false, error: 'bad route/hops entries' };
  }
  if (p.route.length > MAX_HOPS || p.hops.length > MAX_HOPS * 2) return { ok: false, error: 'path too long' };
  if (p.dst !== BROADCAST && p.dst.length > 64) return { ok: false, error: 'bad dst' };
  if (p.src.length > 64) return { ok: false, error: 'bad src' };
  if (packetSize(p) > MAX_PACKET_BYTES) return { ok: false, error: 'packet too large' };
  return { ok: true };
}
