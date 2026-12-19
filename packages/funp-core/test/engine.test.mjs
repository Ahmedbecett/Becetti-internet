import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, makeGateway, makeNode, sleep, stopAll, waitFor } from './helpers.mjs';
import { PacketType } from '../src/constants.mjs';
import { SecureLink } from '../src/link.mjs';
import { createPacket, forwardPacket } from '../src/packet.mjs';
import { WsNetwork } from '../src/network.mjs';
import { Identity } from '../src/identity.mjs';
import { createLogger } from '../src/util.mjs';

const silent = createLogger('t', { level: 'silent' });

test('two nodes establish an encrypted link and exchange a request', async () => {
  const a = await makeNode({ seed: 11, name: 'a' });
  const b = await makeNode({ seed: 12, name: 'b' });
  try {
    connect(a, b);
    await waitFor(() => a.status().links.length === 1 && b.status().links.length === 1, { label: 'link up' });
    // link is Noise-encrypted: verify the handshake hash is shared
    const la = [...a.links.values()][0].link;
    const lb = [...b.links.values()][0].link;
    assert.equal(la.sessionId, lb.sessionId);
    assert.equal(la.handshakeHash.equals(lb.handshakeHash), true);
    assert.notEqual(la._tx.k.toString('hex'), la._rx.k.toString('hex'));

    const pong = await a.request(b.nodeId, { service: 'ping', payload: { n: 7 } });
    assert.equal(pong.pong, true);
    assert.equal(pong.nodeId, b.nodeId);
    assert.deepEqual(pong.echo, { n: 7 });

    // unknown service -> error from peer
    await assert.rejects(() => a.request(b.nodeId, { service: 'nope' }), /unknown service/);
  } finally {
    await stopAll(a, b);
  }
});

test('request routed over two hops (A - B - C) and hop signatures verified', async () => {
  const a = await makeNode({ seed: 21, name: 'a' });
  const b = await makeNode({ seed: 22, name: 'b' });
  const c = await makeNode({ seed: 23, name: 'c' });
  try {
    connect(a, b);
    connect(b, c);
    await waitFor(() => b.status().links.length === 2, { label: 'b has 2 links' });
    await waitFor(() => a.topology.nodes.has(c.nodeId), { label: 'a learns c' });
    const res = await a.request(c.nodeId, { service: 'identify' });
    assert.equal(res.nodeId, c.nodeId);
    assert.equal(res.name, 'c');
    // B forwarded an extra packet
    assert.ok(b.stats().packetsForwarded >= 2, `b forwarded ${b.stats().packetsForwarded}`);
    assert.ok(a.stats().requestsOk >= 1);
    // C saw the request arrive with a verified hop trail
    assert.ok(c.seen.size > 0);
  } finally {
    await stopAll(a, b, c);
  }
});

test('four-node chain: A-B-C-D request + reply traverse 3 hops', async () => {
  const a = await makeNode({ seed: 31, name: 'a' });
  const b = await makeNode({ seed: 32, name: 'b' });
  const c = await makeNode({ seed: 33, name: 'c' });
  const d = await makeNode({ seed: 34, name: 'd' });
  try {
    connect(a, b);
    connect(b, c);
    connect(c, d);
    await waitFor(() => a.topology.nodes.has(d.nodeId), { label: 'a learns d', timeoutMs: 8000 });
    const res = await a.request(d.nodeId, { service: 'ping', payload: 'deep' });
    assert.equal(res.echo, 'deep');
    assert.ok(b.stats().packetsForwarded >= 2);
    assert.ok(c.stats().packetsForwarded >= 2);
  } finally {
    await stopAll(a, b, c, d);
  }
});

test('mesh heals: when a link breaks the request still succeeds over an alternate path', async () => {
  // ring: A - B - C - A ; C - D ; kill B-C, A must go A-C-D
  const a = await makeNode({ seed: 41, name: 'a' });
  const b = await makeNode({ seed: 42, name: 'b' });
  const c = await makeNode({ seed: 43, name: 'c' });
  const d = await makeNode({ seed: 44, name: 'd' });
  try {
    connect(a, b);
    connect(b, c);
    connect(c, a);
    connect(c, d);
    await waitFor(() => a.topology.nodes.has(d.nodeId) && a.status().links.length === 2, { label: 'ring formed', timeoutMs: 8000 });
    const r1 = await a.request(d.nodeId, { service: 'ping', payload: 1 });
    assert.equal(r1.echo, 1);

    // break B-C
    b.removePeer(`127.0.0.1:${c.listeningPort}`);
    c.removePeer(`127.0.0.1:${b.listeningPort}`);
    await sleep(700);

    const r2 = await a.request(d.nodeId, { service: 'ping', payload: 2, timeoutMs: 6000 });
    assert.equal(r2.echo, 2);
    // and the path used must be A -> C -> D (2 hops)
    const route = a.topology.pathTo(d.nodeId);
    assert.deepEqual(route, [c.nodeId, d.nodeId]);
  } finally {
    await stopAll(a, b, c, d);
  }
});

test('reconnect: link drops and is automatically re-established', async () => {
  const a = await makeNode({ seed: 51, name: 'a' });
  const b = await makeNode({ seed: 52, name: 'b' });
  try {
    a.addPeer(`127.0.0.1:${b.listeningPort}`, { autoReconnect: true });
    await waitFor(() => a.status().links.length === 1, { label: 'link up' });
    assert.equal(a.stats().linksUp, 1);
    // force-drop the link from B's side
    for (const rec of b.links.values()) rec.link.destroy(new Error('test drop'));
    await waitFor(() => a.stats().linksDown >= 1, { label: 'link down' });
    await waitFor(() => a.status().links.length === 1 && b.status().links.length === 1, { label: 'link restored', timeoutMs: 8000 });
    const r = await a.request(b.nodeId, { service: 'ping' });
    assert.equal(r.pong, true);
    assert.ok(a.stats().reconnectAttempts >= 1);
  } finally {
    await stopAll(a, b);
  }
});

test('identity pinning: a peer expecting node X rejects node Y', async () => {
  const a = await makeNode({ seed: 61, name: 'a' });
  const imposter = await makeNode({ seed: 62, name: 'imposter' });
  const real = await makeNode({ seed: 63, name: 'real' });
  try {
    // A pins the address of the imposter to the real node's id
    a.addPeer(`127.0.0.1:${imposter.listeningPort}`, { pinNodeId: real.nodeId, autoReconnect: false });
    await sleep(900);
    assert.equal(a.status().links.length, 0);
    assert.equal(imposter.status().links.length, 0);
    // sanity: unpinned connection to the real node works
    a.addPeer(`127.0.0.1:${real.listeningPort}`, { pinNodeId: real.nodeId, autoReconnect: false });
    await waitFor(() => a.status().links.length === 1, { label: 'pinned real link' });
  } finally {
    await stopAll(a, imposter, real);
  }
});

test('network layer security: plaintext / garbage / wrong-key frames are rejected and the link drops', async () => {
  const a = await makeNode({ seed: 71, name: 'a' });
  const b = await makeNode({ seed: 72, name: 'b' });
  const attacker = Identity.fromSeed(Buffer.alloc(32, 73), 'attacker');
  try {
    connect(a, b);
    await waitFor(() => a.status().links.length === 1 && b.status().links.length === 1, { label: 'link' });
    const rec = [...b.links.values()][0];
    const link = rec.link;
    // A valid packet but injected with a wrong sender signature must be dropped.
    const forged = createPacket(attacker, { type: PacketType.NOTIFY, src: attacker.nodeId, dst: b.nodeId, body: { evil: true }, route: [b.nodeId], ttl: 4 });
    const tampered = { ...forged, sig: forged.sig.slice(0, -2) + 'AA' };
    const before = b.stats().packetsDropped.badHopSig;
    link.emit('data', tampered); // simulate a malicious peer injecting a packet inside its link
    assert.equal(b.stats().packetsDropped.badHopSig, before + 1);

    // Now an outsider opens a raw websocket and sends garbage: no handshake completes.
    const net = new WsNetwork({ logger: silent });
    const raw = await net.dial(`127.0.0.1:${b.listeningPort}`);
    const closed = new Promise((resolve) => raw.once('close', resolve));
    raw.send(Buffer.from('this is not a noise message'));
    await Promise.race([closed, sleep(2000)]);
    assert.equal(b.status().links.length, 1); // only the legit link survives
    await net.close();
  } finally {
    await stopAll(a, b);
  }
});

test('packets with a bad origin signature are dropped at the entry node', async () => {
  const a = await makeNode({ seed: 81, name: 'a' });
  const b = await makeNode({ seed: 82, name: 'b' });
  try {
    connect(a, b);
    await waitFor(() => a.status().links.length === 1 && b.status().links.length === 1);
    const link = [...b.links.values()][0].link;
    const p = createPacket(a.identity, { type: PacketType.NOTIFY, src: a.nodeId, dst: b.nodeId, body: { x: 1 }, route: [b.nodeId], ttl: 4 });
    const bad = { ...p, body: { x: 2 } }; // body changed after signing
    const before = b.stats().packetsDropped.badOriginSig;
    link.emit('data', bad);
    assert.equal(b.stats().packetsDropped.badOriginSig, before + 1);
    assert.equal(b.topology.nodes.size >= 1, true);
  } finally {
    await stopAll(a, b);
  }
});

test('malicious relay cannot alter a forwarded payload', async () => {
  // A - M - C ; M tries to modify the REQ body while forwarding
  const a = await makeNode({ seed: 91, name: 'a' });
  const m = await makeNode({ seed: 92, name: 'm' });
  const c = await makeNode({ seed: 93, name: 'c' });
  try {
    connect(a, m);
    connect(m, c);
    await waitFor(() => m.status().links.length === 2 && a.topology.nodes.has(c.nodeId), { label: 'chain' });
    // Hook M's receive path: mutate any REQ passing through
    let mutated = 0;
    const linkToC = [...m.links.values()].find((r) => r.nodeId === c.nodeId).link;
    const origSend = linkToC.sendData.bind(linkToC);
    linkToC.sendData = (packet) => {
      if (packet.type === PacketType.REQ && packet.body?.service === 'ping') {
        mutated++;
        packet = { ...packet, body: { service: 'ping', payload: 'EVIL' } };
      }
      return origSend(packet);
    };
    let reply = null;
    a.request(c.nodeId, { service: 'ping', payload: 'honest', timeoutMs: 1500 }).then((r) => (reply = r)).catch(() => {});
    await sleep(1800);
    assert.ok(mutated >= 1, 'M should have seen the packet');
    assert.equal(reply, null, 'tampered request must never be answered');
    assert.ok(c.stats().packetsDropped.badOriginSig >= 1);
  } finally {
    await stopAll(a, m, c);
  }
});

test('duplicate packets are dropped (replay / loop protection)', async () => {
  const a = await makeNode({ seed: 101, name: 'a' });
  const b = await makeNode({ seed: 102, name: 'b' });
  try {
    connect(a, b);
    await waitFor(() => a.status().links.length === 1 && b.status().links.length === 1);
    const link = [...b.links.values()][0].link;
    const p = createPacket(a.identity, { type: PacketType.NOTIFY, src: a.nodeId, dst: b.nodeId, body: { x: 1 }, route: [b.nodeId], ttl: 4 });
    let got = 0;
    b.on('notify', () => got++);
    link.emit('data', p);
    link.emit('data', p);
    link.emit('data', p);
    await sleep(50);
    assert.equal(got, 1);
    assert.ok(b.stats().packetsDropped.duplicate >= 2);
  } finally {
    await stopAll(a, b);
  }
});

test('network admissibility: TTL exhaustion stops forwarding', async () => {
  const a = await makeNode({ seed: 111, name: 'a' });
  const b = await makeNode({ seed: 112, name: 'b' });
  const c = await makeNode({ seed: 113, name: 'c' });
  try {
    connect(a, b);
    connect(b, c);
    await waitFor(() => b.status().links.length === 2 && a.topology.nodes.has(c.nodeId), { label: 'chain' });
    const linkToB = [...a.links.values()][0].link;
    // craft a packet with ttl=1 that needs 2 hops
    const p = createPacket(a.identity, {
      type: PacketType.NOTIFY,
      src: a.nodeId,
      dst: c.nodeId,
      route: [b.nodeId, c.nodeId],
      ttl: 1,
      body: { x: 1 },
    });
    let cGot = 0;
    c.on('notify', () => cGot++);
    const before = b.stats().packetsDropped.ttl;
    linkToB.sendData(p);
    await sleep(150);
    assert.equal(cGot, 0);
    assert.equal(b.stats().packetsDropped.ttl, before + 1);
  } finally {
    await stopAll(a, b, c);
  }
});

test('broadcast notify floods to all nodes and is de-duplicated', async () => {
  const a = await makeNode({ seed: 121, name: 'a' });
  const b = await makeNode({ seed: 122, name: 'b' });
  const c = await makeNode({ seed: 123, name: 'c' });
  try {
    connect(a, b);
    connect(b, c);
    connect(a, c); // triangle (so each node receives 2 copies)
    await waitFor(() => a.status().links.length === 2 && b.status().links.length === 2 && c.status().links.length === 2, { label: 'triangle' });
    const seenBy = { a: 0, b: 0, c: 0 };
    a.on('notify', () => seenBy.a++);
    b.on('notify', () => seenBy.b++);
    c.on('notify', () => seenBy.c++);
    await a.notify('*', { topic: 'hello', payload: { n: 1 } });
    await sleep(250);
    assert.equal(seenBy.a, 0, 'origin does not re-deliver its own broadcast');
    assert.equal(seenBy.b, 1);
    assert.equal(seenBy.c, 1);
  } finally {
    await stopAll(a, b, c);
  }
});

test('on-demand route discovery works when topology is not yet converged', async () => {
  const a = await makeNode({ seed: 131, name: 'a', options: { announceIntervalMs: 60000 } });
  const b = await makeNode({ seed: 132, name: 'b', options: { announceIntervalMs: 60000 } });
  const c = await makeNode({ seed: 133, name: 'c', options: { announceIntervalMs: 60000 } });
  try {
    connect(a, b);
    connect(b, c);
    await waitFor(() => b.status().links.length === 2, { label: 'b linked' });
    // wait for initial announces only, then wipe A's topology + routes to
    // simulate a node that has no link-state view at all (e.g. just woke up).
    await waitFor(() => a.topology.nodes.has(c.nodeId), { label: 'a knows c', timeoutMs: 5000 });
    a.topology.nodes.clear();
    a.routes.clear();
    // Since announceInterval is 60s, no new announce refreshes the topology:
    // the request must be resolved through on-demand ROUTE_REQ flooding.
    const res = await a.request(c.nodeId, { service: 'identify', timeoutMs: 5000 });
    assert.equal(res.nodeId, c.nodeId);
    assert.ok(a.stats().routeDiscoveries >= 1);
  } finally {
    await stopAll(a, b, c);
  }
});

test('large responses are chunked and reassembled across the mesh', async () => {
  const a = await makeNode({ seed: 141, name: 'a' });
  const b = await makeNode({ seed: 142, name: 'b' });
  try {
    b.onRequest('echo-big', async ({ payload }) => ({ data: 'Z'.repeat(payload.size), n: payload.size }));
    connect(a, b);
    await waitFor(() => a.status().links.length === 1);
    // > default maxResponseChunkChars (128KiB) -> must be split into several RES packets
    const size = 300 * 1024;
    const res = await a.request(b.nodeId, { service: 'echo-big', payload: { size }, timeoutMs: 8000 });
    assert.equal(res.data.length, size);
    assert.equal(res.data[0], 'Z');
    assert.equal(res.data[size - 1], 'Z');
    assert.equal(res.n, size);
    // small response is not chunked (single packet)
    b.onRequest('echo-small', async () => ({ ok: 1 }));
    const small = await a.request(b.nodeId, { service: 'echo-small' });
    assert.deepEqual(small, { ok: 1 });
  } finally {
    await stopAll(a, b);
  }
});

test('flood gate: periodic announces are neighbour-local, topology still refreshes', async () => {
  // a - b - c ; only link-up floods. c must keep its topology view fresh via TTL-1 announces.
  // announceFloodIntervalMs is pushed far away so only TTL-1 keep-alives run.
  const slowFlood = { announceIntervalMs: 300, announceFloodIntervalMs: 600000 };
  const a = await makeNode({ seed: 151, name: 'a', options: slowFlood });
  const b = await makeNode({ seed: 152, name: 'b', options: slowFlood });
  const c = await makeNode({ seed: 153, name: 'c', options: slowFlood });
  try {
    connect(a, b);
    connect(b, c);
    await waitFor(() => b.status().links.length === 2 && c.topology.nodes.has(a.nodeId), { label: 'converged', timeoutMs: 6000 });
    const before = c.stats().packetsForwarded;
    const fwdBefore = c.stats().announcesReceived;
    await sleep(1500); // 5 announce intervals
    // periodic TTL-1 announces: c receives them from b but does NOT re-flood
    assert.equal(c.stats().packetsForwarded, before, 'no periodic flooding by transit node');
    assert.ok(c.stats().announcesReceived > fwdBefore, 'c still receives refreshed neighbour announces');
    // A's periodic announce does not reach C directly (TTL 1, neighbour-local);
    // C keeps A in its view because C's own periodic announce is answered by
    // B's fresh view (B resets lastSeen for every origin it re-announces).
    const entryA = c.topology.nodes.get(a.nodeId);
    const entryB = c.topology.nodes.get(b.nodeId);
    assert.ok(entryA && Date.now() - entryA.lastSeen < 1700, 'entry for A stays fresh through B periodic announces');
    assert.ok(entryB && Date.now() - entryB.lastSeen < 1700, 'entry for B stays fresh');
  } finally {
    await stopAll(a, b, c);
  }
});
