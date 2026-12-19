# FUNP — Freeweb Universal Network Protocol · Specification v1

> Status: **draft / research**, implemented in `packages/funp-core`.
> Wire format is **version 1** (`PROTOCOL_VERSION = 1`).

This document describes exactly what goes over the wire, so an independent
implementer (Kotlin / Rust / Go / C#) can build a compatible node.

---

## 1. Transport

A FUNP *link* is a bidirectional byte stream. The reference transport is a
WebSocket binary connection over TCP (default port **46656**). Each WebSocket
binary message carries **exactly one** Noise message: handshake messages during
the handshake, and one AEAD-encrypted FUNP frame per message afterwards.

A peer is addressed by `host:port`. The URL is `ws://host:port` (or `wss://`
if TLS is terminated by a reverse proxy in front of a node).

```
Client (initiator)                         Server (responder)
   ── TCP/WS connect ────────────────────────▶
   ── Noise M1 (2-byte len + body) ──────────▶
   ◀───────────── Noise M2 (2-byte len+body) ──
   ── Noise M3 (2-byte len + body) ──────────▶
   ══════ encrypted frames (portable) ═══════════
```

---

## 2. Key management & identity

Every node has:
- an **Ed25519** key pair — the node's identity. `nodeId = base64url(ed25519_pub)` (43 chars).
- an **X25519** key pair — static key used by Noise.

Identity binding: the X25519 key is bound to the nodeId by a signature carried
inside the Noise handshake payload:

```
binding = {
  v: 1,
  nodeId: <base64url ed25519 pub>,
  x25519: <base64url x25519 pub>,
  sig: base64url(Ed25519(ed_priv, "FUNP-BIND-v1" || 0x00 || x25519_pub || nodeId_utf8))
}
```

A receiver **must** verify:
1. `x25519` in the binding equals the X25519 static key that the Noise
   handshake authenticated (`handshake.rs`), and
2. `sig` verifies with `nodeId`'s Ed25519 public key over the message above.

Optional pinning: if the peer was configured with an expected `nodeId`, the
handshake is rejected unless the binding's `nodeId` matches.

---

## 3. Handshake — Noise_XX_25519_ChaChaPoly_SHA256

Full Noise XX pattern, no prologue, with payloads:

```
-> e                         payload = binding(initiator)     (plaintext, 2-byte len prefix)
<- e, ee, s, es               payload = binding(responder)     (encrypted, 2-byte len prefix)
-> s, se                      payload = binding(initiator)     (encrypted, 2-byte len prefix)
```

- `e`: ephemeral X25519 pubkey (32 bytes)
- `s`: static X25519 pubkey (32 bytes, encrypted once `ck`/`k` are set)
- DH tokens: `ee`, `es`, `se` exactly as in the Noise spec (rev. 34).
- Nonces: 96-bit nonce = `0x00000000 || uint64_le(counter)` (RFC 8439), counter starts at 0 and increments per message per direction.
- Split: `k1||k2 = HKDF(ck, zero32, "Noise", 64)`; initiator uses `k1` to send / `k2` to receive; responder the opposite.
- "handshake hash" (`h`) after message 3 commits to the full transcript (both ephemerals + both static keys). `sessionId = base64url(SHA256(h || "funp-session")[0..8])` — identical on both ends.

> Note: `writeMessage` in the reference implementation supports the optional
> Noise `payload` field, but the link layer always sends the binding as payload.
> (A note in the code documents that M1's payload is not encrypted: in XX, the
> first message is sent before any DH, so confidentiality starts at M2.)

**Why XX?** Mutual authentication without prior knowledge of the peer's key,
forward secrecy (ephemerals are per-session), and no PKI/certificate
authority. The static identity is learned during the handshake and pinned if
desired.

---

## 4. Record layer — FUNP frames

After the handshake, every WebSocket binary message = AEAD ciphertext
(ChaCha20-Poly1305, Noise transport state, 16-byte tag). Plaintext of the first
message is:

```
 0        4      5      6      7        9                    13
 +--------+------+------+------+--------+--------------------+-------------------+
 | "FUNP" | ver  | type |flags | rsvd   | payload length u32 | payload (JSON)    |
 +--------+------+------+------+--------+--------------------+-------------------+
    4B      1B     1B     1B     2B BE        4B BE
```

- `magic = 0x46 0x55 0x4E 0x50` ("FUNP")
- `ver = 1`
- `type`:
  - `0x01 PING` payload `{n}`
  - `0x02 PONG` payload `{n}`
  - `0x03 DATA` payload = a mesh packet (JSON object, §5)
  - `0x04 CLOSE` payload `{reason}`
  - `0x05 TOPO` reserved
- `flags`: bit 0 = payload is gzip-compressed (set by sender only when the
  compressed form is strictly smaller; only applied for payloads > 256 bytes)
- max payload: **1 MiB** (frame) / **512 KiB** (mesh packet, JSON byte size)

Receivers **must** drop the link on: bad magic, unsupported version, oversized
frame, auth-tag failure, invalid JSON. On PING, reply PONG with the same `n`.
Links are considered dead after `linkIdleTimeoutMs` (default 15 s) without
traffic; PING every `pingIntervalMs` (default 3 s) and measure RTT from PONG.

---

## 5. Mesh packet

A DATA frame payload is a JSON object:

```jsonc
{
  "v": 1,
  "id": "<base64url, 12+ chars, unique>",
  "type": "announce|route_req|route_rep|route_err|req|res|notify",
  "src": "<nodeId>",
  "dst": "<nodeId>|'*'",
  "ts": 1700000000000,
  "ttl": 12,                  // hops remaining; 0 = drop
  "route": ["<nextHop>", "..."], // remaining source route; route[0] is the NEXT hop
  "hops": ["<nodeId>", "..."],   // nodes that already forwarded (oldest first)
  "body": { ... },            // type-specific
  "osig": "<base64url 64B>",  // origin signature (end-to-end)
  "sig":  "<base64url 64B>"   // immediate-sender signature (per hop)
}
```

### 5.1 Signatures

- **Origin signature** `osig = Ed25519(src_key, SHA256(canonicalJSON({
    v, id, type, src, dst, ts, body })))`.
  This is immutable end-to-end: every node checks it. Any change to
  `type/src/dst/ts/body` invalidates it. `route`, `hops`, `ttl` are NOT in this
  digest (they are mutable routing metadata).
- **Sender signature** `sig = Ed25519(sender_key, SHA256(canonicalJSON({
    v, id, type, src, dst, ts, ttl, route, hops, body, osig })))`.
  The *immediate sender* of a packet signs the whole packet state it sends.
  When the freshly-created origin packet is sent, `sig` is the origin's
  signature over the hop body (so `osig` and `sig` differ but both verify).
  Each forwarder recomputes `sig` with its own key after popping itself from
  `route`, decrementing `ttl`, and appending itself to `hops`.
- Receivers verify `osig` against `src` and `sig` against the **peer node id
  authenticated by Noise on the link the packet arrived on** — never against
  the `src` field. That is what stops a neighbour from attributing packets to
  someone else.
- `canonicalJSON`: object keys sorted lexicographically, no whitespace; arrays in order.

### 5.2 Processing rules (receiver)

1. Structural validation (`validatePacket`): sizes, types, ranges.
2. `verifyOrigin(packet)` — drop + count `badOriginSig` on failure.
3. `verifySenderSignature(packet, link.peerNodeId)` — drop + count `badHopSig`.
4. Duplicate detection:
   - broadcast ANNOUNCE: keyed by `src:body.seq`;
   - broadcast ROUTE_REQ: keyed by `src:id`;
   - everything else: keyed by `id` (LRU, 8192 entries).
   A duplicate is dropped (`duplicate`).
5. If `dst == '*'`: handle as broadcast (§6).
6. If `route` is non-empty: `route[0]` MUST equal `self`, else drop (`misrouted`).
   Pop `self` from the front. If `route` is now empty **and** `dst == self`:
   deliver locally. If `route` is now empty but `dst != self`: drop + ROUTE_ERR `no_route`.
7. If `dst == self` and `route` empty: deliver locally.
8. Otherwise: transit. If `ttl <= 1`: drop (`ttl`). Next hop = `route[0]`;
   if there is no live link to it: send ROUTE_ERR back to `src` (`link_down`) and drop.
   Else forward to next hop with `ttl-1`, `hops + [self]`, `route` popped, re-signed.
9. A packet that arrives unable to route (empty route, not for us) triggers
   ROUTE_ERR `no_route` addressed to `src` (if a route to `src` is known).

> The reference implementation forbids accepting a unicast packet addressed to
> `self` whose `route` is not empty (`misrouted`).

---

## 6. Packet types

### 6.1 `announce` (broadcast, flooded, signed) — link-state

Two tiers keep the topology fresh without flooding constantly:

1. **Neighbour keep-alive** (every `announceIntervalMs`, default 10 s):
   `ttl = 1`, `dst = '*'`, sent to every direct neighbour, never relayed.
   Cheap liveness refresh for adjacent entries.
2. **Full flood** (every `announceFloodIntervalMs`, default 30 s — must stay
   below `topoMaxAgeMs`, 45 s) **and immediately on any link up/down**:
   `ttl = 8` (`announceTtl`), `dst = '*'`, flooded to all neighbours except
   the one it came from. This refreshes entries several hops away and gives
   fast convergence on topology changes.

An announce body carries a random `flood` id. A node relays a flood from the
same `(origin, floodId)` **at most once per flood window**
(`max(2 s, 2 × announceIntervalMs)`) — the *flood gate* — which prevents
broadcast storms in dense meshes while still allowing a fresh flood (new
`floodId`) to pass later. The origin signature (osig) covers the body, so an
announce cannot be forged.

```jsonc
body: {
  "origin": "<nodeId>",       // == packet.src
  "seq": 17,                  // monotonically increasing per origin
  "neighbors": ["<nodeId>", ...], // live neighbours of origin (max 256)
  "gateway": true|false,
  "gatewayInfo": { "name": "...", "services": [...], "operator": "...",
                   "policyNote": "...", "allowedHostsPattern": "...",
                   "maxBandwidthKbps": 0 } | null,
  "gwHealth": { "ok": true, "latencyMs": 42, "load": 3 } | null, // live uplink health (gateways only)
  "ts": 1700000000000,
  "hops": 0,
  "protocol": 1,
  "name": "my-node"
}
```

Receivers keep a topology table entry per origin: latest `seq`, neighbor list,
gateway flag/info, `gwHealth` (refreshed even when `seq` is unchanged),
`lastSeen`. **Adjacency is directed**: a node's `neighbors` list is
authoritative only for that node's own links; the graph does not add implicit
reverse edges. Entries older than `topoMaxAgeMs` (default 45 s)
are pruned. Duplicate `(origin,seq)` is dropped; a stale `seq` is ignored.
Flooding continues while `ttl > 1`.

### 6.2 `route_req` (broadcast, flooded) — on-demand discovery (DSR-like)

```jsonc
body: { "target": "<nodeId>" }
```

- `seenRouteReq` prevents loops (key `src:id`).
- Any node that knows a path to `target` (or IS `target`) replies with
  `route_rep` and continues flooding while `ttl > 1`.
- A node computes the path the request took as `packet.hops` (oldest → newest,
  so `hops[0]` is the origin; the last element is the node that forwarded it to us).

### 6.3 `route_rep` (unicast back to the requester)

```jsonc
body: { "re": "<route_req id>", "target": "<nodeId>", "path": ["<requester>", ..., "<target>"] }
```

Sent right back to the requester along the reverse of `hops` (`replyRoute =
hops.reversed()`); if `replyRoute` is empty (requester is a direct neighbour),
send directly on that link. `path` is the full route from requester to target
(requester first). The responder signs the packet with its own identity
(`src` = responder), and the requester accepts a discovered path only if:
`path[0] == self`, `path[last] == target`, and `path` contains the sender
(`packet.src`). The cache stores `path.slice(1)` (usable next-hop list).

### 6.4 `route_err` (unicast to `src`)

```jsonc
body: { "ref": "<failed packet id>", "reason": "link_down|no_route", "failedHop": "<nodeId|null>" }
```

Sent to the packet's `src` along the current topology path; if the requester is
unreachable it's dropped silently.

### 6.5 `req` / `res` — application request/response

```jsonc
// req
body: { "service": "ping|identify|gateway.http|...", "payload": { ... } }
// res
body: { "re": "<req id>", "ok": true, "payload": { ... }, "error": "..." | null }
```

- `req.id` doubles as the request id; the response carries `re = req.id`.
- The response is sent along the reverse of the request's `hops`.
- Built-in services: `ping` (echo), `identify` (node info + gateway flag).
- Gateway services (registered by `Gateway`): `gateway.http`, `gateway.info`, `gateway.stats`.
- Errors are returned as `ok:false, error:"..."` (e.g. `unknown service: x`).

### 6.6 `notify` — fire-and-forget

```jsonc
body: { "topic": "chat|chunk|...", "payload": <any> }
```

`dst = '*'` → broadcast flood (delivered locally, re-flooded while ttl > 1,
dedup by id). `dst = <nodeId>` → unicast along a route.

---

## 7. Routing algorithm (at the sender)

1. If `dst` is a direct neighbour → route = `[dst]`.
2. Else if a cached route to `dst` is fresh and still usable → use it.
3. Else compute a shortest path over the topology graph (Dijkstra):
   - local edges (our links): weight `1 + min(9, rttMs/20)` (recomputed from RTT EWMA);
   - learned edges (from announces): weight `1.5`;
   - tie-break deterministically by node id.
4. Else send a `route_req` flood and wait (`routeDiscoveryTimeoutMs`, default 4 s):
   accept the first valid `route_rep`.
5. Else fail with `NoRouteError`.

The packet's `ttl` is set to `max(defaultTtl, path.length + 2)` so the route
can always complete. After a link change, cached routes that are no longer
usable are dropped.

**Gateway selection:** each gateway announces `gwHealth` (uplink `ok`,
observed upstream `latencyMs`, in-flight `load`) in every ANNOUNCE. Clients
rank gateways by a score: path cost + penalty for `ok:false` + latency/1000 +
load×0.05 + in-flight×0.2 + consecutive-failures×0.5. Failover tries
gateways in score order (up to `maxGateways`, default all up to 8); a gateway
with ≥2 consecutive transport failures is skipped for a cool-down
(`failureCooldownMs`, 15 s). Policy refusals (`host_not_allowed`, …) are not
transport failures: the gateway stays healthy and is still tried, and the
policy error is surfaced if every gateway refuses. `probeGateways()` sends
`gateway.info` to every candidate and records real round-trip latency.
When a link drops, pending requests whose first hop was that neighbour are
rejected immediately with code `path_lost` (instead of waiting for the full
request timeout), which is what makes failover sub-100 ms.

**Gateway selection (legacy description, still true as a baseline):** known gateway nodes sorted by path cost (Dijkstra from
self); the lowest cost wins.

---

## 8. Congestion & resilience

- Reconnect: exponential backoff `min(reconnectMaxMs, reconnectBaseMs * 2^failures)`
  with ±20 % jitter (defaults: 500 ms → 15 s).
- Link liveness: PING every 3 s, dead after 15 s idle.
- All packet paths are capped (`MAX_HOPS = 16`); TTL caps forwarding loops.
- Oversized packets (`> 512 KiB` JSON) are rejected before forwarding.

---

## 9. Compatibility notes for other languages

- All base64url without padding.
- All lengths: big-endian (frame header, LP).
- ChaCha20-Poly1305 per RFC 8439 (96-bit nonce, 16-byte tag, no AAD — Noise
  doesn't use AEAD AAD; `ad` is only mixed via the Noise transcript).
- JSON canonical form: keys sorted by UTF-16 code units (JS `Array.prototype.sort`
  default), no whitespace. Be careful in non-JS languages: sort by code unit,
  not by locale.
- The Ed25519/X25519 key encodings are raw 32-byte keys, base64url in JSON.
- Timestamps: milliseconds since Unix epoch (sender clock; not used for
  security decisions).
