/**
 * Test helpers for FUNP engine tests.
 */
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { createLogger } from '../src/util.mjs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 25, label = 'condition' } = {}) {
  const start = Date.now();
  let lastErr = null;
  for (;;) {
    try {
      const v = await predicate();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout waiting for ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
    }
    await sleep(intervalMs);
  }
}

export function identityFor(seedByte, label = '') {
  return Identity.fromSeed(Buffer.alloc(32, seedByte), label);
}

export function quietLogger(level = process.env.FUNP_TEST_LOG || 'silent') {
  return createLogger('test', { level });
}

/** Create a MeshNode bound to 127.0.0.1 on an ephemeral port. */
export async function makeNode({ seed, name, options = {}, network = null, gateway = null }) {
  const identity = identityFor(seed, name);
  const node = new MeshNode({
    identity,
    name,
    network,
    options: { pingIntervalMs: 400, announceIntervalMs: 600, announceFloodIntervalMs: 1800, topoMaxAgeMs: 4000, routeDiscoveryTimeoutMs: 2500, requestTimeoutMs: 5000, reconnectBaseMs: 120, reconnectMaxMs: 400, ...options },
    logger: quietLogger(),
    gateway,
  });
  await node.start({ host: '127.0.0.1', port: 0 });
  return node;
}

export async function makeGateway({ seed, name = 'gw', policy = {}, options = {} }) {
  const identity = identityFor(seed, name);
  const gw = new Gateway({
    identity,
    name,
    policy,
    options: { pingIntervalMs: 400, announceIntervalMs: 600, announceFloodIntervalMs: 1800, topoMaxAgeMs: 4000, routeDiscoveryTimeoutMs: 2500, requestTimeoutMs: 5000, reconnectBaseMs: 120, reconnectMaxMs: 400, ...options },
    logger: quietLogger(),
  });
  await gw.start({ host: '127.0.0.1', port: 0 });
  return gw;
}

/** Connect a -> b (dial from a). */
export function connect(a, b) {
  a.addPeer(`127.0.0.1:${b.listeningPort}`, { autoReconnect: false });
}

/** Wait until every node in `nodes` sees all other nodes... or at least the given pairs are linked. */
export async function waitLinks(nodes, expectedLinks, timeoutMs = 6000) {
  await waitFor(
    () => nodes.every((n) => n.status().links.length >= expectedLinks[n.nodeId]),
    { timeoutMs, label: 'links' },
  );
}

export async function stopAll(...things) {
  for (const t of things) {
    try {
      if (t && typeof t.stop === 'function') await t.stop();
    } catch {}
  }
}
