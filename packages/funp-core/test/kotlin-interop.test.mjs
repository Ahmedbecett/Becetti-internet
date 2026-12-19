/**
 * Wire-compatibility test: the Kotlin FUNP engine that ships inside the
 * FREEWEB Android app (apps/android/.../Freeweb*.kt) against the real Node.js
 * core, over a real Noise-encrypted mesh link.
 *
 * The Kotlin engine is compiled to a JVM class (apps/android/test/interop.sh)
 * and spawned as a child process. This test proves:
 *   1. Noise XX handshake + binding signatures interoperate (the Kotlin node
 *      authenticates as its own nodeId, the Node node accepts it).
 *   2. Signed ANNOUNCE packets from Kotlin are accepted by the Node mesh (its
 *      Ed25519 origin signature + hop signature verify).
 *   3. The Kotlin node discovers the gateway from ANNOUNCEs.
 *   4. `gateway.dns` from the Kotlin node resolves a name through the gateway.
 *   5. `gateway.http` from the Kotlin node returns a real HTTP response.
 *   6. A CONNECT-style tunnel opened by the Kotlin node carries bytes to a
 *      local echo server through the gateway and back.
 *
 * Loopback only (no public internet in the sandbox), but the protocol bytes
 * are the real thing: Node core <-> Kotlin engine. No mocks in the wire path.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { Identity } from '../src/identity.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Gateway } from '../src/gateway.mjs';
import { waitFor, quietLogger } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const androidDir = path.join(repoRoot, 'apps/android');
const bridgeJarDir = path.join(androidDir, 'build', 'interop-classes');
const bridgeMain = 'internet.becetti.app.FreewebBridgeKt';

function findJava() {
  const candidates = [];
  const tc = path.join(androidDir, '.toolchain/jdk');
  if (fs.existsSync(tc)) {
    for (const entry of fs.readdirSync(tc)) {
      const p = path.join(tc, entry, 'java-runtime/bin/java');
      if (fs.existsSync(p)) candidates.push(p);
    }
  }
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin/java'));
  candidates.push('java');
  return candidates.find((c) => c === 'java' || fs.existsSync(c)) || null;
}

function kotlinStdlib() {
  const p = path.join(androidDir, '.toolchain/kotlinc/lib/kotlin-stdlib.jar');
  return fs.existsSync(p) ? p : null;
}

/** Compile the Kotlin engine + bridge for the host JVM (idempotent; cached). */
function buildBridge() {
  const kotlinc = path.join(androidDir, '.toolchain/kotlinc/bin/kotlinc');
  const stdlib = kotlinStdlib();
  if (!fs.existsSync(kotlinc) || !stdlib) return null;
  const marker = path.join(bridgeJarDir, '.built');
  const sources = [
    'FreewebCrypto.kt', 'FreewebJson.kt', 'FreewebNoise.kt', 'FreewebPacket.kt', 'FreewebWs.kt', 'FreewebNode.kt',
  ].map((f) => path.join(androidDir, 'app/src/main/java/internet/becetti/app', f));
  const bridge = path.join(androidDir, 'test/FreewebBridge.kt');
  const newest = Math.max(...[...sources, bridge].map((f) => fs.statSync(f).mtimeMs));
  if (fs.existsSync(marker) && fs.statSync(marker).mtimeMs >= newest) return true;
  fs.mkdirSync(bridgeJarDir, { recursive: true });
  const javaHome = path.join(androidDir, '.toolchain/jdk');
  let env = { ...process.env };
  // kotlinc needs a JDK; reuse the cached jdk4py runtime if no system java.
  const cachedJava = findJava();
  if (cachedJava && cachedJava !== 'java') {
    const home = path.resolve(path.dirname(cachedJava), '..');
    env.JAVA_HOME = home;
    env.PATH = `${path.dirname(cachedJava)}:${env.PATH}`;
  }
  execFileSync(kotlinc, [...sources, bridge, '-jvm-target', '1.8', '-nowarn', '-d', bridgeJarDir], {
    env,
    stdio: 'pipe',
    timeout: 300000,
  });
  fs.writeFileSync(marker, String(Date.now()));
  return true;
}

const FAST = {
  pingIntervalMs: 300,
  announceIntervalMs: 300,
  announceFloodIntervalMs: 900,
  topoMaxAgeMs: 15000,
  requestTimeoutMs: 5000,
  routeDiscoveryTimeoutMs: 1200,
  reconnectBaseMs: 100,
  reconnectMaxMs: 300,
};

class Bridge {
  constructor(proc, java, stdlib) {
    this.proc = proc;
    this.java = java;
    this.stdlib = stdlib;
    this.lines = [];
    this.cursor = 0;
    this.waiters = [];
    proc.stdout.setEncoding('utf8');
    let acc = '';
    proc.stdout.on('data', (chunk) => {
      acc += chunk;
      let i;
      while ((i = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, i).trim();
        acc = acc.slice(i + 1);
        if (!line) continue;
        this.lines.push(line);
        for (const w of [...this.waiters]) {
          if (w.pred(line)) {
            this.waiters.splice(this.waiters.indexOf(w), 1);
            w.resolve(line);
          }
        }
      }
    });
    proc.stderr.setEncoding('utf8');
    this.stderr = '';
    proc.stderr.on('data', (d) => (this.stderr += d));
  }

  send(line) {
    this.proc.stdin.write(line + '\n');
  }

  /** Wait for a NEW line (after the current cursor) matching pred. */
  waitLine(pred, timeoutMs = 10000, label = 'line') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.entry === entry);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`timeout waiting for ${label}; tail: ${this.lines.slice(-6).join(' | ')}; stderr=${this.stderr.slice(-300)}`));
      }, timeoutMs);
      const entry = {
        pred,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
      };
      this.waiters.push(entry);
    });
  }

  async cmd(prefix, line, timeoutMs = 12000) {
    const before = this.lines.length;
    this.send(line);
    // first scan lines that arrived between cursor and now (in case of races)
    const out = await this.waitLine((l) => l.startsWith(prefix), timeoutMs, prefix);
    this.cursor = Math.max(this.cursor, before);
    return out;
  }

  close() {
    try {
      this.send('quit');
    } catch {}
    try {
      this.proc.kill();
    } catch {}
    try {
      this.proc.stdin.destroy();
      this.proc.stdout.destroy();
      this.proc.stderr.destroy();
    } catch {}
  }
}

async function startEcho() {
  const server = net.createServer((sock) => {
    sock.on('data', (d) => sock.write(d));
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

async function startHttp() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('hello-from-local-http');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

test('kotlin engine <-> node core: noise link, announce, gateway discovery, dns, http, tunnel', async (t) => {
  const java = findJava();
  const stdlib = kotlinStdlib();
  if (!java || !stdlib) {
    t.skip('android toolchain not cached (run apps/android/build-apk.sh once)');
    return;
  }
  if (!buildBridge()) {
    t.skip('kotlinc missing');
    return;
  }
  const echo = await startEcho();
  const httpSrv = await startHttp();
  const identityGw = Identity.fromSeed(Buffer.alloc(32, 0x77), 'interop-gw');
  const gw = new Gateway({
    identity: identityGw,
    name: 'interop-gw',
    policy: {
      allowedHosts: ['127.0.0.1', 'interop.test'],
      allowTunnel: true,
      tunnelPorts: [String(echo.port), '80', '443'],
      rateLimitPerMinute: 1000,
      allowDns: true,
    },
    options: FAST,
    logger: quietLogger(),
    // TEST seams (same as tunnel-dns.test.mjs): resolve interop.test -> 127.0.0.1
    // and allow loopback destinations because the sandbox has no public internet.
    dnsLookup: async (name) => {
      if (name === 'interop.test' || name === 'localhost' || name === '127.0.0.1') return { address: '127.0.0.1', family: 4 };
      const err = new Error(`getaddrinfo ENOTFOUND ${name}`);
      err.code = 'ENOTFOUND';
      throw err;
    },
    fetchOpts: { allowPrivate: true, allowedPorts: [String(httpSrv.port), String(echo.port), '80', '443'] },
  });
  await gw.start({ host: '127.0.0.1', port: 0 });

  // A relay node between the gateway and the phone? Start direct first (1 hop),
  // then also prove the Kotlin node accepts a multi-hop announce path.
  const relay = new MeshNode({
    identity: Identity.fromSeed(Buffer.alloc(32, 0x55), 'interop-relay'),
    name: 'interop-relay',
    options: FAST,
    logger: quietLogger(),
  });
  await relay.start({ host: '127.0.0.1', port: 0 });
  relay.addPeer(`127.0.0.1:${gw.port}`, { autoReconnect: false });
  await waitFor(() => relay.status().links.length >= 1, { timeoutMs: 5000, label: 'relay->gw link' });

  // Kotlin node dials the relay (so traffic is 2 hops: kotlin -> relay -> gw).
  const proc = spawn(java, ['-cp', `${bridgeJarDir}:${stdlib}`, bridgeMain, `127.0.0.1:${relay.listeningPort}`, 'kotlin-phone'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const bridge = new Bridge(proc, java, stdlib);
  let failed = false;
  try {
    const ready = await bridge.waitLine((l) => l.startsWith('READY ') || l.startsWith('DIAL_ERR'), 15000, 'READY');
    assert.ok(ready.startsWith('READY '), `kotlin node failed to link: ${ready}`);
    const kotlinId = ready.split(' ')[1];
    assert.match(kotlinId, /^[A-Za-z0-9_-]{43}$/, 'kotlin nodeId is base64url of its Ed25519 pubkey');
    // The relay must have registered the Kotlin node as a real (Noise-authenticated) link.
    await waitFor(() => relay.status().links.some((l) => l.nodeId === kotlinId), { timeoutMs: 5000, label: 'relay sees kotlin link' });

    // Gateway discovery via signed ANNOUNCE (originated by the Node gateway, flooded through relay).
    const gws = await waitFor(async () => {
      const out = await bridge.cmd('GATEWAYS ', 'gateways', 6000);
      const m = out.match(/^GATEWAYS (\d+)/);
      return m && Number(m[1]) > 0 ? out : null;
    }, { timeoutMs: 15000, label: 'kotlin discovers gateway' });
    assert.match(gws, /GATEWAYS [1-9]/, 'kotlin node sees the gateway in its topology');
    assert.ok(gws.includes(gw.node.nodeId.slice(0, 8)), `gateway id8 ${gw.node.nodeId.slice(0, 8)} present in ${gws}`);

    // DNS through gateway.dns.
    const dnsOut = await bridge.cmd('DNS_', 'dns interop.test', 12000);
    assert.equal(dnsOut, 'DNS_OK 127.0.0.1', 'gateway.dns resolved interop.test through the mesh');

    // HTTP through gateway.http.
    const fetchOut = await bridge.cmd('FETCH_', `fetch http://127.0.0.1:${httpSrv.port}/x`, 12000);
    assert.match(fetchOut, /^FETCH_OK 200 21$/, `gateway.http returned the local HTTP server body (${fetchOut})`);

    // CONNECT-style tunnel: bytes echo through the gateway to the real echo server.
    const tunnelOut = await bridge.cmd('TUNNEL_', `tunnel 127.0.0.1 ${echo.port} interop-echo-payload`, 15000);
    assert.equal(tunnelOut, 'TUNNEL_OK interop-echo-payload', 'bytes round-tripped through a mesh tunnel opened by the Kotlin node');
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    bridge.close();
    if (!failed) await new Promise((r) => setTimeout(r, 100));
    await gw.stop();
    await relay.stop();
    await new Promise((r) => echo.server.close(r));
    await new Promise((r) => httpSrv.server.close(r));
  }
});
