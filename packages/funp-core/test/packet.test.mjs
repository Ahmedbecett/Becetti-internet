import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Identity } from '../src/identity.mjs';
import { b64u } from '../src/crypto.mjs';
import {
  createPacket,
  forwardPacket,
  hopDigest,
  originDigest,
  PacketError,
  packetSize,
  validatePacket,
  verifyOrigin,
  verifySenderSignature,
} from '../src/packet.mjs';
import { PacketType, BROADCAST } from '../src/constants.mjs';
import { bindingMessage, makeBinding, verifyBinding } from '../src/link.mjs';

const alice = Identity.fromSeed(Buffer.alloc(32, 1), 'alice');
const bob = Identity.fromSeed(Buffer.alloc(32, 2), 'bob');
const carol = Identity.fromSeed(Buffer.alloc(32, 3), 'carol');

test('create / verify packet origin and sender signatures', () => {
  const p = createPacket(alice, { type: PacketType.REQ, src: alice.nodeId, dst: bob.nodeId, body: { service: 'ping' }, route: [bob.nodeId], ttl: 4 });
  assert.equal(validatePacket(p).ok, true);
  assert.equal(verifyOrigin(p), true);
  assert.equal(verifySenderSignature(p, alice.nodeId), true);
  // not valid for another sender
  assert.equal(verifySenderSignature(p, bob.nodeId), false);
  assert.equal(verifySenderSignature(p, carol.nodeId), false);
  // fresh packet: hops is empty and the origin signed both digests
  assert.equal(p.hops.length, 0);
  assert.notEqual(p.sig, p.osig);
});

test('tampering with the body, type, dst or src breaks the origin signature', () => {
  const p = createPacket(alice, { type: PacketType.REQ, src: alice.nodeId, dst: bob.nodeId, body: { service: 'ping', n: 1 }, route: [bob.nodeId], ttl: 4 });
  const t1 = { ...p, body: { service: 'ping', n: 2 } };
  assert.equal(verifyOrigin(t1), false);
  const t2 = { ...p, dst: carol.nodeId };
  assert.equal(verifyOrigin(t2), false);
  const t3 = { ...p, type: PacketType.NOTIFY };
  assert.equal(verifyOrigin(t3), false);
  // the hop signature also covers route/ttl/hops: changing them must fail sender verification
  const t4 = { ...p, route: [carol.nodeId, bob.nodeId] };
  assert.equal(verifyOrigin(t4), true); // route is mutable routing metadata...
  assert.equal(verifySenderSignature(t4, alice.nodeId), false); // ...but the hop signature seals it
  const t5 = { ...p, ttl: 99 };
  assert.equal(verifySenderSignature(t5, alice.nodeId), false);
});

test('forwarding: each hop signs its own state; receiver verifies the immediate sender', () => {
  // path: alice -> bob -> carol ; alice signs route [bob, carol]
  const p = createPacket(alice, { type: PacketType.REQ, src: alice.nodeId, dst: carol.nodeId, body: { x: 1 }, route: [bob.nodeId, carol.nodeId], ttl: 5 });
  // bob receives it and forwards with route [carol]
  const afterBob = forwardPacket(bob, p, { route: [carol.nodeId], ttl: 4, recordHop: true });
  assert.equal(afterBob.hops.length, 1);
  assert.equal(afterBob.hops[0], bob.nodeId);
  assert.equal(afterBob.route[0], carol.nodeId);
  assert.equal(afterBob.ttl, 4);
  // carol verifies:
  assert.equal(verifyOrigin(afterBob), true); // origin signature survives forwarding
  assert.equal(verifySenderSignature(afterBob, bob.nodeId), true); // immediate sender is bob
  assert.equal(verifySenderSignature(afterBob, carol.nodeId), false); // bob cannot pretend to be carol
  assert.equal(verifySenderSignature(afterBob, alice.nodeId), false); // nor alice
  // tampering after bob's signature invalidates it
  const tampered = { ...afterBob, route: [bob.nodeId] };
  assert.equal(verifySenderSignature(tampered, bob.nodeId), false);
});

test('a malicious forwarder cannot forge a packet as if it came from the origin without the key', () => {
  const forged = createPacket(bob, { type: PacketType.REQ, src: alice.nodeId, dst: carol.nodeId, body: {}, route: [carol.nodeId] });
  // bob signed with his own key but claims src=alice: origin check fails
  assert.equal(verifyOrigin(forged), false);
});

test('packet validation catches malformed/malicious inputs', () => {
  assert.equal(validatePacket(null).ok, false);
  assert.equal(validatePacket({}).ok, false);
  const base = createPacket(alice, { type: PacketType.NOTIFY, src: alice.nodeId, dst: bob.nodeId, body: {}, route: [], ttl: 3 });
  assert.equal(validatePacket(base).ok, true);
  assert.equal(validatePacket({ ...base, ttl: -1 }).ok, false);
  assert.equal(validatePacket({ ...base, ttl: 1000 }).ok, false);
  assert.equal(validatePacket({ ...base, type: 'evil' }).ok, false);
  assert.equal(validatePacket({ ...base, route: Array(20).fill('x') }).ok, false);
  assert.equal(validatePacket({ ...base, route: 'nope' }).ok, false);
  // empty dst is a well-formed *structurally* (it is simply undeliverable); a non-string dst is not
  assert.equal(validatePacket({ ...base, dst: 123 }).ok, false);
  // oversized body
  const big = { ...base, body: { data: 'x'.repeat(600 * 1024) } };
  assert.equal(validatePacket(big).ok, false);
  // broadcast dst is valid
  const bc = createPacket(alice, { type: PacketType.NOTIFY, src: alice.nodeId, dst: BROADCAST, body: {} });
  assert.equal(validatePacket(bc).ok, true);
  assert.throws(() => createPacket(alice, { type: 'bogus', src: alice.nodeId, dst: bob.nodeId }), PacketError);
  assert.throws(() => createPacket(alice, { type: PacketType.NOTIFY, src: alice.nodeId, dst: bob.nodeId, route: Array(40).fill('x') }), PacketError);
  assert.equal(packetSize(base) > 100, true);
});

test('digests are deterministic and signature covers them', () => {
  const p = createPacket(alice, { type: PacketType.NOTIFY, src: alice.nodeId, dst: bob.nodeId, body: { a: 1, b: 2 } });
  assert.equal(originDigest(p).equals(originDigest({ ...p })), true);
  assert.equal(hopDigest(p).length, 32);
  // sign the origin digest manually and compare
  const sig = alice.sign(originDigest(p));
  assert.equal(verifyOrigin({ ...p, osig: b64u.enc(sig) }), true);
});

test('link binding: x25519 key bound to ed25519 node id', () => {
  const b = makeBinding(alice);
  assert.equal(verifyBinding(b, alice.x25519.pub).ok, true);
  assert.equal(verifyBinding(b, bob.x25519.pub).ok, false); // wrong x25519 key
  const wrongNode = { ...b, nodeId: bob.nodeId };
  assert.equal(verifyBinding(wrongNode, alice.x25519.pub).ok, false);
  assert.equal(verifyBinding({ ...b, sig: b64u.enc(Buffer.alloc(64, 1)) }, alice.x25519.pub).ok, false);
  assert.equal(verifyBinding(null, alice.x25519.pub).ok, false);
  assert.equal(verifyBinding(b, alice.x25519.pub, bob.nodeId).ok, false); // expectedNodeId pin mismatch
  assert.equal(verifyBinding(b, alice.x25519.pub, alice.nodeId).ok, true);
  assert.equal(bindingMessage(alice.x25519.pub, alice.nodeId).toString().startsWith('FUNP-BIND-v1'), true);
});
