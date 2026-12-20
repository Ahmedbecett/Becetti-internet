/**
 * Real multi-gateway tests for the FREEWEB "redistribution" model:
 *   - two+ gateways attached to one mesh hub,
 *   - health/load/latency announced by each gateway (topology.gwHealth),
 *   - load-aware selection (gatewayDescriptions score),
 *   - gateway probing (`probeGateways`),
 *   - real failover: a gateway is STOPPED mid-flight and the client fetches
 *     through another one, measuring the switch time.
 *
 * All ports are ephemeral; all upstreams are local HTTP servers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { waitFor, quietLogger } from './helpers.mjs';

const FAST = {
  pingIntervalMs: 300,
  announceIntervalMs: 350,
  announceFloodIntervalMs: 1200,
  topoMaxAgeMs: 15000,
  requestTimeoutMs: 2500,
  routeDiscoveryTimeoutMs: 1500,
  reconnectBaseMs: 100,
  reconnectMaxMs: 300,
};

async function startUpstream(body = 'ok') {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

async function startGateway(seed, upstreamPort, extraPolicy = {}, metadata = {}) {
  const identity = Identity.fromSeed(Buffer.alloc(32, seed), `gw${seed}`);
  const gw = new Gateway({
    identity,
    name: `gw${seed}`,
    operator: metadata.operator || '',
    policyNote: metadata.policyNote || '',
    options: { ...FAST },
    policy: {
      allowedHosts: ['127.0.0.1'],
      rateLimitPerMinute: 600,
      cacheMaxEntries: 0, // cache off here so each fetch really hits upstream
      probeIntervalMs: 0,
      ...extraPolicy,
    },
    fetchOpts: { allowedPorts: [String(upstreamPort)], allowPrivate: true },
    logger: quietLogger(),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  return gw;
}

async function startClient(seed) {
  const identity = Identity.fromSeed(Buffer.alloc(32, seed), `c${seed}`);
  const node = new MeshNode({ identity, name: `c${seed}`, options: { ...FAST }, logger: quietLogger() });
  await node.start({ host: '127.0.0.1', port: 0 });
  return node;
}

const link = (node, gw) => node.addPeer(`ws://127.0.0.1:${gw.port}`, { autoReconnect: false });

test('gatewayDescriptions: health, load and latency are visible to mesh clients', async () => {
  const up = await startUpstream('hello');
  const gw = await startGateway(60, up.port, {}, { operator: 'Example Community ISP', policyNote: 'Authorized public access' });
  const client = await startClient(61);
  try {
    link(client, gw);
    await waitFor(() => client.gateways().length === 1 && gw.node.topology.nodes.has(client.nodeId), { timeoutMs: 10000, label: 'gateway visible' });

    const list = client.gatewayDescriptions();
    assert.equal(list.length, 1);
    const g = list[0];
    assert.equal(g.nodeId, gw.nodeId);
    assert.equal(g.info.operator, 'Example Community ISP');
    assert.equal(g.info.policyNote, 'Authorized public access');
    assert.ok(Number.isFinite(g.cost));
    assert.equal(typeof g.health.ok, 'boolean');
    assert.ok(g.health.healthy !== false);
    assert.equal(g.health.ok, true, 'gateway announces itself healthy at start');
    assert.equal(g.health.inflight, 0);
    assert.equal(g.health.failures, 0);
    assert.equal(typeof g.score, 'number');

    // A real fetch marks the gateway observed-ok and updates latency
    const res = await client.fetchUrl(`http://127.0.0.1:${up.port}/`, { timeoutMs: 4000 });
    assert.equal(res.status, 200);
    assert.equal(res.body.toString(), 'hello');
    const after = client.gatewayDescriptions()[0];
    assert.ok(after.health.lastOkAgeMs !== null && after.health.lastOkAgeMs < 2000, 'lastOk recorded');
    // The gateway's own view of its uplink: latency measured, health true
    assert.equal(gw.health, true);
    assert.ok(gw.latencyMs > 0, 'gateway measured its own upstream latency');

    // status() exposes gateways with health
    const st = client.status();
    assert.equal(st.gateways.length, 1);
    assert.ok(st.gateways[0].health && st.gateways[0].health.ok === true);
    assert.ok(Number.isFinite(st.gateways[0].score));
  } finally {
    await client.stop();
    await gw.stop();
    await new Promise((r) => up.server.close(r));
  }
});

test('probeGateways: returns real per-gateway RTT and marks dead ones', async () => {
  const up = await startUpstream('probe');
  const gw1 = await startGateway(62, up.port);
  const gw2 = await startGateway(63, up.port);
  const client = await startClient(64);
  try {
    link(client, gw1);
    link(client, gw2);
    await waitFor(
      () => client.gateways().length === 2 && gw1.node.topology.nodes.has(client.nodeId) && gw2.node.topology.nodes.has(client.nodeId),
      { timeoutMs: 10000, label: 'two gateways visible' },
    );

    const probe = await client.probeGateways({ timeoutMs: 3000 });
    assert.equal(probe.length, 2);
    assert.ok(probe.every((p) => p.ok === true), 'both gateways answered gateway.info');
    assert.ok(probe.every((p) => Number.isFinite(p.rttMs) && p.rttMs >= 0));
    assert.ok(probe[0].rttMs <= probe[1].rttMs, 'sorted fastest first');
    assert.equal(probe[0].usage.requests, 0, 'usage counters come from gateway.info');

    // Stop gw1 -> probing reports it dead while gw2 is still ok
    await gw1.stop();
    await waitFor(() => !client.topology.nodes.has(gw1.nodeId) || !client.links.has(gw1.nodeId), { timeoutMs: 8000, label: 'gw1 gone from links' });
    const probe2 = await client.probeGateways({ timeoutMs: 2000 });
    const dead = probe2.find((p) => p.nodeId === gw1.nodeId);
    const live = probe2.find((p) => p.nodeId === gw2.nodeId);
    assert.ok(live && live.ok === true, 'healthy gateway still answers after gw1 stopped');
    if (dead) assert.equal(dead.ok, false, 'dead gateway reported as failed');
  } finally {
    await client.stop();
    await gw1.stop().catch(() => {});
    await gw2.stop();
    await new Promise((r) => up.server.close(r));
  }
});

test('failover: gateway stopped mid-run, traffic continues through the other and switch time is measured', async () => {
  const up = await startUpstream('A');
  const gwA = await startGateway(65, up.port);
  const gwB = await startGateway(66, up.port);
  const client = await startClient(67);
  try {
    link(client, gwA);
    link(client, gwB);
    await waitFor(
      () => client.gateways().length === 2 && gwA.node.topology.nodes.has(client.nodeId) && gwB.node.topology.nodes.has(client.nodeId),
      { timeoutMs: 10000, label: 'two gateways visible' },
    );

    const url = `http://127.0.0.1:${up.port}/data`;
    // Warm up: both gateways observed healthy through real fetches
    const warm = await Promise.all([
      client.fetchUrl(url, { gatewayNodeId: gwA.nodeId, timeoutMs: 4000 }),
      client.fetchUrl(url, { gatewayNodeId: gwB.nodeId, timeoutMs: 4000 }),
    ]);
    assert.ok(warm.every((r) => r.status === 200));
    const firstVia = (await client.fetchUrl(url, { timeoutMs: 4000 })).via;
    assert.ok([gwA.nodeId, gwB.nodeId].includes(firstVia));

    // Kill the gateway the client currently prefers, then fetch immediately:
    // the client must notice the link loss and complete via the survivor.
    const loser = firstVia === gwA.nodeId ? gwA : gwB;
    const survivor = loser === gwA ? gwB : gwA;
    await loser.stop();

    const t0 = Date.now();
    let ok = null;
    let lastErr = null;
    for (let i = 0; i < 6 && !ok; i++) {
      try {
        ok = await client.fetchUrl(url, { timeoutMs: 3000 });
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    const switchMs = Date.now() - t0;
    assert.ok(ok, `fetch after failover failed: ${lastErr?.message}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.toString(), 'A');
    assert.equal(ok.via, survivor.nodeId, 'request went through the surviving gateway');
    assert.ok(switchMs < 8000, `failover took ${switchMs} ms (expected well under 8s)`);

    // The dead gateway is no longer a routable candidate (its path cost is
    // gone because the direct link is down); its stale topology entry ages out
    // later via topoMaxAgeMs. Check the contract that matters: not a candidate.
    await waitFor(() => !client.gatewayDescriptions().some((g) => g.nodeId === loser.nodeId && Number.isFinite(g.cost)), { timeoutMs: 8000, label: 'dead gateway no longer a candidate' });
    assert.deepEqual(
      client.gatewayDescriptions().filter((g) => Number.isFinite(g.cost)).map((g) => g.nodeId),
      [survivor.nodeId],
    );
    assert.equal(client.pickGateway()?.nodeId, survivor.nodeId);
  } finally {
    await client.stop();
    await gwA.stop().catch(() => {});
    await gwB.stop().catch(() => {});
    await new Promise((r) => up.server.close(r));
  }
});

test('load-aware selection: a busy gateway is deprioritised', async () => {
  const up = await startUpstream('load');
  const idle = await startGateway(68, up.port);
  const busy = await startGateway(69, up.port);
  const client = await startClient(70);
  try {
    link(client, idle);
    link(client, busy);
    await waitFor(
      () => client.gateways().length === 2 && idle.node.topology.nodes.has(client.nodeId) && busy.node.topology.nodes.has(client.nodeId),
      { timeoutMs: 10000, label: 'two gateways visible' },
    );
    // Make `busy` report a high load in its ANNOUNCE (direct state injection on
    // the gateway object is enough: the next announce carries it).
    busy.load = 40;
    // Also simulate our own in-flight observation against `busy`.
    client._gwHealth.set(busy.nodeId, { inflight: 10, failures: 0, latencyMs: 0, lastOkAt: 0 });

    await waitFor(() => busy.node.topology.nodes.size >= 0 && client.topology.nodes.get(busy.nodeId)?.gwHealth?.load === 40, { timeoutMs: 10000, label: 'busy load announced' });

    const desc = client.gatewayDescriptions();
    assert.equal(desc.length, 2);
    assert.equal(desc[0].nodeId, idle.nodeId, 'idle gateway ranks first even with equal path cost');
    const busyDesc = desc.find((d) => d.nodeId === busy.nodeId);
    assert.equal(busyDesc.health.load, 40);
    assert.equal(busyDesc.health.inflight, 10);

    const res = await client.fetchUrl(`http://127.0.0.1:${up.port}/`, { timeoutMs: 4000 });
    assert.equal(res.status, 200);
    assert.equal(res.via, idle.nodeId, 'request is routed to the idle gateway first');
  } finally {
    await client.stop();
    await idle.stop();
    await busy.stop();
    await new Promise((r) => up.server.close(r));
  }
});

test('unhealthy gateway announcement is avoided before it fails', async () => {
  const up = await startUpstream('unhealthy');
  const healthy = await startGateway(71, up.port);
  const sick = await startGateway(72, up.port);
  const client = await startClient(73);
  try {
    link(client, healthy);
    link(client, sick);
    await waitFor(
      () => client.gateways().length === 2 && healthy.node.topology.nodes.has(client.nodeId) && sick.node.topology.nodes.has(client.nodeId),
      { timeoutMs: 10000, label: 'two gateways visible' },
    );
    // Force the sick gateway to announce ok:false and drop the faster path
    // advantage by waiting for the announce to propagate.
    sick.health = false;
    await waitFor(() => client.topology.nodes.get(sick.nodeId)?.gwHealth?.ok === false, { timeoutMs: 10000, label: 'unhealthy announced' });
    const desc = client.gatewayDescriptions();
    assert.equal(desc[0].nodeId, healthy.nodeId, 'healthy gateway is preferred');
    const sickDesc = desc.find((d) => d.nodeId === sick.nodeId);
    assert.equal(sickDesc.health.ok, false);
    assert.ok(sickDesc.score > desc[0].score, 'unhealthy gateway has a higher (worse) score');

    const res = await client.fetchUrl(`http://127.0.0.1:${up.port}/`, { timeoutMs: 4000 });
    assert.equal(res.status, 200);
    assert.equal(res.via, healthy.nodeId);
  } finally {
    await client.stop();
    await healthy.stop();
    await sick.stop();
    await new Promise((r) => up.server.close(r));
  }
});
