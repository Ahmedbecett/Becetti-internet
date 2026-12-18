/**
 * FUNP — Freeweb Universal Network Protocol
 * Protocol constants (see docs/whitepaper/02-funp-spec.md).
 */

export const PROTOCOL_NAME = 'FUNP';
export const PROTOCOL_VERSION = 1;

/** Link-layer frame magic bytes: "FUNP" */
export const FRAME_MAGIC = Buffer.from([0x46, 0x55, 0x4e, 0x50]);

/**
 * Link frame types (encrypted, inside a Noise transport session).
 */
export const FrameType = Object.freeze({
  PING: 0x01,
  PONG: 0x02,
  DATA: 0x03,
  CLOSE: 0x04,
  TOPO: 0x05, // link-local topology / neighbour exchange
});

/** Size, in bytes, of the binary frame header. */
export const FRAME_HEADER_SIZE = 13;

/** Maximum payload of a single link frame. Larger payloads must be fragmented above. */
export const MAX_FRAME_PAYLOAD = 1024 * 1024; // 1 MiB

/** Frame flags */
export const FrameFlag = Object.freeze({
  GZIP: 0x01,
});

/**
 * Mesh packet types (carried inside FrameType.DATA).
 * A mesh packet is forwarded hop-by-hop using source routing.
 */
export const PacketType = Object.freeze({
  ANNOUNCE: 'announce', // signed link-state announcement (flooded)
  ROUTE_REQ: 'route_req', // on-demand route discovery (DSR-like)
  ROUTE_REP: 'route_rep',
  ROUTE_ERR: 'route_err',
  REQ: 'req', // application request  (expects RES)
  RES: 'res', // application response (re: <request id>)
  NOTIFY: 'notify', // fire-and-forget application message (chat, chunks, ...)
});

export const BROADCAST = '*';

/** Default mesh packet TTL (hops). */
export const DEFAULT_TTL = 12;
/** Default route-discovery TTL. */
export const DEFAULT_ROUTE_REQ_TTL = 8;
/** Maximum hops the engine will ever produce. */
export const MAX_HOPS = 16;

export const NodeEvent = Object.freeze({
  STARTED: 'started',
  STOPPED: 'stopped',
  LINK_UP: 'link_up',
  LINK_DOWN: 'link_down',
  PEER_ANNOUNCE: 'peer_announce',
  ROUTE_CHANGE: 'route_change',
  PACKET_IN: 'packet_in',
  PACKET_OUT: 'packet_out',
  REQUEST: 'request',
  NOTIFY: 'notify',
  GATEWAY_FOUND: 'gateway_found',
  LOG: 'log',
});

export const DEFAULTS = Object.freeze({
  pingIntervalMs: 3000,
  linkIdleTimeoutMs: 15000,
  announceIntervalMs: 10000,
  /** Full flooded announce period. Must stay below topoMaxAgeMs. Default 3 ticks (30 s). */
  announceFloodIntervalMs: 30000,
  topoMaxAgeMs: 45000,
  maxTopologyEntries: 512,
  seenCacheSize: 8192,
  maxRoutesPerTarget: 4,
  routeCacheTtlMs: 60000,
  requestTimeoutMs: 15000,
  handshakeTimeoutMs: 8000,
  maxPendingRequests: 1024,
  maxLinkFrameBytes: MAX_FRAME_PAYLOAD,
  maxNeighborsAnnounced: 64,
  /** Max characters of JSON payload per RES packet; larger responses are chunked. */
  maxResponseChunkChars: 128 * 1024,
  routeDiscoveryTimeoutMs: 4000,
  routeReqTtl: 8,
  routeReqMaxTtl: 8,
  announceTtl: 8,
  defaultTtl: 12,
  reconnectBaseMs: 500,
  reconnectMaxMs: 15000,
});
