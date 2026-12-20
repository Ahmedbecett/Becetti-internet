/**
 * FREEWEB Station — turns a node into a Wi-Fi-side gateway for a place.
 *
 * On a Raspberry Pi / Linux box the station runs:
 *
 *   1. a FUNP mesh node (one link out to the mesh / a hub / a gateway),
 *   2. a local HTTP CONNECT proxy on 127.0.0.1:46658 (browsers' "proxy" setting),
 *   3. a local SOCKS5 proxy on 127.0.0.1:46658 (same port, protocol sniffed) —
 *      so any app that speaks SOCKS (or Telegram/Firefox) works too,
 *   4. a DNS forwarder on 127.0.0.1:46659 (UDP+TCP DNS over the mesh),
 *   5. a plain HTTP URL fetcher on 127.0.0.1:46660 for `GET /fetch?url=` (debug).
 *
 * `deploy/station/setup.sh` wires the OS to it: hostapd (Wi-Fi AP), dnsmasq
 * (hands the station's DNS to clients), nftables (redirect tcp/80,443 to the
 * local proxy), systemd unit. Phones on that Wi-Fi then need NO app at all.
 *
 * Everything in this file can also run on a laptop for testing:
 *   becetti station --peers <gateway>:46656 --data-dir /tmp/station
 */
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import { MeshNode, Identity, MeshDnsResolver, startDnsForwarder, parseBecettiUrl, createLogger, satProfile, parseDirectory, COMMUNITY_NETWORKS, DIRECTORY_PATH, createLineNetwork, LineNetwork } from '@becetti/funp-core';

const DEFAULT_PROXY_PORT = 46661;
const DEFAULT_DNS_PORT = 46662;
const DEFAULT_TLS_TRANSPARENT_PORT = 46659;
const DEFAULT_HTTP_TRANSPARENT_PORT = 46660;

/** Parse "host:port" (default port 443 for CONNECT). */
function parseHostPort(authority, defaultPort = 443) {
  const a = String(authority || '').trim();
  // IPv6 literal: [::1]:443
  const m6 = a.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (m6) return { host: m6[1], port: Number(m6[2] || defaultPort) };
  const i = a.lastIndexOf(':');
  if (i < 0) return { host: a, port: defaultPort };
  return { host: a.slice(0, i), port: Number(a.slice(i + 1) || defaultPort) };
}

/**
 * Bridge a mesh tunnel to a local TCP socket (both directions).
 * Returns a promise that resolves when either side closes.
 */
function bridgeTunnel(tunnel, socket) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (reason) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch {}
      try {
        tunnel.destroy(reason);
      } catch {}
      resolve();
    };
    tunnel.on('data', (d) => {
      if (socket.destroyed) return;
      if (!socket.write(d)) {
        // local backpressure: tunnel.window naturally bounds remote side
      }
    });
    tunnel.on('close', ({ reason } = {}) => finish(reason || 'tunnel closed'));
    tunnel.on('error', (e) => finish(`tunnel error: ${e.message}`));
    socket.on('data', (d) => {
      if (tunnel.closed) return;
      tunnel.write(d);
    });
    socket.on('close', () => {
      // half-close: tell remote to stop sending; keep reading broker side till tunnel closes
      try {
        tunnel.end?.();
      } catch {}
      finish('socket closed');
    });
    socket.on('error', (e) => finish(`socket error: ${e.message}`));
  });
}

/**
 * Local HTTP proxy server supporting:
 *   - CONNECT host:port  -> tunnel through the mesh (method used for https://)
 *   - absolute-form GET http://host/path -> fetch through the mesh (HTTP proxy)
 *   - GET /__station      -> JSON status
 */
export async function startStationProxy({ node, host = '127.0.0.1', port = 0, allowFetch = true, tunnelTimeoutMs = 12000, directory = null, logger = null } = {}) {
  const log = logger || createLogger('station-proxy', { level: 'warn' });
  const stats = { connect: 0, connectOk: 0, connectFail: 0, httpFetch: 0, bytesUp: 0, bytesDown: 0, active: 0, dns: 0 };
  const activeTunnels = new Set();

  const server = http.createServer(async (req, res) => {
    try {
      if (req.url && /^https?:\/\//i.test(req.url)) {
        // Absolute-form request through an HTTP proxy: GET http://example.com/
        stats.httpFetch++;
        const target = req.url;
        let r;
        if (parseBecettiUrl(target)) {
          throw new Error('becetti names are not reachable through an HTTP proxy; use the in-app browser');
        }
        r = await node.fetchUrl(target, { timeoutMs: 25000 });
        res.writeHead(r.status, {
          'content-type': r.headers['content-type'] || 'application/octet-stream',
          'content-length': r.body.length,
          'x-becetti-via': r.via || '',
        });
        res.end(r.body);
        return;
      }
      if (req.url === DIRECTORY_PATH || req.url === '/directory') {
        // Portable gateway list for clients: the operator's own entries plus
        // the community-network catalogue (links only, no invented hosts).
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify(
            {
              directory: 1,
              station: node.name,
              nodeId: node.nodeId,
              entries: directory && directory.entries ? directory.entries : [],
              communityNetworks: COMMUNITY_NETWORKS,
              note: 'Share this JSON (or the line format) with anyone; each entry is an authorised gateway its operator published.',
            },
            null,
            2,
          ),
        );
        return;
      }
      if (req.url === '/__station' || req.url === '/') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify(
            {
              station: true,
              nodeId: node.nodeId,
              links: node.links.size,
              gateways: node.gatewayDescriptions().map((g) => ({ nodeId: g.nodeId, name: g.info?.name, score: Math.round(g.score * 100) / 100, healthy: g.health.ok })),
              stats,
              proxy: `${host}:${proxyPort}`,
              dns: `${host}:${dnsPort}`,
            },
            null,
            2,
          ),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('FREEWEB station proxy\n\nThis is a forward proxy (CONNECT host:port). Configure your browser or OS to use it as an HTTP proxy; then open https://example.com and the traffic is tunnelled through the FUNP mesh.\n');
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`station proxy error: ${err.message}\n`);
      } else res.end();
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    stats.connect++;
    stats.active++;
    let tunnel;
    try {
      const { host: targetHost, port: targetPort } = parseHostPort(req.url, 443);
      tunnel = await node.openTunnel(targetHost, targetPort, { timeoutMs: tunnelTimeoutMs });
      stats.connectOk++;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      activeTunnels.add(tunnel);
      if (head && head.length) tunnel.write(head);
      tunnel.on('data', (d) => {
        stats.bytesDown += d.length;
      });
      clientSocket.on('data', (d) => {
        stats.bytesUp += d.length;
      });
      await bridgeTunnel(tunnel, clientSocket);
    } catch (err) {
      stats.connectFail++;
      log.warn(`CONNECT ${req.url} failed: ${err.message}`);
      try {
        clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\n\r\n`);
        clientSocket.destroy();
      } catch {}
    } finally {
      stats.active = Math.max(0, stats.active - 1);
      if (tunnel) activeTunnels.delete(tunnel);
    }
  });

  // CONNECT requests arrive via the 'connect' event; regular http requests via request handler.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const proxyPort = addr.port;
  let dnsPort = 0;
  return {
    server,
    host: addr.address,
    port: proxyPort,
    stats,
    activeTunnels,
    setDnsPort(p) {
      dnsPort = p;
    },
    close: () =>
      new Promise((resolve) => {
        for (const t of activeTunnels) {
          try {
            t.destroy('station stopping');
          } catch {}
        }
        server.close(() => resolve());
      }),
  };
}

/**
 * Parse the TLS SNI hostname from a TLS ClientHello buffer.
 * Returns null when the buffer is not (yet) a complete-enough ClientHello.
 * Throws with `needMore` when the buffer is a valid prefix but truncated.
 */
export function parseSni(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return null;
  if (buf[0] !== 0x16) return null; // not a TLS handshake record
  const recLen = buf.readUInt16BE(3);
  if (buf.length < 5 + recLen) return null; // wait for more
  // Handshake header: type(1)=ClientHello(1), length(3)
  if (buf[5] !== 0x01) return null;
  let off = 5 + 4; // record header + handshake header
  if (off + 2 + 32 > buf.length) return null;
  off += 2; // client_version
  off += 32; // random
  if (off >= buf.length) return null;
  const sidLen = buf[off];
  off += 1 + sidLen;
  if (off + 2 > buf.length) return null;
  const csLen = buf.readUInt16BE(off);
  off += 2 + csLen;
  if (off >= buf.length) return null;
  const cmLen = buf[off];
  off += 1 + cmLen;
  if (off + 2 > buf.length) return null;
  const extLen = buf.readUInt16BE(off);
  off += 2;
  const end = Math.min(off + extLen, buf.length);
  while (off + 4 <= end) {
    const type = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    off += 4;
    if (off + len > end) break;
    if (type === 0x0000) {
      // server_name extension: list length(2), name type(1)=host_name(0), name length(2), name
      let p = off + 2;
      if (p + 3 <= off + len) {
        const nameType = buf[p];
        const nameLen = buf.readUInt16BE(p + 1);
        if (nameType === 0 && p + 3 + nameLen <= off + len) {
          return buf.subarray(p + 3, p + 3 + nameLen).toString('ascii').toLowerCase();
        }
      }
      return null;
    }
    off += len;
  }
  return null;
}

/** Find the Host header in a plain HTTP request head (origin-form, as sent by a browser). */
export function parseHttpHost(buf) {
  const text = buf.toString('latin1');
  const m = text.match(/^(GET|POST|HEAD|PUT|DELETE|OPTIONS|PATCH)\s+(\S+)\s+HTTP\/1\.[01]\r\n/i);
  if (!m) return null;
  const portMatch = text.match(/\r\nhost:\s*([^:\r\n]+)(?::(\d+))?/i);
  if (!portMatch) return null;
  return { method: m[1].toUpperCase(), path: m[2], host: portMatch[1].trim().toLowerCase(), port: Number(portMatch[2] || 80) };
}

/**
 * Transparent proxies (what nftables `redirect` points at):
 *   - `tlsPort` accepts a TLS ClientHello, reads SNI, opens a mesh tunnel to
 *     SNI:443 and forwards the ClientHello itself into the tunnel — TLS stays
 *     end-to-end between the client and the real server (no MITM).
 *   - `httpPort` accepts plain HTTP, reads Host, tunnels to host:80 and
 *     forwards the request unchanged.
 *
 * This is what lets a phone with NO proxy setting (just Wi-Fi to the station)
 * open https://example.com normally.
 */
export async function startTransparentProxy({ node, host = '127.0.0.1', tlsPort = 0, httpPort = 0, tlsTargetPort = 443, httpTargetPortDefault = 80, tunnelTimeoutMs = 12000, logger = null } = {}) {
  const log = logger || createLogger('station-transparent', { level: 'warn' });
  const stats = { tlsConnections: 0, tlsOk: 0, tlsFail: 0, tlsNoSni: 0, httpRequests: 0, httpOk: 0, httpFail: 0, bytesUp: 0, bytesDown: 0 };

  const makeServer = (kind) =>
    net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      const timeout = setTimeout(() => {
        if (!buf.length) socket.destroy();
      }, 15000);
      const onData = async (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length > 64 * 1024) {
          clearTimeout(timeout);
          socket.destroy();
          return;
        }
        let target = null;
        if (kind === 'tls') {
          if (buf.length >= 1 && buf[0] !== 0x16) {
            // not TLS: could be plain HTTP sent to 443 (rare) or garbage
            clearTimeout(timeout);
            stats.tlsFail++;
            socket.destroy();
            return;
          }
          const sni = parseSni(buf);
          if (sni === null) return; // need more bytes
          if (!sni) {
            clearTimeout(timeout);
            stats.tlsNoSni++;
            socket.destroy();
            return;
          }
          target = { host: sni, port: tlsTargetPort };
        } else {
          const h = parseHttpHost(buf);
          if (!h) {
            // maybe not complete yet
            if (buf.length < 8 && buf.toString('latin1').startsWith('CONNECT')) return;
            if (buf.length > 4096) {
              clearTimeout(timeout);
              stats.httpFail++;
              socket.destroy();
            }
            return;
          }
          target = { host: h.host, port: h.port || httpTargetPortDefault };
        }
        clearTimeout(timeout);
        socket.removeListener('data', onData);
        socket.pause();
        if (kind === 'tls') stats.tlsConnections++;
        else stats.httpRequests++;
        let tunnel;
        try {
          tunnel = await node.openTunnel(target.host, target.port, { timeoutMs: tunnelTimeoutMs });
        } catch (err) {
          log.warn(`transparent ${kind} ${target.host}:${target.port} failed: ${err.message}`);
          if (kind === 'tls') stats.tlsFail++;
          else stats.httpFail++;
          try {
            socket.destroy();
          } catch {}
          return;
        }
        if (kind === 'tls') stats.tlsOk++;
        else stats.httpOk++;
        // forward the bytes we already read (ClientHello / request)
        tunnel.write(buf);
        stats.bytesUp += buf.length;
        socket.resume();
        await bridgeTunnel(tunnel, socket);
      };
      socket.on('data', (d) => {
        if (topicDone) return;
        onData(d);
      });
      let topicDone = false;
      socket.on('close', () => {
        topicDone = true;
        clearTimeout(timeout);
      });
      socket.on('error', () => {});
    });

  const tlsServer = makeServer('tls');
  const httpServer = makeServer('http');
  await new Promise((r, j) => {
    tlsServer.once('error', j);
    tlsServer.listen(tlsPort, host, r);
  });
  await new Promise((r, j) => {
    httpServer.once('error', j);
    httpServer.listen(httpPort, host, r);
  });
  return {
    host,
    tlsPort: tlsServer.address().port,
    httpPort: httpServer.address().port,
    stats,
    close: async () => {
      await new Promise((r) => tlsServer.close(() => r()));
      await new Promise((r) => httpServer.close(() => r()));
    },
  };
}

/**
 * A tiny SOCKS5 server (no auth, CONNECT only) that tunnels through the mesh.
 * Lets apps that speak SOCKS5 (Telegram, many browsers) use the station.
 */
export async function startSocks5({ node, host = '127.0.0.1', port = 0, tunnelTimeoutMs = 12000, logger = null } = {}) {
  const log = logger || createLogger('station-socks', { level: 'warn' });
  const stats = { connects: 0, ok: 0, fail: 0 };
  const server = net.createServer((socket) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    const onData = async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        if (stage === 0) {
          // greeting: VER NMETHODS METHODS...
          if (buf.length < 2 || buf.length < 2 + buf[1]) return;
          const n = buf[1];
          buf = buf.subarray(2 + n);
          socket.write(Buffer.from([0x05, 0x00])); // no auth
          stage = 1;
        }
        if (stage === 1) {
          // request: VER CMD RSV ATYP DST.ADDR DST.PORT
          if (buf.length < 4) return;
          const ver = buf[0];
          const cmd = buf[1];
          const atyp = buf[3];
          let need = 4;
          let host = '';
          if (atyp === 1) need += 4;
          else if (atyp === 3) {
            if (buf.length < 5) return;
            need += 1 + buf[4];
          } else if (atyp === 4) need += 16;
          else {
            socket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          if (buf.length < need + 2) return;
          if (atyp === 1) host = [...buf.subarray(4, 8)].join('.');
          else if (atyp === 3) host = buf.subarray(5, 5 + buf[4]).toString('utf8');
          else {
            const parts = [];
            for (let i = 0; i < 8; i++) parts.push(buf.readUInt16BE(4 + i * 2).toString(16));
            host = parts.join(':');
          }
          const targetPort = buf.readUInt16BE(need);
          buf = buf.subarray(need + 2);
          stage = 2;
          socket.removeListener('data', onData);
          if (ver !== 5 || cmd !== 1) {
            socket.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          stats.connects++;
          try {
            const tunnel = await node.openTunnel(host, targetPort, { timeoutMs: tunnelTimeoutMs });
            stats.ok++;
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            if (buf.length) tunnel.write(buf);
            await bridgeTunnel(tunnel, socket);
          } catch (err) {
            stats.fail++;
            log.warn(`SOCKS5 ${host}:${targetPort} failed: ${err.message}`);
            try {
              socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            } catch {}
          }
        }
      } catch (err) {
        try {
          socket.destroy();
        } catch {}
      }
    };
    socket.on('data', onData);
    socket.on('error', () => {});
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  return { server, host: addr.address, port: addr.port, stats, close: () => new Promise((r) => server.close(() => r())) };
}

/**
 * Run a complete FREEWEB station: mesh node + proxy + (SOCKS5 optional) + DNS.
 * @param {object} args CLI-style arguments
 */
export async function runStation(args = {}, { loadIdentity } = {}) {
  const dataDir = args['data-dir'] || `${process.env.HOME || '.'}/.becetti`;
  const logger = createLogger('station', { level: args.verbose ? 'debug' : 'info' });
  const identity = loadIdentity
    ? loadIdentity(dataDir, args.name || 'station').identity
    : Identity.loadOrCreate(`${dataDir}/identity.json`, args.name || 'station');

  const satName = args.sat && args.sat !== true ? String(args.sat) : null;
  const sat = satName ? satProfile(satName) : {};
  const tunnelTimeoutMs = satName === 'geo' ? 40000 : satName === 'leo' ? 20000 : 12000;
  const options = {
    pingIntervalMs: 1500,
    announceIntervalMs: 2000,
    announceFloodIntervalMs: 6000,
    topoMaxAgeMs: 20000,
    requestTimeoutMs: 15000,
    reconnectBaseMs: 300,
    reconnectMaxMs: 5000,
    ...(args['fast'] ? { pingIntervalMs: 400, announceIntervalMs: 600, announceFloodIntervalMs: 1800, topoMaxAgeMs: 8000 } : {}),
    ...sat,
  };
  // `--lines host:port,host:port` dials satellite/line peers (the sat-bridge or
  // a remote modem) in ADDITION to the ordinary WebSocket mesh. The FUNP engine
  // accepts extra line peers through its linePeers option; see MeshNode docs.
  const linePeers = String(args.lines || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const node = new MeshNode({ identity, name: args.name || 'station', options, logger });
  await node.start({ host: args.host || '0.0.0.0', port: args.port !== undefined ? Number(args.port) : 46656 });

  const peers = String(args.peers || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of peers) node.addPeer(p);
  // Satellite/line peers (`--lines host:port,…`): the engine dials `line://`
  // addresses with the length-prefixed FUNP line protocol (serial bridge,
  // satellite hub, modem TCP port).
  for (const lp of linePeers) node.addPeer(lp.startsWith('line://') ? lp : `line://${lp}`);

  const proxyHost = args['proxy-host'] || '127.0.0.1';
  const proxyPortWant = args['proxy-port'] !== undefined ? Number(args['proxy-port']) : args['fast'] ? 0 : DEFAULT_PROXY_PORT;
  // Optional gateway directory (JSON or line format) served on /__directory.
  let directory = { entries: [], errors: [] };
  if (args.directory) {
    const fs = await import('node:fs');
    try {
      directory = parseDirectory(fs.readFileSync(String(args.directory), 'utf8'));
    } catch (err) {
      logger.warn(`directory file ${args.directory}: ${err.message}`);
    }
  }
  const proxy = await startStationProxy({ node, host: proxyHost, port: proxyPortWant, tunnelTimeoutMs, directory, logger });
  const socksPortWant = args['socks-port'] !== undefined ? Number(args['socks-port']) : args['fast'] ? 0 : 46668;
  const socks = await startSocks5({ node, host: proxyHost, port: socksPortWant, tunnelTimeoutMs, logger });
  const resolver = new MeshDnsResolver({ node, timeoutMs: 4000 });
  const dnsHost = args['dns-host'] || '127.0.0.1';
  const dnsPortWant = args['dns-port'] !== undefined ? Number(args['dns-port']) : args['fast'] ? 0 : DEFAULT_DNS_PORT;
  const dns = await startDnsForwarder({ resolver, host: dnsHost, port: dnsPortWant, logger });
  proxy.setDnsPort(dns.port);
  // Transparent proxies for nftables redirect (browser with no proxy setting)
  const transparentHost = args['transparent-host'] || '127.0.0.1';
  const transparent = await startTransparentProxy({
    node,
    host: transparentHost,
    tlsPort: args['transparent-tls-port'] !== undefined ? Number(args['transparent-tls-port']) : args['fast'] ? 0 : DEFAULT_TLS_TRANSPARENT_PORT,
    httpPort: args['transparent-http-port'] !== undefined ? Number(args['transparent-http-port']) : args['fast'] ? 0 : DEFAULT_HTTP_TRANSPARENT_PORT,
    tunnelTimeoutMs,
    logger,
  });

  console.log(`station node   : ${node.nodeId}  (${args.name || 'station'})`);
  console.log(`mesh port      : ${node.listeningPort}`);
  console.log(`peers          : ${peers.join(', ') || '(none — add --peers or LAN discovery)'}`);
  if (linePeers.length) console.log(`line peers     : ${linePeers.join(', ')}  (satellite/line protocol)`);
  console.log(`proxy (HTTP)   : http://${proxy.host}:${proxy.port}   (CONNECT host:port + GET http://…)`);
  console.log(`socks5         : ${socks.host}:${socks.port}`);
  console.log(`dns forwarder  : ${dns.host}:${dns.port}/udp`);
  console.log(`transparent tls: ${transparent.host}:${transparent.tlsPort}  (nftables redirect for tcp/443: SNI → mesh tunnel)`);
  console.log(`transparent http: ${transparent.host}:${transparent.httpPort} (nftables redirect for tcp/80: Host → mesh tunnel)`);
  console.log(`status         : http://${proxy.host}:${proxy.port}/__station`);
  if (directory.entries.length) console.log(`directory      : http://${proxy.host}:${proxy.port}${DIRECTORY_PATH}  (${directory.entries.length} gateways)`);
  if (satName) console.log(`satellite      : profile ${satName} — tunnel timeout ${tunnelTimeoutMs} ms, ${options.requestTimeoutMs} ms request timeout`);

  return {
    node,
    proxy,
    socks,
    dns,
    transparent,
    resolver,
    async stop() {
      await transparent.close();
      await dns.close();
      await socks.close();
      await proxy.close();
      await node.stop();
    },
  };
}
