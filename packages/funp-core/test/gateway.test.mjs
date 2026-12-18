import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { connect, makeGateway, makeNode, sleep, stopAll, waitFor, identityFor } from './helpers.mjs';
import { Gateway } from '../src/gateway.mjs';
import { startProxyServer } from '../src/http-server.mjs';

function startUpstream(port) {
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

const seams = (map) => ({
  lookup: async (host) => {
    const addr = map[host];
    if (!addr) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    return [{ address: addr, family: 4 }];
  },
  allowPrivate: (addr) => addr === '127.0.0.1',
});

// The gateway's SSRF protection only allows standard web ports, so the mock
// upstream listens on 8080 (skipped if busy).
test('gateway serves HTTP requests from mesh clients 3 hops away (allowlist + SSRF + limits)', async (t) => {
  let upstream;
  try {
    upstream = await startUpstream(8080);
  } catch {
    t.skip('port 8080 busy');
    return;
  }
  const identity = identityFor(201, 'gw');
  const gw = new Gateway({
    identity,
    name: 'gw',
    policy: { allowedHosts: ['site.example'], maxResponseBytes: 2000, rateLimitPerMinute: 1000 },
    fetchOpts: seams({ 'site.example': '127.0.0.1' }),
    options: { pingIntervalMs: 400, announceIntervalMs: 500, topoMaxAgeMs: 5000, routeDiscoveryTimeoutMs: 2000 },
    logger: (await import('../src/util.mjs')).createLogger('gw', { level: 'silent' }),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  const a = await makeNode({ seed: 202, name: 'a' });
  const b = await makeNode({ seed: 203, name: 'b' });
  try {
    connect(a, b);
    connect(b, gw.node);
    await waitFor(() => b.status().links.length === 2 && a.gateways().length === 1, { label: 'gateway visible' });
    assert.equal(a.gateways()[0].nodeId, gw.nodeId);
    assert.equal(a.gateways()[0].gatewayInfo.name, 'gw');

    // Successful fetch through the mesh
    const res = await a.fetchUrl('http://site.example:8080/json');
    assert.equal(res.status, 200);
    assert.equal(res.truncated, false);
    const json = JSON.parse(res.body.toString());
    assert.deepEqual(json, { ok: true, hello: 'world', method: 'GET', body: '' });
    assert.equal(res.via, gw.nodeId);
    // gateway strips set-cookie
    assert.equal(res.headers['set-cookie'], undefined);

    // Response size capped by gateway policy (2000) even though client asked for more
    const big = await a.fetchUrl('http://site.example:8080/huge', { maxBytes: 100000 });
    assert.equal(big.body.length, 2000);
    assert.equal(big.truncated, true);

    // Host not in allowlist -> gateway refuses
    await assert.rejects(() => a.fetchUrl('http://other.example:8080/x'), /host_not_allowed/);
    // SSRF attempt -> refused
    // (blocked by the allowlist first; with an open allowlist it is blocked by SSRF protection — see httpfetch tests)
    await assert.rejects(() => a.fetchUrl('http://127.0.0.1:8080/admin'), /host_not_allowed|blocked_address|blocked_host/);
    // Method not allowed by policy
    await assert.rejects(() => a.fetchUrl('http://site.example:8080/json', { method: 'DELETE' }), /method_not_allowed/);
    // POST with body works
    const post = await a.fetchUrl('http://site.example:8080/json', { method: 'POST', body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(JSON.parse(post.body.toString()).body, 'a=1');
    assert.ok(gw.usage.ok >= 3);
    assert.ok(gw.usage.blocked >= 2);

    // gateway.info service
    const info = await a.request(gw.nodeId, { service: 'gateway.info' });
    assert.equal(info.name, 'gw');
    assert.deepEqual(info.policy.allowedHosts, ['site.example']);

    // client with no gateway reachable fails cleanly
    const lonely = await makeNode({ seed: 204, name: 'lonely' });
    try {
      await assert.rejects(() => lonely.fetchUrl('http://site.example:8080/json'), /no gateway available/);
    } finally {
      await stopAll(lonely);
    }
  } finally {
    await stopAll(a, b, gw);
    await new Promise((r) => upstream.close(() => r()));
  }
});

test('gateway enforces rate limiting per client node', async (t) => {
  let upstream;
  try {
    upstream = await startUpstream(8080);
  } catch {
    t.skip('port 8080 busy');
    return;
  }
  const gw = await makeGateway({ seed: 211, name: 'gw', policy: { rateLimitPerMinute: 2, allowedHosts: ['site.example'] }, options: { pingIntervalMs: 400, announceIntervalMs: 500, topoMaxAgeMs: 5000, routeDiscoveryTimeoutMs: 2000 } });
  gw.fetchOpts = seams({ 'site.example': '127.0.0.1' });
  const a = await makeNode({ seed: 212, name: 'a' });
  try {
    connect(a, gw.node);
    await waitFor(() => a.gateways().length === 1, { label: 'gw visible' });
    await a.fetchUrl('http://site.example:8080/json');
    await a.fetchUrl('http://site.example:8080/json');
    await assert.rejects(() => a.fetchUrl('http://site.example:8080/json'), /rate_limited/);
    assert.ok(gw.usage.blocked >= 1);
  } finally {
    await stopAll(a, gw);
    await new Promise((r) => upstream.close(() => r()));
  }
});

test('gateway HTTP portal: /api/status, /api/fetch and /proxy work and are SSRF-safe', async (t) => {
  let upstream;
  try {
    upstream = await startUpstream(8080);
  } catch {
    t.skip('port 8080 busy');
    return;
  }
  const gw = await makeGateway({ seed: 221, name: 'gw', policy: { allowedHosts: ['site.example'] }, options: { pingIntervalMs: 400, announceIntervalMs: 500, topoMaxAgeMs: 5000 } });
  gw.fetchOpts = seams({ 'site.example': '127.0.0.1' });
  const a = await makeNode({ seed: 222, name: 'a' });
  try {
    connect(a, gw.node);
    await waitFor(() => a.gateways().length === 1, { label: 'gw visible' });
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
      const r = await fetch(`${base}/proxy?url=${encodeURIComponent('http://site.example:8080/json')}`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-becetti-gateway'), '1');
      const body = await r.json();
      assert.equal(body.hello, 'world');

      // /proxy SSRF attempt -> 403
      const bad = await fetch(`${base}/proxy?url=${encodeURIComponent('http://127.0.0.1:8080/admin')}`);
      assert.equal(bad.status, 403);

      // /api/fetch missing url -> 400
      const miss = await fetch(`${base}/api/fetch`, { method: 'POST', body: '{}' });
      assert.equal(miss.status, 400);

      // HTTP forward-proxy form (absolute URL in request line)
      const raw = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'GET', path: 'http://site.example:8080/json', headers: { host: 'site.example:8080' } }, (res) => {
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
