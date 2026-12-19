/**
 * FREEWEB Directory — "internet from around the world".
 *
 * A FREEWEB phone/station can reach the public internet through **any
 * authorised gateway it can reach** (a community mesh node, a public library /
 * university / NGO station, a partner hotspot, …). This module defines the
 * portable, human-editable list of those gateways so people can share a single
 * text file instead of typing IP addresses one by one.
 *
 * A directory file is either:
 *
 *   1. JSON:   { "version": 1, "entries": [ { "name": "...", "host": "host",
 *               "port": 46656, "transport": "ws" | "line", "operator": "...",
 *               "note": "..." } ] }
 *   2. Lines:  name | host:port | note            (# starts a comment)
 *
 *   host may be a DNS name, an IPv4 literal, `host:port`, `ws://host:port`
 *   or `line://host:port`; the port defaults to 46656 and the transport to ws.
 *
 * There are NO pre-filled host addresses in this module: every gateway in a
 * directory is operated by a real person/organisation, so addresses must come
 * from the operator (their site / their station's `/__directory`). Inventing
 * addresses would be lying to the user.
 *
 * `probeEntries()` dials each entry (WebSocket or line handshake) to tell
 * which ones are reachable right now.
 */
import { WebSocket } from 'ws';
import net from 'node:net';
import fs from 'node:fs';

export const DIRECTORY_VERSION = 1;
export const DEFAULT_GATEWAY_PORT = 46656;

/** Path a station serves its directory on (in addition to its proxy port). */
export const DIRECTORY_PATH = '/__directory';

const HOST_RE = /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function cleanStr(v, max = 120) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/**
 * Normalise one raw entry. Returns `{ ok: true, entry }` or `{ ok: false, error }`.
 * Never throws.
 */
export function normalizeEntry(raw) {
  let host = '';
  let port = DEFAULT_GATEWAY_PORT;
  let transport = 'ws';
  let name = '';
  let operator = '';
  let note = '';
  if (typeof raw === 'string') {
    // "name | host:port | note"  or  "host:port"
    const parts = raw.split('|').map((p) => p.trim());
    if (parts.length > 1) {
      name = parts[0];
      raw = { name: parts[0], host: parts[1], note: parts.slice(2).join(' | ') };
    } else {
      raw = { host: parts[0] };
    }
  }
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'entry is not an object' };
  host = cleanStr(raw.host ?? raw.address ?? '', 253);
  name = cleanStr(raw.name ?? name, 64);
  operator = cleanStr(raw.operator ?? '', 64);
  note = cleanStr(raw.note ?? note, 160);
  if (Number.isFinite(Number(raw.port)) && Number(raw.port) > 0) port = Number(raw.port);
  if (raw.transport === 'line' || raw.transport === 'ws') transport = raw.transport;

  if (!host) return { ok: false, error: 'missing host' };
  // Strip scheme; a scheme implies the transport.
  const scheme = /^([a-z]+):\/\//i.exec(host);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    if (s === 'ws' || s === 'wss' || s === 'http' || s === 'https') transport = 'ws';
    else if (s === 'line' || s === 'tcp') transport = 'line';
    host = host.slice(scheme[0].length);
  }
  host = host.replace(/\/.*$/, '').replace(/^\[|\]$/g, '');
  // host:port suffix
  const m = /^(.*):(\d{1,5})$/.exec(host);
  if (m) {
    host = m[1];
    port = Number(m[2]);
  }
  host = host.toLowerCase();
  if (!host || !HOST_RE.test(host)) return { ok: false, error: `invalid host: ${host || '(empty)'}` };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: `invalid port: ${port}` };

  const entry = {
    name: name || host,
    host,
    port,
    transport,
  };
  if (operator) entry.operator = operator;
  if (note) entry.note = note;
  return { ok: true, entry };
}

/**
 * Parse a directory text (JSON or line format).
 * @returns {{ entries: object[], errors: string[] }}
 */
export function parseDirectory(text) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  const push = (raw, where) => {
    const r = normalizeEntry(raw);
    if (!r.ok) {
      errors.push(`${where}: ${r.error}`);
      return;
    }
    const key = `${r.entry.transport}://${r.entry.host}:${r.entry.port}`;
    if (seen.has(key)) return; // duplicate
    seen.add(key);
    entries.push(r.entry);
  };
  const s = String(text ?? '').trim();
  if (!s) return { entries, errors };
  if (s.startsWith('{') || s.startsWith('[')) {
    let doc;
    try {
      doc = JSON.parse(s);
    } catch (err) {
      return { entries, errors: [`invalid JSON: ${err.message}`] };
    }
    const list = Array.isArray(doc) ? doc : Array.isArray(doc.entries) ? doc.entries : null;
    if (!list) return { entries, errors: ['JSON has no "entries" array'] };
    list.forEach((raw, i) => push(raw, `entry[${i}]`));
    return { entries, errors };
  }
  const lines = s.split(/\r?\n/);
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    push(t, `line ${i + 1}`);
  });
  return { entries, errors };
}

/** Render entries back to the portable line format (readable, editable). */
export function formatDirectory(entries) {
  const lines = ['# FREEWEB directory v1', '# name | host:port | note'];
  for (const e of entries) {
    // A line-protocol entry keeps its scheme so format→parse is lossless.
    const addr = `${e.transport === 'line' ? 'line://' : ''}${e.host}:${e.port}`;
    const parts = [e.name || e.host, addr, e.note || ''];
    lines.push(parts.join(' | ').replace(/\s+\|\s+$/, ''));
  }
  return lines.join('\n') + '\n';
}

/** Load a directory from a JSON/text file (never throws). */
export function loadDirectoryFile(file) {
  try {
    return parseDirectory(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { entries: [], errors: [err.code === 'ENOENT' ? `no directory file at ${file}` : err.message] };
  }
}

function probeWs(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    let ws;
    const finish = (reachable, error) => {
      if (done) return;
      done = true;
      try {
        ws?.terminate();
      } catch {}
      resolve({ reachable, rttMs: Date.now() - started, error: error || null });
    };
    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    if (timer.unref) timer.unref();
    try {
      ws = new WebSocket(`ws://${host}:${port}`, { handshakeTimeout: timeoutMs, perMessageDeflate: false });
    } catch (err) {
      clearTimeout(timer);
      return finish(false, err.message);
    }
    ws.once('open', () => {
      clearTimeout(timer);
      finish(true, null);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      finish(false, err.code || err.message);
    });
  });
}

function probeLine(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const sock = net.connect({ host, port });
    const finish = (reachable, error) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolve({ reachable, rttMs: Date.now() - started, error: error || null });
    };
    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    if (timer.unref) timer.unref();
    sock.once('connect', () => {
      clearTimeout(timer);
      finish(true, null);
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      finish(false, err.code || err.message);
    });
  });
}

/**
 * Probe every directory entry for reachability.
 * @param {object[]} entries
 * @param {{timeoutMs?: number, concurrency?: number}} [opts]
 */
export async function probeEntries(entries, { timeoutMs = 2500, concurrency = 16 } = {}) {
  const out = new Array(entries.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= entries.length) return;
      const e = entries[i];
      const r = e.transport === 'line' ? await probeLine(e.host, e.port, timeoutMs) : await probeWs(e.host, e.port, timeoutMs);
      out[i] = { ...e, ...r };
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, entries.length)) }, worker));
  return out;
}

/**
 * Well-known community networks that publish open/authorised Wi-Fi & mesh
 * access maps. We do NOT know their node addresses (they change), so we link to
 * their official pages only — no invented hosts. FREEWEB is not affiliated with
 * any of them; check each network's map and terms before joining.
 */
export const COMMUNITY_NETWORKS = Object.freeze([
  { name: 'NYC Mesh', site: 'https://nycmesh.net', region: 'New York, USA', kind: 'community mesh' },
  { name: 'Freifunk', site: 'https://freifunk.net', region: 'Germany (many cities)', kind: 'community mesh' },
  { name: 'guifi.net', site: 'https://guifi.net', region: 'Catalonia / Spain', kind: 'community mesh' },
  { name: 'AWMN', site: 'https://www.awmn.net', region: 'Athens, Greece', kind: 'wireless community' },
]);
