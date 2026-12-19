#!/usr/bin/env node
/**
 * tools/demo.mjs — one-process live demo of Becetti Internet.
 *
 * Starts:
 *   - a mock "internet" HTTP server on 127.0.0.1:8080 (so the browser tab has
 *     something to fetch even when the sandbox has no outbound internet),
 *   - a FUNP gateway node (shares its connection through the mesh),
 *   - a FUNP user node that connects to the gateway and serves the web UI,
 *   - one transit node in between (user -> transit -> gateway) to exercise
 *     multi-hop routing.
 *
 * ⚠️ DEMO ONLY: the gateway's SSRF guard is relaxed solely to allow fetching the
 * local mock upstream (127.0.0.1:8080). Real gateways keep full SSRF protection.
 *
 *   node tools/demo.mjs [--ui-port 5173] [--host 0.0.0.0]
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MeshNode, Gateway, Identity, SiteHost, LanDiscovery, createNameRecord, createLogger } from '@becetti/funp-core';
import { createUiServer } from '../packages/cli/src/ui-server.mjs';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const UI_PORT = Number(arg('ui-port', 5173));
const HOST = arg('host', '0.0.0.0');

const log = createLogger('demo', { level: arg('log', 'warn') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const here = path.dirname(fileURLToPath(import.meta.url));
const DEMO_SITE = arg('site-dir', path.resolve(here, '../apps/demo-site'));

// 1) mock internet
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/news') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Tahoma,sans-serif;padding:24px;line-height:1.8}h1{color:#1d4ed8}</style></head><body>
      <h1>صفحة ويب تجريبية عبر Becetti Internet</h1>
      <p>وصلت هذه الصفحة من «الإنترنت الوهمي» (127.0.0.1:8080) إلى البوابة، ثم عبر شبكة FUNP المشفّرة (3 عقد: مستخدم ← عبور ← بوابة) إلى المتصفح.</p>
      <ul><li>الاتصال بين العقد: Noise XX + ChaCha20-Poly1305</li><li>الحزم: موقّعة من المصدر ولكل قفزة</li><li>المسار: محسوب تلقائياً (Dijkstra + إعلانات link-state)</li></ul>
      <p><small>جرّب أيضاً: ../../ (الصفحة الرئيسية) و /data (JSON)</small></p></body></html>`);
    return;
  }
  if (url.pathname === '/data') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ service: 'mock-internet', time: new Date().toISOString(), items: [1, 2, 3, 4, 5] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Tahoma,sans-serif;padding:24px;line-height:1.8}</style></head><body>
    <h1>مرحباً من الإنترنت التجريبي</h1>
    <p>هذه الصفحة يقدّمها خادم وهمي على 127.0.0.1:8080 عبر بوابة FUNP.</p>
    <p><a href="/news">صفحة أخبار</a> · <a href="/data">بيانات JSON</a></p></body></html>`);
});
await new Promise((resolve) => mock.listen(8080, '127.0.0.1', resolve));

const opts = { pingIntervalMs: 1000, announceIntervalMs: 2000, announceFloodIntervalMs: 6000, topoMaxAgeMs: 10000, requestTimeoutMs: 8000, routeDiscoveryTimeoutMs: 3000 };

// 2) gateways — three authorized exit gateways sharing three distinct
//    "internet sources" (all served by the local mock upstream, which tags each
//    response with an X-Demo-Source header so the UI can show which exit served
//    the request). This is the "redistribute multiple uplinks" model.
const GATEWAYS = [
  { seed: 1, name: 'demo-gateway', source: 'source-A' },
  { seed: 4, name: 'demo-gateway-b', source: 'source-B' },
  { seed: 5, name: 'demo-gateway-c', source: 'source-C' },
];
const gateways = [];
for (const spec of GATEWAYS) {
  const gw = new Gateway({
    identity: Identity.fromSeed(Buffer.alloc(32, spec.seed), spec.name),
    name: spec.name,
    operator: 'Becetti Internet demo',
    policyNote: `Demo gateway (${spec.source}) serving the local mock internet only`,
    policy: { allowedHosts: ['site.example', '127.0.0.1'], rateLimitPerMinute: 600, maxResponseBytes: 4 * 1024 * 1024, probeIntervalMs: 0 },
    // DEMO ONLY seam: allows the local mock upstream. Not used in production.
    fetchOpts: { lookup: async (h) => [{ address: '127.0.0.1', family: 4 }], allowPrivate: (a) => a === '127.0.0.1' },
    options: opts,
    logger: log,
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  gateways.push(gw);
}
const gw = gateways[0];

// 3) transit node — links to every gateway (the FREEWEB core hub)
const transit = new MeshNode({ identity: Identity.fromSeed(Buffer.alloc(32, 2), 'demo-transit'), name: 'demo-transit', options: opts, logger: log });
await transit.start({ host: '127.0.0.1', port: 0 });
for (const g of gateways) transit.addPeer(`127.0.0.1:${g.node.listeningPort}`, { autoReconnect: true });

// 4) user node + UI
const user = new MeshNode({ identity: Identity.fromSeed(Buffer.alloc(32, 3), 'demo-user'), name: 'demo-user', options: opts, logger: log });
await user.start({ host: '127.0.0.1', port: 0 });
user.addPeer(`127.0.0.1:${transit.listeningPort}`, { autoReconnect: true });

// 5) Becetti Web: the transit node hosts a static site (`welcome.becetti`).
//    The name record is signed by the transit node's identity and published on
//    the mesh; the user node resolves it and fetches pages in-mesh — no public
//    internet involved.
const siteHost = new SiteHost({ node: transit, sites: { welcome: { root: DEMO_SITE, title: 'Becetti Internet demo site' } } });
const welcomeRecord = createNameRecord(transit.identity, { name: 'welcome', site: 'welcome', services: ['web'], seq: 1 });
await sleep(1200); // let the transit <-> gateway link establish first
await transit.publishName(welcomeRecord);

// 6) LAN discovery (UDP multicast). It is harmless in a container; on a real
//    LAN it lets other Becetti nodes find these nodes automatically.
const discovery = new LanDiscovery({
  nodeId: user.nodeId,
  name: user.name,
  getPort: () => user.listeningPort,
  isLinked: (id) => user.links.has(id),
  onPeer: (peer) => user.addPeer(`ws://${peer.host}:${peer.port}`, { pinNodeId: peer.nodeId, autoReconnect: true }),
  logger: log,
});
await discovery.start().catch(() => {});

// helpful alias for the browser: "http://site.example:8080/x" isn't reachable from
// the browser tab, so /api/fetch accepts a demo shortcut URL "http://site.example/..."
// (gateway rewrites site.example -> 127.0.0.1:8080 only in this demo process).
const ui = await createUiServer({ node: user, host: HOST, port: UI_PORT, discovery, siteHost });

await sleep(1800);
const st = user.status();
console.log(`\nBecetti Internet DEMO running`);
console.log(`  gateways: ${gateways.map((g, i) => `${g.node.name}(${GATEWAYS[i].source}) ${g.nodeId.slice(0, 8)}…`).join(' | ')}`);
console.log(`  transit : ${transit.nodeId.slice(0, 8)}…`);
console.log(`  user    : ${user.nodeId.slice(0, 8)}…  links=${st.links.length} nodes=${st.topology.nodes.length} gateways=${st.gateways.length}`);
console.log(`  site    : welcome.becetti hosted on ${transit.nodeId.slice(0, 8)}…  (in-mesh Becetti Web)`);
console.log(`  UI      : http://${HOST}:${ui.port}   (tabs: الشبكة · المتصفح · البوابات · شبكتنا · العقد)\n`);

const shutdown = async () => {
  await ui.close().catch(() => {});
  discovery.stop();
  siteHost.close();
  await user.stop().catch(() => {});
  await transit.stop().catch(() => {});
  for (const g of gateways) await g.stop().catch(() => {});
  await new Promise((r) => mock.close(() => r()));
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
await new Promise(() => {});
