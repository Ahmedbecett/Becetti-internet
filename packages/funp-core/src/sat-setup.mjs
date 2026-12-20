/**
 * FREEWEB SAT setup helpers — how a real satellite modem meets a FREEWEB
 * station. Pure planning + a dependency-free serial→TCP bridge.
 *
 * A satellite modem gives you ONE of these:
 *   - a serial console / USB-serial port (Iridium 9505A/9575, Thuraya, VSAT
 *     modems, DVB-S2 return shims)      -> `becetti sat-setup --modem serial --device /dev/ttyUSB0`
 *   - a TCP listener or a remote host  -> `--modem tcp --device 192.168.100.1:5000`
 *   - a plain NAT'd internet uplink    -> `--modem vSAT --uplink 192.168.100.2:46656`
 *
 * The bridge in this file is what makes the serial case work WITHOUT any
 * native serial library: it opens the tty with plain `fs` (termios is not
 * needed for a raw stream), and exposes a TCP listener speaking the FUNP
 * **line protocol** (4-byte big-endian length-prefixed frames) that
 * `station --lines …` / the `sat-relay` hub can dial/accept.
 *
 * Honest scope: this was verified on loopback with a pseudo-terminal (pty) —
 * not with a real satellite modem.
 */
import net from 'node:net';
import fs from 'node:fs';
import { SAT_PROFILES } from './satellite.mjs';

export const SAT_SETUP_VERSION = 1;
/** Default TCP port the serial bridge listens on (line protocol). */
export const SAT_BRIDGE_PORT = 46664;

/**
 * Build the plan an operator needs for a given modem kind. Pure function,
 * testable on its own: it never invents an address — every host/port comes
 * from the caller's arguments.
 */
export function planSatSetup({ modem = 'serial', device = null, uplink = null, profile = 'geo', bridgePort = SAT_BRIDGE_PORT, stationPort = 46656, dataDir = null } = {}) {
  const kind = String(modem).toLowerCase();
  if (!['serial', 'tcp', 'vsat', 'leo'].includes(kind)) {
    throw new Error(`unknown modem kind: ${modem} (use serial|tcp|vsat|leo)`);
  }
  const prof = String(profile || 'geo').toLowerCase();
  if (!SAT_PROFILES[prof]) throw new Error(`unknown satellite profile: ${profile} (use geo|leo)`);
  const profileOpts = SAT_PROFILES[prof];
  const steps = [];
  const commands = [];
  let lineAddress = null;

  if (kind === 'serial') {
    if (!device) throw new Error('serial modem needs --device (e.g. /dev/ttyUSB0)');
    steps.push(`عيّن الجهاز: ${device} (١١٥٢٠٠ ٨N1 عادةً — الـ bridge لا يعيد ضبط baud؛ اضبطه بـ stty مسبقاً)`);
    steps.push(`شغّل الجسر: node packages/cli/bin/becetti.mjs sat-bridge --device ${device} --bridge-port ${bridgePort}`);
    steps.push(`وجّه المحطة إلى الجسر: --lines 127.0.0.1:${bridgePort}`);
    lineAddress = `line://127.0.0.1:${bridgePort}`;
    commands.push(`stty -F ${device} 115200 raw -echo 2>/dev/null || true`);
    commands.push(`node packages/cli/bin/becetti.mjs sat-bridge --device ${device} --bridge-port ${bridgePort}`);
    commands.push(`node packages/cli/bin/becetti.mjs station --sat ${prof} --lines 127.0.0.1:${bridgePort}${dataDir ? ` --data-dir ${dataDir}` : ''}`);
  } else if (kind === 'tcp') {
    if (!device) throw new Error('tcp modem needs --device host:port (the modem’s TCP socket)');
    const [h, p] = String(device).split(':');
    if (!h || !p) throw new Error(`--device must be host:port, got: ${device}`);
    lineAddress = `line://${h}:${p}`;
    steps.push(`المودم يستمع على ${h}:${p} — لا تحتاج جسراً`);
    steps.push(`وجّه المحطة مباشرة: --lines ${h}:${p}`);
    commands.push(`node packages/cli/bin/becetti.mjs station --sat ${prof} --lines ${h}:${p}${dataDir ? ` --data-dir ${dataDir}` : ''}`);
  } else {
    // vsat / leo: an ordinary IP uplink provided by the modem/router
    const up = uplink || (device ? String(device) : null);
    if (!up) throw new Error(`${kind} needs --uplink host:port (the modem/router’s PEER address — e.g. 192.168.100.2:46656)`);
    steps.push(`الوصلة IP عادية عبر مودم ${kind.toUpperCase()}: ${up}`);
    steps.push(`شغّل المحطة بمقاطع زمنية قمرية: --sat ${prof} --peers ${up}`);
    commands.push(`node packages/cli/bin/becetti.mjs station --sat ${prof} --peers ${up}${dataDir ? ` --data-dir ${dataDir}` : ''}`);
  }

  return {
    version: SAT_SETUP_VERSION,
    modem: kind,
    profile: prof,
    profileLabel: profileOpts.label,
    rttMs: profileOpts.rttMs,
    lineAddress,
    linePort: kind === 'tcp' ? Number(String(device).split(':')[1]) : kind === 'serial' ? bridgePort : null,
    steps,
    commands,
    notes: [
      'البوابة (gateway) يجب أن تكون على وصلة فيها إنترنت مصرَّح به — القمر وصلة، والاشتراك من المشغّل.',
      'بروفايل GEO يضبط المهلات: requestTimeoutMs=' + profileOpts.options.requestTimeoutMs + ' ms، ping=' + profileOpts.options.pingIntervalMs + ' ms',
    ],
  };
}

/**
 * Dependency-free serial↔TCP bridge.
 *
 * Opens `device` as a raw byte stream (fs) and a TCP listener on
 * `bridgePort`; every connected TCP client is a FUNP "line" peer: bytes
 * written by the modem go to all clients, bytes from a client go to the
 * modem. One modem, one station is the normal case (one client set).
 *
 * Returns { port, close() }. Throws a clear error if the device is missing.
 */
export async function startSerialBridge({ device, host = '127.0.0.1', bridgePort = 0, logger = null } = {}) {
  if (!device) throw new Error('startSerialBridge: device is required');
  // Open the tty/pty as a plain bidirectional file stream.
  let tty;
  try {
    tty = await fs.promises.open(device, fs.constants.O_RDWR | (fs.constants.O_NOCTTY || 0));
  } catch (err) {
    throw new Error(`cannot open serial device ${device}: ${err.message}`);
  }
  const clients = new Set();
  const server = net.createServer((sock) => {
    sock.setNoDelay(true);
    clients.add(sock);
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      // Write everything through to the modem.
      tty.write(buf).catch((e) => logger?.warn?.(`serial write: ${e.message}`));
      buf = Buffer.alloc(0);
    });
    const drop = () => {
      clients.delete(sock);
      try {
        sock.destroy();
      } catch {}
    };
    sock.on('close', () => clients.delete(sock));
    sock.on('error', drop);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(bridgePort, host, resolve);
  });
  const port = server.address().port;

  // Modem -> station: each read from the tty goes to every connected client.
  const pump = async () => {
    const chunk = Buffer.alloc(4096);
    // fs FileHandle.read on a tty may block/return 0; loop until closed.
    for (;;) {
      let res;
      try {
        res = await tty.read(chunk, 0, chunk.length, null);
      } catch (e) {
        logger?.warn?.(`serial read: ${e.message}`);
        break;
      }
      if (!res || res.bytesRead === 0) {
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      const data = Buffer.from(chunk.subarray(0, res.bytesRead));
      for (const c of clients) {
        try {
          c.write(data);
        } catch {}
      }
    }
  };
  let closed = false;
  const pumpStarted = pump();

  return {
    port,
    address: `${host}:${port}`,
    async close() {
      if (closed) return;
      closed = true;
      for (const c of clients) {
        try {
          c.destroy();
        } catch {}
      }
      clients.clear();
      await new Promise((r) => server.close(() => r()));
      // The pump may be blocked in a read(2) on the tty: closing the handle is
      // enough for us to go away, so do not wait for it longer than a tick.
      try {
        await Promise.race([tty.close(), new Promise((r) => setTimeout(r, 50))]);
      } catch {}
      await Promise.race([pumpStarted.catch(() => {}), new Promise((r) => setTimeout(r, 50))]);
    },
  };
}
