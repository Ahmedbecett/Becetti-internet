/**
 * Station tests: the station's local proxies (HTTP CONNECT + SOCKS5 + DNS)
 * carry a client's traffic through the mesh to a gateway and on to a real TLS
 * server. This is exactly what a phone behind the station's Wi-Fi does — only
 * the phone is simulated by a local socket in this test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { MeshDnsResolver, startDnsForwarder, buildQuery, parseResponse } from '../src/dns.mjs';
import { startStationProxy, startSocks5 } from '../../cli/src/station.mjs';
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

function selfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'becetti-st-cert-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  return { key, cert };
}

async function setup() {
  const { key, cert } = selfSignedCert();
  const tlsServer = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (s) => s.on('data', (d) => s.write(d)));
  await new Promise((r) => tlsServer.listen(0, '127.0.0.1', r));
  const tlsPort = tlsServer.address().port;

  const echoServer = net.createServer((s) => s.on('data', (d) => s.write(d)));
  await new Promise((r) => echoServer.listen(0, '127.0.0.1', r));
  const echoPort = echoServer.address().port;

  const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`hello from http upstream, path=${req.url}`);
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const httpPort = httpServer.address().port;

  const fakeLookup = async (name) => {
    if (name === 'tunnel.test') return [{ address: '127.0.0.1', family: 4 }];
    const e = new Error('not found');
    e.code = 'ENOTFOUND';
    throw e;
  };

  const gw = new Gateway({
    identity: Identity.fromSeed(Buffer.alloc(32, 41), 'st-gw'),
    name: 'st-gw',
    options: FAST,
    policy: {
      allowTunnel: true,
      tunnelPorts: [String(tlsPort), String(echoPort), String(httpPort), '443'],
      allowedHosts: ['127.0.0.1', 'tunnel.test'],
      cacheMaxEntries: 0,
      probeIntervalMs: 0,
      tunnelSweepIntervalMs: 0,
      tunnelIdleTimeoutMs: 8000,
    },
    fetchOpts: { allowedPorts: [String(tlsPort), String(echoPort), String(httpPort), '443'], allowPrivate: true },
    dnsLookup: fakeLookup,
    logger: quietLogger(),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });

  const hub = new MeshNode({ identity: Identity.fromSeed(Buffer.alloc(32, 42), 'hub'), name: 'hub', options: FAST, logger: quietLogger() });
  await hub.start({ host: '127.0.0.1', port: 0 });

  const stationNode = new MeshNode({ identity: Identity.fromSeed(Buffer.alloc(32, 43), 'station'), name: 'station', options: FAST, logger: quietLogger() });
  await stationNode.start({ host: '127.0.0.1', port: 0 });

  gw.node.addPeer(`127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });
  stationNode.addPeer(`127.0.0.1:${hub.listeningPort}`, { autoReconnect: false });

  await waitFor(() => gw.node.links.size === 1 && stationNode.links.size === 1 && hub.links.size === 2, { timeoutMs: 8000, label: 'links' });
  await waitFor(() => stationNode.gatewayDescriptions().length >= 1 && Number.isFinite(stationNode.gatewayDescriptions()[0].cost), { timeoutMs: 8000, label: 'station sees gateway' });

  const proxy = await startStationProxy({ node: stationNode, host: '127.0.0.1', port: 0, logger: quietLogger() });
  const socks = await startSocks5({ node: stationNode, host: '127.0.0.1', port: 0, logger: quietLogger() });
  const resolver = new MeshDnsResolver({ node: stationNode, timeoutMs: 3000 });
  const dns = await startDnsForwarder({ resolver, host: '127.0.0.1', port: 0, logger: quietLogger() });

  return {
    tlsPort,
    echoPort,
    httpPort,
    gw,
    hub,
    stationNode,
    proxy,
    socks,
    dns,
    async stop() {
      await dns.close();
      await socks.close();
      await proxy.close();
      await gw.stop();
      await hub.stop();
      await stationNode.stop();
      tlsServer.close();
      echoServer.close();
      httpServer.close();
    },
  };
}

test('station: HTTP CONNECT carries a real TLS session through the mesh to the gateway', async () => {
  const env = await setup();
  try {
    const { proxy, tlsPort } = env;
    // Open an HTTP CONNECT request like a browser would
    const raw = net.connect(proxy.port, '127.0.0.1');
    await new Promise((r) => raw.once('connect', r));
    raw.write(`CONNECT 127.0.0.1:${tlsPort} HTTP/1.1\r\nHost: 127.0.0.1:${tlsPort}\r\n\r\n`);
    let buf = Buffer.alloc(0);
    const established = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('CONNECT timeout')), 6000);
      raw.on('data', function onData(d) {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx >= 0) {
          const headEnd = idx + 4;
          const leftover = buf.subarray(headEnd);
          raw.removeListener('data', onData);
          clearTimeout(to);
          resolve({ statusLine: buf.subarray(0, headEnd).toString(), leftover });
        }
      });
    });
    assert.match(established.statusLine, /^HTTP\/1\.1 200/);

    // Now speak TLS over the established proxy connection
    const tlsSocket = tls.connect({ socket: raw, rejectUnauthorized: false });
    await new Promise((r, j) => {
      tlsSocket.once('secureConnect', r);
      tlsSocket.once('error', j);
    });
    tlsSocket.write('secure hello via station');
    const echo = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('tls echo timeout')), 5000);
      tlsSocket.once('data', (d) => {
        clearTimeout(to);
        resolve(d.toString());
      });
    });
    assert.equal(echo, 'secure hello via station');
    tlsSocket.end();
    assert.ok(proxy.stats.connect >= 1 && proxy.stats.connectOk >= 1);
  } finally {
    await env.stop();
  }
});

test('station: SOCKS5 CONNECT tunnels raw TCP through the mesh', async () => {
  const env = await setup();
  try {
    const { socks, echoPort } = env;
    const sock = net.connect(socks.port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    // greeting: ver=5, nmethods=1, method=0
    sock.write(Buffer.from([0x05, 0x01, 0x00]));
    const greetReply = await new Promise((resolve) => sock.once('data', resolve));
    assert.deepEqual([...greetReply], [0x05, 0x00]);
    // CONNECT 127.0.0.1:echoPort
    const req = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, (echoPort >> 8) & 0xff, echoPort & 0xff]);
    sock.write(req);
    const reply = await new Promise((resolve) => sock.once('data', resolve));
    assert.equal(reply[1], 0x00, 'SOCKS5 reply: succeeded');
    sock.write('socks echo test');
    const echoed = await new Promise((resolve) => sock.once('data', (d) => resolve(d.toString())));
    assert.equal(echoed, 'socks echo test');
    sock.destroy();
    assert.ok(socks.stats.ok >= 1);
  } finally {
    await env.stop();
  }
});

test('station: DNS forwarder answers UDP queries through the mesh gateway', async () => {
  const env = await setup();
  try {
    const { dns } = env;
    const u = dgram.createSocket('udp4');
    const wire = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('dns udp timeout')), 5000);
      u.once('message', (m) => {
        clearTimeout(to);
        resolve(m);
      });
      u.send(buildQuery('tunnel.test', 1, { id: 0x4242 }), dns.port, '127.0.0.1');
    });
    u.close();
    const parsed = parseResponse(wire);
    assert.equal(parsed.id, 0x4242);
    assert.equal(parsed.rcode, 0);
  } finally {
    await env.stop();
  }
});

test('station: HTTP proxy fetch of an absolute URL goes through the gateway', async () => {
  const env = await setup();
  try {
    const { proxy, httpPort } = env;
    const res = await new Promise((resolve, reject) => {
      const sock = net.connect(proxy.port, '127.0.0.1', () => {
        sock.write(`GET http://127.0.0.1:${httpPort}/hello HTTP/1.1\r\nHost: 127.0.0.1:${httpPort}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      sock.on('data', (d) => (data += d.toString()));
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(res, /^HTTP\/1\.1 200/);
    assert.match(res, /hello from http upstream, path=\/hello/);
    assert.ok(proxy.stats.httpFetch >= 1);
  } finally {
    await env.stop();
  }
});

test('station: transparent TLS proxy reads SNI and tunnels to the real server (no proxy setting on the client)', async () => {
  const { startTransparentProxy, parseSni, parseHttpHost } = await import('../../cli/src/station.mjs');
  const env = await setup();
  try {
    // 1) SNI parser sanity on a real ClientHello: point a real tls.connect at a
    //    plain TCP server that records the first bytes and then hangs up.
    const recorder = net.createServer((sock) => {
      sock.once('data', (d) => {
        captured = Buffer.from(d);
        sock.destroy();
      });
      sock.on('error', () => {});
    });
    await new Promise((r) => recorder.listen(0, '127.0.0.1', r));
    let captured = Buffer.alloc(0);
    const tlsProbe = tls.connect({ host: '127.0.0.1', port: recorder.address().port, rejectUnauthorized: false, servername: 'example.test' });
    tlsProbe.on('error', () => {});
    await waitFor(() => captured.length > 0, { timeoutMs: 3000, label: 'clienthello captured' });
    tlsProbe.destroy();
    recorder.close();
    assert.ok(captured.length > 5, 'captured a ClientHello');
    assert.equal(parseSni(captured), 'example.test', 'SNI parsed from a real ClientHello');

    // 2) HTTP Host parser
    const h = parseHttpHost(Buffer.from('GET /a HTTP/1.1\r\nHost: Example.COM:8080\r\n\r\n'));
    assert.deepEqual(h, { method: 'GET', path: '/a', host: 'example.com', port: 8080 });

    // 3) Transparent proxy: TLS client connects to the transparent port with
    //    SNI "127.0.0.1"; the proxy must tunnel to the gateway → tlsServer.
    //    (For SNI=IP, we use an explicit allowPrivate lookup in gateway setup.)
    const tp = await startTransparentProxy({ node: env.stationNode, host: '127.0.0.1', tlsPort: 0, httpPort: 0, tlsTargetPort: env.tlsPort, logger: quietLogger() });
    try {
      const cli = tls.connect({ host: '127.0.0.1', port: tp.tlsPort, rejectUnauthorized: false, servername: '127.0.0.1' });
      await new Promise((r, j) => {
        cli.once('secureConnect', r);
        cli.once('error', j);
      });
      cli.write('transparent hello');
      const echo = await new Promise((r) => cli.once('data', (d) => r(d.toString())));
      assert.equal(echo, 'transparent hello');
      cli.end();
      await waitFor(() => tp.stats.tlsOk >= 1, { timeoutMs: 3000, label: 'transparent tls ok' });
    } finally {
      await tp.close();
    }
  } finally {
    await env.stop();
  }
});
