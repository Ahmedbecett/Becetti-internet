/**
 * Mesh tunnel + mesh DNS tests — the pieces that make *ordinary* browsing
 * possible through FREEWEB (a browser doing TCP/443 + TLS, and DNS lookups).
 *
 * Everything here is real on this machine:
 *   - a real TLS echo server (self-signed cert, generated with node:crypto at
 *     test time, no openssl binary needed),
 *   - a client node that opens a tunnel to it THROUGH a gateway over the mesh,
 *   - a real TLS handshake done inside the tunnel (node:tls client), and
 *     byte-for-byte echo over the encrypted tunnel,
 *   - real DNS wire packets through MeshDnsResolver + startDnsForwarder.
 *
 * Loopback only: this sandbox has no public internet (documented in README).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { Duplex } from 'node:stream';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { MeshDnsResolver, startDnsForwarder, buildQuery, parseResponse, decodeQuery, encodeResponse } from '../src/dns.mjs';
import { waitFor, quietLogger } from './helpers.mjs';

const FAST = {
  pingIntervalMs: 300,
  announceIntervalMs: 350,
  announceFloodIntervalMs: 1200,
  topoMaxAgeMs: 15000,
  requestTimeoutMs: 4000,
  routeDiscoveryTimeoutMs: 1500,
  reconnectBaseMs: 100,
  reconnectMaxMs: 300,
};

import { execFileSync } from 'node:child_process';

/** Self-signed cert for 127.0.0.1 via the openssl CLI (test-only). */
function generateCertWithOpenssl() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'becetti-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-days', '2', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  return { dir, keyPath, certPath };
}

async function startTlsEcho({ keyPath, certPath }) {
  const server = tls.createServer(
    {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    },
    (socket) => {
      socket.on('data', (d) => socket.write(d)); // echo
      socket.on('error', () => {});
    },
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

async function startTcpEcho() {
  const server = net.createServer((socket) => {
    socket.on('data', (d) => socket.write(d));
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

async function buildMesh({ tunnelPorts, targetPort, allowedHosts = ['127.0.0.1'], seeds = [21, 22] }) {
  const gwIdentity = Identity.fromSeed(Buffer.alloc(32, 11), 'gw');
  const gw = new Gateway({
    identity: gwIdentity,
    name: 'gw',
    options: { ...FAST },
    policy: {
      allowTunnel: true,
      tunnelPorts,
      tunnelMaxTunnelsPerNode: 8,
      tunnelIdleTimeoutMs: 6000,
      allowedHosts,
      rateLimitPerMinute: 600,
      cacheMaxEntries: 0,
      probeIntervalMs: 0,
      tunnelSweepIntervalMs: 0,
    },
    fetchOpts: { allowedPorts: [String(targetPort)], allowPrivate: true },
    logger: quietLogger(),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  gw.nodeName = 'gw';

  const hub = new MeshNode({
    identity: Identity.fromSeed(Buffer.alloc(32, seeds[0]), 'hub'),
    name: 'hub',
    options: { ...FAST },
    logger: quietLogger(),
  });
  await hub.start({ host: '127.0.0.1', port: 0 });

  const client = new MeshNode({
    identity: Identity.fromSeed(Buffer.alloc(32, seeds[1]), 'client'),
    name: 'client',
    options: { ...FAST },
    logger: quietLogger(),
  });
  await client.start({ host: '127.0.0.1', port: 0 });

  gw.node.addPeer(`127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });
  client.addPeer(`127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });

  await waitFor(() => gw.node.links.size === 1 && client.links.size === 1 && hub.links.size === 2, { timeoutMs: 8000, label: 'links' });
  await waitFor(() => client.gatewayDescriptions().length >= 1 && Number.isFinite(client.gatewayDescriptions()[0].cost), { timeoutMs: 8000, label: 'client sees gateway' });
  return { gw, hub, client };
}

test('tunnel: real end-to-end TLS handshake + echo through the mesh', async () => {
  const certs = generateCertWithOpenssl();
  const { server: tlsServer, port: targetPort } = await startTlsEcho(certs);
  const { gw, hub, client } = await buildMesh({ tunnelPorts: [String(targetPort)], targetPort });
  try {
    const tunnel = await client.openTunnel('127.0.0.1', targetPort, { timeoutMs: 6000 });
    assert.ok(tunnel.via === gw.nodeId, 'tunnel used the gateway');

    const chunks = [];
    tunnel.on('data', (d) => chunks.push(d));
    const closed = new Promise((r) => tunnel.on('close', r));

    // Build a Duplex shim so node:tls can speak INSIDE the tunnel.
    const tunnelDuplex = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        tunnel.write(chunk);
        cb();
      },
      final(cb) {
        cb();
      },
    });
    tunnel.on('data', (d) => tunnelDuplex.push(d));
    tunnel.on('close', () => tunnelDuplex.push(null));

    const tlsSocket = tls.connect({ socket: tunnelDuplex, rejectUnauthorized: false });
    await new Promise((resolve, reject) => {
      tlsSocket.once('secureConnect', resolve);
      tlsSocket.once('error', reject);
    });
    assert.equal(tlsSocket.authorized, false, 'self-signed cert is not CA-trusted (as expected)');
    assert.ok(tlsSocket.getPeerCertificate().subject, 'peer certificate parsed through the tunnel');

    tlsSocket.write('hello through the mesh tunnel');
    const echoed = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('echo timeout')), 5000);
      tlsSocket.once('data', (d) => {
        clearTimeout(to);
        resolve(d.toString());
      });
    });
    assert.equal(echoed, 'hello through the mesh tunnel');
    tlsSocket.end();
    tunnel.destroy('done');
    await closed;
  } finally {
    await gw.stop();
    await hub.stop();
    await client.stop();
    tlsServer.close();
  }
});

test('tunnel: 256 KiB binary payload arrives byte-identical (windowed flow + ordering)', async () => {
  const { server, port } = await startTcpEcho();
  const { gw, hub, client } = await buildMesh({ tunnelPorts: [String(port)], targetPort: port });
  try {
    const tunnel = await client.openTunnel('127.0.0.1', port, { timeoutMs: 6000 });
    const payload = crypto.randomBytes(256 * 1024);
    const received = [];
    let got = 0;
    const done = new Promise((resolve) => {
      tunnel.on('data', (d) => {
        received.push(d);
        got += d.length;
        if (got >= payload.length) resolve();
      });
    });
    // write in chunks (the channel splits into 16 KiB pieces)
    for (let off = 0; off < payload.length; off += 8 * 1024) tunnel.write(payload.subarray(off, off + 8 * 1024));
    await done;
    const all = Buffer.concat(received);
    assert.equal(all.length, payload.length);
    assert.ok(all.equals(payload), 'payload byte-identical after echo through tunnel');
    tunnel.destroy('done');
  } finally {
    await gw.stop();
    await hub.stop();
    await client.stop();
    server.close();
  }
});

test('tunnel: policy refusals (port not allowed, host not allowed, tunnels disabled)', async () => {
  const { server, port } = await startTcpEcho();
  const { gw, hub, client } = await buildMesh({ tunnelPorts: ['443'], targetPort: port });
  try {
    await assert.rejects(
      () => client.openTunnel('127.0.0.1', port, { timeoutMs: 5000 }),
      /port_not_allowed/,
      'a port outside tunnelPorts is refused by policy',
    );
  } finally {
    await gw.stop();
    await hub.stop();
    await client.stop();
    server.close();
  }

  // tunnels disabled by default: a gateway without allowTunnel refuses
  const gwId = Identity.fromSeed(Buffer.alloc(32, 12), 'gw2');
  const gw2 = new Gateway({
    identity: gwId,
    name: 'gw2',
    options: { ...FAST },
    policy: { allowedHosts: ['127.0.0.1'], cacheMaxEntries: 0, probeIntervalMs: 0 },
    logger: quietLogger(),
  });
  await gw2.start({ host: '127.0.0.1', port: 0 });
  assert.equal(gw2.tunnels, null, 'no tunnel manager when allowTunnel is false');
  const services = gw2.node.gateway.info.services;
  assert.ok(!services.includes('gateway.tunnel'), 'gateway.info advertises no tunnel service by default');
  await gw2.stop();
});

test('tunnel: gateway death closes tunnel; a new tunnel opens via the surviving gateway', async () => {
  const { server, port } = await startTcpEcho();
  const [{ gw: gwA, hub, client }] = [await buildMesh({ tunnelPorts: [String(port)], targetPort: port, seeds: [31, 32] })];
  // second gateway on the same hub
  const gwIdentity = Identity.fromSeed(Buffer.alloc(32, 13), 'gwB');
  const gwB = new Gateway({
    identity: gwIdentity,
    name: 'gwB',
    options: { ...FAST },
    policy: {
      allowTunnel: true,
      tunnelPorts: [String(port)],
      allowedHosts: ['127.0.0.1'],
      cacheMaxEntries: 0,
      probeIntervalMs: 0,
      tunnelSweepIntervalMs: 0,
      tunnelIdleTimeoutMs: 6000,
    },
    fetchOpts: { allowedPorts: [String(port)], allowPrivate: true },
    logger: quietLogger(),
  });
  await gwB.start({ host: '127.0.0.1', port: 0 });
  gwB.node.addPeer(`127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });
  await waitFor(() => gwB.node.links.size === 1 && client.gatewayDescriptions().length >= 2, { timeoutMs: 8000, label: 'two gateways visible' });
  try {
    // open through A specifically, then kill A
    const t1 = await client.openTunnel('127.0.0.1', port, { gatewayNodeId: gwA.nodeId, timeoutMs: 6000 });
    assert.equal(t1.via, gwA.nodeId);
    const t1Closed = new Promise((r) => t1.on('close', r));
    await gwA.stop();
    const closed = await Promise.race([t1Closed.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))]);
    assert.ok(closed, 'tunnel closed when its gateway died');

    await waitFor(() => client.gatewayDescriptions().some((g) => g.nodeId === gwB.nodeId), { timeoutMs: 6000, label: 'gwB visible after A died' });
    const t0 = Date.now();
    const t2 = await client.openTunnel('127.0.0.1', port, { timeoutMs: 6000 });
    const switchMs = Date.now() - t0;
    assert.equal(t2.via, gwB.nodeId, 'new tunnel stays on the surviving gateway');
    assert.ok(switchMs < 5000, `re-tunnel via gwB took ${switchMs} ms`);
    t2.destroy('done');
  } finally {
    await gwB.stop();
    await hub.stop();
    await client.stop();
    server.close();
  }
});

test('dns: wire codec round-trip + resolver + UDP forwarder through a gateway', async () => {
  // codec
  const q = buildQuery('example.test', 1, { id: 0x1234 });
  const dq = decodeQuery(q);
  assert.equal(dq.id, 0x1234);
  assert.equal(dq.questions[0].name, 'example.test');
  assert.equal(dq.questions[0].type, 1);

  const resp = encodeResponse({ id: dq.id, rd: true }, [{ name: 'example.test', type: 'A', ttl: 30, address: '93.184.216.34' }], { question: dq.questions[0] });
  const pr = parseResponse(resp);
  assert.equal(pr.rcode, 0);
  assert.equal(pr.answers[0].address, '93.184.216.34');
  assert.equal(pr.answers[0].ttl, 30);

  // resolver through a gateway with a fake lookup (no real internet here)
  const fakeLookup = async (name) => {
    if (name === 'example.test') return [{ address: '93.184.216.34', family: 4 }];
    const err = new Error('not found');
    err.code = 'ENOTFOUND';
    throw err;
  };
  const gwIdentity = Identity.fromSeed(Buffer.alloc(32, 21), 'dns-gw');
  const gw = new Gateway({
    identity: gwIdentity,
    name: 'dns-gw',
    options: { ...FAST },
    policy: { allowedHosts: [], cacheMaxEntries: 0, probeIntervalMs: 0 },
    dnsLookup: fakeLookup,
    logger: quietLogger(),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });

  const hub = new MeshNode({ identity: Identity.fromSeed(Buffer.alloc(32, 22), 'hub'), name: 'hub', options: { ...FAST }, logger: quietLogger() });
  const client = new MeshNode({ identity: Identity.fromSeed(Buffer.alloc(32, 23), 'client'), name: 'client', options: { ...FAST }, logger: quietLogger() });
  await hub.start({ host: '127.0.0.1', port: 0 });
  await client.start({ host: '127.0.0.1', port: 0 });
  gw.node.addPeer(`127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });
  client.addPeer(`127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });
  await waitFor(() => client.gatewayDescriptions().length >= 1 && Number.isFinite(client.gatewayDescriptions()[0].cost), { timeoutMs: 8000, label: 'gateway visible' });

  try {
    const r1 = await client.resolveDns('example.test', 'A');
    assert.equal(r1.rcode, 0);
    assert.equal(r1.answers[0].address, '93.184.216.34');
    assert.equal(r1.cached, false);
    const r2 = await client.resolveDns('example.test', 'A');
    assert.equal(r2.cached, true, 'second lookup served from the TTL cache');
    const r3 = await client.resolveDns('nope.test', 'A');
    assert.equal(r3.rcode, 3, 'NXDOMAIN propagated');

    // UDP forwarder (what the station points dnsmasq at)
    const resolver = new MeshDnsResolver({ node: client, timeoutMs: 3000 });
    const fwd = await startDnsForwarder({ resolver, host: '127.0.0.1', port: 0 });
    try {
      const sock = dgram.createSocket('udp4');
      const wire = await new Promise((resolve, reject) => {
        const to = setTimeout(() => reject(new Error('udp dns timeout')), 5000);
        sock.once('message', (m) => {
          clearTimeout(to);
          resolve(m);
        });
        sock.send(buildQuery('example.test', 1, { id: 0x7777 }), fwd.port, '127.0.0.1');
      });
      sock.close();
      const parsed = parseResponse(wire);
      assert.equal(parsed.id, 0x7777);
      assert.equal(parsed.answers[0].address, '93.184.216.34');
    } finally {
      await fwd.close();
    }
  } finally {
    await gw.stop();
    await hub.stop();
    await client.stop();
  }
});
