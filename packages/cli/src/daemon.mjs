/**
 * Local JSON API + portal for the Becetti daemon.
 *
 * Bound to 127.0.0.1 by default (never 0.0.0.0 unless the user explicitly
 * passes --local-host). Apps on the same machine (Electron shell, browser
 * extension, Android via `adb forward tcp:46657 tcp:46657`, scripts) use it to:
 *
 *   GET  /api/status                         node status (links, topology, stats)
 *   GET  /api/me                             identity & addresses
 *   GET  /api/peers                          configured outbound peers
 *   POST /api/peers            {address}     add & dial a peer
 *   DELETE /api/peers          {address}     remove a peer
 *   POST /api/request          {to, service, payload, timeoutMs}
 *   POST /api/fetch            {url, method, headers, body}   -> JSON (base64 body)
 *   GET  /api/fetch?url=...                  -> raw bytes through a gateway
 *   GET  /api/gateways
 *   GET  /api/names                             BNS name records known locally
 *   POST /api/names        {name, site?, services?}  publish a name record (signed by this node)
 *   GET  /api/resolve?name=alice.becetti        resolve a BNS name -> nodeId/site
 *   GET  /api/web?node=<id>&site=<s>&path=/    Becetti Web page fetch (raw bytes, in-mesh)
 *   GET  /api/discovery                        LAN discovery state/counters
 *   POST /api/discovery    {enabled, port?}    enable/disable LAN auto-discovery
 *   GET  /api/topology
 *   GET  /api/events                         Server-Sent Events stream
 *   GET  /proxy?url=...                      raw bytes through a gateway (for <iframe>/webview)
 *   GET  /                                   minimal portal page
 */
import http from 'node:http';
import { NodeEvent, formatBytes } from '@becetti/funp-core';
import { URL } from 'node:url';

function json(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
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

export function createDaemonHandler({ node, discovery = null, siteHost = null }) {
  return async function daemonHandler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
          'access-control-allow-headers': 'content-type',
        });
        res.end();
        return;
      }

      if (p === '/api/status' && req.method === 'GET') {
        const st = node.status();
        return json(res, 200, {
          nodeId: st.nodeId,
          name: st.name,
          protocol: st.stats ? 1 : 1,
          listening: st.listening,
          links: st.links,
          topology: st.topology,
          gateways: st.gateways,
          names: st.names || [],
          discovery: discovery ? { enabled: discovery.started, counters: discovery.counters, port: discovery.port } : { enabled: false },
          routes: st.routes,
          stats: {
            ...st.stats,
            rttMs: Math.round((st.stats.rttMs || 0) * 10) / 10,
            bytesSentHuman: formatBytes(st.stats.bytesSent),
            bytesReceivedHuman: formatBytes(st.stats.bytesReceived),
          },
        });
      }

      if (p === '/api/me' && req.method === 'GET') {
        return json(res, 200, {
          nodeId: node.nodeId,
          name: node.name,
          x25519: node.identity.x25519.pub.toString('base64url'),
          listening: node.listeningPort,
        });
      }

      if (p === '/api/peers') {
        if (req.method === 'GET') {
          return json(res, 200, [...node.peers.values()].map((peer) => ({ address: peer.address, connected: peer.connected, failures: peer.failures })));
        }
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!body.address) return json(res, 400, { error: 'missing address' });
        if (req.method === 'POST') {
          node.addPeer(body.address, { pinNodeId: body.pinNodeId || null });
          return json(res, 200, { ok: true, address: body.address });
        }
        if (req.method === 'DELETE') {
          node.removePeer(body.address);
          return json(res, 200, { ok: true });
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      if (p === '/api/request' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!body.to || !body.service) return json(res, 400, { error: 'to and service are required' });
        try {
          const result = await node.request(body.to, { service: body.service, payload: body.payload ?? null, timeoutMs: body.timeoutMs || undefined });
          return json(res, 200, { ok: true, result });
        } catch (err) {
          return json(res, 502, { ok: false, error: err.message });
        }
      }

      if (p === '/api/fetch') {
        let opts;
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          opts = body;
        } else {
          opts = { url: url.searchParams.get('url'), method: 'GET' };
        }
        if (!opts.url) return json(res, 400, { error: 'missing url' });
        try {
          const result = opts.method && opts.method !== 'GET'
            ? await node.fetchUrl(opts.url, { method: opts.method, headers: opts.headers || {}, body: opts.body || null, timeoutMs: opts.timeoutMs || 30000 })
            : await node.fetchAny(opts.url, { timeoutMs: opts.timeoutMs || 30000 });
          if (req.method === 'GET') {
            res.writeHead(result.status, { 'content-type': result.headers['content-type'] || 'application/octet-stream', 'x-becetti-via': result.via || '', 'x-becetti-cached': result.cached ? '1' : '0', 'cache-control': 'no-store' });
            res.end(result.body);
            return;
          }
          return json(res, 200, { status: result.status, headers: result.headers, body: result.body.toString('base64'), truncated: result.truncated, via: result.via, cached: !!result.cached });
        } catch (err) {
          return json(res, 502, { error: err.message });
        }
      }

      if (p === '/proxy' && req.method === 'GET') {
        const target = url.searchParams.get('url');
        if (!target) return json(res, 400, { error: 'missing url parameter' });
        try {
          const result = await node.fetchUrl(target, { timeoutMs: 30000 });
          res.writeHead(result.status, { 'content-type': result.headers['content-type'] || 'application/octet-stream', 'x-becetti-via': result.via, 'cache-control': 'no-store' });
          res.end(result.body);
          return;
        } catch (err) {
          return json(res, 502, { error: err.message });
        }
      }

      if (p === '/api/names') {
        if (req.method === 'GET') {
          return json(res, 200, { records: node.names.all(), conflicts: [...node.names.conflicts.keys()] });
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          if (!body.name) return json(res, 400, { error: 'missing name' });
          try {
            const { createNameRecord } = await import('@becetti/funp-core');
            const rec = createNameRecord(node.identity, {
              name: body.name,
              site: body.site || undefined,
              services: Array.isArray(body.services) ? body.services : ['web'],
              seq: Number.isFinite(body.seq) ? body.seq : Math.floor(Date.now() / 1000),
            });
            await node.publishName(rec);
            return json(res, 200, { ok: true, record: rec });
          } catch (err) {
            return json(res, 400, { error: err.message });
          }
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      if (p === '/api/resolve' && req.method === 'GET') {
        const name = url.searchParams.get('name');
        if (!name) return json(res, 400, { error: 'missing name' });
        const known = [...node.topology.nodes.keys(), ...node.links.keys(), node.nodeId];
        const resolved = node.names.resolve(name, { nodes: known });
        return json(res, 200, { name, resolved: resolved || null });
      }

      // Becetti Web: fetch a page from a site hosted inside the mesh.
      //   /api/web?name=alice.becetti&path=/blog/    (resolve via BNS)
      //   /api/web?node=<nodeId>&site=alice&path=/   (direct)
      if (p === '/api/web' && req.method === 'GET') {
        try {
          const name = url.searchParams.get('name');
          const targetPath = url.searchParams.get('path') || '/';
          let result;
          if (name) {
            result = await node.fetchAny(`${name}${targetPath}`, { timeoutMs: 15000 });
          } else {
            const targetNode = url.searchParams.get('node');
            const site = url.searchParams.get('site');
            if (!targetNode || !site) return json(res, 400, { error: 'provide name=... or node=...&site=...' });
            const r = await node.webGet(targetNode, { site, path: targetPath, timeoutMs: 15000 });
            result = { status: r.status, headers: { 'content-type': r.contentType, 'x-becetti-host': targetNode }, body: r.body, via: targetNode };
          }
          res.writeHead(result.status, {
            'content-type': result.headers['content-type'] || 'application/octet-stream',
            'x-becetti-host': result.headers['x-becetti-host'] || result.via || '',
            'x-becetti-via': result.via || '',
            'cache-control': 'no-store',
          });
          res.end(result.body);
          return;
        } catch (err) {
          return json(res, 502, { error: err.message });
        }
      }

      if (p === '/api/discovery') {
        if (req.method === 'GET') {
          return json(res, 200, {
            enabled: !!discovery?.started,
            counters: discovery?.counters || null,
            port: discovery?.port ?? null,
            interfaces: discovery ? discovery.constructor.localMulticastInterfaces() : [],
          });
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          if (!discovery) return json(res, 400, { error: 'daemon started with --no-discovery' });
          try {
            if (body.enabled) await discovery.start();
            else discovery.stop();
            return json(res, 200, { ok: true, enabled: discovery.started });
          } catch (err) {
            return json(res, 500, { error: err.message });
          }
        }
        return json(res, 405, { error: 'method not allowed' });
      }

      if (p === '/api/gateways' && req.method === 'GET') return json(res, 200, node.gatewayDescriptions());

      if (p === '/api/gateways/probe' && (req.method === 'POST' || req.method === 'GET')) {
        try {
          const results = await node.probeGateways({ timeoutMs: 4000 });
          return json(res, 200, { ok: true, gateways: results });
        } catch (err) {
          return json(res, 502, { ok: false, error: err.message });
        }
      }

      // Measure a real fetch through a specific gateway (or the best one).
      if (p === '/api/gateway/test' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const target = body.url || 'http://site.example:8080/data';
        const started = Date.now();
        try {
          const result = await node.fetchUrl(target, { gatewayNodeId: body.nodeId || undefined, timeoutMs: body.timeoutMs || 15000 });
          return json(res, 200, {
            ok: true,
            nodeId: body.nodeId || result.via,
            via: result.via,
            status: result.status,
            bytes: result.body.length,
            cached: !!result.cached,
            elapsedMs: Date.now() - started,
            url: target,
          });
        } catch (err) {
          return json(res, 200, { ok: false, nodeId: body.nodeId || null, url: target, elapsedMs: Date.now() - started, error: err.message });
        }
      }
      if (p === '/api/topology' && req.method === 'GET') return json(res, 200, node.topology.snapshot());

      if (p === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'access-control-allow-origin': '*' });
        res.write(': connected\n\n');
        const events = [NodeEvent.LINK_UP, NodeEvent.LINK_DOWN, NodeEvent.ROUTE_CHANGE, NodeEvent.PEER_ANNOUNCE, NodeEvent.PACKET_IN];
        const offs = events.map((ev) =>
          node.on(ev, (data) => {
            try {
              res.write(`event: ${ev}\ndata: ${JSON.stringify({ ev, ...data })}\n\n`);
            } catch {}
          }),
        );
        const hb = setInterval(() => {
          try {
            res.write(': hb\n\n');
          } catch {}
        }, 15000);
        req.on('close', () => {
          clearInterval(hb);
          offs.forEach((off) => off());
        });
        return;
      }

      if (p === '/' && req.method === 'GET') {
        const st = node.status();
        const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>Becetti Internet — Node</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;background:#0b1020;color:#e6edf7;margin:0;padding:24px}pre{background:#121a2f;padding:12px;border-radius:10px;overflow:auto}direction:ltr;button{padding:8px 14px;border:0;border-radius:8px;background:#3b82f6;color:#fff;cursor:pointer}input{padding:8px;border-radius:8px;border:1px solid #2b3b5f;background:#0b1225;color:#fff;width:60%;direction:ltr}</style>
</head><body><h2>Becetti Internet — عقدة محلية</h2>
<p class="muted">${st.name} · ${st.nodeId.slice(0, 16)}… · روابط: ${st.links.length} · عقد: ${st.topology.nodes.length} · بوابات: ${st.gateways.length}</p>
<div><input id="u" value="https://example.com"> <button onclick="go()">تصفح عبر الشبكة</button></div>
<div id="out" style="margin-top:12px"></div>
<pre id="st"></pre>
<script>
async function go(){const url=document.getElementById('u').value.trim();const out=document.getElementById('out');out.textContent='جاري الجلب…';
try{const r=await fetch('/api/fetch?url='+encodeURIComponent(url));const ct=r.headers.get('content-type')||'';out.innerHTML='<div style="opacity:.7">HTTP '+r.status+' · '+ct+'</div>';
if(ct.includes('text/html')){const t=await r.text();const f=document.createElement('iframe');f.style.cssText='width:100%;height:420px;background:#fff;border-radius:8px';f.srcdoc=t;out.appendChild(f);}else{const t=await r.text();const p=document.createElement('pre');p.textContent=t.slice(0,5000);out.appendChild(p);} }catch(e){out.textContent='خطأ: '+e.message;}}
async function st(){try{const j=await (await fetch('/api/status')).json();document.getElementById('st').textContent=JSON.stringify({links:j.links.length,nodes:j.topology.nodes.length,gateways:j.gateways.map(g=>g.nodeId.slice(0,8)),rttMs:j.stats.rttMs,sent:j.stats.packetsSent,recv:j.stats.packetsReceived,fwd:j.stats.packetsForwarded},null,2);}catch(e){}}
st();setInterval(st,3000);
</script></body></html>`;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: err.message });
      else res.end();
    }
  };
}

export async function daemonApi({ node, host = '127.0.0.1', port = 46657, discovery = null, siteHost = null }) {
  const server = http.createServer(createDaemonHandler({ node, discovery, siteHost }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  return {
    server,
    host: addr.address,
    port: addr.port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
