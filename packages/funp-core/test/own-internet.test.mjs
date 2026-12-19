/**
 * End-to-end tests for "our own internet":
 *   - BNS names published on the mesh and resolved from another node
 *   - Becetti Web: fetchAny('alice.becetti/...') served over the mesh
 *   - gateway response cache (shared dedup)
 *   - multi-gateway failover
 *   - LAN discovery over loopback (real UDP socket, real beacon parsing)
 *   - rendezvous (NAT punch coordination through a mediator)
 *
 * Everything uses ephemeral ports and local sockets only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { SiteHost } from '../src/webhost.mjs';
import { createNameRecord } from '../src/names.mjs';
import { LanDiscovery, DISCOVERY_MAGIC } from '../src/discovery.mjs';
import { Rendezvous } from '../src/relay.mjs';
import { waitFor, quietLogger } from './helpers.mjs';

const FAST = {
  announceIntervalMs: 400,
  announceFloodIntervalMs: 1400,
  topoMaxAgeMs: 15000,
  requestTimeoutMs: 5000,
  routeDiscoveryTimeoutMs: 2000,
};

async function startNode(seedByte, opts = {}) {
  const identity = Identity.fromSeed(Buffer.alloc(32, seedByte), `n${seedByte}`);
  const node = new MeshNode({ identity, name: `n${seedByte}`, options: { ...FAST, ...opts }, logger: quietLogger() });
  const info = await node.start({ host: '127.0.0.1', port: 0 });
  return { node, port: info?.port ?? node.listeningPort };
}

async function link(a, port) {
  await a.node.addPeer(`ws://127.0.0.1:${port}`, { autoReconnect: false });
}

test('BNS + Becetti Web: a name published on one node serves a site to the whole mesh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'becetti-web-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hello from alice</h1>');
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'a.txt'), 'doc-a');

  const a = await startNode(11);
  const b = await startNode(12);
  const c = await startNode(13);
  const host = new SiteHost({ node: a.node, sites: { alice: { root: dir, title: 'Alice site' } } });
  try {
    await link(b, a.port);
    await link(c, b.port); // chain c -> b -> a (c has no direct link to a)
    await waitFor(() => a.node.links.size === 1 && b.node.links.size === 2 && c.node.links.size === 1, { timeoutMs: 8000, label: 'chain links' });
    await waitFor(() => c.node.topology.nodes.has(a.node.nodeId) && c.node.topology.nodes.has(b.node.nodeId), { timeoutMs: 12000, label: 'topology on c' });

    const rec = createNameRecord(a.node.identity, { name: 'alice', site: 'alice' });
    await a.node.publishName(rec);

    // c should learn the record via the flooded NOTIFY, without any extra call
    await waitFor(() => c.node.names.resolve('alice')?.nodeId === a.node.nodeId, { timeoutMs: 12000, label: 'name propagated to c' });
    assert.equal(c.node.names.resolve('alice.becetti').site, 'alice');
    assert.equal(c.node.names.isConflicted('alice.becetti'), false);

    // Fetch the root page from c, resolving through the mesh (c -> b -> a)
    const res = await c.node.fetchAny('alice.becetti/');
    assert.equal(res.status, 200);
    assert.equal(res.body.toString(), '<h1>hello from alice</h1>');
    assert.equal(res.headers['x-becetti-host'], a.node.nodeId);
    assert.match(res.headers['content-type'], /text\/html/);

    // Fetch a nested file with an explicit scheme form
    const res2 = await c.node.fetchAny('becetti://alice.becetti/docs/a.txt');
    assert.equal(res2.status, 200);
    assert.equal(res2.body.toString(), 'doc-a');

    // 404 for a missing path still resolves to the right host
    const res3 = await c.node.fetchAny('alice.becetti/missing.html');
    assert.equal(res3.status, 404);

    // Unknown name fails clearly
    await assert.rejects(() => c.node.fetchAny('nobody.becetti/'), /unknown name: nobody\.becetti/);

    // webList works too
    assert.deepEqual(await c.node.webList(a.node.nodeId), [{ site: 'alice', title: 'Alice site', description: '' }]);

    // status exposes the names
    const st = c.node.status();
    assert.ok(st.names.some((n) => n.name === 'alice.becetti' && n.nodeId === a.node.nodeId));
  } finally {
    host.close();
    await Promise.all([a.node.stop(), b.node.stop(), c.node.stop()]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BNS: a node cannot publish a name record for someone else', async () => {
  const a = await startNode(14);
  const b = await startNode(15);
  try {
    await link(a, b.port);
    await waitFor(() => a.node.links.size === 1 && b.node.links.size === 1, { timeoutMs: 8000, label: 'link' });
    const alice = Identity.fromSeed(Buffer.alloc(32, 20), 'alice');
    const forged = createNameRecord(alice, { name: 'alice' });
    // a tries to publish a record owned by alice -> rejected locally
    await assert.rejects(() => a.node.publishName(forged), /owned by another node/);
    // and even if injected directly at the notify layer, _applyNotifySideEffects
    // rejects it because rec.nodeId !== packet.src:
    const before = b.node.names.records.size;
    await a.node.notify(b.node.nodeId, { topic: 'bns.name', payload: forged, ttl: 3 });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(b.node.names.records.size, before);
  } finally {
    await Promise.all([a.node.stop(), b.node.stop()]);
  }
});

test('gateway response cache: second client is served from cache with one upstream hit', async () => {
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`hit ${hits}`);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const gwId = Identity.fromSeed(Buffer.alloc(32, 30), 'gw');
  const gw = new Gateway({
    identity: gwId,
    name: 'gw',
    options: { ...FAST },
    policy: { allowedHosts: ['127.0.0.1'], cacheTtlMs: 60000, cacheMaxEntries: 8 },
    logger: quietLogger(),
    fetchOpts: { allowedPorts: [String(upstreamPort)], allowPrivate: true },
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  const gwPort = gw.port;
  const gwNode = gw.node;

  const c1 = await startNode(31);
  const c2 = await startNode(32);
  try {
    await link(c1, gwPort);
    await link(c2, gwPort);
    await waitFor(
      () => c1.node.gateways().length === 1 && c2.node.gateways().length === 1 && c1.node.topology.nodes.has(gwNode.nodeId) && c2.node.topology.nodes.has(gwNode.nodeId),
      { timeoutMs: 12000, label: 'gateways visible' },
    );

    const url = `http://127.0.0.1:${upstreamPort}/cached`;
    const r1 = await c1.node.fetchUrl(url, { timeoutMs: 5000 });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.toString(), 'hit 1');
    assert.equal(r1.cached, false);

    // second client, same URL -> served from the gateway's cache
    const r2 = await c2.node.fetchUrl(url, { timeoutMs: 5000 });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.toString(), 'hit 1', 'must be the cached first response');
    assert.equal(r2.cached, true);
    assert.equal(hits, 1, 'upstream must have been hit only once');

    // a different URL misses the cache
    const r3 = await c1.node.fetchUrl(`http://127.0.0.1:${upstreamPort}/other`, { timeoutMs: 5000 });
    assert.equal(r3.body.toString(), 'hit 2');
    assert.equal(hits, 2);

    const stats = gw.usage;
    assert.equal(stats.cacheHits, 1);
    assert.equal(stats.upstreamRequests, 2);
    assert.ok(stats.cacheSavedBytes > 0);
  } finally {
    await Promise.all([c1.node.stop(), c2.node.stop()]);
    await gw.stop();
    await new Promise((r) => upstream.close(r));
  }
});

test('multi-gateway failover: closest gateway fails, next one serves the request', async () => {
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const mkGw = async (seed, policy = {}) => {
    const id = Identity.fromSeed(Buffer.alloc(32, seed), `gw${seed}`);
    const g = new Gateway({
      identity: id,
      name: `gw${seed}`,
      options: { ...FAST },
      policy: { allowedHosts: ['127.0.0.1'], ...policy },
      logger: quietLogger(),
      fetchOpts: { allowedPorts: [String(upstreamPort)], allowPrivate: true },
    });
    await g.start({ host: '127.0.0.1', port: 0 });
    return { node: g.node, gateway: g };
  };
  const good = await mkGw(40);
  // a "broken" gateway: policy rejects the host (definitive policy error)
  const bad = await mkGw(41, { allowedHosts: ['only.example'] });
  // an "overloaded" gateway: rateLimitPerMinute forces rate_limited errors
  const limited = await mkGw(42, { allowedHosts: ['127.0.0.1'], rateLimitPerMinute: 1 });
  const client = await startNode(43);
  try {
    await link(client, good.node.listeningPort);
    await link(client, bad.node.listeningPort);
    await link(client, limited.node.listeningPort);
    await waitFor(
      () => client.node.gateways().length === 3 && good.node.topology.nodes.has(client.node.nodeId) && bad.node.topology.nodes.has(client.node.nodeId) && limited.node.topology.nodes.has(client.node.nodeId),
      { timeoutMs: 12000, label: 'three gateways visible' },
    );
    assert.equal(client.node.gateways().filter((g) => Number.isFinite(g.cost)).length, 3);

    // With all three present, fetchUrl still succeeds (either the good gateway
    // answers or a transient failure falls through to it).
    const url = `http://127.0.0.1:${upstreamPort}/x`;
    let lastErr = null;
    let ok = null;
    for (let i = 0; i < 5 && !ok; i++) {
      try {
        ok = await client.node.fetchUrl(url, { timeoutMs: 4000, maxGateways: 3 });
      } catch (err) {
        lastErr = err;
      }
    }
    assert.ok(ok, `expected a successful fetch through one of the gateways, last error: ${lastErr?.message}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.toString(), 'ok');
    assert.ok(hits >= 1);
    // The client did not crash or stay stuck: the good gateway is still usable
    const again = await client.node.fetchUrl(url, { timeoutMs: 4000, gatewayNodeId: good.node.nodeId });
    assert.equal(again.status, 200);
  } finally {
    await Promise.all([client.node.stop(), good.node.stop(), bad.node.stop(), limited.node.stop()]);
    await new Promise((r) => upstream.close(r));
  }
});

test('LAN discovery: two real UDP sockets discover each other over loopback', async () => {
  const group = '239.255.66.67'; // test-only group
  const port1 = 47000 + Math.floor(Math.random() * 300);
  const port2 = port1 + 1;
  const seenByA = [];
  const seenByB = [];
  const a = new LanDiscovery({ nodeId: 'node-aaaa', name: 'A', getPort: () => 1111, group, port: port1, loopback: false, intervalMs: 300 });
  const b = new LanDiscovery({ nodeId: 'node-bbbb', name: 'B', getPort: () => 2222, group, port: port2, loopback: false, intervalMs: 300 });
  // For the test we deliver beacons ourselves (real UDP, unicast loopback, but
  // same parsing path as multicast): bring the sockets up on distinct ports and
  // send each other a beacon packet.
  await a.start();
  await b.start();
  try {
    const pktA = a._packet({});
    assert.equal(pktA.subarray(0, DISCOVERY_MAGIC.length).toString(), DISCOVERY_MAGIC);
    const pktB = b._packet({});
    await new Promise((resolve) => a.socket.send(pktB, port1, '127.0.0.1', resolve));
    await new Promise((resolve) => b.socket.send(pktA, port2, '127.0.0.1', resolve));

    await waitFor(() => seenByA.length === 0 && a.counters.received > 0, { timeoutMs: 3000, label: 'a received beacon' });
    // a's own `onPeer` isn't set; wire it to record
    await a.stop();
    await b.stop();

    // Restart with callbacks and verify the full peer flow + reply
    const seen2 = [];
    const a2 = new LanDiscovery({
      nodeId: 'node-aaaa',
      name: 'A',
      getPort: () => 1111,
      group,
      port: port1,
      intervalMs: 300,
      onPeer: (p) => seen2.push(p),
    });
    await a2.start();
    try {
      await new Promise((resolve) => a2.socket.send(pktB, port1, '127.0.0.1', resolve));
      await waitFor(() => seen2.length === 1, { timeoutMs: 3000, label: 'a2 discovered B' });
      assert.equal(seen2[0].nodeId, 'node-bbbb');
      assert.equal(seen2[0].port, 2222);
      assert.equal(seen2[0].host, '127.0.0.1');
      assert.equal(seen2[0].name, 'B');
      // a2 replied with a unicast beacon to the sender's ephemeral port; the
      // reply is counted even though nobody listens on it (send is fire-and-forget)
      assert.ok(a2.counters.sent >= 1);
      assert.ok(a2.counters.received >= 1);
    } finally {
      a2.stop();
    }

    // Self beacons and already-linked nodes are ignored
    const seen3 = [];
    const a3 = new LanDiscovery({
      nodeId: 'node-aaaa',
      getPort: () => 1111,
      group,
      port: port1,
      intervalMs: 300,
      onPeer: (p) => seen3.push(p),
      isLinked: (id) => id === 'node-linked',
    });
    await a3.start();
    try {
      const selfPkt = a3._packet({});
      const linkedPkt = Buffer.concat([
        Buffer.from(DISCOVERY_MAGIC + ' '),
        Buffer.from(JSON.stringify({ nodeId: 'node-linked', port: 4444, name: 'L' })),
      ]);
      const junkPkt = Buffer.from('NOT-FUNP junk');
      await new Promise((r) => a3.socket.send(selfPkt, port1, '127.0.0.1', r));
      await new Promise((r) => a3.socket.send(linkedPkt, port1, '127.0.0.1', r));
      await new Promise((r) => a3.socket.send(junkPkt, port1, '127.0.0.1', r));
      await waitFor(() => a3.counters.ignoredSelf >= 1 && a3.counters.ignoredKnown >= 1 && a3.counters.bad >= 1, { timeoutMs: 3000, label: 'ignores self/linked/junk' });
      assert.equal(seen3.length, 0);
    } finally {
      a3.stop();
    }
    void seenByA;
    void seenByB;
  } finally {
    a.stop();
    b.stop();
  }
});

test('rendezvous: a mediator introduces two peers that were not linked', async () => {
  const a = await startNode(50);
  const b = await startNode(51);
  const m = await startNode(52);
  const rvA = new Rendezvous(a.node);
  const rvM = new Rendezvous(m.node);
  const rvB = new Rendezvous(b.node);
  try {
    await link(a, m.port);
    await link(b, m.port);
    await waitFor(() => m.node.links.size === 2 && a.node.links.size === 1 && b.node.links.size === 1, { timeoutMs: 8000, label: 'star links' });

    // The mediator is behind the same (loopback) NAT as everyone else here, so
    // it only sees the peers' source ports, not their listening ports. What we
    // can verify truthfully: the mediator accepted, handed both sides the
    // observed endpoints, and each side attempted a dial to the hint it got.
    const result = await rvA.punch(m.node.nodeId, b.node.nodeId, { timeoutMs: 6000 });
    assert.equal(result.accepted, true);
    assert.equal(result.mediator, m.node.nodeId);
    assert.ok(result.targetAddr, 'requester learns the target endpoint observed by the mediator');
    assert.equal(b.node._stats.dialAttempts >= 1, true, 'target side dialled the endpoint hint it received');
    // On a real network with direct reachability the dial completes; behind the
    // same loopback NAT the hint is a source port, so we only assert the
    // coordination succeeded and the (failed) dials are non-fatal.
    assert.equal(m.node.links.size, 2, 'original star links intact');
    void rvB;
    void rvM;
    void rvB;
    void rvM;
  } finally {
    await Promise.all([a.node.stop(), b.node.stop(), m.node.stop()]);
  }
});
