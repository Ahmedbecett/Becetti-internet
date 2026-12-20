/**
 * Network adapters: how FUNP links are carried.
 *
 * The engine talks to a `network` object with two methods:
 *   listen(options, onConnection) -> Promise<{port}>
 *   dial(address, options)        -> Promise<socketLike>
 *
 * A `socketLike` supports:
 *   - sending binary messages:  send(buf)
 *   - closing:                  close()
 *   - Node-style events:        on('message'|'close'|'error', fn)
 *   - or browser-style:         addEventListener('message'|'close'|'error', fn)
 *     with messages delivered as `{data}` events.
 */
import { WebSocketServer, WebSocket as NodeWebSocket } from 'ws';

export function normalizeWsUrl(address) {
  const s = String(address);
  // Satellite/line peers keep their scheme: they speak the length-prefixed
  // FUNP line protocol, not WebSocket.
  if (/^(wss?|line):\/\//i.test(s)) return s;
  return `ws://${s}`;
}

export class WsNetwork {
  constructor({ logger = null } = {}) {
    this.logger = logger;
    this.server = null;
    this.port = null;
    this.host = null;
  }

  /**
   * Start listening for incoming FUNP links over WebSocket/TCP.
   * @param {{host?:string, port?:number}} options
   * @param {(socket:any, info:{remoteAddr:string}) => void} onConnection
   */
  async listen({ host = '0.0.0.0', port = 0 } = {}, onConnection) {
    if (this.server) throw new Error('WsNetwork already listening');
    const server = new WebSocketServer({ host, port, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false });
    this.server = server;
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const addr = server.address();
    this.port = addr.port;
    this.host = addr.address;
    server.on('connection', (ws, req) => {
      ws._remoteAddr = req.socket.remoteAddress || '';
      ws._remotePort = req.socket.remotePort || 0;
      onConnection(ws, { remoteAddr: ws._remoteAddr, remotePort: ws._remotePort });
    });
    server.on('error', (err) => {
      this.logger?.warn(`ws server error: ${err.message}`);
    });
    return { port: this.port, host: this.host, address: addr };
  }

  /**
   * Dial a peer.
   * @param {string} address e.g. "192.168.1.5:46656" or "ws://host:port"
   * @param {{timeoutMs?:number}} [options]
   */
  async dial(address, { timeoutMs = 6000 } = {}) {
    const url = normalizeWsUrl(address);
    if (/^line:\/\//i.test(url)) {
      // A line:// peer (satellite hub / serial bridge): dial with the line
      // protocol. Imported lazily so network.mjs has no static dependency.
      const { LineNetwork } = await import('./satellite.mjs');
      return await new LineNetwork().dial(url, { timeoutMs });
    }
    return await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new NodeWebSocket(url, {
        handshakeTimeout: timeoutMs,
        perMessageDeflate: false,
        maxPayload: 4 * 1024 * 1024,
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {}
        reject(new Error(`dial timeout: ${url}`));
      }, timeoutMs);
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws._remoteAddr = address;
        resolve(ws);
      });
      ws.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  async close() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    for (const client of server.clients) {
      try {
        client.terminate();
      } catch {}
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

/**
 * Browser / React-Native-compatible network adapter: dial-only (a browser tab
 * cannot accept inbound TCP connections, so it can only be a leaf node).
 * Pass `{ dial }` using the platform's native WebSocket.
 */
export class BrowserNetwork {
  constructor({ WebSocketImpl = globalThis.WebSocket, timeoutMs = 6000 } = {}) {
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
  }

  async listen() {
    throw new Error('BrowserNetwork cannot listen (browsers cannot accept inbound sockets)');
  }

  async dial(address) {
    const url = normalizeWsUrl(address);
    const WS = this.WebSocketImpl;
    if (!WS) throw new Error('no WebSocket implementation available');
    return await new Promise((resolve, reject) => {
      let settled = false;
      let ws;
      try {
        ws = new WS(url);
      } catch (err) {
        return reject(err);
      }
      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error(`dial timeout: ${url}`));
      }, this.timeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      });
      ws.addEventListener('error', (ev) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`dial failed: ${url} ${ev?.message || ''}`));
      });
    });
  }

  async close() {}
}
