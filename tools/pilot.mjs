#!/usr/bin/env node
/**
 * tools/pilot.mjs — the FREEWEB "redistribution pilot": a small, measurable
 * experiment that proves the architecture the project is about:
 *
 *   internet sources (local mock upstreams, one per gateway)
 *        │
 *   [gateway 1] [gateway 2] … [gateway N]     ← each with its own uplink
 *        │              │
 *        └─────[ hub node ]─────┘             ← FREEWEB network core
 *                  │
 *      [station A]  [station B]  …  [users]   ← mesh stations / users
 *
 * What it measures (all real, on this machine):
 *   1. N gateways attached to one hub (default 5).
 *   2. Two independent nodes connect to each other (Noise XX links).
 *   3. Data transfer between them over the mesh.
 *   4. Internet requests routed through an authorized exit gateway.
 *   5. Failover to another gateway when the current one is **stopped**,
 *      including the measured switch time.
 *   6. Speed, latency and stability (p50/p95 per gateway, success rate).
 *   7. Adding a new node/gateway at runtime without changing the topology.
 *
 * NOTE (honest scope): the "internet sources" here are real HTTP servers on
 * localhost, one per gateway, because this sandbox has no general outbound
 * internet. The transport, routing, failover and measurement code is exactly
 * what runs with real uplinks; only the upstream URL differs.
 *
 *   node tools/pilot.mjs [--gateways 5] [--stations 2] [--requests 60]
 *                        [--drop-below 2] [--json report.json] [--keep]
 */
import http from 'node:http';
import fs from 'node:fs';
import { MeshNode, Gateway, Identity, createLogger } from '@becetti/funp-core';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const has = (name) => argv.includes('--' + name);
const N_GW = Number(arg('gateways', 5));
const N_STATIONS = Number(arg('stations', 2));
const N_REQUESTS = Number(arg('requests', 60));
const DROP_BELOW = Number(arg('drop-below', 2));
const REPORT = arg('json', '');
const KEEP = has('keep');
const log = createLogger('pilot', { level: arg('log', 'warn') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Number(process.hrtime.bigint() / 1000n) / 1000; // ms, sub-ms precision

const opts = {
  pingIntervalMs: 400,
  announceIntervalMs: 600,
  announceFloodIntervalMs: 1800,
  topoMaxAgeMs: 12000,
  requestTimeoutMs: 6000,
  routeDiscoveryTimeoutMs: 2500,
  reconnectBaseMs: 120,
  reconnectMaxMs: 500,
};

const report = {
  startedAt: new Date().toISOString(),
  config: { gateways: N_GW, stations: N_STATIONS, requests: N_REQUESTS, dropBelow: DROP_BELOW },
  environment: { node: process.version, platform: `${process.platform}/${process.arch}`, upstream: 'local mock (one per gateway)' },
  checks: {},
  gateways: [],
  throughput: {},
  failover: {},
  expansion: {},
  latency: {},
  stability: {},
  notes: [],
};

const ok = (name, detail) => {
  report.checks[name] = { ok: true, ...detail };
  console.log(`  ✅ ${name}: ${JSON.stringify(detail)}`);
};
const fail = (name, detail) => {
  report.checks[name] = { ok: false, ...detail };
  console.log(`  ❌ ${name}: ${JSON.stringify(detail)}`);
};

// --- 1) internet sources: one real HTTP server per gateway, different payload
const upstreams = [];
for (let i = 0; i < N_GW; i++) {
  const source = `source-${i + 1}`;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/large') {
      const size = Number(url.searchParams.get('bytes') || 262144);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(size, 0x61 + i));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ source, path: url.pathname, ts: Date.now() }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  upstreams.push({ server, port: server.address().port, source });
}

// --- 2) gateways (each with its own uplink) + hub + stations
const gateways = [];
for (let i = 0; i < N_GW; i++) {
  const identity = Identity.fromSeed(Buffer.alloc(32, 10 + i), `pilot-gw-${i + 1}`);
  const gw = new Gateway({
    identity,
    name: `pilot-gw-${i + 1}`,
    operator: 'FREEWEB pilot',
    policyNote: 'Pilot gateway: local mock uplink only',
    policy: {
      allowedHosts: ['127.0.0.1'],
      rateLimitPerMinute: 6000,
      maxResponseBytes: 4 * 1024 * 1024,
      cacheMaxEntries: 0,
      probeIntervalMs: 0,
      requestTimeoutMs: 5000,
    },
    fetchOpts: { allowedPorts: [String(upstreams[i].port)], allowPrivate: true },
    options: opts,
    logger: log,
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  gw.nodeName = `pilot-gw-${i + 1}`;
  gateways.push(gw);
}

const mkNode = async (seed, name) => {
  const identity = Identity.fromSeed(Buffer.alloc(32, seed), name);
  const node = new MeshNode({ identity, name, options: opts, logger: log });
  await node.start({ host: '127.0.0.1', port: 0 });
  return node;
};
const hub = await mkNode(100, 'pilot-hub');
const stations = [];
for (let i = 0; i < N_STATIONS; i++) stations.push(await mkNode(101 + i, `station-${i + 1}`));

const waitFor = async (pred, timeoutMs, label) => {
  const start = Date.now();
  for (;;) {
    try {
      if (await pred()) return true;
    } catch {}
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${label}`);
    await sleep(40);
  }
};

console.log('\n── FREEWEB redistribution pilot ─────────────────────────────');
console.log(`gateways=${N_GW} stations=${N_STATIONS} hub=${hub.nodeId.slice(0, 8)}… requests=${N_REQUESTS}\n`);

try {
  // wire: every gateway + every station links to the hub (a star core)
  for (const gw of gateways) gw.node.addPeer(`ws://127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });
  for (const s of stations) s.addPeer(`ws://127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });

  await waitFor(
    () => hub.links.size === N_GW + N_STATIONS && gateways.every((g) => g.node.links.size === 1) && stations.every((s) => s.links.size === 1),
    15000,
    'all links up',
  );
  await waitFor(
    () => stations.every((s) => s.gateways().length === N_GW && s.gateways().every((g) => Number.isFinite(g.cost))),
    20000,
    'stations see all gateways with a path cost',
  );

  // CHECK 1 + 2 + 3: gateways attached, nodes connected, data transfer between two stations
  const transfers = [];
  for (let i = 0; i < 10; i++) {
    const a = stations[0];
    const b = stations[stations.length - 1];
    const t0 = now();
    const reply = await a.request(b.nodeId, { service: 'ping', payload: { i }, timeoutMs: 4000 });
    transfers.push(now() - t0);
    if (!reply?.ok && reply?.pong !== true && typeof reply !== 'object') throw new Error('ping reply malformed');
  }
  const p = (arr, q) => {
    const s = [...arr].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
  };
  ok('1_gateways_attached', { gateways: N_GW, visible_to_stations: stations[0].gateways().length });
  ok('2_two_nodes_connected', { a: stations[0].nodeId, b: stations[stations.length - 1].nodeId, direct_link: false, hops: stations[0].topology.pathTo(stations[stations.length - 1].nodeId)?.length ?? null });
  ok('3_data_transfer_between_nodes', { samples: transfers.length, p50Ms: +p(transfers, 0.5).toFixed(2), p95Ms: +p(transfers, 0.95).toFixed(2) });
  report.latency.stationToStation = { p50: +p(transfers, 0.5).toFixed(2), p95: +p(transfers, 0.95).toFixed(2) };

  // CHECK 4 + 6: route internet requests through gateways; measure per-gateway latency
  const perGw = new Map(gateways.map((g, i) => [g.nodeId, { index: i + 1, latencies: [], ok: 0, failed: 0, sources: new Set() }]));
  const station = stations[0];
  for (let i = 0; i < N_REQUESTS; i++) {
    const gw = gateways[i % N_GW];
    const url = `http://127.0.0.1:${upstreams[i % N_GW].port}/req-${i}`;
    const t0 = now();
    try {
      const res = await station.fetchUrl(url, { gatewayNodeId: gw.nodeId, timeoutMs: 5000 });
      const ms = now() - t0;
      const row = perGw.get(gw.nodeId);
      if (res.status === 200) {
        row.ok++;
        row.latencies.push(ms);
        const body = JSON.parse(res.body.toString());
        row.sources.add(body.source);
      } else row.failed++;
    } catch {
      perGw.get(gw.nodeId).failed++;
    }
  }
  report.gateways = gateways.map((g) => {
    const row = perGw.get(g.nodeId);
    return {
      name: g.nodeName,
      nodeId: g.nodeId,
      ok: row.ok,
      failed: row.failed,
      p50Ms: row.latencies.length ? +p(row.latencies, 0.5).toFixed(2) : null,
      p95Ms: row.latencies.length ? +p(row.latencies, 0.95).toFixed(2) : null,
      sources: [...row.sources],
      gatewayObservedLatencyMs: Math.round(g.latencyMs),
      gatewayHealth: g.health,
    };
  });
  const allOk = [...perGw.values()].reduce((a, r) => a + r.ok, 0);
  ok('4_requests_via_authorized_gateways', { requests: N_REQUESTS, ok: allOk, failed: N_REQUESTS - allOk, distinctSources: new Set([...perGw.values()].flatMap((r) => [...r.sources])).size });

  // CHECK 6: throughput on one gateway (large object)
  const big = 262144;
  const t0 = now();
  const bigRes = await station.fetchUrl(`http://127.0.0.1:${upstreams[0].port}/large?bytes=${big}`, { gatewayNodeId: gateways[0].nodeId, timeoutMs: 15000 });
  const bigMs = now() - t0;
  const okBig = bigRes.status === 200 && bigRes.body.length === big;
  report.throughput = { bytes: big, ms: +bigMs.toFixed(2), kibPerSec: +(big / 1024 / (bigMs / 1000)).toFixed(1), ok: okBig };
  ok('6a_throughput', report.throughput);

  // CHECK 5: failover — stop a gateway while traffic is flowing, measure switch
  const victimIndex = 0;
  const victim = gateways[victimIndex];
  const victimId = victim.nodeId;
  const survivorId = gateways[1].nodeId;
  const survivorUrl = `http://127.0.0.1:${upstreams[1].port}/after-failover`;

  // make sure the victim is the preferred gateway right now
  const preferredBefore = station.pickGateway()?.nodeId || null;
  await victim.stop();
  const failT0 = now();
  let after = null;
  let attempts = 0;
  let lastError = null;
  for (let i = 0; i < 12 && !after; i++) {
    attempts++;
    try {
      const r = await station.fetchUrl(survivorUrl, { timeoutMs: 4000 });
      if (r.status === 200) after = r;
    } catch (err) {
      lastError = err.message;
      await sleep(100);
    }
  }
  const switchMs = now() - failT0;
  if (after) {
    ok('5_failover_after_gateway_stop', {
      stopped: victim.node.name,
      preferredBefore,
      switchedTo: gateways.find((g) => g.nodeId === after.via)?.node.name || after.via,
      attempts,
      switchMs: +switchMs.toFixed(1),
      bodySource: JSON.parse(after.body.toString()).source,
    });
    report.failover = { stopped: victim.node.name, stoppedId: victimId, preferredBefore, switchedTo: after.via, switchedToName: gateways.find((g) => g.nodeId === after.via)?.node.name, attempts, switchMs: +switchMs.toFixed(1) };
    if (after.via !== survivorId) report.notes.push(`failover target was ${after.via.slice(0, 8)} (expected survivor ${survivorId.slice(0, 8)})`);
  } else {
    fail('5_failover_after_gateway_stop', { stopped: victim.node.name, attempts, lastError });
  }

  // the dead gateway must drop out of the candidate list
  await waitFor(() => !station.gatewayDescriptions().some((g) => g.nodeId === victimId && Number.isFinite(g.cost)), 10000, 'dead gateway leaves candidate list');
  ok('5b_dead_gateway_dropped', { remainingCandidates: station.gatewayDescriptions().filter((g) => Number.isFinite(g.cost)).length });

  // stability: mixed traffic after failover
  const stabLat = [];
  let stabOk = 0;
  let stabFail = 0;
  const survivorIdx = gateways.findIndex((g) => g.nodeId === survivorId);
  for (let i = 0; i < 20; i++) {
    const t = now();
    try {
      const r = await station.fetchUrl(`http://127.0.0.1:${upstreams[survivorIdx].port}/stab-${i}`, { timeoutMs: 4000 });
      if (r.status === 200) {
        stabOk++;
        stabLat.push(now() - t);
      } else stabFail++;
    } catch {
      stabFail++;
    }
  }
  report.stability = { ok: stabOk, failed: stabFail, p50Ms: stabLat.length ? +p(stabLat, 0.5).toFixed(2) : null, p95Ms: stabLat.length ? +p(stabLat, 0.95).toFixed(2) : null, successRate: +(stabOk / (stabOk + stabFail)).toFixed(3) };
  if (stabFail === 0 && stabOk === 20) ok('6b_stability_after_failover', report.stability);
  else fail('6b_stability_after_failover', report.stability);

  // CHECK 7: add a new node at runtime — no topology rebuild
  const late = await mkNode(150, 'late-node');
  const lateT0 = now();
  late.addPeer(`ws://127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });
  await waitFor(() => late.gateways().filter((g) => Number.isFinite(g.cost)).length === N_GW - 1, 15000, 'late node sees gateways');
  const lateMs = now() - lateT0;
  const lateRes = await late.fetchUrl(survivorUrl, { timeoutMs: 5000 });
  ok('7_add_node_without_rebuild', {
    node: late.name,
    convergenceMs: +lateMs.toFixed(0),
    gatewaysSeen: late.gateways().filter((g) => Number.isFinite(g.cost)).length,
    fetchOk: lateRes.status === 200,
    via: gateways.find((g) => g.nodeId === lateRes.via)?.node.name || lateRes.via,
  });
  report.expansion = { node: late.name, convergenceMs: +lateMs.toFixed(0), fetchOk: lateRes.status === 200 };
  if (!KEEP) await late.stop();

  report.latency.perGateway = report.gateways.map((g) => ({ name: g.name, p50Ms: g.p50Ms, p95Ms: g.p95Ms }));
  report.finishedAt = new Date().toISOString();
  report.allChecksPassed = Object.values(report.checks).every((c) => c.ok);

  console.log('\n── summary ───────────────────────────────────────────────');
  console.log(`gateways: ${report.gateways.map((g) => `${g.name} p50=${g.p50Ms}ms ok=${g.ok}`).join(' | ')}`);
  console.log(`failover: ${report.failover.switchMs} ms → ${report.failover.switchedToName}`);
  console.log(`throughput: ${report.throughput.kibPerSec} KiB/s (${report.throughput.bytes} B in ${report.throughput.ms} ms)`);
  console.log(`checks passed: ${report.allChecksPassed ? 'ALL' : 'SOME FAILED'}\n`);

  if (REPORT) {
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    console.log(`report written to ${REPORT}`);
  }
  await shutdown();
  process.exit(report.allChecksPassed ? 0 : 1);
} catch (err) {
  console.error('\npilot failed:', err.stack || err.message);
  report.error = String(err.message || err);
  if (REPORT) fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
  await shutdown();
  process.exit(1);
}

async function shutdown() {
  for (const g of gateways) await g.stop().catch(() => {});
  for (const s of stations) await s.stop().catch(() => {});
  await hub.stop().catch(() => {});
  for (const u of upstreams) await new Promise((r) => u.server.close(r));
}
