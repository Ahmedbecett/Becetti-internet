import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DEFAULT_ALLOWED_PORTS, fetchUrl, HttpFetchError, resolvePublic } from '../src/httpfetch.mjs';
import { isPrivateHost } from '../src/util.mjs';

function startHttp(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// Test-only resolver: maps fake hostnames to explicit addresses.
const fakeLookup = (map) => async (host) => {
  const addr = map[host];
  if (!addr) {
    const err = new Error('ENOTFOUND');
    err.code = 'ENOTFOUND';
    throw err;
  }
  if (Array.isArray(addr)) return addr.map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 }));
  return [{ address: addr, family: addr.includes(':') ? 6 : 4 }];
};

test('isPrivateHost classifies addresses and names', () => {
  for (const h of ['127.0.0.1', '10.1.2.3', '192.168.0.5', '172.16.0.1', '172.31.255.255', '169.254.169.254', '100.64.0.1', 'localhost', 'foo.local', 'metadata.google.internal', '[::1]', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', 'intranet']) {
    assert.equal(isPrivateHost(h), true, `${h} should be private`);
  }
  for (const h of ['example.com', '8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateHost(h), false, `${h} should be public`);
  }
});

test('fetchUrl blocks non-http schemes, credentials, odd ports and private literals', async () => {
  assert.deepEqual([...DEFAULT_ALLOWED_PORTS], ['80', '443', '8080', '8443']);
  for (const [url, code] of [
    ['file:///etc/passwd', 'bad_scheme'],
    ['ftp://example.com/x', 'bad_scheme'],
    ['gopher://example.com/', 'bad_scheme'],
    ['javascript:alert(1)', 'bad_scheme'],
    ['http://user:pass@example.com/', 'bad_url'],
    ['http://127.0.0.1/', 'blocked_address'],
    ['http://[::1]/', 'blocked_address'],
    ['http://169.254.169.254/latest/meta-data/', 'blocked_address'],
    ['http://localhost/', 'blocked_host'],
    ['http://10.0.0.1/', 'blocked_address'],
    ['http://192.168.1.1/', 'blocked_address'],
    ['http://example.com:22/', 'blocked_port'],
    ['not a url', 'bad_url'],
    ['', 'bad_url'],
  ]) {
    await assert.rejects(
      () => fetchUrl(url, { lookup: fakeLookup({ 'example.com': '93.184.216.34' }) }),
      (err) => {
        assert.ok(err instanceof HttpFetchError, `${url} -> HttpFetchError`);
        assert.equal(err.code, code, `${url} expected ${code}, got ${err.code}: ${err.message}`);
        return true;
      },
    );
  }
});

test('fetchUrl blocks hostnames that resolve to private addresses (DNS rebinding / internal names)', async () => {
  const lookups = {
    'internal.example': '10.0.0.5',
    'metadata.evil.example': '169.254.169.254',
    'sneaky.example': ['93.184.216.34', '127.0.0.1'],
    'v6local.example': '::1',
  };
  for (const host of Object.keys(lookups)) {
    await assert.rejects(
      () => fetchUrl(`http://${host}/`, { lookup: fakeLookup(lookups) }),
      (err) => err instanceof HttpFetchError && (err.code === 'blocked_address' || err.code === 'blocked_host'),
      host,
    );
  }
  // resolvePublic refuses when any resolved address is private
  await assert.rejects(() => resolvePublic('sneaky.example', { lookup: fakeLookup(lookups) }), /blocked destination address/);
  await assert.rejects(() => resolvePublic('nope.example', { lookup: fakeLookup({}) }), (e) => e.code === 'dns_error');
  // requires a hostname
  await assert.rejects(() => resolvePublic('', {}), /missing hostname/);
});

test('fetchUrl policy: allowedHosts and blockedHosts', async () => {
  const seams = {
    lookup: fakeLookup({ 'allowed.example': '93.184.216.34', 'a.allowed.example': '93.184.216.34' }),
  };
  await assert.rejects(() => fetchUrl('http://allowed.example/', { ...seams, allowedHosts: ['other.example'] }), (e) => e.code === 'host_not_allowed');
  await assert.rejects(() => fetchUrl('http://allowed.example/', { ...seams, blockedHosts: ['allowed.example'] }), (e) => e.code === 'blocked_host');
  await assert.rejects(() => fetchUrl('http://a.allowed.example/', { ...seams, blockedHosts: ['allowed.example'] }), (e) => e.code === 'blocked_host');
  // method allowlist
  await assert.rejects(() => fetchUrl('http://allowed.example/', { ...seams, method: 'TRACE' }), (e) => e.code === 'bad_method');
});

test('fetchUrl against a local upstream on an ephemeral port (test seams): redirects, header hygiene, size cap, truncation', async () => {
  const seen = [];
  const upstream = await startHttp((req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers });
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'set-cookie': 'secret=1', 'x-custom': 'yes' });
      res.end(Buffer.alloc(5000, 0x61));
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/final' });
      res.end();
      return;
    }
    if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' });
      res.end();
      return;
    }
    if (req.url === '/meta') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (req.url === '/echo') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, url: req.url, body, cookie: req.headers.cookie || null, auth: req.headers.authorization || null, xff: req.headers['x-forwarded-for'] || null, ua: req.headers['user-agent'] }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'sid=abc', 'x-kept': '1' });
    res.end('hello from upstream: ' + req.url);
  });
  const seams = {
    lookup: fakeLookup({ 'site.example': '127.0.0.1' }),
    allowPrivate: (addr) => addr === '127.0.0.1',
    allowedPorts: [String(upstream.port)],
  };
  const base = `http://site.example:${upstream.port}`;
  try {
    // plain GET + hop-by-hop / sensitive response headers stripped
    const r1 = await fetchUrl(`${base}/hello`, seams);
    assert.equal(r1.status, 200);
    assert.equal(r1.body.toString(), 'hello from upstream: /hello');
    assert.equal(r1.headers['set-cookie'], undefined, 'Set-Cookie must not be relayed');
    assert.equal(r1.headers['x-kept'], '1');
    assert.equal(r1.redirects, 0);

    // redirects are followed and re-validated
    const r2 = await fetchUrl(`${base}/redirect`, seams);
    assert.equal(r2.status, 200);
    assert.equal(r2.finalUrl, `${base}/final`);
    assert.equal(r2.redirects, 1);

    // too many redirects -> error
    await assert.rejects(() => fetchUrl(`${base}/loop`, { ...seams, maxRedirects: 3 }), (e) => e.code === 'too_many_redirects');

    // redirect to a private address is refused
    await assert.rejects(() => fetchUrl(`${base}/meta`, seams), (e) => e.code === 'blocked_address');

    // size cap + truncation flag
    const r3 = await fetchUrl(`${base}/big`, { ...seams, maxBytes: 1000 });
    assert.equal(r3.body.length, 1000);
    assert.equal(r3.truncated, true);
    const r3b = await fetchUrl(`${base}/big`, { ...seams, maxBytes: 5000 });
    assert.equal(r3b.body.length, 5000);
    assert.equal(r3b.truncated, false);

    // credential / proxy headers are not forwarded to upstream; custom headers are
    const r4 = await fetchUrl(`${base}/echo`, {
      ...seams,
      method: 'POST',
      body: 'x=1',
      headers: { Cookie: 'secret=1', Authorization: 'Bearer x', 'X-Forwarded-For': '1.2.3.4', 'X-Test': 'ok', Host: 'evil.example' },
    });
    const echo = JSON.parse(r4.body.toString());
    assert.equal(echo.cookie, null);
    assert.equal(echo.auth, null);
    assert.equal(echo.xff, null);
    assert.equal(echo.method, 'POST');
    assert.equal(echo.body, 'x=1');
    assert.equal(echo.ua.startsWith('BecettiInternet-Gateway'), true);
    // Host header is forced to the URL's host
    const last = seen[seen.length - 1];
    assert.equal(last.headers['x-test'], 'ok');
    assert.equal(last.headers.host, `site.example:${upstream.port}`);

    // connection closes cleanly (no keep-alive reuse)
    const r5 = await fetchUrl(`${base}/hello`, seams);
    assert.equal(r5.status, 200);
  } finally {
    await upstream.close();
  }
});
