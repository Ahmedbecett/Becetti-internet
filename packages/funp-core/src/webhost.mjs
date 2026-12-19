/**
 * Becetti Web — hosting sites inside the FUNP mesh.
 *
 * Any node can serve static sites to the whole mesh through the `web.get` and
 * `web.list` request services. A site is a directory on disk (default index
 * `index.html`). Requests are path-sanitized and size-limited.
 *
 * Together with BNS (names.mjs) this is "our own internet": names resolve to
 * nodes, nodes serve pages to each other without touching the public web.
 *
 * Services:
 *   web.get   {site, path}  -> {status, contentType, body(base64), size, site, path}
 *   web.list  {}            -> {sites: [{site, title, description}]}
 */
import fs from 'node:fs';
import path from 'node:path';

export const WEB_MAX_FILE_BYTES = 4 * 1024 * 1024;

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
});

/** Normalize a URL path inside a site; rejects traversal. Returns null if invalid. */
export function sanitizeSitePath(input) {
  let p = String(input ?? '/').split('?')[0].split('#')[0];
  try {
    p = decodeURIComponent(p);
  } catch {
    return null;
  }
  if (p.includes('\0')) return null;
  p = p.replace(/\\/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  const parts = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null; // never allow parent traversal
    if (seg.length > 200) return null;
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

/**
 * SiteHost attaches web.get / web.list services to a MeshNode.
 */
export class SiteHost {
  /**
   * @param {object} opts
   * @param {import('./engine.mjs').MeshNode} opts.node
   * @param {Record<string, {root: string, title?: string, description?: string, index?: string}>} opts.sites
   */
  constructor({ node, sites = {} }) {
    if (!node) throw new Error('SiteHost requires a node');
    this.node = node;
    this.sites = new Map();
    for (const [name, cfg] of Object.entries(sites)) {
      const label = String(name).toLowerCase().split('.')[0];
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) throw new Error(`invalid site name: ${name}`);
      this.sites.set(label, {
        root: path.resolve(cfg.root),
        title: cfg.title || label,
        description: cfg.description || '',
        index: cfg.index || 'index.html',
      });
    }
    this._unsubscribe = [];
    this._unsubscribe.push(node.onRequest('web.get', (ctx) => this._handleGet(ctx)));
    this._unsubscribe.push(node.onRequest('web.list', () => this._list()));
  }

  addSite(name, cfg) {
    const label = String(name).toLowerCase().split('.')[0];
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) throw new Error(`invalid site name: ${name}`);
    this.sites.set(label, {
      root: path.resolve(cfg.root),
      title: cfg.title || label,
      description: cfg.description || '',
      index: cfg.index || 'index.html',
    });
  }

  _list() {
    return {
      sites: [...this.sites.entries()].map(([site, cfg]) => ({ site, title: cfg.title, description: cfg.description })),
    };
  }

  async _handleGet({ payload }) {
    const p = payload || {};
    const siteLabel = String(p.site || '').toLowerCase().split('.')[0];
    const cfg = this.sites.get(siteLabel);
    if (!cfg) return { status: 404, contentType: 'text/plain; charset=utf-8', body: Buffer.from(`no such site: ${siteLabel}`).toString('base64'), size: 0 };
    const clean = sanitizeSitePath(p.path || '/');
    if (clean === null) {
      return { status: 400, contentType: 'text/plain; charset=utf-8', body: Buffer.from('bad path').toString('base64'), size: 0 };
    }
    let rel = clean === '/' ? `/${cfg.index}` : clean;
    let filePath = path.resolve(cfg.root, '.' + rel);
    // Prevent escaping the site root (defense in depth)
    if (filePath !== cfg.root && !filePath.startsWith(cfg.root + path.sep)) {
      return { status: 403, contentType: 'text/plain; charset=utf-8', body: Buffer.from('forbidden').toString('base64'), size: 0 };
    }
    try {
      let st = await fs.promises.stat(filePath);
      if (st.isDirectory()) {
        rel = rel.replace(/\/$/, '') + `/${cfg.index}`;
        filePath = path.resolve(cfg.root, '.' + rel);
        if (filePath !== cfg.root && !filePath.startsWith(cfg.root + path.sep)) {
          return { status: 403, contentType: 'text/plain; charset=utf-8', body: Buffer.from('forbidden').toString('base64'), size: 0 };
        }
        try {
          st = await fs.promises.stat(filePath);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            return { status: 404, contentType: 'text/plain; charset=utf-8', body: Buffer.from(`not found: ${clean}`).toString('base64'), size: 0, site: siteLabel };
          }
          throw err;
        }
      }
      if (!st.isFile()) throw new Error('not a file');
      // Symlinks are not followed outside the site root: resolve and re-check.
      const real = await fs.promises.realpath(filePath);
      const realRoot = await fs.promises.realpath(cfg.root);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        return { status: 403, contentType: 'text/plain; charset=utf-8', body: Buffer.from('forbidden').toString('base64'), size: 0, site: siteLabel };
      }
      if (st.size > WEB_MAX_FILE_BYTES) {
        return { status: 413, contentType: 'text/plain; charset=utf-8', body: Buffer.from('file too large').toString('base64'), size: st.size };
      }
      const data = await fs.promises.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      return {
        status: 200,
        contentType,
        body: data.toString('base64'),
        size: data.length,
        site: siteLabel,
        path: rel,
        title: cfg.title,
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { status: 404, contentType: 'text/plain; charset=utf-8', body: Buffer.from(`not found: ${clean}`).toString('base64'), size: 0, site: siteLabel };
      }
      return { status: 500, contentType: 'text/plain; charset=utf-8', body: Buffer.from('site error').toString('base64'), size: 0, site: siteLabel };
    }
  }

  /** Remove the services from the node. */
  close() {
    for (const off of this._unsubscribe) {
      try {
        off();
      } catch {}
    }
    this._unsubscribe = [];
  }
}
