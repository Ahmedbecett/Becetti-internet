/* Becetti Internet — web UI.
 * Works both against the local daemon API (same origin when served by the
 * daemon / Electron shell) and against a remote node via ?api=http://host:port
 */
const qs = new URLSearchParams(location.search);
const API = (qs.get('api') || '').replace(/\/$/, '');
const api = (path) => (API ? `${API}${path}` : path);

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function short(id) {
  return String(id || '').slice(0, 8);
}
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(2) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

// ---------- tabs ----------
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $('tab-' + btn.dataset.tab)?.classList.add('active');
  });
});

// ---------- status polling ----------
let lastStatus = null;

async function refreshStatus() {
  try {
    const r = await fetch(api('/api/status'), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const st = await r.json();
    lastStatus = st;
    renderStatus(st);
    $('conn-pill').className = 'pill pill-ok';
    $('conn-pill').textContent = 'متصل بالعقدة المحلية';
    $('foot-node').textContent = `${st.name || 'node'} · ${short(st.nodeId)}…`;
  } catch (e) {
    $('conn-pill').className = 'pill pill-bad';
    $('conn-pill').textContent = 'غير متصل بمحرك العقدة';
  }
}

function renderNames(st) {
  const el = $('bns-names');
  if (!el) return;
  const names = st.names || [];
  if (!names.length) {
    el.innerHTML = '<span class="muted">لا توجد سجلات أسماء معروفة بعد.</span>';
    return;
  }
  el.innerHTML = names
    .map(
      (n) =>
        `<button class="chip" data-name="${esc(n.name)}" title="افتح ${esc(n.name)}">${esc(n.name)} <span class="muted">→ ${esc(n.site)}</span></button>`,
    )
    .join(' ');
  el.querySelectorAll('.chip').forEach((b) =>
    b.addEventListener('click', () => {
      urlInput.value = b.dataset.name;
      document.querySelector('.tab[data-tab="browser"]')?.click();
      go();
    }),
  );
}

async function refreshSites() {
  const el = $('sites-list');
  if (!el) return;
  try {
    const r = await fetch(api('/api/status'), { cache: 'no-store' });
    const st = await r.json();
    const d = st.discovery || {};
    const disc = $('discovery-info');
    if (disc) {
      disc.innerHTML = d.enabled
        ? `<span class="ok">مفعّل</span> · منفذ UDP ${esc(d.port)} · أُرسل ${d.counters?.sent ?? 0} · استُقبل ${d.counters?.received ?? 0} · عقد مكتشفة ${d.counters?.peersFound ?? 0}`
        : '<span class="muted">الاكتشاف التلقائي غير مفعّل على هذه العقدة.</span>';
    }
    renderNames(st);
  } catch {}
}

function renderStatus(st) {
  renderNames(st);
  renderGateways(st);
  $('st-links').textContent = st.links.length;
  $('st-nodes').textContent = st.topology.nodes.length;
  $('st-gateways').textContent = st.gateways.length;
  $('st-rtt').textContent = st.stats.rttMs ? Math.round(st.stats.rttMs) + 'ms' : '—';
  $('st-sent').textContent = st.stats.packetsSent;
  $('st-recv').textContent = st.stats.packetsReceived;
  $('st-fwd').textContent = st.stats.packetsForwarded;
  $('st-bytes').textContent = fmtBytes(st.stats.bytesSent);

  $('gateway-pill').className = st.gateways.length ? 'pill pill-ok' : 'pill pill-muted';
  $('gateway-pill').textContent = st.gateways.length ? `${st.gateways.length} بوابة متاحة` : 'لا بوابة';

  // links
  const ll = $('links-list');
  if (!st.links.length) ll.innerHTML = '<div class="muted">لا توجد روابط بعد. أضف عقدة من تبويب «العقد».</div>';
  else
    ll.innerHTML = st.links
      .map(
        (l) => `<div class="row">
          <span class="mono">${esc(short(l.nodeId))}…</span>
          <span class="tag ${l.direction === 'in' ? 'ok' : ''}">${l.direction === 'in' ? 'داخل' : 'خارج'}</span>
          <span class="muted small">${l.rttMs}ms · ↓${fmtBytes(l.bytesIn)} ↑${fmtBytes(l.bytesOut)}</span>
        </div>`,
      )
      .join('');

  // gateways
  const gl = $('gateways-list');
  if (!st.gateways.length) gl.innerHTML = '<div class="muted">لم يتم اكتشاف أي بوابة. شغّل «becetti gateway» على جهاز متصل بالإنترنت وأضفه كعقدة.</div>';
  else
    gl.innerHTML = st.gateways
      .map(
        (g) => `<div class="row">
          <span class="mono">${esc(short(g.nodeId))}…</span>
          <span class="tag gw">بوابة</span>
          <span class="muted small">${esc(g.info?.name || '')} · المشغّل المُعلَن: ${esc(g.info?.operator || 'مشغّل معلَن غير موثّق')} ${g.info?.policyNote ? '· السياسة: ' + esc(g.info.policyNote) : ''} ${g.info?.allowedHostsPattern && g.info.allowedHostsPattern !== '*' ? '· مضيفون: ' + esc(g.info.allowedHostsPattern) : ''} · التكلفة ${g.cost ?? '—'}</span>
        </div>`,
      )
      .join('');

  // topology
  const tv = $('topology-view');
  const nodes = st.topology.nodes;
  if (!nodes.length) tv.innerHTML = '<div class="muted">لا يوجد جيران معروفون بعد.</div>';
  else {
    const maxCost = Math.max(...nodes.map((n) => Number(n.cost) || 0), 0.001);
    tv.innerHTML = nodes
      .sort((a, b) => (a.cost ?? 1e9) - (b.cost ?? 1e9))
      .map(
        (n) => `<div class="topo-node">
          <span class="topo-dot ${n.gateway ? 'gw' : ''}"></span>
          <span class="mono small" style="min-width:86px">${esc(short(n.nodeId))}…</span>
          <span class="tag ${n.gateway ? 'gw' : ''}">${n.gateway ? 'بوابة' : 'عقدة'}</span>
          <div class="topo-bar"><i style="width:${Math.max(4, 100 - ((n.cost || 0) / maxCost) * 80)}%"></i></div>
          <span class="muted small">جيران ${n.neighbors} · قفزات ${n.hops} · تكلفة ${n.cost != null ? n.cost.toFixed(1) : '—'}</span>
        </div>`,
      )
      .join('');
  }

  // node info
  $('node-info').innerHTML = [
    ['معرّف العقدة', st.nodeId],
    ['الاسم', st.name],
    ['الاستماع', st.listening || '—'],
    ['مدة التشغيل', Math.round(st.stats.uptimeMs / 1000) + ' ثانية'],
    ['طلبات ناجحة', st.stats.requestsOk],
    ['طلبات فاشلة', st.stats.requestsFailed],
    ['اكتشاف مسارات', st.stats.routeDiscoveries],
    ['إعلانات مُرسلة', st.stats.announcesSent],
  ]
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join('');
}

// ---------- browser tab ----------
const urlInput = $('url-input');
let lastFetchMeta = null;

function normalizeUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

/** Is this a Becetti (in-mesh) name rather than an http(s) URL? */
function isBecettiTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^https?:\/\//i.test(s)) return false;
  if (/^becetti:\/\//i.test(s)) return true;
  const host = s.split('/')[0].toLowerCase();
  const parts = host.split('.');
  if (parts.length === 1) return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host);
  return parts.length === 2 && ['becetti', 'freeweb', 'bns'].includes(parts[1]) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(parts[0]);
}

/** Parse a Becetti target into {name, path}; bare labels get `.becetti`. */
function parseBecettiTarget(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^becetti:\/\//i, '');
  const slash = s.indexOf('/');
  let name = (slash === -1 ? s : s.slice(0, slash)).toLowerCase();
  let p = slash === -1 ? '/' : s.slice(slash);
  if (!name.includes('.')) name += '.becetti';
  return { name, path: p || '/' };
}

async function go() {
  const raw = String(urlInput.value || '').trim();
  if (!raw) return;
  const becetti = isBecettiTarget(raw);
  let fetchPath;
  let displayUrl;
  if (becetti) {
    const t = parseBecettiTarget(raw);
    fetchPath = '/api/web?name=' + encodeURIComponent(t.name) + '&path=' + encodeURIComponent(t.path);
    displayUrl = `${t.name}${t.path}`;
  } else {
    const url = normalizeUrl(raw);
    urlInput.value = url;
    fetchPath = '/api/fetch?url=' + encodeURIComponent(url);
    displayUrl = url;
  }
  const url = displayUrl;
  const statusEl = $('browser-status');
  const frame = $('browser-frame');
  const text = $('browser-text');
  statusEl.textContent = becetti ? 'جاري الجلب من الشبكة الداخلية (Becetti Web)…' : 'جاري الجلب عبر الشبكة…';
  frame.style.display = 'none';
  text.hidden = true;
  text.textContent = '';
  const t0 = performance.now();
  try {
    const r = await fetch(api(fetchPath), { cache: 'no-store' });
    const ct = r.headers.get('content-type') || '';
    const via = r.headers.get('x-becetti-via') || '';
    const elapsed = Math.round(performance.now() - t0);
    if (!r.ok) {
      let msg = await r.text();
      try {
        msg = JSON.parse(msg);
        msg = msg.error || JSON.stringify(msg);
      } catch {}
      statusEl.innerHTML = `<span class="bad">فشل الجلب (HTTP ${r.status}): ${esc(msg)}</span>`;
      lastFetchMeta = { ok: false, code: r.status };
      return;
    }
    const buf = await r.arrayBuffer();
    const bytes = buf.byteLength;
    lastFetchMeta = { ok: true, status: r.status, ct, bytes, via, elapsed, url };
    const viaLabel = becetti ? 'الموقع مُستضاف على العقدة' : 'عبر البوابة';
    statusEl.innerHTML = `<span class="ok">HTTP ${r.status}</span> · ${fmtBytes(bytes)} · ${elapsed} ms ${via ? '· ' + viaLabel + ' <span class="mono">' + esc(short(via)) + '…</span>' : ''} · ${esc(ct)}`;
    if (ct.includes('text/html')) {
      const html = new TextDecoder().decode(buf);
      frame.style.display = 'block';
      frame.srcdoc = html;
      $('browser-note').textContent = 'الصفحة معروضة داخل إطار معزول (sandbox) بدل تنفيذ مباشر، لأسباب أمنية.';
    } else if (ct.includes('text/') || ct.includes('json') || ct.includes('xml') || ct.includes('javascript')) {
      text.hidden = false;
      text.textContent = new TextDecoder().decode(buf);
    } else {
      const blob = new Blob([buf], { type: ct || 'application/octet-stream' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.textContent = `تنزيل الملف (${fmtBytes(bytes)})`;
      statusEl.appendChild(document.createElement('br'));
      statusEl.appendChild(a);
    }
    renderSavings();
  } catch (err) {
    statusEl.innerHTML = `<span class="bad">خطأ: ${esc(err.message)}</span>`;
  }
}

function renderSavings() {
  const el = $('savings-info');
  if (!lastFetchMeta) {
    el.innerHTML = '<dt>—</dt><dd>لم يتم جلب أي صفحة بعد</dd>';
    return;
  }
  if (!lastFetchMeta.ok) {
    el.innerHTML = `<dt>آخر عملية</dt><dd>فشلت (HTTP ${lastFetchMeta.code})</dd>`;
    return;
  }
  const overhead = 0.05; // approx. FUNP framing overhead (JSON + signatures) — honest label
  el.innerHTML = [
    ['العنوان', lastFetchMeta.url],
    ['الحالة', 'HTTP ' + lastFetchMeta.status],
    ['الحجم المنقول', fmtBytes(lastFetchMeta.bytes)],
    ['الزمن الكلي', lastFetchMeta.elapsed + ' ms'],
    ['البوابة', lastFetchMeta.via ? short(lastFetchMeta.via) + '…' : '—'],
    ['ملاحظة', `إطار FUNP يضيف ~${Math.round(overhead * 100)}% ترويسة على الحزم الصغيرة`],
  ]
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join('');
}

$('go-btn').addEventListener('click', go);
urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') go();
});

// ---------- gateways tab (control panel) ----------
let lastProbe = null;
let lastTest = null;

function renderGateways(st) {
  const el = $('gw-table');
  if (!el) return;
  const gws = (st.gateways || []).slice().sort((a, b) => (a.score ?? 1e9) - (b.score ?? 1e9));
  if (!gws.length) {
    el.innerHTML = '<div class="muted">لم يتم اكتشاف أي بوابة. شغّل «becetti gateway» على جهاز متصل بالإنترنت وأضفه كعقدة.</div>';
  } else {
    el.innerHTML = gws
      .map((g, i) => {
        const h = g.health || {};
        const ok = h.ok !== false;
        const probe = lastProbe?.find((p) => p.nodeId === g.nodeId);
        const name = g.info?.name || g.nodeId.slice(0, 8);
        const policy = g.info?.allowedHostsPattern && g.info.allowedHostsPattern !== '*' ? `مضيفون: ${esc(g.info.allowedHostsPattern)}` : 'كل المضيفين';
        const operator = esc(g.info?.operator || 'مشغّل معلَن غير موثّق');
        const policyNote = g.info?.policyNote ? ` · ${esc(g.info.policyNote)}` : '';
        return `<div class="gw-row ${i === 0 ? 'best' : ''}">
          <span class="gw-dot ${ok ? 'ok' : 'bad'}" title="${ok ? 'سليمة' : 'غير سليمة'}"></span>
          <span class="gw-name">${esc(name)}</span>
          <span class="mono small">${esc(short(g.nodeId))}…</span>
          ${i === 0 ? '<span class="tag ok">الأفضل حالياً</span>' : ''}
          <span class="tag">كلفة ${g.cost != null ? Number(g.cost).toFixed(1) : '—'}</span>
          <span class="tag">تحميل ${h.load ?? 0}${h.inflight ? ` · جارٍ ${h.inflight}` : ''}</span>
          ${h.latencyMs != null ? `<span class="tag">${h.latencyMs} ms</span>` : ''}
          ${probe ? `<span class="tag ${probe.ok ? 'ok' : 'bad'}">RTT ${probe.ok ? probe.rttMs + ' ms' : 'فشل'}</span>` : ''}
          <span class="muted small">${policy} · المشغّل المُعلَن: ${operator}${policyNote}</span>
          <span class="gw-meta">
            <button class="btn btn-ghost btn-sm" data-gw-test="${esc(g.nodeId)}">اختبر</button>
          </span>
        </div>`;
      })
      .join('');
  }
  el.querySelectorAll('[data-gw-test]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      b.textContent = '…';
      try {
        const r = await fetch(api('/api/gateway/test'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nodeId: b.dataset.gwTest, url: $('url-input')?.value?.trim()?.startsWith('http') ? $('url-input').value.trim() : undefined }),
        });
        const j = await r.json();
        lastTest = j;
        renderGwLast();
        const tag = b.closest('.gw-row');
        const old = tag?.querySelector('.gw-test-out');
        if (old) old.remove();
        if (tag) {
          const span = document.createElement('span');
          span.className = 'tag gw-test-out ' + (j.ok ? 'ok' : 'bad');
          span.textContent = j.ok ? `${j.status} · ${fmtBytes(j.bytes)} · ${j.elapsedMs} ms${j.cached ? ' · كاش' : ''}` : 'فشل';
          tag.appendChild(span);
        }
      } catch (e) {
        lastTest = { ok: false, error: e.message };
        renderGwLast();
      } finally {
        b.disabled = false;
        b.textContent = 'اختبر';
      }
    }),
  );
  renderGwLast();
}

function renderGwLast() {
  const el = $('gw-last');
  if (!el) return;
  if (!lastTest) {
    el.innerHTML = '<dt>—</dt><dd>لم يُجرَ قياس بعد. اضغط «اختبر» بجانب أي بوابة.</dd>';
    return;
  }
  el.innerHTML = [
    ['النتيجة', lastTest.ok ? 'ناجح' : 'فاشل'],
    ['العنوان', lastTest.url || '—'],
    ['الحالة', lastTest.status ? 'HTTP ' + lastTest.status : '—'],
    ['الحجم', lastTest.bytes != null ? fmtBytes(lastTest.bytes) : '—'],
    ['الزمن', lastTest.elapsedMs != null ? lastTest.elapsedMs + ' ms' : '—'],
    ['عبر البوابة', lastTest.via ? short(lastTest.via) + '…' : '—'],
    lastTest.error ? ['الخطأ', lastTest.error] : ['من الكاش', lastTest.cached ? 'نعم' : 'لا'],
  ]
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join('');
}

if ($('gw-probe')) {
  $('gw-probe').addEventListener('click', async () => {
    const out = $('gw-probe-result');
    out.textContent = 'جاري فحص كل البوابات…';
    try {
      const r = await fetch(api('/api/gateways/probe'), { method: 'POST' });
      const j = await r.json();
      lastProbe = j.gateways || [];
      const healthy = lastProbe.filter((p) => p.ok).length;
      out.innerHTML = `فُحص ${lastProbe.length} بوابة · <span class="gw-result-ok">${healthy} سليمة</span> · <span class="gw-result-bad">${lastProbe.length - healthy} فاشلة</span>`;
      refreshStatus();
    } catch (e) {
      out.textContent = 'فشل الفحص: ' + e.message;
    }
  });
}

if ($('gw-test-best')) {
  $('gw-test-best').addEventListener('click', async () => {
    const out = $('gw-probe-result');
    out.textContent = 'جاري قياس جلب حقيقي عبر أفضل بوابة…';
    try {
      const r = await fetch(api('/api/gateway/test'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: $('url-input')?.value?.trim()?.startsWith('http') ? $('url-input').value.trim() : 'http://site.example:8080/data' }),
      });
      const j = await r.json();
      lastTest = j;
      out.innerHTML = j.ok
        ? `<span class="gw-result-ok">نجح</span>: HTTP ${j.status} · ${fmtBytes(j.bytes)} · ${j.elapsedMs} ms عبر ${esc(short(j.via))}…${j.cached ? ' (كاش)' : ''}`
        : `<span class="gw-result-bad">فشل</span>: ${esc(j.error || '')}`;
      renderGwLast();
    } catch (e) {
      out.textContent = 'فشل القياس: ' + e.message;
    }
  });
}

// ---------- peers tab ----------
async function refreshPeers() {
  try {
    const r = await fetch(api('/api/peers'), { cache: 'no-store' });
    const peers = await r.json();
    const el = $('peers-list');
    if (!peers.length) {
      el.innerHTML = '<div class="muted">لا توجد عقد مُضافة.</div>';
      return;
    }
    el.innerHTML = peers
      .map(
        (p) => `<div class="row">
          <span class="mono">${esc(p.address)}</span>
          <span class="tag ${p.connected ? 'ok' : ''}">${p.connected ? 'متصل' : p.failures ? 'فشل ' + p.failures : 'غير متصل'}</span>
          <button class="btn btn-ghost" data-remove="${esc(p.address)}">إزالة</button>
        </div>`,
      )
      .join('');
    el.querySelectorAll('[data-remove]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        await fetch(api('/api/peers'), { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: btn.dataset.remove }) });
        refreshPeers();
        refreshStatus();
      }),
    );
  } catch {}
}

async function addPeer() {
  const address = $('peer-input').value.trim();
  if (!address) return;
  const note = $('peer-input').nextElementSibling;
  try {
    const r = await fetch(api('/api/peers'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'خطأ');
    $('peer-input').value = '';
    refreshPeers();
    setTimeout(refreshStatus, 400);
  } catch (err) {
    alert('تعذّر إضافة العقدة: ' + err.message);
  }
}
$('peer-add').addEventListener('click', addPeer);
$('peer-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addPeer();
});

// ---------- live events (SSE) ----------
function connectEvents() {
  try {
    const es = new EventSource(api('/api/events'));
    es.addEventListener('link_up', () => setTimeout(refreshStatus, 150));
    es.addEventListener('link_down', () => setTimeout(refreshStatus, 150));
    es.addEventListener('route_change', () => setTimeout(refreshStatus, 300));
    es.onerror = () => {
      es.close();
      setTimeout(connectEvents, 3000);
    };
  } catch {}
}

refreshStatus();
refreshPeers();
refreshSites();
setInterval(refreshStatus, 2500);
setInterval(refreshPeers, 5000);
setInterval(refreshSites, 5000);
connectEvents();
