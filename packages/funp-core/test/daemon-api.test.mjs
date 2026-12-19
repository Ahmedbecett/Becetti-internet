/**
 * Daemon HTTP API tests for the FREEWEB control surface:
 *   - GET  /api/gateways            (descriptions with health/load/score)
 *   - POST /api/gateways/probe      (real RTT probe)
 *   - POST /api/gateway/test        (real fetch measurement through a gateway)
 *   - GET  /api/fetch?url=<name>    (BNS name accepted, in-mesh Becetti Web)
 *
 * Hermetic: ephemeral ports, one local upstream, no external network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { SiteHost } from '../src/webhost.mjs';
import { createNameRecord } from '../src/names.mjs';
import { createUiServer } from '../../cli/src/ui-server.mjs';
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

const get = (url, method = 'GET', body = null) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: body ? { 'content-type': 'application/json' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });

test('daemon API: gateways panel, probe, test and BNS fetch over the mesh', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('upstream-ok');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'becetti-daemon-site-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>daemon site</h1>');

  const gwIdentity = Identity.fromSeed(Buffer.alloc(32, 80), 'api-gw');
  const gw = new Gateway({
    identity: gwIdentity,
    name: 'api-gw',
    options: { ...FAST },
    policy: { allowedHosts: ['127.0.0.1'], cacheMaxEntries: 0, probeIntervalMs: 0 },
    fetchOpts: { allowedPorts: [String(upstreamPort)], allowPrivate: true },
    logger: quietLogger(),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });

  const hostIdentity = Identity.fromSeed(Buffer.alloc(32, 81), 'api-host');
  const siteNode = new MeshNode({ identity: hostIdentity, name: 'api-host', options: { ...FAST }, logger: quietLogger() });
  await siteNode.start({ host: '127.0.0.1', port: 0 });
  const siteHost = new SiteHost({ node: siteNode, sites: { hello: { root: dir } } });

  const clientIdentity = Identity.fromSeed(Buffer.alloc(32, 82), 'api-client');
  const client = new MeshNode({ identity: clientIdentity, name: 'api-client', options: { ...FAST }, logger: quietLogger() });
  await client.start({ host: '127.0.0.1', port: 0 });
  client.addPeer(`ws://127.0.0.1:${gw.port}`, { autoReconnect: false });
  client.addPeer(`ws://127.0.0.1:${siteNode.listeningPort}`, { autoReconnect: false });

  const ui = await createUiServer({ node: client, host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${ui.port}`;

  try {
    await waitFor(
      () => client.gateways().length === 1 && Number.isFinite(client.gateways()[0].cost) && siteNode.links.has(client.nodeId) && client.links.has(siteNode.nodeId),
      { timeoutMs: 12000, label: 'gateway + site links visible' },
    );
    // Publish the name after the client is linked (as a real operator would).
    await siteNode.publishName(createNameRecord(siteNode.identity, { name: 'hello', site: 'hello' }));
    await waitFor(() => client.names.resolve('hello')?.nodeId === siteNode.nodeId, { timeoutMs: 12000, label: 'name visible to client' });

    // GET /api/gateways -> description with health/load/score
    const gres = await get(`${base}/api/gateways`);
    assert.equal(gres.status, 200);
    const gws = JSON.parse(gres.body.toString());
    assert.equal(gws.length, 1);
    assert.equal(gws[0].nodeId, gw.nodeId);
    assert.equal(gws[0].info.name, 'api-gw');
    assert.equal(gws[0].health.ok, true);
    assert.ok(Number.isFinite(gws[0].score));
    assert.ok(Number.isFinite(gws[0].cost));

    // POST /api/gateways/probe -> real RTT
    const pres = await get(`${base}/api/gateways/probe`, 'POST');
    assert.equal(pres.status, 200);
    const probe = JSON.parse(pres.body.toString());
    assert.equal(probe.ok, true);
    assert.equal(probe.gateways.length, 1);
    assert.equal(probe.gateways[0].ok, true);
    assert.ok(Number.isFinite(probe.gateways[0].rttMs));

    // POST /api/gateway/test -> real fetch measurement via the gateway
    const tres = await get(`${base}/api/gateway/test`, 'POST', { url: `http://127.0.0.1:${upstreamPort}/x` });
    assert.equal(tres.status, 200);
    const t = JSON.parse(tres.body.toString());
    assert.equal(t.ok, true);
    assert.equal(t.status, 200);
    assert.equal(t.bytes, 'upstream-ok'.length);
    assert.equal(t.via, gw.nodeId);
    assert.ok(t.elapsedMs >= 0);

    // GET /api/fetch?url=hello.becetti -> served from the mesh (no gateway)
    const fres = await get(`${base}/api/fetch?url=${encodeURIComponent('hello.becetti')}`);
    assert.equal(fres.status, 200);
    assert.equal(fres.body.toString(), '<h1>daemon site</h1>');
    assert.equal(fres.headers['x-becetti-via'], siteNode.nodeId);
    assert.match(fres.headers['content-type'], /text\/html/);

    // GET /api/fetch still supports real http URLs through the gateway
    const httpRes = await get(`${base}/api/fetch?url=${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/y`)}`);
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.toString(), 'upstream-ok');
    assert.equal(httpRes.headers['x-becetti-via'], gw.nodeId);

    // POST /api/gateway/test with an unknown gateway id reports a clean failure
    const bad = await get(`${base}/api/gateway/test`, 'POST', { nodeId: 'no-such-gateway', url: `http://127.0.0.1:${upstreamPort}/z`, timeoutMs: 800 });
    const badJson = JSON.parse(bad.body.toString());
    assert.equal(badJson.ok, false);
    assert.ok(badJson.error);
  } finally {
    await ui.close();
    siteHost.close();
    await client.stop();
    await siteNode.stop();
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
