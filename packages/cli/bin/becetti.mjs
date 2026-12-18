#!/usr/bin/env node
/**
 * becetti — command line interface for the Becetti Internet network.
 *
 *   becetti node       run a plain FUNP mesh node
 *   becetti gateway    run a FUNP gateway (mesh node + consensual HTTP egress)
 *   becetti daemon     run a local node that connects to the mesh and exposes:
 *                        - local HTTP portal/proxy  (http://127.0.0.1:PORT)
 *                        - a local JSON API for apps (Electron shell, Android via
 *                          USB/ADB forward or LAN, scripts)
 *   becetti info       print identity & configuration summary
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  Identity,
  MeshNode,
  Gateway,
  createLogger,
  localAddresses,
  formatBytes,
  DEFAULT_GATEWAY_POLICY,
  PROTOCOL_VERSION,
} from '@becetti/funp-core';
import { daemonApi } from '../src/daemon.mjs';
import { createUiServer } from '../src/ui-server.mjs';

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.becetti');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}


/** Parse --listen host:port, --port N / N, --host H into {host, port}. */
function parseListen(args) {
  let host = args.host || '0.0.0.0';
  let port = args.port !== undefined ? Number(args.port) : 46656;
  if (args.listen && args.listen !== true) {
    const s = String(args.listen);
    const idx = s.lastIndexOf(':');
    if (idx > 0) {
      host = s.slice(0, idx);
      port = Number(s.slice(idx + 1));
    } else {
      port = Number(s);
    }
  }
  if (!Number.isFinite(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${args.port ?? args.listen}`);
  }
  return { host, port };
}

function usage() {
  console.log(`becetti — Becetti Internet (FUNP v${PROTOCOL_VERSION})

Usage:
  becetti node      [--port 46656] [--data-dir ~/.becetti] [--name NAME] [--peers host:port,host:port] [--web-port 46657]
  becetti gateway   [--port 46656] [--name NAME] [--peers ...] [--allowed-hosts a.com,b.com] [--rate-limit 120] [--web-port 8080] [--http-proxy-port 0]
  becetti daemon    [--port 46656] [--name NAME] [--peers ...] [--local-port 46657]
  becetti info      [--data-dir ~/.becetti]

Every command creates/reuses an Ed25519+X25519 identity in --data-dir.
`);
}

/**
 * Resolve or create the identity for the given data dir.
 */
export function loadIdentity(dataDir, name = '') {
  const file = path.join(dataDir, 'identity.json');
  const id = Identity.loadOrCreate(file, name);
  return { identity: id, file };
}

export async function runNode(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const { identity } = loadIdentity(dataDir, args.name || '');
  const { host, port } = parseListen(args);
  const logger = createLogger('becetti', { level: args.verbose ? 'debug' : 'info' });

  const node = new MeshNode({ identity, name: args.name || '', logger });
  await node.start({ host, port });

  const peers = parseList(args.peers);
  for (const p of peers) node.addPeer(p);

  console.log(`node id      : ${node.nodeId}`);
  console.log(`name         : ${node.name}`);
  console.log(`listening    : ${host}:${node.listeningPort}`);
  console.log(`local addrs  : ${localAddresses().map((a) => `${a.address}:${node.listeningPort}`).join(', ') || '(none)'}`);
  console.log(`peers        : ${peers.join(', ') || '(none)'}`);
  console.log(`data dir     : ${dataDir}`);

  let web = null;
  if (args['web-port']) {
    try {
      web = await createUiServer({ node, host: args['web-host'] || '127.0.0.1', port: Number(args['web-port']) });
      console.log(`local ui+api : http://${web.host}:${web.port}  (web UI + JSON API + /proxy)`);
    } catch (err) {
      console.error(`could not start local ui: ${err.message}`);
    }
  }

  wireShutdown(async () => {
    if (web) await web.close();
    await node.stop();
  });
  printPeriodicStatus(node);
  await new Promise(() => {});
}

export async function runGateway(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const { identity } = loadIdentity(dataDir, args.name || 'gateway');
  const { host, port } = parseListen(args);
  const logger = createLogger('becetti-gw', { level: args.verbose ? 'debug' : 'info' });
  const allowedHosts = parseList(args['allowed-hosts']);
  const blockedHosts = parseList(args['blocked-hosts']);
  const policy = {
    allowedHosts,
    blockedHosts,
    rateLimitPerMinute: args['rate-limit'] ? Number(args['rate-limit']) : DEFAULT_GATEWAY_POLICY.rateLimitPerMinute,
    maxResponseBytes: args['max-bytes'] ? Number(args['max-bytes']) : DEFAULT_GATEWAY_POLICY.maxResponseBytes,
  };

  const gw = new Gateway({
    identity,
    logger,
    name: args.name || 'gateway',
    operator: args.operator || '',
    policyNote: args['policy-note'] || '',
    policy,
  });
  await gw.start({ host, port });

  const peers = parseList(args.peers);
  for (const p of peers) gw.node.addPeer(p);

  console.log(`gateway id   : ${gw.nodeId}`);
  console.log(`listening    : ${host}:${gw.node.listeningPort}`);
  console.log(`peers        : ${peers.join(', ') || '(none)'}`);
  console.log(`policy       : allowedHosts=${allowedHosts.join(',') || '*'} rate=${policy.rateLimitPerMinute}/min maxBytes=${policy.maxResponseBytes}`);

  let web = null;
  if (args['web-port'] !== '0') {
    const webPort = args['web-port'] !== undefined ? Number(args['web-port']) : 8080;
    const { startProxyServer } = await import('@becetti/funp-core');
    web = await startProxyServer({ host: args['web-host'] || '0.0.0.0', port: webPort, gateway: gw });
    console.log(`portal       : http://${args['web-host'] || '0.0.0.0'}:${web.port}  (local proxy: /proxy?url=...)`);
  }

  wireShutdown(async () => {
    if (web) await web.close();
    await gw.stop();
  });
  printPeriodicStatus(gw.node);
  await new Promise(() => {});
}

export async function runDaemon(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const { identity } = loadIdentity(dataDir, args.name || '');
  const { host, port } = parseListen(args);
  const localPort = args['local-port'] !== undefined ? Number(args['local-port']) : 46657;
  const localHost = args['local-host'] || '127.0.0.1';
  const logger = createLogger('becetti', { level: args.verbose ? 'debug' : 'info' });

  const node = new MeshNode({ identity, name: args.name || '', logger });
  await node.start({ host, port });
  const peers = parseList(args.peers);
  for (const p of peers) node.addPeer(p);

  const api = await createUiServer({ node, host: localHost, port: localPort });
  console.log(`node id      : ${node.nodeId}`);
  console.log(`mesh port    : ${host}:${node.listeningPort}`);
  console.log(`local ui+api : http://${localHost}:${api.port}  (web UI + JSON API, loopback only)`);
  console.log(`peers        : ${peers.join(', ') || '(none)'}`);
  wireShutdown(async () => {
    await api.close();
    await node.stop();
  });
  printPeriodicStatus(node);
  await new Promise(() => {});
}

export async function runInfo(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const file = path.join(dataDir, 'identity.json');
  if (!fs.existsSync(file)) {
    console.log(`no identity yet at ${file}. Run "becetti node" to create one.`);
    return;
  }
  const id = Identity.loadOrCreate(file);
  console.log(JSON.stringify({ dataDir, file, nodeId: id.nodeId, label: id.label, x25519: id.x25519.pub.toString('base64url') }, null, 2));
}

function parseList(v) {
  if (!v || v === true) return [];
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function wireShutdown(fn) {
  let stopping = false;
  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${sig} received, stopping…`);
    try {
      await fn();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function printPeriodicStatus(node) {
  const timer = setInterval(() => {
    const st = node.stats();
    const links = st.links;
    const nodes = node.topology.nodes.size;
    const gws = node.gateways().length;
    console.log(
      `[status] links=${links} nodes=${nodes} gateways=${gws} rtt=${Math.round(st.rttMs)}ms sent=${st.packetsSent} recv=${st.packetsReceived} fwd=${st.packetsForwarded} ok=${st.requestsOk} fail=${st.requestsFailed} bytesOut=${formatBytes(st.bytesSent)}`,
    );
  }, 10000);
  if (timer.unref) timer.unref();
  return timer;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const run = { node: runNode, gateway: runGateway, daemon: runDaemon, info: runInfo }[cmd];
  if (!run) {
    usage();
    process.exit(cmd ? 1 : 0);
  }
  run(args).catch((err) => {
    console.error(`fatal: ${err.stack || err.message}`);
    process.exit(1);
  });
}
