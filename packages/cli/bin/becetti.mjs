#!/usr/bin/env node
/**
 * becetti — command line interface for the Becetti Internet network.
 *
 *   becetti node       run a plain FUNP mesh node
 *   becetti gateway    run a FUNP gateway (mesh node + consensual HTTP egress)
 *   becetti station    run a FREEWEB station: mesh node + local CONNECT/SOCKS5
 *                      proxy + DNS forwarder (the device behind a Wi-Fi AP or a
 *                      phone's VPN points here; no app needed on the client)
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
  LanDiscovery,
  SiteHost,
  Rendezvous,
  Relay,
  createLogger,
  localAddresses,
  formatBytes,
  DEFAULT_GATEWAY_POLICY,
  PROTOCOL_VERSION,
  satProfile,
  createHubNetwork,
  SAT_HUB_WS_PORT,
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
  becetti node      [--port 46656] [--data-dir ~/.becetti] [--name NAME] [--peers host:port,...] [--web-port 46657]
                    [--site DIR] [--site-name NAME] [--no-discovery] [--discovery-port 46656]
  becetti gateway   [--port 46656] [--name NAME] [--peers ...] [--allowed-hosts a.com,b.com] [--rate-limit 120] [--web-port 8080]
                    [--cache-entries 64] [--cache-ttl 60000] [--no-discovery]
                    [--allow-tunnel] [--tunnel-ports 443,80] [--no-dns]
                    (--allow-tunnel lets a FREEWEB station serve real TLS browsers: CONNECT-style byte streams)
  becetti daemon    [--port 46656] [--name NAME] [--peers ...] [--local-port 46657] [--site DIR] [--site-name NAME] [--no-discovery]
  becetti station   [--port 46656] [--name NAME] [--peers ...] [--proxy-port 46661] [--dns-port 46662]
                    [--socks-port 46668] [--transparent-tls-port 46659] [--transparent-http-port 46660]
                    (FREEWEB station: mesh node + CONNECT/SOCKS5 proxies + transparent SNI/HTTP proxies + DNS forwarder)
  becetti relay     [--port 46656] [--name NAME] [--peers ...]  (relay + rendezvous mediator for NAT'd peers)
  becetti sat-relay [--port 46656] [--ws-port 46663] [--name NAME] [--peers ...] [--sat geo|leo]
                    (satellite hub: line-protocol listener for satellite modems + WS listener for local stations)
  becetti info      [--data-dir ~/.becetti]

Every command creates/reuses an Ed25519+X25519 identity in --data-dir.
Satellite links: add --sat geo|leo to node/gateway/station/relay/sat-relay to stretch
timers for a high-latency, metered satellite uplink (see docs/satellite.md).
LAN auto-discovery is ON by default (UDP multicast 239.255.66.66:46656); disable with --no-discovery.
Name records: "becetti names publish --name alice --site alice" / "becetti names resolve alice.becetti".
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

/** MeshNode options for `--sat geo|leo` (empty when no satellite profile is requested). */
function satOptions(args) {
  const name = args.sat && args.sat !== true ? String(args.sat) : null;
  return name ? satProfile(name) : {};
}

export async function runNode(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const { identity } = loadIdentity(dataDir, args.name || '');
  const { host, port } = parseListen(args);
  const logger = createLogger('becetti', { level: args.verbose ? 'debug' : 'info' });
  const sat = satOptions(args);

  const node = new MeshNode({ identity, name: args.name || '', logger, options: { ...sat } });
  await node.start({ host, port });
  if (args.sat && args.sat !== true) console.log(`satellite    : profile ${args.sat} (${satProfile(String(args.sat)).requestTimeoutMs} ms request timeout)`);

  const peers = parseList(args.peers);
  for (const p of peers) node.addPeer(p);
  const discovery = await attachDiscovery(node, args, logger);
  const siteHost = attachSiteHost(node, args, logger);
  const relayParts = args.relay ? attachRelay(node, args, logger) : null;

  console.log(`node id      : ${node.nodeId}`);
  console.log(`name         : ${node.name}`);
  console.log(`listening    : ${host}:${node.listeningPort}`);
  console.log(`local addrs  : ${localAddresses().map((a) => `${a.address}:${node.listeningPort}`).join(', ') || '(none)'}`);
  console.log(`peers        : ${peers.join(', ') || '(none)'}`);
  console.log(`data dir     : ${dataDir}`);

  if (discovery) console.log(`discovery    : on (udp multicast 239.255.66.66:${discovery.port})`);
  if (siteHost) console.log(`site hosted  : ${args['site-name'] || args.name || 'site'} -> ${path.resolve(args.site)}`);

  let web = null;
  if (args['web-port']) {
    try {
      web = await createUiServer({ node, host: args['web-host'] || '127.0.0.1', port: Number(args['web-port']), discovery, siteHost });
      console.log(`local ui+api : http://${web.host}:${web.port}  (web UI + JSON API + /proxy)`);
    } catch (err) {
      console.error(`could not start local ui: ${err.message}`);
    }
  }

  wireShutdown(async () => {
    if (web) await web.close();
    discovery?.stop();
    siteHost?.close();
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
    cacheMaxEntries: args['cache-entries'] !== undefined ? Number(args['cache-entries']) : DEFAULT_GATEWAY_POLICY.cacheMaxEntries,
    cacheTtlMs: args['cache-ttl'] !== undefined ? Number(args['cache-ttl']) : DEFAULT_GATEWAY_POLICY.cacheTtlMs,
    // Tunnels (CONNECT-style byte streams; required for a station serving a
    // browser that speaks TLS itself). OFF unless the operator opts in.
    allowTunnel: args['allow-tunnel'] === true || args['allow-tunnel'] === '1' || args['allow-tunnel'] === 'true',
    tunnelPorts: args['tunnel-ports'] ? parseList(args['tunnel-ports']) : DEFAULT_GATEWAY_POLICY.tunnelPorts,
    allowDns: args['no-dns'] ? false : DEFAULT_GATEWAY_POLICY.allowDns,
  };

  const gw = new Gateway({
    identity,
    logger,
    name: args.name || 'gateway',
    operator: args.operator || '',
    policyNote: args['policy-note'] || '',
    policy,
    options: satOptions(args),
  });
  await gw.start({ host, port });

  const peers = parseList(args.peers);
  for (const p of peers) gw.node.addPeer(p);
  const discovery = await attachDiscovery(gw.node, args, logger);

  console.log(`gateway id   : ${gw.nodeId}`);
  console.log(`listening    : ${host}:${gw.node.listeningPort}`);
  console.log(`peers        : ${peers.join(', ') || '(none)'}`);
  console.log(`policy       : allowedHosts=${allowedHosts.join(',') || '*'} rate=${policy.rateLimitPerMinute}/min maxBytes=${policy.maxResponseBytes}`);
  console.log(`tunnels      : ${policy.allowTunnel ? `ON ports=${policy.tunnelPorts.join(',')}` : 'off (pass --allow-tunnel to serve browsers via a station)'}`);
  console.log(`dns          : ${policy.allowDns ? 'on (gateway.dns)' : 'off'}`);

  let web = null;
  if (args['web-port'] !== '0') {
    const webPort = args['web-port'] !== undefined ? Number(args['web-port']) : 8080;
    const { startProxyServer } = await import('@becetti/funp-core');
    web = await startProxyServer({ host: args['web-host'] || '0.0.0.0', port: webPort, gateway: gw });
    console.log(`portal       : http://${args['web-host'] || '0.0.0.0'}:${web.port}  (local proxy: /proxy?url=...)`);
  }

  if (discovery) console.log(`discovery    : on (udp multicast 239.255.66.66:${discovery.port})`);
  console.log(`cache        : ${policy.cacheMaxEntries} entries, ttl ${policy.cacheTtlMs} ms`);

  wireShutdown(async () => {
    if (web) await web.close();
    discovery?.stop();
    await gw.stop();
  });
  printPeriodicStatus(gw.node);
  await new Promise(() => {});
}

export async function runStationCmd(args = {}) {
  const { runStation } = await import('../src/station.mjs');
  const station = await runStation(args, { loadIdentity });
  if (args.sat && args.sat !== true) console.log(`satellite      : profile ${args.sat} — tunnel/DNS timeouts stretched for high latency`);
  const discovery = await attachDiscovery(station.node, args, createLogger('station-disc', { level: args.verbose ? 'debug' : 'info' }));
  if (discovery) console.log(`discovery      : on (udp multicast 239.255.66.66:${discovery.port})`);
  wireShutdown(async () => {
    discovery?.stop();
    await station.stop();
  });
  printPeriodicStatus(station.node);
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
  const discovery = await attachDiscovery(node, args, logger);
  const siteHost = attachSiteHost(node, args, logger);
  if (args.relay) attachRelay(node, args, logger);

  const api = await createUiServer({ node, host: localHost, port: localPort, discovery, siteHost });
  console.log(`node id      : ${node.nodeId}`);
  console.log(`mesh port    : ${host}:${node.listeningPort}`);
  console.log(`local ui+api : http://${localHost}:${api.port}  (web UI + JSON API, loopback only)`);
  console.log(`peers        : ${peers.join(', ') || '(none)'}`);
  wireShutdown(async () => {
    await api.close();
    discovery?.stop();
    siteHost?.close();
    await node.stop();
  });
  printPeriodicStatus(node);
  await new Promise(() => {});
}

/**
 * `becetti relay` — a NAT-friendly relay + rendezvous mediator. It is a normal
 * mesh node with the `relay.send` and `rendezvous` services enabled.
 */
export async function runRelay(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const { identity } = loadIdentity(dataDir, args.name || 'relay');
  const { host, port } = parseListen(args);
  const logger = createLogger('becetti-relay', { level: args.verbose ? 'debug' : 'info' });
  const node = new MeshNode({ identity, name: args.name || 'relay', logger, options: satOptions(args) });
  await node.start({ host, port });
  const peers = parseList(args.peers);
  for (const p of peers) node.addPeer(p);
  const discovery = await attachDiscovery(node, args, logger);
  const { relay, rendezvous } = attachRelay(node, args, logger);
  console.log(`relay id     : ${node.nodeId}`);
  console.log(`listening    : ${host}:${node.listeningPort}`);
  console.log(`services     : relay.send, rendezvous, web (peers can punch through this node)`);
  wireShutdown(async () => {
    discovery?.stop();
    void relay;
    void rendezvous;
    await node.stop();
  });
  printPeriodicStatus(node);
  await new Promise(() => {});
}


/**
 * `becetti sat-relay` — the satellite hub.
 *
 * Listens for FUNP links over the **line protocol** (length-prefixed TCP) for
 * satellite clients (VSAT/LEO modem serial→TCP bridge, Iridium/Thuraya
 * adapter, DVB-S2 return channel shim) on `--port`, and for ordinary
 * WebSocket FUNP links on `--ws-port` so local stations/phones can attach to
 * the same node. Dials `--peers` (gateways/relays) over WebSocket.
 * Use `--sat geo` (600 ms RTT) or `--sat leo` (40 ms RTT) for the timers.
 */
export async function runSatRelay(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const { identity } = loadIdentity(dataDir, args.name || 'sat-relay');
  const { host, port } = parseListen(args);
  const wsPort = args['ws-port'] !== undefined ? Number(args['ws-port']) : SAT_HUB_WS_PORT;
  const logger = createLogger('becetti-sat', { level: args.verbose ? 'debug' : 'info' });
  // The hub sits BETWEEN satellite clients and gateways. Each direction has its
  // own latency: default to the LEO profile (the hub itself is normally on a
  // LAN/backhaul next to the modem). Pass `--sat geo` when the hub's own uplink
  // to the gateway is a GEO satellite too.
  const profile = args.sat && args.sat !== true ? String(args.sat) : 'leo';
  const options = satProfile(profile);
  const network = createHubNetwork({ wsPort, logger });
  const node = new MeshNode({ identity, name: args.name || 'sat-relay', network, options, logger });
  await node.start({ host, port });
  const peers = parseList(args.peers);
  for (const p of peers) node.addPeer(p);
  const { relay, rendezvous } = attachRelay(node, args, logger);
  console.log(`sat-relay id : ${node.nodeId}`);
  console.log(`line port    : ${host}:${node.listeningPort}  (length-prefixed FUNP links — satellite modems/clients)`);
  console.log(`ws port      : ${network.wsPort ? `${host}:${network.wsPort}` : 'unavailable'}  (ordinary FUNP WebSocket links — local stations)`);
  console.log(`uplink peers : ${peers.join(', ') || '(none — add --peers gateway:46656)'}`);
  console.log(`sat profile  : ${profile} (${options.requestTimeoutMs} ms request timeout, ${options.pingIntervalMs} ms ping, ${options.announceFloodIntervalMs} ms announce flood)`);
  console.log(`services     : relay.send, rendezvous  (hub relays traffic, it does not create bandwidth)`);
  wireShutdown(async () => {
    void relay;
    void rendezvous;
    await node.stop();
  });
  printPeriodicStatus(node);
  await new Promise(() => {});
}

/**
 * `becetti names publish|resolve|list` — BNS from the command line.
 * publish: create a signed name record and (if --peers given) flood it on the mesh.
 */
export async function runNames(args = {}) {
  const dataDir = args['data-dir'] || DEFAULT_DATA_DIR;
  const { identity } = loadIdentity(dataDir, args.name || '');
  const { host, port } = parseListen(args);
  const sub = args._[1] || 'list';
  const logger = createLogger('becetti-names', { level: args.quiet ? 'error' : 'info' });

  if (sub === 'list') {
    console.log(JSON.stringify({ nodeId: identity.nodeId, selfCertifying: (await import('@becetti/funp-core')).selfCertifyingName(identity.nodeId) }, null, 2));
    return;
  }
  if (sub === 'resolve') {
    const name = args.name || args._[2];
    if (!name) throw new Error('usage: becetti names resolve <name>');
    const node = new MeshNode({ identity, name: args.node || 'resolver', logger });
    await node.start({ host, port: 0 });
    for (const p of parseList(args.peers)) node.addPeer(p);
    const deadline = Date.now() + (args.timeout ? Number(args.timeout) : 6000);
    let resolved = node.names.resolve(name);
    while (!resolved && Date.now() < deadline) {
      await node.syncNames({ timeoutMs: 1200 }).catch(() => {});
      resolved = node.names.resolve(name, { nodes: [...node.topology.nodes.keys(), ...node.links.keys(), node.nodeId] });
      if (!resolved) await new Promise((r) => setTimeout(r, 400));
    }
    await node.stop();
    console.log(JSON.stringify({ name, resolved: resolved || null }, null, 2));
    if (!resolved) process.exitCode = 2;
    return;
  }
  if (sub === 'publish') {
    const name = args['name'] || args._[2];
    if (!name) throw new Error('usage: becetti names publish --name alice --site alice');
    const { createNameRecord } = await import('@becetti/funp-core');
    const rec = createNameRecord(identity, { name, site: args.site || undefined, services: ['web'] });
    const node = new MeshNode({ identity, name: args.node || 'publisher', logger });
    await node.start({ host, port: 0 });
    for (const p of parseList(args.peers)) node.addPeer(p);
    // Wait briefly for links, then publish; keep the node alive a moment so
    // the broadcast has time to be pushed to neighbours.
    const waitUntil = Date.now() + (args.wait ? Number(args.wait) : 2500);
    while (Date.now() < waitUntil && node.links.size === 0) await new Promise((r) => setTimeout(r, 100));
    await node.publishName(rec);
    await new Promise((r) => setTimeout(r, 800));
    await node.stop();
    console.log(JSON.stringify({ ok: true, record: rec }, null, 2));
    return;
  }
  throw new Error(`unknown names subcommand: ${sub} (use publish|resolve|list)`);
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

/**
 * Attach LAN auto-discovery to a node. Incoming beacons from unknown peers are
 * turned into peering attempts pinned to the announced nodeId.
 */
async function attachDiscovery(node, args, logger) {
  if (args['no-discovery']) return null;
  const discovery = new LanDiscovery({
    nodeId: node.nodeId,
    name: node.name,
    getPort: () => node.listeningPort,
    isLinked: (id) => node.links.has(id),
    onPeer: (peer) => {
      const address = `ws://${peer.host}:${peer.port}`;
      logger.info(`LAN discovery: found ${peer.name || peer.nodeId.slice(0, 8)} at ${address}`);
      node.addPeer(address, { pinNodeId: peer.nodeId, autoReconnect: true });
    },
    port: args['discovery-port'] ? Number(args['discovery-port']) : undefined,
    logger,
  });
  try {
    await discovery.start();
  } catch (err) {
    logger.warn(`LAN discovery unavailable: ${err.message}`);
    return null;
  }
  return discovery;
}

function attachSiteHost(node, args, logger) {
  if (!args.site) return null;
  const siteName = args['site-name'] || args.name || 'site';
  const host = new SiteHost({ node, sites: { [siteName]: { root: args.site, title: siteName } } });
  logger.info(`Becetti Web: serving ${args.site} as site "${siteName}"`);
  return host;
}

function attachRelay(node, args, logger) {
  const relay = new Relay(node);
  const rendezvous = new Rendezvous(node);
  logger.info('relay: relay.send + rendezvous coordination enabled');
  return { relay, rendezvous };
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
  const run = { node: runNode, gateway: runGateway, daemon: runDaemon, station: runStationCmd, relay: runRelay, 'sat-relay': runSatRelay, names: runNames, info: runInfo }[cmd];
  if (!run) {
    usage();
    process.exit(cmd ? 1 : 0);
  }
  run(args).catch((err) => {
    console.error(`fatal: ${err.stack || err.message}`);
    process.exit(1);
  });
}
