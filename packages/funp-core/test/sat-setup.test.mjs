/**
 * Satellite setup helpers: plan generation for serial / TCP / IP modems, and
 * the dependency-free serial↔TCP bridge (verified on loopback with a pty —
 * no real satellite hardware here, and we say so).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planSatSetup, startSerialBridge, SAT_BRIDGE_PORT } from '../src/sat-setup.mjs';

test('sat-setup: plan for each modem kind uses only the addresses given to it', () => {
  const serial = planSatSetup({ modem: 'serial', device: '/dev/ttyUSB0' });
  assert.equal(serial.modem, 'serial');
  assert.equal(serial.lineAddress, `line://127.0.0.1:${SAT_BRIDGE_PORT}`);
  assert.ok(serial.commands.some((c) => c.includes('sat-bridge --device /dev/ttyUSB0')));
  assert.ok(serial.commands.some((c) => c.includes('station --sat geo --lines 127.0.0.1:46664')));
  assert.equal(serial.profile, 'geo');

  const tcp = planSatSetup({ modem: 'tcp', device: '10.20.30.40:5000', profile: 'leo' });
  assert.equal(tcp.lineAddress, 'line://10.20.30.40:5000');
  assert.equal(tcp.rttMs, 40);
  assert.ok(tcp.commands[0].includes('station --sat leo --lines 10.20.30.40:5000'));

  const vsat = planSatSetup({ modem: 'vsat', uplink: '192.168.100.2:46656' });
  assert.equal(vsat.lineAddress, null);
  assert.ok(vsat.commands[0].includes('--sat geo --peers 192.168.100.2:46656'));

  assert.throws(() => planSatSetup({ modem: 'serial' }), /needs --device/);
  assert.throws(() => planSatSetup({ modem: 'vsat' }), /needs --uplink/);
  assert.throws(() => planSatSetup({ modem: 'nope' }), /unknown modem kind/);
  assert.throws(() => planSatSetup({ modem: 'tcp', device: 'hostonly' }), /host:port/);
});

test('sat-setup: serial bridge moves bytes both ways (pty) and refuses a missing device', async () => {
  // A pseudo-terminal pair stands in for a real serial modem: the python
  // helper prints the slave path, reads what the bridge writes to the slave
  // and echoes it straight back (so the round trip is observable).
  const { spawn } = await import('node:child_process');
  const helper = spawn(
    'python3',
    [
      '-c',
      [
        'import os, pty, sys, select, tty',
        'm, s = pty.openpty()',
        'tty.setraw(m); tty.setraw(s)',
        'print(os.ttyname(s), flush=True)',
        'while True:',
        '  r, _, _ = select.select([m], [], [], 5)',
        '  if not r: continue',
        '  try: data = os.read(m, 4096)',
        '  except OSError: break',
        '  if not data: break',
        '  os.write(m, data)',
      ].join('\n'),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const pty = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('pty helper timeout')), 4000);
    helper.stdout.on('data', (d) => {
      buf += d.toString();
      const line = buf.split('\n')[0].trim();
      if (line) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    helper.once('error', reject);
  });

  const bridge = await startSerialBridge({ device: pty, host: '127.0.0.1', bridgePort: 0 });
  try {
    assert.ok(bridge.port > 0, 'bridge listens on a TCP port');
    const echoed = await new Promise((resolve, reject) => {
      const sock = net.connect(bridge.port, '127.0.0.1', () => {
        sock.write(Buffer.from('PING-FROM-STATION'));
      });
      sock.once('data', (d) => {
        sock.destroy();
        resolve(d.toString());
      });
      sock.once('error', reject);
      setTimeout(() => reject(new Error('bridge echo timeout')), 4000);
    });
    assert.equal(echoed, 'PING-FROM-STATION', 'bytes written to the line port come back from the serial side');
  } finally {
    await bridge.close();
    helper.kill('SIGKILL');
  }
  await assert.rejects(() => startSerialBridge({ device: '/dev/does-not-exist-freeweb' }), /cannot open serial device/);
});

test('sat-setup: a node dials a line:// peer and the two form a FUNP link (WebSocket ↔ line)', async () => {
  const { MeshNode } = await import('../src/engine.mjs');
  const { Identity } = await import('../src/identity.mjs');
  const { createHubNetwork } = await import('../src/satellite.mjs');
  const { quietLogger, waitFor } = await import('./helpers.mjs');
  const hub = new MeshNode({
    identity: Identity.fromSeed(Buffer.alloc(32, 0x71), 'line-hub'),
    name: 'line-hub',
    network: createHubNetwork({ wsPort: 0, logger: quietLogger() }),
    logger: quietLogger(),
  });
  await hub.start({ host: '127.0.0.1', port: 0 });
  const client = new MeshNode({
    identity: Identity.fromSeed(Buffer.alloc(32, 0x72), 'line-client'),
    name: 'line-client',
    logger: quietLogger(),
  });
  await client.start({ host: '127.0.0.1', port: 0 });
  try {
    client.addPeer(`line://127.0.0.1:${hub.listeningPort}`);
    await waitFor(() => client.status().links.length === 1, { label: 'line link up' });
    assert.equal(client.status().links.length, 1, 'client linked to the hub over the line protocol');
    assert.ok(hub.status().links.length >= 1, 'hub sees the client');
  } finally {
    await client.stop();
    await hub.stop();
  }
});
