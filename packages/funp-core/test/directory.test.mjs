/**
 * FREEWEB directory tests: the "internet from around the world" list.
 *
 *   - parsing JSON + line formats, normalisation, dedupe, error reporting
 *   - normalising every address shape (host, host:port, scheme://, IPv4, DNS)
 *   - probing entries: a real WebSocket FUNP node is reachable, a closed port
 *     is not, and a line-protocol hub (length-prefixed TCP) is detected as such
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  parseDirectory,
  formatDirectory,
  normalizeEntry,
  probeEntries,
  DEFAULT_GATEWAY_PORT,
  DIRECTORY_PATH,
  COMMUNITY_NETWORKS,
} from '../src/directory.mjs';
import { MeshNode } from '../src/engine.mjs';
import { Identity } from '../src/identity.mjs';
import { LineNetwork } from '../src/satellite.mjs';
import { quietLogger } from './helpers.mjs';

test('directory: line format and JSON format parse to the same normalised entries', () => {
  const text = `
# FREEWEB directory v1
# name | host:port | note
home-gw | 192.168.1.10:46656 | بيت — اتصال ألياف
uni     | uni.example.org        | جامعة (منفذ افتراضي)
sat-hub | line://sat.example.org:47002 | مركز أقمار
`;
  const { entries, errors } = parseDirectory(text);
  assert.deepEqual(errors, []);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], { name: 'home-gw', host: '192.168.1.10', port: 46656, transport: 'ws', note: 'بيت — اتصال ألياف' });
  assert.equal(entries[1].port, DEFAULT_GATEWAY_PORT, 'missing port defaults to 46656');
  assert.equal(entries[2].transport, 'line', 'line:// scheme selects the line transport');
  assert.equal(entries[2].host, 'sat.example.org');

  const json = JSON.stringify({ version: 1, entries });
  const fromJson = parseDirectory(json);
  assert.deepEqual(fromJson.entries, entries, 'JSON round-trip is identical');

  // And the portable line format round-trips too.
  const back = parseDirectory(formatDirectory(entries));
  assert.deepEqual(back.entries, entries);
});

test('directory: every address shape normalises, bad lines are reported not thrown', () => {
  assert.deepEqual(normalizeEntry('ws://Host.Example:46656').entry, { name: 'host.example', host: 'host.example', port: 46656, transport: 'ws' });
  assert.equal(normalizeEntry({ host: 'line://1.2.3.4:47000' }).entry.transport, 'line');
  assert.equal(normalizeEntry({ host: 'example.com:443', name: 'x' }).entry.port, 443);
  assert.equal(normalizeEntry({ host: 'https://example.com' }).entry.transport, 'ws');
  assert.equal(normalizeEntry({ host: 'bad host name' }).ok, false);
  assert.equal(normalizeEntry({ host: 'example.com', port: 99999 }).ok, false);
  assert.equal(normalizeEntry('').ok, false);

  const { entries, errors } = parseDirectory('ok.example:46656\nnot a host!!\nok.example:46656\n');
  assert.equal(entries.length, 1, 'duplicates collapse');
  assert.equal(errors.length, 1, 'the bad line is reported with its line number');
  assert.match(errors[0], /^line 2: /);

  const broken = parseDirectory('{ not json');
  assert.equal(broken.entries.length, 0);
  assert.match(broken.errors[0], /invalid JSON/);
});

test('directory: probing finds a real WebSocket node, a line hub, and rejects a dead port', async () => {
  const node = new MeshNode({ identity: Identity.fromSeed(Buffer.alloc(32, 0x31), 'dir-ws'), name: 'dir-ws', logger: quietLogger() });
  await node.start({ host: '127.0.0.1', port: 0 });

  const lineNode = new MeshNode({
    identity: Identity.fromSeed(Buffer.alloc(32, 0x32), 'dir-line'),
    name: 'dir-line',
    network: new LineNetwork(),
    logger: quietLogger(),
  });
  await lineNode.start({ host: '127.0.0.1', port: 0 });

  // A port that is guaranteed closed: bind, grab the port, close it.
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));

  const entries = [
    { name: 'ws', host: '127.0.0.1', port: node.listeningPort, transport: 'ws' },
    { name: 'line', host: '127.0.0.1', port: lineNode.listeningPort, transport: 'line' },
    { name: 'dead', host: '127.0.0.1', port: deadPort, transport: 'ws' },
  ];
  try {
    const res = await probeEntries(entries, { timeoutMs: 1500 });
    assert.equal(res[0].reachable, true, 'WebSocket FUNP node is reachable');
    assert.equal(res[1].reachable, true, 'line-protocol hub is reachable (TCP connect)');
    assert.equal(res[2].reachable, false, 'closed port is reported unreachable');
    assert.ok(res[2].error, 'unreachable entries carry an error');
  } finally {
    await node.stop();
    await lineNode.stop();
  }
});

test('directory: no invented gateway hosts; catalogue points at official community networks', () => {
  assert.equal(DIRECTORY_PATH, '/__directory');
  assert.ok(COMMUNITY_NETWORKS.length >= 3);
  for (const n of COMMUNITY_NETWORKS) {
    assert.match(n.site, /^https:\/\/[a-z0-9.-]+/i, `${n.name} has an https site`);
    assert.equal(n.host, undefined, 'no host is invented for a community network');
  }
});
