#!/usr/bin/env node
/**
 * tools/serve-apk.mjs — يخدم ملف APK مباشرة عبر HTTP (رابط تحميل مباشر).
 *
 *   node tools/serve-apk.mjs [--port 8099] [--apk apps/android/Becetti-Internet.apk]
 *
 * الروابط:
 *   /                      صفحة صغيرة فيها زر تحميل
 *   /download              البايتات مباشرة مع Content-Disposition: attachment
 *   /Becetti-Internet.apk  نفس الملف
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const PORT = Number(arg('port', process.env.PORT || 8099));
const HOST = arg('host', '0.0.0.0');
const APK = path.resolve(root, arg('apk', 'apps/android/Becetti-Internet.apk'));

function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const stat = fs.statSync(APK);
    const hash = sha256(APK);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>تحميل Becetti Internet (FREEWEB)</title>
<body style="font-family:system-ui;background:#070C18;color:#E7EEFB;padding:24px;text-align:center">
<h1>FREEWEB — Becetti Internet</h1>
<p>الإصدار 0.4.0 · ${stat.size.toLocaleString()} بايت</p>
<p><a href="/download" style="display:inline-block;background:#2563eb;color:#fff;padding:14px 28px;border-radius:10px;text-decoration:none;font-size:18px">تحميل التطبيق (APK)</a></p>
<p style="color:#8EA3C4;font-size:12px;direction:ltr;word-break:break-all">SHA-256: ${hash}</p>
</body></html>`);
    return;
  }
  if (url.pathname === '/download' || url.pathname === '/Becetti-Internet.apk') {
    const stat = fs.statSync(APK);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': stat.size,
      'Content-Disposition': 'attachment; filename="Becetti-Internet.apk"',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(APK).pipe(res);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

server.listen(PORT, HOST, () => {
  console.log(`serving ${APK} on http://${HOST}:${PORT}/ (direct: /download)`);
});
