#!/usr/bin/env node
/**
 * Static server for the Becetti web UI.
 *   node apps/web/serve.mjs            -> serves on http://0.0.0.0:5173
 *   node apps/web/serve.mjs --api http://127.0.0.1:46657
 * The UI talks to the daemon API (default same-origin; override with ?api=).
 * When --api is set, /api and /proxy requests are reverse-proxied to it so the
 * UI can be served from a different origin without CORS headaches.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const PORT = Number(arg('port', process.env.PORT || 5173));
const HOST = arg('host', '0.0.0.0');
const API = arg('api', process.env.BECETTI_API || '');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function proxyToApi(req, res) {
  const target = new URL(API);
  const opts = {
    hostname: target.hostname,
    port: target.port || 80,
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: target.host },
  };
  const p = http.request(opts, (pr) => {
    res.writeHead(pr.statusCode || 502, pr.headers);
    pr.pipe(res);
  });
  p.on('error', (err) => {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'daemon unreachable: ' + err.message }));
  });
  req.pipe(p);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (API && (url.pathname.startsWith('/api/') || url.pathname === '/proxy')) return proxyToApi(req, res);

  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(__dirname, file);
  if (!full.startsWith(__dirname)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
});
server.listen(PORT, HOST, () => {
  console.log(`Becetti web UI on http://${HOST}:${PORT}${API ? ` (proxying /api to ${API})` : ''}`);
});
