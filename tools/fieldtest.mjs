#!/usr/bin/env node
/**
 * tools/fieldtest.mjs — على الأرض: اختبار محطة FREEWEB حقيقية.
 *
 * هذا السكربت لا يستخدم أي شيء محلي: يتصل بمحطة FREEWEB تعمل فعلاً على
 * Raspberry Pi / Linux (أو على جهازك)، ويتحقق من كل طبقة على حدة:
 *
 *   1) حالة المحطة: GET http://<station>:<proxy>/__station
 *   2) DNS عبر المحطة: استعلام A حقيقي (UDP إلى منفذ DNS على المحطة) لنطاق عام
 *   3) HTTPS عبر بروكسي CONNECT الصريح: TLS حقيقي إلى example.com (شهادة تُتحقّق!)
 *   4) HTTPS عبر الوكيل الشفّاف (SNI): اتصال TLS إلى منفذ 46659 مع SNI=example.com
 *   5) HTTP عبر الوكيل الشفّاف (Host): طلب GET http://example.com/ إلى منفذ 46660
 *   6) (اختياري) تبديل البوابة: طلبان متتاليان مع --failover-wait
 *
 * كل خطوة تطبع ✔ أو ✗ مع التفاصيل. الخروج بغير صفر إن فشل أي اختبار.
 *
 * الاستخدام:
 *   node tools/fieldtest.mjs --station 10.42.0.1 --proxy-port 46661 --dns-port 46662 \
 *        --tls-port 46659 --http-port 46660 [--host example.com] [--json report.json]
 *
 * ملاحظة صادقة: بيئة البناء (الساندبوكس) لا تملك إنترنتاً عاماً، لذلك هذا السكربت
 * لم يُشغَّل هنا ضد إنترنت حقيقي. شغّله أنت على شبكة المحطة.
 */
import net from 'node:net';
import dgram from 'node:dgram';
import tls from 'node:tls';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const has = (name) => argv.includes('--' + name);
const STATION = arg('station', '127.0.0.1');
const PROXY_PORT = Number(arg('proxy-port', 46661));
const DNS_PORT = Number(arg('dns-port', 46662));
const TLS_PORT = Number(arg('tls-port', 46659));
const HTTP_PORT = Number(arg('http-port', 46660));
const HOST = arg('host', 'example.com');
const JSON_OUT = arg('json', '');
const TIMEOUT = Number(arg('timeout', 12000));

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? '✔' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${label}`)), ms)),
  ]);
}

// --- 1) station status -----------------------------------------------------
async function checkStatus() {
  try {
    const res = await withTimeout(
      fetchJson(`http://${STATION}:${PROXY_PORT}/__station`),
      TIMEOUT,
      'station status',
    );
    record('station status (/__station)', true, `name=${res.name || '?'} nodeId=${String(res.nodeId || '?').slice(0, 12)}…`);
    return res;
  } catch (err) {
    record('station status (/__station)', false, err.message);
    return null;
  }
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: TIMEOUT }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve({ raw: data });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('http timeout')));
    req.on('error', reject);
  });
}

// --- 2) DNS through the station -------------------------------------------
function buildDnsQuery(name, type = 1) {
  const labels = name.split('.').filter(Boolean);
  const qname = [];
  for (const l of labels) {
    qname.push(l.length);
    for (const ch of Buffer.from(l, 'ascii')) qname.push(ch);
  }
  qname.push(0);
  const header = Buffer.alloc(12);
  const id = crypto.randomBytes(2).readUInt16BE(0);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2); // RD
  header.writeUInt16BE(1, 4); // QDCOUNT
  const q = Buffer.alloc(4);
  q.writeUInt16BE(type, 0);
  q.writeUInt16BE(1, 2);
  return { id, packet: Buffer.concat([header, Buffer.from(qname), q]) };
}

function checkDns() {
  return new Promise((resolve) => {
    const { id, packet } = buildDnsQuery(HOST);
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      sock.close();
      record(`DNS A ${HOST} via station`, false, 'timeout');
      resolve();
    }, TIMEOUT);
    sock.on('message', (msg) => {
      clearTimeout(timer);
      sock.close();
      const rid = msg.readUInt16BE(0);
      const rcode = msg.readUInt16BE(2) & 0x0f;
      const ancount = msg.readUInt16BE(6);
      if (rid !== id) return;
      // skip question
      let off = 12;
      while (off < msg.length && msg[off] !== 0) off += msg[off] + 1;
      off += 5;
      const answers = [];
      for (let i = 0; i < ancount && off + 12 <= msg.length; i++) {
        if ((msg[off] & 0xc0) === 0xc0) off += 2;
        else {
          while (off < msg.length && msg[off] !== 0) off += msg[off] + 1;
          off += 1;
        }
        const type = msg.readUInt16BE(off);
        const rdlen = msg.readUInt16BE(off + 8);
        const rdata = msg.subarray(off + 10, off + 10 + rdlen);
        off += 10 + rdlen;
        if (type === 1 && rdlen === 4) answers.push([...rdata].join('.'));
      }
      const ok = rcode === 0 && answers.length > 0;
      record(`DNS A ${HOST} via station`, ok, ok ? `rcode=0 answers=${answers.join(',')}` : `rcode=${rcode} ancount=${ancount}`);
      resolve();
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      record(`DNS A ${HOST} via station`, false, err.message);
      resolve();
    });
    sock.send(packet, DNS_PORT, STATION);
  });
}

// --- 3) HTTPS through the explicit CONNECT proxy ---------------------------
function checkConnect(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, host);
    let done = false;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      record(`HTTPS via CONNECT proxy ${host}:${port}`, ok, detail);
      resolve();
    };
    const timer = setTimeout(() => finish(false, 'timeout'), TIMEOUT);
    sock.on('connect', () => {
      sock.write(`CONNECT ${HOST}:443 HTTP/1.1\r\nHost: ${HOST}:443\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded && buf.includes('\r\n\r\n')) {
        const head = buf.subarray(0, buf.indexOf('\r\n\r\n')).toString();
        if (!/^HTTP\/1\.[01] 200/.test(head)) {
          clearTimeout(timer);
          sock.removeListener('data', onData);
          return finish(false, `proxy answered: ${head.split('\r\n')[0]}`);
        }
        upgraded = true;
        sock.removeListener('data', onData);
        const rest = buf.subarray(buf.indexOf('\r\n\r\n') + 4);
        const tlsSock = tls.connect({ socket: sock, servername: HOST, rejectUnauthorized: true }, () => {
          clearTimeout(timer);
          const cert = tlsSock.getPeerCertificate();
          finish(true, `TLS ok · issuer=${cert && cert.issuer ? cert.issuer.O || cert.issuer.CN : '?'} · CN=${cert ? cert.subject.CN : '?'}`);
          try { tlsSock.destroy(); } catch {}
        });
        tlsSock.on('error', (err) => {
          clearTimeout(timer);
          finish(false, `TLS failed: ${err.message}`);
        });
        if (rest.length) tlsSock.unshift ? tlsSock.unshift(rest) : null;
      }
    };
    sock.on('data', onData);
    sock.on('error', (err) => {
      clearTimeout(timer);
      finish(false, err.message);
    });
  });
}

// --- 4) HTTPS through the transparent SNI proxy ----------------------------
function checkSniProxy(host, port) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      record(`HTTPS via transparent SNI proxy ${host}:${port}`, ok, detail);
      resolve();
    };
    const timer = setTimeout(() => finish(false, 'timeout'), TIMEOUT);
    const sock = tls.connect({ host, port, servername: HOST, rejectUnauthorized: true }, () => {
      clearTimeout(timer);
      const cert = sock.getPeerCertificate();
      finish(true, `TLS ok · CN=${cert ? cert.subject.CN : '?'}`);
      try { sock.destroy(); } catch {}
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      finish(false, `TLS failed: ${err.message}`);
    });
  });
}

// --- 5) HTTP through the transparent Host proxy ----------------------------
function checkHttpProxy(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, host);
    let done = false;
    let buf = Buffer.alloc(0);
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      record(`HTTP via transparent Host proxy ${host}:${port}`, ok, detail);
      resolve();
    };
    const timer = setTimeout(() => finish(false, 'timeout'), TIMEOUT);
    sock.on('connect', () => {
      sock.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\nUser-Agent: freeweb-fieldtest\r\n\r\n`);
    });
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.includes('\r\n\r\n')) {
        clearTimeout(timer);
        const first = buf.subarray(0, buf.indexOf('\r\n')).toString();
        const ok = /^HTTP\/1\.[01] (200|301|302|303|307|308)/.test(first);
        finish(ok, first);
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      finish(false, err.message);
    });
  });
}

// --- main ------------------------------------------------------------------
async function main() {
  console.log(`FREEWEB field test — station ${STATION} (proxy ${PROXY_PORT}, dns ${DNS_PORT}, tls ${TLS_PORT}, http ${HTTP_PORT})`);
  console.log(`target host: ${HOST}\n`);
  await checkStatus();
  await checkDns();
  await checkConnect(STATION, PROXY_PORT);
  await checkSniProxy(STATION, TLS_PORT);
  await checkHttpProxy(STATION, HTTP_PORT);
  if (has('failover-wait')) {
    console.log(`\n-- انتظار ${argsValue('failover-wait', 15000)} ms لاختبار تبديل البوابة ثم إعادة الاختبار…`);
    await sleep(Number(arg('failover-wait', 15000)));
    await checkConnect(STATION, PROXY_PORT);
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\nالنتيجة: ${passed}/${results.length} نجحت${failed ? ` — ${failed} فشلت` : ''}`);
  if (JSON_OUT) {
    fs.writeFileSync(JSON_OUT, JSON.stringify({ station: STATION, host: HOST, at: new Date().toISOString(), results }, null, 2));
    console.log(`كتب التقرير: ${JSON_OUT}`);
  }
  process.exitCode = failed ? 1 : 0;
}

function argsValue(name, def) {
  return arg(name, def);
}

main().catch((err) => {
  console.error('fieldtest crashed:', err);
  process.exitCode = 1;
});
