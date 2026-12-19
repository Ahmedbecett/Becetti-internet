/**
 * Serve the Becetti web UI from the daemon alongside the JSON API.
 * /api/* and /proxy -> daemon handlers; everything else -> apps/web static files.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { daemonApi } from './daemon.mjs';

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

/** Path of the web UI directory (apps/web). */
export function webRoot() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../apps/web');
}

export async function createUiServer({ node, host = '127.0.0.1', port = 46657, discovery = null, siteHost = null }) {
  // daemon API binds its own port; we instead mount the UI + API on one port:
  // easiest is to ask daemonApi for a temporary server and reuse its handler by
  // proxying. Simpler: run the daemon API on the same port and append static
  // handling — implemented by daemonApi's handler factory.
  const { createDaemonHandler } = await import('./daemon.mjs');
  const apiHandler = createDaemonHandler({ node, discovery, siteHost });
  const root = webRoot();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${host}:${port}`);
    if (url.pathname.startsWith('/api/') || url.pathname === '/proxy') return apiHandler(req, res);
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(root, file);
    if (!full.startsWith(root)) {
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
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  return { server, host: addr.address, port: addr.port, close: () => new Promise((r) => server.close(() => r())) };
}
