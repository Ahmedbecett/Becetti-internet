/**
 * HTTP endpoint for a gateway node.
 *
 * Two ways to use it:
 *   1. As a local portal:  GET /              -> dashboard (mesh status + proxy form)
 *                          GET /proxy?url=... -> fetch a URL through this gateway
 *                          GET /api/status    -> JSON status of the mesh node
 *                          GET /api/topology  -> JSON topology
 *      This lets a browser tab with ordinary internet/loopback access reach the
 *      mesh (the browser cannot hold a raw TCP link to FUNP peers).
 *   2. As an HTTP forward proxy: configure your browser/OS proxy to this
 *      address; absolute-form requests (GET http://host/path) are proxied.
 *
 * All fetches go through fetchUrl() (SSRF-safe, policy-enforced).
 */
import http from 'node:http';
import { URL } from 'node:url';
import { fetchUrl, HttpFetchError } from './httpfetch.mjs';

const HOP_REQUEST_HEADERS = new Set([
  'proxy-connection', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'proxy-authorization', 'proxy-authenticate', 'host', 'accept-encoding', 'content-length',
]);

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function html(res, status, body) {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

function copyResponseHeaders(upstreamHeaders, res, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(upstreamHeaders || {})) {
    if (v === undefined) continue;
    out[k] = v;
  }
  out['x-becetti-gateway'] = '1';
  out['cache-control'] = out['cache-control'] || 'no-store';
  Object.assign(out, extra);
  return out;
}

/**
 * Handle a request for the portal/API/proxy route. Exported so it can be
 * mounted in another server (e.g. the React dev proxy).
 */
export async function handlePortalRequest(gateway, req, res) {
  const node = gateway.node;
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  if (path === '/api/status') {
    const status = node.status();
    return json(res, 200, {
      nodeId: status.nodeId,
      name: status.name,
      listening: status.listening,
      gateway: status.gateway,
      links: status.links,
      gateways: status.gateways,
      topology: status.topology,
      stats: status.stats,
      usage: gateway.usage,
    });
  }
  if (path === '/api/topology') return json(res, 200, node.topology.snapshot());
  if (path === '/api/gateways') return json(res, 200, node.gateways());
  if (path === '/api/peers') {
    return json(res, 200, node.peers ? [...node.peers.values()].map((p) => ({ address: p.address, connected: p.connected, failures: p.failures })) : []);
  }
  if (path === '/api/fetch' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!body.url) return json(res, 400, { error: 'missing url' });
      const r = await fetchUrl(body.url, {
        method: body.method || 'GET',
        headers: body.headers || {},
        timeoutMs: 20000,
        maxBytes: 2 * 1024 * 1024,
        allowedHosts: gateway.policy.allowedHosts.length ? gateway.policy.allowedHosts : null,
        blockedHosts: gateway.policy.blockedHosts,
      });
      return json(res, 200, {
        status: r.status,
        headers: r.headers,
        body: r.body.toString('base64'),
        truncated: r.truncated,
        finalUrl: r.finalUrl,
      });
    } catch (err) {
      return json(res, 502, { error: err.code || 'fetch_error', message: err.message });
    }
  }
  if (path === '/proxy') {
    const target = url.searchParams.get('url');
    if (!target) return json(res, 400, { error: 'missing url parameter' });
    try {
      const r = await fetchUrl(target, {
        allowedHosts: gateway.policy.allowedHosts.length ? gateway.policy.allowedHosts : null,
        blockedHosts: gateway.policy.blockedHosts,
        maxBytes: gateway.policy.maxResponseBytes,
        timeoutMs: gateway.policy.requestTimeoutMs,
        ...gateway.fetchOpts,
      });
      res.writeHead(r.status, copyResponseHeaders(r.headers, res, { 'content-type': r.headers['content-type'] || 'application/octet-stream' }));
      res.end(r.body);
      return true;
    } catch (err) {
      const status = err instanceof HttpFetchError && ['blocked_address', 'blocked_host', 'host_not_allowed', 'blocked_port', 'bad_scheme', 'bad_url'].includes(err.code) ? 403 : 502;
      return json(res, status, { error: err.code || 'fetch_error', message: err.message });
    }
  }
  if (path === '/' || path === '/index.html') {
    return html(res, 200, portalPage(gateway));
  }
  return json(res, 404, { error: 'not found' });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function portalPage(gateway) {
  const st = gateway.node.status();
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Becetti Internet — Gateway</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, "Segoe UI", Tahoma, sans-serif; margin: 0; background: #0b1020; color: #e6edf7; }
  header { padding: 18px 22px; border-bottom: 1px solid #1e2a44; display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap;}
  h1 { font-size: 18px; margin: 0; }
  .muted { color: #8aa0c0; font-size: 13px; }
  main { padding: 22px; max-width: 900px; margin: 0 auto; }
  .card { background: #121a2f; border: 1px solid #1e2a44; border-radius: 12px; padding: 16px; margin-bottom: 16px; }
  .row { display: flex; gap: 12px; flex-wrap: wrap; }
  .stat { flex: 1 1 120px; }
  .stat b { font-size: 22px; display: block; }
  input[type=text] { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #2b3b5f; background: #0b1225; color: #e6edf7; direction: ltr; }
  button { padding: 10px 16px; border-radius: 8px; border: 0; background: #3b82f6; color: white; font-weight: 600; cursor: pointer; }
  pre { background: #0b1225; padding: 12px; border-radius: 8px; overflow: auto; direction: ltr; font-size: 12px; max-height: 300px; }
  iframe { width: 100%; height: 420px; border: 1px solid #2b3b5f; border-radius: 8px; background: white; }
</style>
</head>
<body>
<header>
  <div>
    <h1>Becetti Internet — Gateway</h1>
    <div class="muted">بوابة إنترنت مصرّح بها داخل شبكة FUNP · ${escapeHtml(st.name || '')}</div>
  </div>
  <div class="muted">node: ${escapeHtml(st.nodeId.slice(0, 16))}…</div>
</header>
<main>
  <div class="card row">
    <div class="stat"><b>${st.links.length}</b><span class="muted">روابط مباشرة</span></div>
    <div class="stat"><b>${st.topology.nodes.length}</b><span class="muted">عقد في الشبكة</span></div>
    <div class="stat"><b>${st.gateways.length}</b><span class="muted">بوابات معروفة</span></div>
    <div class="stat"><b>${gateway.usage.ok}</b><span class="muted">طلبات ناجحة</span></div>
  </div>
  <div class="card">
    <h3>تصفح عبر البوابة</h3>
    <div class="muted">أدخل عنوان URL لجلبه عبر البوابة (تُطبَّق سياسة البوابة والحماية من SSRF).</div>
    <div class="row" style="margin-top:10px">
      <input id="u" type="text" placeholder="https://example.com" value="https://example.com"/>
      <button onclick="go()">افتح</button>
    </div>
    <div id="out" style="margin-top:12px"></div>
  </div>
  <div class="card">
    <h3>حالة الشبكة</h3>
    <pre id="status">جاري التحميل…</pre>
  </div>
</main>
<script>
async function go(){
  const url = document.getElementById('u').value.trim();
  const out = document.getElementById('out');
  if(!url) return;
  out.innerHTML = '<div class="muted">جاري الجلب…</div>';
  try {
    const r = await fetch('/proxy?url=' + encodeURIComponent(url));
    if(!r.ok){ out.textContent = 'خطأ: HTTP ' + r.status + ' ' + (await r.text()); return; }
    const ct = r.headers.get('content-type') || '';
    if(ct.includes('text/html')){
      const text = await r.text();
      out.innerHTML = '<div class="muted">HTTP ' + r.status + ' · ' + ct + '</div>';
      const f = document.createElement('iframe');
      f.srcdoc = text;
      out.appendChild(f);
    } else if(ct.includes('text/') || ct.includes('json')){
      out.innerHTML = '<pre></pre>';
      out.querySelector('pre').textContent = await r.text();
    } else {
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.textContent = 'تنزيل (' + Math.round(blob.size/1024) + ' KB)';
      out.innerHTML = ''; out.appendChild(a);
    }
  } catch(e){ out.textContent = 'خطأ: ' + e.message; }
}
async function refresh(){
  try {
    const r = await fetch('/api/status');
    const j = await r.json();
    document.getElementById('status').textContent = JSON.stringify({ nodeId: j.nodeId, listening: j.listening, links: j.links.length, nodes: j.topology.nodes.length, gateways: j.gateways.map(g=>g.nodeId.slice(0,8)), stats: { packetsSent: j.stats.packetsSent, packetsReceived: j.stats.packetsReceived, forwarded: j.stats.packetsForwarded, rttMs: Math.round(j.stats.rttMs) } }, null, 2);
  } catch(e){ document.getElementById('status').textContent = 'offline: ' + e.message; }
}
refresh(); setInterval(refresh, 3000);
</script>
</body>
</html>`;
}

/** Compatibility helper used by gateway.mjs (not a proxy itself). */
export async function sendHttpResponse(gateway, req, res) {
  return handlePortalRequest(gateway, req, res);
}

/**
 * Start the HTTP endpoint for a gateway.
 * @param {{host?:string, port?:number, gateway:import('./gateway.mjs').Gateway}} opts
 */
export async function startProxyServer({ host = '0.0.0.0', port = 8080, gateway }) {
  const server = http.createServer(async (req, res) => {
    try {
      // Absolute-form request target => HTTP forward-proxy usage
      if (/^https?:\/\//i.test(req.url || '')) {
        const target = req.url;
        try {
          const bodyBuf = ['GET', 'HEAD'].includes(req.method) ? null : await readBody(req);
          const headers = {};
          for (const [k, v] of Object.entries(req.headers)) {
            if (!HOP_REQUEST_HEADERS.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
          }
          const r = await fetchUrl(target, {
            method: req.method,
            headers,
            body: bodyBuf,
            maxBytes: gateway.policy.maxResponseBytes,
            timeoutMs: gateway.policy.requestTimeoutMs,
            allowedHosts: gateway.policy.allowedHosts.length ? gateway.policy.allowedHosts : null,
            blockedHosts: gateway.policy.blockedHosts,
            ...gateway.fetchOpts,
          });
          res.writeHead(r.status, copyResponseHeaders(r.headers, res));
          res.end(r.body);
        } catch (err) {
          const status = err instanceof HttpFetchError && ['blocked_address', 'blocked_host', 'host_not_allowed', 'blocked_port', 'bad_scheme', 'bad_url'].includes(err.code) ? 403 : 502;
          json(res, status, { error: err.code || 'fetch_error', message: err.message });
        }
        return;
      }
      await handlePortalRequest(gateway, req, res);
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: 'internal_error', message: err.message });
      else res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  return {
    server,
    host: addr.address,
    port: addr.port,
    address: () => `http://${addr.address}:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
