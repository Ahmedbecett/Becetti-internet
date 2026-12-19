import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Identity } from '../src/identity.mjs';
import {
  BNS_TLDS,
  base32,
  canonicalName,
  createNameRecord,
  NameRegistry,
  selfCertifyingName,
  validateNameRecord,
} from '../src/names.mjs';
import { sanitizeSitePath, SiteHost, MIME_TYPES } from '../src/webhost.mjs';
import { parseBecettiUrl } from '../src/engine.mjs';

const alice = Identity.fromSeed(Buffer.alloc(32, 1), 'alice');
const mallory = Identity.fromSeed(Buffer.alloc(32, 2), 'mallory');

test('canonicalName normalizes and validates names', () => {
  assert.deepEqual(canonicalName('Alice'), { ok: true, name: 'alice.becetti', label: 'alice', tld: 'becetti' });
  assert.deepEqual(canonicalName('  BLOG.FREEWEB. '), { ok: true, name: 'blog.freeweb', label: 'blog', tld: 'freeweb' });
  assert.deepEqual(canonicalName('a-b.bns'), { ok: true, name: 'a-b.bns', label: 'a-b', tld: 'bns' });
  assert.deepEqual(canonicalName('https://alice.becetti/x'), { ok: true, name: 'alice.becetti', label: 'alice', tld: 'becetti' });
  for (const bad of ['', '..', 'a b', '-bad.becetti', 'bad-.becetti', 'x.com', 'a.b.becetti', 'x.museum', 'a_b.becetti', 'x'.repeat(70) + '.becetti']) {
    assert.equal(canonicalName(bad).ok, false, `expected invalid: ${bad}`);
  }
  assert.deepEqual([...BNS_TLDS], ['becetti', 'freeweb', 'bns']);
});

test('base32 + self-certifying names are deterministic and valid', () => {
  assert.equal(base32(Buffer.from('abc')), 'mfrgg');
  const n1 = selfCertifyingName(alice.nodeId);
  const n2 = selfCertifyingName(alice.nodeId);
  assert.equal(n1, n2);
  assert.match(n1, /^[a-z2-7]{32}\.becetti$/);
  assert.notEqual(n1, selfCertifyingName(mallory.nodeId));
  assert.equal(canonicalName(selfCertifyingName(alice.nodeId, 'freeweb')).ok, true);
  assert.equal(selfCertifyingName(alice.nodeId, 'nope'), n1, 'unknown tld falls back to .becetti');
});

test('name records: signing, validation, tamper detection', () => {
  const rec = createNameRecord(alice, { name: 'alice', site: 'home' });
  assert.equal(rec.name, 'alice.becetti');
  assert.equal(rec.nodeId, alice.nodeId);
  assert.equal(validateNameRecord(rec).ok, true);

  // tamper with any signed field
  assert.equal(validateNameRecord({ ...rec, site: 'evil' }).ok, false);
  assert.equal(validateNameRecord({ ...rec, name: 'bob.becetti' }).ok, false);
  assert.equal(validateNameRecord({ ...rec, seq: 99 }).ok, false);
  assert.equal(validateNameRecord({ ...rec, nodeId: mallory.nodeId }).ok, false);
  // an attacker cannot re-sign with their own key while claiming alice's record
  const forged = createNameRecord(mallory, { name: 'alice.becetti', site: 'evil' });
  assert.equal(forged.nodeId, mallory.nodeId);
  // the forged record validates against mallory (self-consistent) but is a different owner:
  assert.equal(validateNameRecord(forged).ok, true);
  // malformed records
  assert.equal(validateNameRecord(null).ok, false);
  assert.equal(validateNameRecord({ ...rec, v: 2 }).ok, false);
  assert.equal(validateNameRecord({ ...rec, sig: 'not-base64!' }).ok, false);
  assert.equal(validateNameRecord({ ...rec, services: ['x'.repeat(99)] }).ok, false);
  // non-canonical name rejected
  assert.equal(validateNameRecord({ ...rec, name: 'Alice.becetti' }).ok, false);
});

test('NameRegistry: highest seq wins, conflicts are surfaced', () => {
  const reg = new NameRegistry();
  const r1 = createNameRecord(alice, { name: 'blog', seq: 1 });
  assert.equal(reg.put(r1), true);
  assert.equal(reg.put(r1), false, 'same record twice is a no-op');
  assert.equal(reg.resolve('blog').nodeId, alice.nodeId);

  // stale record from another owner with lower seq does not take over
  const lower = createNameRecord(mallory, { name: 'blog.becetti', seq: 0 });
  assert.equal(reg.put(lower), false);
  assert.equal(reg.resolve('blog').nodeId, alice.nodeId);

  // higher seq wins (owner rotated their record)
  const r2 = createNameRecord(alice, { name: 'blog', site: 'new-site', seq: 2 });
  assert.equal(reg.put(r2), true);
  assert.equal(reg.resolve('blog').site, 'new-site');

  // hijack with higher seq from another owner is accepted but flagged as conflict
  const hijack = createNameRecord(mallory, { name: 'blog.becetti', seq: 3 });
  assert.equal(reg.put(hijack), true);
  assert.equal(reg.resolve('blog').nodeId, mallory.nodeId);
  assert.equal(reg.isConflicted('blog'), true);

  // signups: unknown names return null; search works; lookup is case-insensitive
  assert.equal(reg.resolve('nothing'), null);
  assert.ok(reg.search('blo').some((r) => r.name === 'blog.becetti'));
  assert.equal(reg.get('BLOG').nodeId, mallory.nodeId);
});

test('parseBecettiUrl accepts BNS forms and rejects http URLs', () => {
  assert.deepEqual(parseBecettiUrl('alice'), { name: 'alice.becetti', path: '/' });
  assert.deepEqual(parseBecettiUrl('alice.becetti'), { name: 'alice.becetti', path: '/' });
  assert.deepEqual(parseBecettiUrl('alice.BECETTI/blog/index.html'), { name: 'alice.becetti', path: '/blog/index.html' });
  assert.deepEqual(parseBecettiUrl('becetti://blog.freeweb/posts/1'), { name: 'blog.freeweb', path: '/posts/1' });
  assert.deepEqual(parseBecettiUrl('news.bns'), { name: 'news.bns', path: '/' });
  assert.equal(parseBecettiUrl('https://example.com/'), null);
  assert.equal(parseBecettiUrl('http://alice.becetti/'), null);
  assert.equal(parseBecettiUrl('example.com'), null);
  assert.equal(parseBecettiUrl(''), null);
  assert.equal(parseBecettiUrl('a.b.c.becetti'), null);
});

test('sanitizeSitePath blocks traversal and normalizes', () => {
  assert.equal(sanitizeSitePath('/'), '/');
  assert.equal(sanitizeSitePath('/a/b.html'), '/a/b.html');
  assert.equal(sanitizeSitePath('a//b/./c'), '/a/b/c');
  assert.equal(sanitizeSitePath('/index.html?x=1#y'), '/index.html');
  assert.equal(sanitizeSitePath('/%61/b'), '/a/b');
  assert.equal(sanitizeSitePath('/../etc/passwd'), null);
  assert.equal(sanitizeSitePath('/a/../../etc/passwd'), null);
  assert.equal(sanitizeSitePath('/..%2fetc/passwd'), null);
  assert.equal(sanitizeSitePath('/a\\..\\b'), null);
  assert.equal(sanitizeSitePath('/a\0b'), null);
});

test('SiteHost serves files from a site root with MIME types and status codes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'becetti-site-'));
  fs.mkdirSync(path.join(dir, 'blog'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>home</h1>');
  fs.writeFileSync(path.join(dir, 'blog', 'post.html'), '<h1>post</h1>');
  fs.writeFileSync(path.join(dir, 'blog', 'index.html'), '<h1>blog index</h1>');
  fs.writeFileSync(path.join(dir, 'style.css'), 'body{}');
  fs.writeFileSync(path.join(dir, 'data.json'), '{"a":1}');

  // Build a minimal fake node with onRequest
  const handlers = new Map();
  const fakeNode = { onRequest: (svc, fn) => { handlers.set(svc, fn); return () => handlers.delete(svc); } };
  const host = new SiteHost({ node: fakeNode, sites: { alice: { root: dir, title: 'Alice', description: 'my page' } } });
  assert.equal(typeof handlers.get('web.get'), 'function');
  assert.equal(typeof handlers.get('web.list'), 'function');

  const call = async (payload) => handlers.get('web.get')({ payload });
  const r1 = await call({ site: 'alice', path: '/' });
  assert.equal(r1.status, 200);
  assert.equal(Buffer.from(r1.body, 'base64').toString(), '<h1>home</h1>');
  assert.equal(r1.contentType, MIME_TYPES['.html']);

  const r2 = await call({ site: 'alice.becetti', path: '/blog/post.html' });
  assert.equal(r2.status, 200);
  assert.equal(Buffer.from(r2.body, 'base64').toString(), '<h1>post</h1>');

  const r3 = await call({ site: 'alice', path: '/style.css' });
  assert.equal(r3.contentType, 'text/css; charset=utf-8');

  const r4 = await call({ site: 'alice', path: '/data.json' });
  assert.equal(r4.contentType, 'application/json; charset=utf-8');

  // traversal attempt -> 400
  const r5 = await call({ site: 'alice', path: '/../secret.txt' });
  assert.equal(r5.status, 400);

  // missing file -> 404
  const r6 = await call({ site: 'alice', path: '/nope.html' });
  assert.equal(r6.status, 404);

  // unknown site -> 404
  const r7 = await call({ site: 'bob', path: '/' });
  assert.equal(r7.status, 404);

  // directory url resolves to its index
  const r8 = await call({ site: 'alice', path: '/blog' });
  assert.equal(r8.status, 200);
  assert.equal(Buffer.from(r8.body, 'base64').toString(), '<h1>blog index</h1>');

  // symlink escape attempt: a symlink pointing outside the root must not be served
  const outside = path.join(os.tmpdir(), `becetti-outside-${Date.now()}.txt`);
  fs.writeFileSync(outside, 'SECRET');
  try {
    fs.symlinkSync(outside, path.join(dir, 'leak.txt'));
    const r9 = await call({ site: 'alice', path: '/leak.txt' });
    assert.equal(r9.status, 403, 'symlink escaping the site root must be refused');
  } finally {
    fs.rmSync(outside, { force: true });
  }

  const list = handlers.get('web.list')();
  assert.deepEqual(list.sites, [{ site: 'alice', title: 'Alice', description: 'my page' }]);

  host.close();
  assert.equal(handlers.get('web.get'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});
