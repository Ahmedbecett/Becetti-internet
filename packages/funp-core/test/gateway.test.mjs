import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { connect, makeGateway, makeNode, stopAll, waitFor, identityFor } from './helpers.mjs';
import { Gateway } from '../src/gateway.mjs';
import { startProxyServer } from '../src/http-server.mjs';
import { createLogger } from '../src/util.mjs';

function startUpstream(port = 0) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url === '/json') {
          res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'x=1' });
          res.end(JSON.stringify({ ok: true, hello: 'world', method: req.method, body }));
          return;
        }
        if (req.url === '/huge') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(Buffer.alloc(5000, 0x63));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('upstream:' + req.url);
      });
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

// Test seam: the gateway's SSRF protection only connects to standard web ports
// (80/443/8080/8443). Tests bind an ephemeral upstream and whitelist its port
// through the documented seam (`fetchOpts.allowedPorts`) so the suite is
// hermetic and never collides with other processes on 8080.
const seams = (upstreamPort) => ({
  lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  allowPrivate: (addr) => addr === '127.0.0.1',
  allowedPorts: [String(upstreamPort)],
});

const fast = { pingIntervalMs: 400, announceIntervalMs: 500, topoMaxAgeMs: 5000, routeDiscoveryTimeoutMs: 2000 };

test('gateway serves HTTP requests from mesh clients 2 hops away (allowlist + SSRF + limits)', async () => {
  const upstream = await startUpstream(0);
  const upstreamPort = upstream.address().port;
  const up = `http://site.example:${upstreamPort}`;
  const gw = new Gateway({
    identity: identityFor(201, 'gw'),
    name: 'gw',
    policy: { allowedHosts: ['site.example'], maxResponseBytes: 2000, rateLimitPerMinute: 1000 },
    fetchOpts: seams(upstream.address().port),
    options: fast,
    logger: createLogger('gw', { level: process.env.FUNP_TEST_LOG || 'silent' }),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  const a = await makeNode({ seed: 202, name: 'a', options: fast });
  const b = await makeNode({ seed: 203, name: 'b', options: fast });
  try {
    connect(a, b);
    connect(b, gw.node);
    await waitFor(() => b.status().links.length === 2 && a.gateways().length === 1, { label: 'gateway visible' });
    assert.equal(a.gateways()[0].nodeId, gw.nodeId);
    assert.equal(a.gateways()[0].gatewayInfo.name, 'gw');

    // Wait until the whole mesh (transit node included) knows the gateway.
    await waitFor(() => b.gateways().length === 1 && a.gateways().length === 1 && (a.gateways()[0]?.cost ?? 99) < 3 && b.topology.pathTo(gw.nodeId)?.length === 1, { label: 'gateway advertised to all nodes' });
    // Sanity: the gateway answers a built-in service over the same 2-hop path.
    const pong = await a.request(gw.nodeId, { service: 'ping', payload: 'hi' });
    assert.equal(pong.pong, true);
    // And the gateway itself sees a path back to A (needed to return responses).
    await waitFor(() => (gw.node.topology.pathTo(a.nodeId) ?? []).length === 2, { label: `gw sees path to A (got ${JSON.stringify(gw.node.topology.pathTo(a.nodeId))})` });
    // Successful fetch through the mesh (2 hops: a -> b -> gateway)
    const res = await a.fetchUrl(`${up}/json`);
    assert.equal(res.status, 200);
    assert.equal(res.truncated, false);
    const json = JSON.parse(res.body.toString());
    assert.deepEqual(json, { ok: true, hello: 'world', method: 'GET', body: '' });
    assert.equal(res.via, gw.nodeId);
    assert.equal(res.headers['set-cookie'], undefined, 'gateway must strip set-cookie');

    // Response size capped by gateway policy (2000) even though client asked for more
    const big = await a.fetchUrl(`${up}/huge`, { maxBytes: 100000 });
    assert.equal(big.body.length, 2000);
    assert.equal(big.truncated, true);

    // Host not in allowlist -> gateway refuses
    await assert.rejects(() => a.fetchUrl(`http://other.example:${upstreamPort}/x`), /host_not_allowed/);
    // (blocked by the allowlist first; with an open allowlist it is blocked by SSRF protection — see httpfetch tests)
    await assert.rejects(() => a.fetchUrl(`http://127.0.0.1:${upstreamPort}/admin`), /host_not_allowed|blocked_address|blocked_host/);
    // Method not allowed by policy
    await assert.rejects(() => a.fetchUrl(`${up}/json`, { method: 'DELETE' }), /method_not_allowed/);
    // POST with body works
    const post = await a.fetchUrl(`${up}/json`, { method: 'POST', body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(JSON.parse(post.body.toString()).body, 'a=1');
    assert.ok(gw.usage.ok >= 3);
    assert.ok(gw.usage.blocked >= 2);

    // gateway.info service
    const info = await a.request(gw.nodeId, { service: 'gateway.info' });
    assert.equal(info.name, 'gw');
    assert.deepEqual(info.policy.allowedHosts, ['site.example']);

    // client with no gateway reachable fails cleanly
    const lonely = await makeNode({ seed: 204, name: 'lonely', options: fast });
    try {
      await assert.rejects(() => lonely.fetchUrl(`${up}/json`), /no gateway available/);
    } finally {
      await stopAll(lonely);
    }
  } finally {
    await stopAll(a, b, gw);
    await new Promise((r) => upstream.close(() => r()));
  }
});

test('gateway enforces rate limiting per client node', async () => {
  const upstream = await startUpstream(0);
  const upstreamPort = upstream.address().port;
  const up = `http://site.example:${upstreamPort}`;
  const gw = await makeGateway({ seed: 211, name: 'gw', policy: { rateLimitPerMinute: 2, allowedHosts: ['site.example'] }, options: fast });
  gw.fetchOpts = seams(upstream.address().port);
  const a = await makeNode({ seed: 212, name: 'a', options: fast });
  try {
    connect(a, gw.node);
    await waitFor(() => a.gateways().length === 1 && gw.node.topology.nodes.has(a.nodeId), { label: 'gateway visible in both directions' });
    await a.fetchUrl(`${up}/json`);
    await a.fetchUrl(`${up}/json`);
    await assert.rejects(() => a.fetchUrl(`${up}/json`), /rate_limited/);
    assert.ok(gw.usage.blocked >= 1);
  } finally {
    await stopAll(a, gw);
    await new Promise((r) => upstream.close(() => r()));
  }
});

test('gateway HTTP portal: /api/status, /api/fetch and /proxy work and are SSRF-safe', async () => {
  const upstream = await startUpstream(0);
  const upstreamPort = upstream.address().port;
  const up = `http://site.example:${upstreamPort}`;
  const gw = await makeGateway({ seed: 221, name: 'gw', policy: { allowedHosts: ['site.example'] }, options: fast });
  gw.fetchOpts = seams(upstream.address().port);
  const a = await makeNode({ seed: 222, name: 'a', options: fast });
  try {
    connect(a, gw.node);
    await waitFor(() => a.gateways().length === 1 && gw.node.topology.nodes.has(a.nodeId), { label: 'gateway visible in both directions' });
    const proxy = await startProxyServer({ host: '127.0.0.1', port: 0, gateway: gw });
    const base = `http://127.0.0.1:${proxy.port}`;
    try {
      const status = await (await fetch(`${base}/api/status`)).json();
      assert.equal(status.nodeId, gw.nodeId);
      assert.equal(status.gateway, true);
      assert.equal(status.links.length, 1);
      assert.ok(status.topology.nodes.length >= 1);

      const portal = await fetch(`${base}/`);
      assert.equal(portal.status, 200);
      assert.ok((await portal.text()).includes('Becetti Internet'));

      // /proxy happy path
      const r = await fetch(`${base}/proxy?url=${encodeURIComponent(`${up}/json`)}`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-becetti-gateway'), '1');
      const body = await r.json();
      assert.equal(body.hello, 'world');

      // /proxy SSRF attempt -> 403
      const bad = await fetch(`${base}/proxy?url=${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/admin`)}`);
      assert.equal(bad.status, 403);

      // /api/fetch missing url -> 400
      const miss = await fetch(`${base}/api/fetch`, { method: 'POST', body: '{}' });
      assert.equal(miss.status, 400);

      // HTTP forward-proxy form (absolute URL in request line)
      const raw = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'GET', path: `${up}/json`, headers: { host: `site.example:${upstreamPort}` } }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, body: data }));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(raw.status, 200);
      assert.equal(JSON.parse(raw.body).hello, 'world');
    } finally {
      await proxy.close();
    }
  } finally {
    await stopAll(a, gw);
    await new Promise((r) => upstream.close(() => r()));
  }
});
