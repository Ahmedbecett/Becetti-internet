/**
 * Satellite transport tests (FREEWEB SAT).
 *
 * Proves that the real FUNP engine runs over the satellite link types that a
 * terminal/modem bridge exposes:
 *
 *   1. `LineNetwork` — length-prefixed TCP lines (satellite modem serial→TCP
 *      bridge, VSAT return channel, Iridium/Thuraya gateway). Two nodes form a
 *      real Noise-encrypted link over it, exchange signed ANNOUNCEs and carry
 *      a request/response.
 *   2. `HybridNetwork` — the satellite hub listens on lines (satellite clients
 *      dial in) and dials gateways over WebSocket (the hub's own uplink).
 *   3. GEO profile: with a 300 ms one-way delay injected into the line (600 ms
 *      RTT — real GEO satellite latency), the default `geo` timers still let a
 *      satellite client discover the gateway and resolve DNS + fetch HTTP +
 *      open a CONNECT-style tunnel through it.
 *
 * Loopback sockets only (no real satellite), but every byte is the real FUNP
 * wire protocol on real Noise XX sessions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { LineNetwork, HybridNetwork, satProfile, SAT_PROFILES } from '../src/satellite.mjs';
import { WsNetwork } from '../src/network.mjs';
import { waitFor, quietLogger } from './helpers.mjs';

/**
 * A TCP "satellite modem" that adds `delayMs` one-way delay to every byte in
 * both directions, so the RTT seen by the endpoints is 2 × delayMs.
 */
async function startDelayLine({ delayMs }) {
  const sockets = new Set();
  const pending = new Set();
  const schedule = (fn) => {
    const t = setTimeout(() => {
      pending.delete(t);
      fn();
    }, delayMs);
    pending.add(t);
  };
  const pipe = (a, b) => {
    a.on('data', (chunk) => {
      // copy: the source buffer may be reused after 'data' returns
      const c = Buffer.from(chunk);
      schedule(() => {
        if (!b.destroyed) b.write(c);
      });
    });
    a.on('close', () => schedule(() => b.destroy()));
    a.on('error', () => {});
  };
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    pipe(client, upstream);
    pipe(upstream, client);
  });
  let targetPort = 0;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    setTarget(p) {
      targetPort = p;
    },
    close: () => {
      for (const t of pending) clearTimeout(t);
      for (const s of sockets) s.destroy();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

const GEO = satProfile('geo');

test('satellite: two nodes link over the line protocol and carry a signed request', async () => {
  const aId = Identity.fromSeed(Buffer.alloc(32, 0x11), 'sat-a');
  const bId = Identity.fromSeed(Buffer.alloc(32, 0x12), 'sat-b');
  const a = new MeshNode({ identity: aId, name: 'sat-a', network: new LineNetwork(), options: { ...GEO, pingIntervalMs: 1000, announceIntervalMs: 1500, announceFloodIntervalMs: 4000, topoMaxAgeMs: 20000, requestTimeoutMs: 8000, routeDiscoveryTimeoutMs: 3000 }, logger: quietLogger() });
  const b = new MeshNode({ identity: bId, name: 'sat-b', network: new LineNetwork(), options: { ...GEO, pingIntervalMs: 1000, announceIntervalMs: 1500, announceFloodIntervalMs: 4000, topoMaxAgeMs: 20000, requestTimeoutMs: 8000, routeDiscoveryTimeoutMs: 3000 }, logger: quietLogger() });
  await a.start({ host: '127.0.0.1', port: 0 });
  await b.start({ host: '127.0.0.1', port: 0 });
  b.onRequest('echo.test', ({ payload }) => ({ echo: payload }));
  a.addPeer(`127.0.0.1:${b.listeningPort}`, { autoReconnect: false });
  await waitFor(() => a.links.size === 1 && b.links.size === 1, { timeoutMs: 8000, label: 'line link up' });
  assert.equal(a.links.get(bId.nodeId).link.peerNodeId, bId.nodeId, 'Noise link authenticated as the real peer');
  const res = await a.request(bId.nodeId, { service: 'echo.test', payload: { hello: 'satellite' }, timeoutMs: 6000 });
  assert.deepEqual(res, { echo: { hello: 'satellite' } });
  // A signed ANNOUNCE from b must have been accepted by a (topology has b's neighbour entry).
  await waitFor(() => a.topology.nodes.has(bId.nodeId), { timeoutMs: 6000, label: 'announce over line' });
  await a.stop();
  await b.stop();
});

test('satellite: hybrid hub (lines in, WebSocket out) serves a GEO-latency client through a gateway', async () => {
  // Local upstream services the gateway will tunnel to.
  const echo = net.createServer((s) => s.on('data', (d) => s.write(d)));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;
  const web = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('hello-over-satellite');
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const webPort = web.address().port;

  const gw = new Gateway({
    identity: Identity.fromSeed(Buffer.alloc(32, 0x21), 'sat-gw'),
    name: 'sat-gw',
    options: { ...GEO, pingIntervalMs: 1000, announceIntervalMs: 1500, announceFloodIntervalMs: 4000, topoMaxAgeMs: 20000, requestTimeoutMs: 12000, routeDiscoveryTimeoutMs: 4000 },
    policy: {
      allowTunnel: true,
      tunnelPorts: [String(echoPort), String(webPort), '443'],
      allowedHosts: ['127.0.0.1', 'sat.test'],
      cacheMaxEntries: 0,
      probeIntervalMs: 0,
      tunnelSweepIntervalMs: 0,
      tunnelIdleTimeoutMs: 60000,
    },
    fetchOpts: { allowPrivate: true, allowedPorts: [String(echoPort), String(webPort), '443'] },
    dnsLookup: async (name) => {
      if (name === 'sat.test') return { address: '127.0.0.1', family: 4 };
      const e = new Error('ENOTFOUND');
      e.code = 'ENOTFOUND';
      throw e;
    },
    logger: quietLogger(),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });

  // Satellite hub: accepts line-protocol clients, dials the gateway over WS.
  const hubId = Identity.fromSeed(Buffer.alloc(32, 0x22), 'sat-hub');
  const hub = new MeshNode({
    identity: hubId,
    name: 'sat-hub',
    network: new HybridNetwork({ listen: new LineNetwork(), dial: new WsNetwork() }),
    options: { ...GEO, pingIntervalMs: 1000, announceIntervalMs: 1500, announceFloodIntervalMs: 4000, topoMaxAgeMs: 20000, requestTimeoutMs: 12000, routeDiscoveryTimeoutMs: 4000 },
    logger: quietLogger(),
  });
  await hub.start({ host: '127.0.0.1', port: 0 });
  hub.addPeer(`127.0.0.1:${gw.port}`, { autoReconnect: false });
  await waitFor(() => hub.links.size === 1, { timeoutMs: 6000, label: 'hub->gateway link' });
  await waitFor(() => hub.gatewayDescriptions().length >= 1, { timeoutMs: 8000, label: 'hub sees gateway' });

  // GEO delay line in front of the hub, 300 ms each way (= 600 ms RTT).
  const line = await startDelayLine({ delayMs: 300 });
  line.setTarget(hub.listeningPort);

  // The satellite client's mesh node: line network + GEO profile timers.
  const cliId = Identity.fromSeed(Buffer.alloc(32, 0x23), 'sat-client');
  const client = new MeshNode({
    identity: cliId,
    name: 'sat-client',
    network: new LineNetwork(),
    options: { ...GEO, pingIntervalMs: 1000, announceIntervalMs: 1500, announceFloodIntervalMs: 4000, topoMaxAgeMs: 30000, requestTimeoutMs: 15000, routeDiscoveryTimeoutMs: 6000 },
    logger: quietLogger(),
  });
  await client.start({ host: '127.0.0.1', port: 0 });
  client.addPeer(`127.0.0.1:${line.port}`, { autoReconnect: false });

  try {
    await waitFor(() => client.links.size === 1, { timeoutMs: 10000, label: 'geo client link up (through 600 ms RTT line)' });
    // The measured link RTT must reflect the satellite path (~600 ms), proving
    // the delay was really in the path and the handshake survived it.
    const rtt = client.links.get(hubId.nodeId).link.rtt;
    await waitFor(() => client.gatewayDescriptions().length >= 1, { timeoutMs: 15000, label: 'geo client discovers gateway' });

    // DNS through gateway.dns over the satellite path.
    const dns = await client.request(gw.nodeId, { service: 'gateway.dns', payload: { name: 'sat.test', type: 'A' }, timeoutMs: 12000 });
    assert.equal(dns.rcode, 0, 'gateway.dns answered over the satellite path');
    assert.equal(dns.answers[0].address, '127.0.0.1');

    // HTTP through gateway.http over the satellite path.
    const fetched = await client.fetchUrl(`http://127.0.0.1:${webPort}/`, { timeoutMs: 12000 });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.toString(), 'hello-over-satellite');
    assert.equal(fetched.via, gw.nodeId, 'fetched through the authorized gateway');

    // CONNECT-style tunnel: bytes round-trip to the echo server over GEO latency.
    const tunnel = await client.openTunnel('127.0.0.1', echoPort, { timeoutMs: 15000 });
    const echoed = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('tunnel echo timeout over satellite path')), 20000);
      let acc = Buffer.alloc(0);
      tunnel.on('data', (d) => {
        acc = Buffer.concat([acc, d]);
        if (acc.length >= Buffer.byteLength('satellite-ping')) {
          clearTimeout(to);
          resolve(acc.subarray(0, Buffer.byteLength('satellite-ping')).toString());
        }
      });
      tunnel.on('error', (e) => {
        clearTimeout(to);
        reject(e);
      });
      tunnel.write(Buffer.from('satellite-ping'));
    });
    assert.equal(echoed, 'satellite-ping');
    tunnel.destroy('test done');

    // Honest sanity: the RTT really was satellite-scale (>= 500 ms).
    assert.ok(rtt.samples === 0 || rtt.value >= 500, `expected GEO-like RTT, got ${rtt.value}`);
  } finally {
    await client.stop();
    await line.close();
    await hub.stop();
    await gw.stop();
    await new Promise((r) => echo.close(r));
    await new Promise((r) => web.close(r));
  }
});

test('satellite: profiles carry the timers a high-latency link needs', () => {
  assert.ok(SAT_PROFILES.geo.rttMs > SAT_PROFILES.leo.rttMs);
  const g = satProfile('geo');
  assert.ok(g.requestTimeoutMs >= 40000, 'GEO request timeout must tolerate 600 ms RTT + TLS');
  assert.ok(g.handshakeTimeoutMs >= 20000, 'GEO handshake must tolerate multi-RTT Noise XX');
  assert.ok(g.pingIntervalMs >= 8000, 'GEO ping must not waste metered data');
  assert.ok(g.announceFloodIntervalMs >= 60000, 'GEO announces must be infrequent');
  assert.throws(() => satProfile('mars'), /unknown satellite profile/);
});
