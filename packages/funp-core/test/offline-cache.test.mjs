/**
 * Offline ("quota ran out") cache tests.
 *
 * The user's scenario: mobile data is exhausted / no internet, but the phone
 * is on FREEWEB Wi-Fi. A station gateway keeps every successful GET it served
 * and, when the uplink is gone, answers those URLs from disk — so the pages
 * you (or neighbours) opened while online still open offline.
 *
 * What is proven here:
 *   1. a GET through the gateway is remembered on disk (offline cache file)
 *   2. with offlineMode on, the SAME URL is served from disk with `offline:true`
 *      and the uplink is NOT contacted (upstream server closed → still works)
 *   3. an unseen URL fails fast with `offline_miss` and no network attempt
 *   4. the cache survives a restart (new Gateway instance, same file)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, makeNode, stopAll, identityFor, waitFor } from './helpers.mjs';
import { Gateway } from '../src/gateway.mjs';
import { createLogger } from '../src/util.mjs';

const fast = { pingIntervalMs: 400, announceIntervalMs: 500, topoMaxAgeMs: 5000, routeDiscoveryTimeoutMs: 2000 };

function startUpstream() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/cached') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('أهلاً — صفحة محفوظة');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('online:' + req.url);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const seams = (port) => ({
  lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  allowPrivate: (addr) => addr === '127.0.0.1',
  allowedPorts: [String(port)],
});

const silent = () => createLogger('gw-offline', { level: process.env.FUNP_TEST_LOG || 'silent' });


async function fetchVia(client, gw, url) {
  // Wait until the client sees the gateway through the mesh, then fetch.
  await waitFor(() => client.gateways().some((g) => g.nodeId === gw.nodeId), { label: 'gateway visible' });
  return await client.fetchUrl(url);
}

test('offline cache: a fetched page is served from disk when the uplink is gone (and survives restart)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeweb-offline-'));
  const cacheFile = path.join(dir, 'offline-cache.json');
  const upstream = await startUpstream();
  const upPort = upstream.address().port;
  const url = `http://site.example:${upPort}/cached`;

  let upstreamClosed = false;
  let gw2 = null;
  let b = null;
  const gw = new Gateway({
    identity: identityFor(211, 'gw-offline'),
    name: 'gw-offline',
    policy: { allowedHosts: ['site.example'], maxResponseBytes: 5000, rateLimitPerMinute: 1000 },
    fetchOpts: seams(upPort),
    options: fast,
    logger: silent(),
    offlineCacheFile: cacheFile,
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  const a = await makeNode({ seed: 212, name: 'a', options: fast });
  connect(a, gw.node);

  try {
    // 1) online: fetch works and lands in the offline cache (flushed to disk)
    const online = await fetchVia(a, gw.node, url);
    assert.equal(online.status, 200);
    assert.equal(online.body.toString('utf8'), 'أهلاً — صفحة محفوظة');
    assert.equal(online.offline, false, 'online answer is not marked offline');
    assert.ok(gw.offlineStats().entries >= 1, 'offline cache has the entry');
    await gw.saveOfflineCache(); // explicit flush to disk (also happens on graceful stop)
    assert.ok(fs.existsSync(cacheFile), 'offline cache file written');
    assert.match(fs.readFileSync(cacheFile, 'utf8'), /\/cached/, 'the URL is a key in the file');

    // 2) uplink goes away: shut the upstream server down and switch to offline mode
    await new Promise((r) => upstream.close(r));
    upstreamClosed = true;
    gw.setOfflineMode(true);
    assert.equal(gw.offlineStats().offlineMode, true);

    // 3) the same URL is answered from disk, marked offline + stale + ageMs
    const off = await a.fetchUrl(url);
    assert.equal(off.status, 200);
    assert.equal(off.offline, true, 'reply is marked offline');
    assert.equal(off.stale, true, 'reply is marked stale');
    assert.ok(typeof off.ageMs === 'number' && off.ageMs >= 0, 'age since the copy was stored is reported');
    assert.equal(off.body.toString('utf8'), 'أهلاً — صفحة محفوظة');
    assert.ok(gw.usage.offlineHits >= 1, 'offline hit counted in stats');

    // 4) a URL that was never cached fails fast with offline_miss
    await assert.rejects(() => a.fetchUrl(`http://site.example:${upPort}/never-seen`), /offline_miss/);

    // 5) a brand new Gateway instance reading the same file serves it too
    //    (the cache survives a station restart / power cut)
    //    (fresh station: new node identity, same cache file, offline mode)
    gw2 = new Gateway({
      identity: identityFor(213, 'gw-offline2'),
      name: 'gw-offline2',
      policy: { allowedHosts: ['site.example'], maxResponseBytes: 5000, rateLimitPerMinute: 1000 },
      fetchOpts: seams(upPort),
      options: fast,
      logger: silent(),
      offlineCacheFile: cacheFile,
    });
    gw2.setOfflineMode(true);
    await gw2.start({ host: '127.0.0.1', port: 0 });
    b = await makeNode({ seed: 214, name: 'b', options: fast });
    connect(b, gw2.node);
    const afterRestart = await fetchVia(b, gw2.node, url);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.offline, true, 'served offline after restart');
    assert.equal(afterRestart.body.toString('utf8'), 'أهلاً — صفحة محفوظة');
    await stopAll(gw2, a, b);
  } finally {
    if (!upstreamClosed) {
      await new Promise((r) => upstream.close(r));
    }
    await stopAll(gw, gw2, a);
    await stopAll(b);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('offline cache: gets only cached on GET, and offline info is exposed in gateway.info', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeweb-offline2-'));
  const cacheFile = path.join(dir, 'c.json');
  const upstream = await startUpstream();
  const upPort = upstream.address().port;
  const gw = new Gateway({
    identity: identityFor(215, 'gw-info'),
    name: 'gw-info',
    policy: { allowedHosts: ['site.example'], maxResponseBytes: 5000, rateLimitPerMinute: 1000 },
    fetchOpts: seams(upPort),
    options: fast,
    logger: silent(),
    offlineCacheFile: cacheFile,
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  const a = await makeNode({ seed: 216, name: 'a2', options: fast });
  connect(a, gw.node);
  try {
    await fetchVia(a, gw.node, `http://site.example:${upPort}/x`);
    const info = await a.request(gw.nodeId, { service: 'gateway.info', payload: {} });
    assert.ok(info.policy.offlineCache, 'gateway.info exposes offlineCache stats');
    assert.ok(info.policy.offlineCache.entries >= 1);
    assert.equal(typeof info.policy.offlineCache.maxBytes, 'number');
    // offline mode blocks dialling entirely
    gw.setOfflineMode(true);
    await assert.rejects(() => a.fetchUrl(`http://site.example:${upPort}/blocked`), /offline_miss/);
  } finally {
    try {
      await new Promise((r) => upstream.close(r));
    } catch {}
    await stopAll(gw, a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
