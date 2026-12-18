#!/usr/bin/env node
/**
 * Becetti Internet — benchmark harness.
 *
 * Measures real numbers on this machine (no made-up figures):
 *   1. Noise XX handshake latency + payload overhead
 *   2. Mesh request latency (1..N hops) on a chain topology
 *   3. Packet signing/verification cost
 *   4. Gateway fetch overhead (local mock upstream on port 8080, if free)
 *   5. Convergence time for a 20-node random mesh
 *
 * Usage: node tools/benchmark.mjs [--json]
 */
import http from 'node:http';
import { MeshNode, Gateway, Identity, createLogger, encodeFrame, FrameType, createPacket, verifyOrigin, verifySenderSignature } from '@becetti/funp-core';
import { PacketType } from '@becetti/funp-core';
import { SecureLink } from '@becetti/funp-core';
import { genX25519 } from '@becetti/funp-core';
import { HandshakeState } from '@becetti/funp-core';

const JSON_OUT = process.argv.includes('--json');
const log = createLogger('bench', { level: 'silent' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function record(section, name, value, unit = '') {
  results.push({ section, name, value: typeof value === 'number' ? Math.round(value * 1000) / 1000 : value, unit });
}

function quantile(arr, q) {
  const a = [...arr].sort((x, y) => x - y);
  if (!a.length) return 0;
  const pos = (a.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return a[base + 1] !== undefined ? a[base] + rest * (a[base + 1] - a[base]) : a[base];
}
const stats = (arr) => ({ n: arr.length, min: quantile(arr, 0), p50: quantile(arr, 0.5), p95: quantile(arr, 0.95), max: quantile(arr, 1), mean: arr.reduce((a, b) => a + b, 0) / (arr.length || 1) });

// ---------------------------------------------------------------------------
// 1. Noise XX handshake & frame overhead
// ---------------------------------------------------------------------------
function benchNoise() {
  const si = genX25519();
  const sr = genX25519();
  const N = 200;
  const times = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    const ini = new HandshakeState({ initiator: true, s: si });
    const res = new HandshakeState({ initiator: false, s: sr });
    const m1 = ini.writeMessage(Buffer.from('b'.repeat(130)));
    res.readMessage(m1);
    const m2 = res.writeMessage(Buffer.from('b'.repeat(130)));
    ini.readMessage(m2);
    const m3 = ini.writeMessage(Buffer.from('b'.repeat(130)));
    res.readMessage(m3);
    ini.split();
    res.split();
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const s = stats(times);
  record('crypto', 'noiseXX handshake (3 msgs + split)', s.p50, 'ms');
  record('crypto', 'noiseXX handshake p95', s.p95, 'ms');

  // frame overhead
  const payload = { hello: 'world', n: 42 };
  const frame = encodeFrame(FrameType.DATA, payload);
  const rawJson = Buffer.byteLength(JSON.stringify(payload));
  record('framing', 'JSON payload', rawJson, 'bytes');
  record('framing', 'FUNP frame (uncompressed header)', frame.length, 'bytes');
  record('framing', 'frame overhead', frame.length - rawJson, 'bytes');
  // packet overhead
  const id = Identity.fromSeed(Buffer.alloc(32, 7));
  const pkt = createPacket(id, { type: PacketType.REQ, src: id.nodeId, dst: id.nodeId, body: { service: 'ping', payload: { n: 1 } }, route: [id.nodeId], ttl: 4 });
  const pktBytes = Buffer.byteLength(JSON.stringify(pkt));
  record('framing', 'signed FUNP packet (1-hop, ping)', pktBytes, 'bytes');

  // sign/verify cost
  const T = 500;
  const t0 = process.hrtime.bigint();
  let p;
  for (let i = 0; i < T; i++) p = createPacket(id, { type: PacketType.NOTIFY, src: id.nodeId, dst: id.nodeId, body: { i }, route: [] });
  const signMs = Number(process.hrtime.bigint() - t0) / 1e6 / T;
  const t1 = process.hrtime.bigint();
  for (let i = 0; i < T; i++) verifyOrigin(p);
  const verMs = Number(process.hrtime.bigint() - t1) / 1e6 / T;
  record('crypto', 'createPacket (2x Ed25519 sign + sha256)', signMs, 'ms/packet');
  record('crypto', 'verifyOrigin (Ed25519 verify)', verMs, 'ms/packet');
}

// ---------------------------------------------------------------------------
// 2. Mesh chain latency
// ---------------------------------------------------------------------------
async function makeNode(seed, name, opts = {}) {
  const identity = Identity.fromSeed(Buffer.alloc(32, seed), name);
  const node = new MeshNode({ identity, name, logger: log, options: { pingIntervalMs: 500, announceIntervalMs: 800, announceFloodIntervalMs: 1600, topoMaxAgeMs: 5000, routeDiscoveryTimeoutMs: 2000, requestTimeoutMs: 6000, reconnectBaseMs: 200, ...opts } });
  await node.start({ host: '127.0.0.1', port: 0 });
  return node;
}

async function benchChain(hops) {
  const nodes = [];
  for (let i = 0; i <= hops; i++) nodes.push(await makeNode(10 + i, `n${i}`));
  try {
    for (let i = 0; i < hops; i++) {
      nodes[i].addPeer(`127.0.0.1:${nodes[i + 1].listeningPort}`, { autoReconnect: false });
    }
    const last = nodes[hops];
    const first = nodes[0];
    // wait until topology converged
    const tConv = Date.now();
    for (;;) {
      if (first.topology.pathTo(last.nodeId)) break;
      if (Date.now() - tConv > 8000) throw new Error('topology did not converge');
      await sleep(30);
    }
    const convMs = Date.now() - tConv;
    // warmup
    await first.request(last.nodeId, { service: 'ping', payload: 'w' });
    const N = 30;
    const times = [];
    for (let i = 0; i < N; i++) {
      const t0 = process.hrtime.bigint();
      await first.request(last.nodeId, { service: 'ping', payload: 'x'.repeat(64) });
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    const s = stats(times);
    record('mesh', `${hops}-hop REQ/RES round trip (p50)`, s.p50, 'ms');
    record('mesh', `${hops}-hop REQ/RES round trip (p95)`, s.p95, 'ms');
    record('mesh', `${hops}-hop convergence time`, convMs, 'ms');
    record('mesh', `${hops}-hop packets forwarded`, nodes[1].stats().packetsForwarded, 'packets');
  } finally {
    for (const n of nodes) await n.stop().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 3. Gateway fetch over mesh (mock upstream on 8080)
// ---------------------------------------------------------------------------
async function benchGateway() {
  // Ephemeral upstream + the documented SSRF test seam (allowedPorts) so the
  // benchmark never collides with other processes on a fixed port.
  const upstream = await new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      const body = Buffer.alloc(Number(new URL(req.url, 'http://x').searchParams.get('size') || 1024), 0x61);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
      res.end(body);
    });
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const upstreamPort = upstream.address().port;
  const gwId = Identity.fromSeed(Buffer.alloc(32, 90), 'gw');
  const gw = new Gateway({
    identity: gwId,
    name: 'gw',
    logger: log,
    policy: { allowedHosts: ['site.example'], rateLimitPerMinute: 100000, maxResponseBytes: 4 * 1024 * 1024 },
    fetchOpts: { lookup: async () => [{ address: '127.0.0.1', family: 4 }], allowPrivate: (a) => a === '127.0.0.1', allowedPorts: [String(upstreamPort)] },
    options: { pingIntervalMs: 500, announceIntervalMs: 800, announceFloodIntervalMs: 1600, topoMaxAgeMs: 5000, routeDiscoveryTimeoutMs: 2000 },
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  const a = await makeNode(91, 'a');
  try {
    a.addPeer(`127.0.0.1:${gw.node.listeningPort}`, { autoReconnect: false });
    for (let i = 0; i < 100 && a.gateways().length === 0; i++) await sleep(50);
    for (const size of [1024, 65536, 512 * 1024]) {
      const url = `http://site.example:${upstreamPort}/blob?size=${size}`;
      await a.fetchUrl(url); // warmup
      const N = size >= 512 * 1024 ? 5 : 15;
      const times = [];
      for (let i = 0; i < N; i++) {
        const t0 = process.hrtime.bigint();
        const r = await a.fetchUrl(url, { maxBytes: size + 10 });
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
        if (r.body.length !== size) throw new Error(`short read ${r.body.length} != ${size}`);
      }
      const s = stats(times);
      record('gateway', `fetch ${size}B via gateway (p50)`, s.p50, 'ms');
      record('gateway', `fetch ${size}B throughput`, (size / 1024 / (s.p50 / 1000)), 'KiB/s');
    }
  } finally {
    await a.stop().catch(() => {});
    await gw.stop().catch(() => {});
    await new Promise((r) => upstream.close(() => r()));
  }
}

// ---------------------------------------------------------------------------
// 4. 20-node random mesh convergence + reachability
// ---------------------------------------------------------------------------
async function benchMeshConvergence(n = 20) {
  const nodes = [];
  try {
    for (let i = 0; i < n; i++) nodes.push(await makeNode(120 + i, `m${i}`, { announceIntervalMs: 400, pingIntervalMs: 400 }));
    // random connected graph: span chain + extra random edges
    const edges = new Set();
    for (let i = 1; i < n; i++) {
      const j = Math.floor(Math.random() * i);
      edges.add(`${j}-${i}`);
    }
    for (let k = 0; k < n; k++) {
      const x = Math.floor(Math.random() * n);
      const y = Math.floor(Math.random() * n);
      if (x !== y) edges.add(`${Math.min(x, y)}-${Math.max(x, y)}`);
    }
    const t0 = Date.now();
    for (const e of edges) {
      const [x, y] = e.split('-').map(Number);
      nodes[x].addPeer(`127.0.0.1:${nodes[y].listeningPort}`, { autoReconnect: false });
    }
    // wait until every node sees every other node in topology
    let converged = false;
    let convergedAt = 0;
    for (let i = 0; i < 300; i++) {
      await sleep(50);
      const ok = nodes.every((nd) => nodes.every((other) => other.nodeId === nd.nodeId || nd.topology.nodes.has(other.nodeId)));
      if (ok) {
        converged = true;
        convergedAt = Date.now() - t0;
        break;
      }
    }
    record('mesh', `20-node mesh: edges`, edges.size, '');
    record('mesh', `20-node mesh converged in`, converged ? convergedAt : -1, 'ms');

    // reachability: all-pairs identify requests
    let ok = 0;
    let fail = 0;
    const lat = [];
    for (let i = 0; i < n; i++) {
      const j = (i + 7) % n;
      if (i === j) continue;
      const s = process.hrtime.bigint();
      try {
        const r = await nodes[i].request(nodes[j].nodeId, { service: 'ping', payload: 'x', timeoutMs: 5000 });
        if (r && r.pong) {
          ok++;
          lat.push(Number(process.hrtime.bigint() - s) / 1e6);
        }
      } catch {
        fail++;
      }
    }
    record('mesh', '20-node mesh all-pairs test: ok', ok, 'requests');
    record('mesh', '20-node mesh all-pairs test: failed', fail, 'requests');
    if (lat.length) {
      const s = stats(lat);
      record('mesh', '20-node mesh request latency p50', s.p50, 'ms');
      record('mesh', '20-node mesh request latency p95', s.p95, 'ms');
    }
    record('mesh', '20-node mesh total forwarded packets', nodes.reduce((a, nd) => a + nd.stats().packetsForwarded, 0), 'packets');
  } finally {
    for (const nd of nodes) await nd.stop().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
async function main() {
  const which = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
  const want = (s) => !which || which.split(',').includes(s);
  if (want('crypto')) benchNoise();
  if (want('mesh')) {
    await benchChain(1);
    await benchChain(3);
    await benchChain(5);
  }
  if (want('gateway')) await benchGateway();
  if (want('convergence')) await benchMeshConvergence(20);

  if (JSON_OUT) {
    console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, timestamp: new Date().toISOString(), results }, null, 2));
  } else {
    console.log(`\nBecetti Internet benchmark — node ${process.version}, ${process.platform}/${process.arch}\n`);
    let section = '';
    for (const r of results) {
      if (r.section !== section) {
        section = r.section;
        console.log(`── ${section} ──────────────────────────────────`);
      }
      console.log(`  ${r.name.padEnd(48)} ${String(r.value).padStart(10)} ${r.unit}`);
    }
    console.log('');
  }
}

main().catch((err) => {
  console.error('benchmark failed:', err);
  process.exit(1);
});
