#!/usr/bin/env node
/**
 * tools/sim.mjs — spin up a local mesh for manual testing/demos.
 *
 *   node tools/sim.mjs --nodes 5 --gateway --port-base 41000
 *
 * Creates N nodes in a ring/chain, one gateway (mock upstream unless --real),
 * prints the web UI URL of every node, and keeps running until Ctrl+C.
 */
import http from 'node:http';
import { MeshNode, Gateway, Identity, createLogger } from '@becetti/funp-core';
import { createUiServer } from '../packages/cli/src/ui-server.mjs';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const has = (name) => args.includes('--' + name);

const N = Number(arg('nodes', 5));
const PORT_BASE = Number(arg('port-base', 41000));
const UI_BASE = Number(arg('ui-base', 42000));
const WITH_GATEWAY = has('gateway');
const REAL = has('real');
const ALLOWED = (arg('allowed-hosts', 'example.com')).split(',').filter(Boolean);
const log = createLogger('sim', { level: arg('log', 'warn') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mockUpstream = null;
if (WITH_GATEWAY && !REAL) {
  mockUpstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body><h1>Mock internet page</h1><p>Requested: ${req.url}</p><p>This is a local mock upstream used for demos (the gateway's SSRF guard is bypassed for 127.0.0.1 in sim mode only).</p></body></html>`);
  });
  await new Promise((resolve) => mockUpstream.listen(8080, '127.0.0.1', resolve));
  console.log('mock upstream listening on http://127.0.0.1:8080');
}

const nodes = [];
const uis = [];
const opts = { pingIntervalMs: 1000, announceIntervalMs: 2000, announceFloodIntervalMs: 6000, topoMaxAgeMs: 9000, requestTimeoutMs: 8000 };

try {
  for (let i = 0; i < N; i++) {
    const identity = Identity.fromSeed(Buffer.alloc(32, 200 + i), `sim-${i}`);
    let node;
    if (WITH_GATEWAY && i === N - 1) {
      const gw = new Gateway({
        identity,
        name: `sim-gw-${i}`,
        logger: log,
        policy: { allowedHosts: REAL ? ALLOWED : ['site.example'], rateLimitPerMinute: 600 },
        fetchOpts: REAL ? {} : { lookup: async () => [{ address: '127.0.0.1', family: 4 }], allowPrivate: (a) => a === '127.0.0.1' },
        options: opts,
      });
      await gw.start({ host: '127.0.0.1', port: PORT_BASE + i });
      node = gw.node;
      node._gw = gw;
    } else {
      node = new MeshNode({ identity, name: `sim-${i}`, logger: log, options: opts });
      await node.start({ host: '127.0.0.1', port: PORT_BASE + i });
    }
    nodes.push(node);
  }
  // ring topology: i connects to (i+1) % N
  for (let i = 0; i < N; i++) {
    const next = (i + 1) % N;
    if (next !== i) nodes[i].addPeer(`127.0.0.1:${PORT_BASE + next}`, { autoReconnect: false });
  }
  // every node gets a UI+API endpoint
  for (let i = 0; i < N; i++) {
    const ui = await createUiServer({ node: nodes[i], host: '127.0.0.1', port: UI_BASE + i });
    uis.push(ui);
  }
  await sleep(1500);
  console.log(`\n${N}-node ring mesh running (${WITH_GATEWAY ? (REAL ? 'real gateway' : 'mock gateway') : 'no gateway'})`);
  for (let i = 0; i < N; i++) {
    const st = nodes[i].status();
    console.log(`  node ${i}: id=${st.nodeId.slice(0, 8)}… links=${st.links.length} nodes=${st.topology.nodes.length} gateways=${st.gateways.length}  UI: http://127.0.0.1:${UI_BASE + i}`);
  }
  if (WITH_GATEWAY && !REAL) {
    console.log(`\nOpen any UI and try: http://site.example:8080/  (mock upstream)`);
  } else if (WITH_GATEWAY) {
    console.log(`\nOpen any UI and try: https://${ALLOWED[0] || 'example.com'}/`);
  }
  console.log('\nPress Ctrl+C to stop.');

  const shutdown = async () => {
    for (const ui of uis) await ui.close().catch(() => {});
    for (const n of nodes) {
      await n._gw?.stop().catch(() => {});
      await n.stop().catch(() => {});
    }
    await new Promise((r) => (mockUpstream ? mockUpstream.close(() => r()) : r()));
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise(() => {});
} catch (err) {
  console.error('sim failed:', err);
  for (const n of nodes) await n.stop().catch(() => {});
  if (mockUpstream) mockUpstream.close();
  process.exit(1);
}
