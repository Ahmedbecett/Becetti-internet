# مصفوفة التحقق — كل ميزة في المستودع ومدى إثباتها (v0.7)

> **القاعدة:** لا يُكتب «✅» إلا إذا كان هناك **اختبار آلي أو أمر يعمل** يمكنك تكراره بنفسك
> الآن. كل ما هو ✅ هنا شُغِّل في بيئة البناء هذه (بلا إنترنت عام، بلا هاتف، بلا Raspberry Pi)
> — أي أن اختبارات الشبكة كلها على **الحلقة المحلية** (127.0.0.1). ما يحتاج عتاداً حقيقياً
> موسوم 🟡 ومعه خطوات التجربة.

## 0) ملخص التشغيل

| الأمر | النتيجة | التاريخ |
|---|---|---|
| `npm test` (كامل) | **78/78 ✅** (تكرار 5 مرات متتالية، مستقر؛ بعد إصلاح سباق nonce في Kotlin) | هذه الجلسة |
| اختبار Kotlin↔Node وحده | **14/14 نجاح متتالي** بعد الإصلاح (كان يفشل 1 من ~5 قبل الإصلاح) | هذه الجلسة |
| `tools/pilot.mjs` ×3 | **ALL ✅** كل مرة | هذه الجلسة |
| `tools/benchmark.mjs` | ✅ (20 عقدة، 20/20 طلباً، p50 3.8 ms) | هذه الجلسة |
| `tools/fieldtest.mjs` ضد منفذ مغلق | يفشل كما يجب ويعيد `exit=1` (5/5 ✗) | هذه الجلسة |
| `apps/android/test/run-tests.sh` (JVM) | **23/23 ✅** | هذه الجلسة |
| `node tools/pilot.mjs` | **ALL ✅** (5 بوابات، 60 طلباً، تبديل 43 ms، 3454 KiB/s) | هذه الجلسة |
| `bash -n deploy/station/setup.sh` + `--dry-run` | ✅ | الجلسة السابقة |
| `node --check` على كل أدوات CLI | ✅ | هذه الجلسة |
| `apps/android/test/run-tests.sh` (JVM) | **23/23 + 28/28 ✅** (Naming + Directory/StationSwitcher) | هذه الجلسة |
| `node --test packages/funp-core/test/directory.test.mjs` | **4/4 ✅** (تحليل JSON/نص، تحقق، فحص وصول حقيقي WS+Line+منفذ مغلق) | هذه الجلسة |
| **GitHub Actions `build-apk`** | **✅ نجاح على GitHub** — Run `50621121584` (دفعة) و`50621300750` (workflow_dispatch, release=true): `npm test` ثم `build-apk.sh` ثم اختبارات JVM ثم رفع Artifact `Becetti-Internet-apk-0.7.0` ونشر **Release `apk-v0.7.0`** (248 154 بايت، sha256 `d76ae9be…`) | هذه الجلسة (على GitHub) |
| تنزيل APK من GitHub | ✅ الرابط: https://github.com/Ahmedbecett/Becetti-internet/releases/download/apk-v0.7.0/Becetti-Internet.apk (لم يُنزَّل من بيئة البناء لأن نطاق release-assets محجوب هنا) | هذه الجلسة |
| `node --test packages/funp-core/test/sat-setup.test.mjs` | **3/3 ✅** (خطة كل نوع مودم + جسر سيريال على pty يمرّر بايتات + عقدة تتصل بـ `line://` وتُصافح) | هذه الجلسة |
| `node --test packages/funp-core/test/offline-cache.test.mjs` | **2/2 ✅** (صفحة تُخزَّن وتُخدَم بعد إطفاء خادم الإنترنت، البقاء بعد إعادة التشغيل، `offline_miss` لصفحة غير محفوظة) | هذه الجلسة |
| `npm test` (كامل) | **87/87 ✅** | هذه الجلسة |
| `station --directory … ` ثم `curl /__directory` | ✅ JSON فيه العنصران + `communityNetworks` | هذه الجلسة |
| `becetti dir add/show/probe/networks` | ✅ (probe: منفذ مغلق = ✗ و exit=2) | هذه الجلسة |
| بناء APK بلا Gradle/SDK (`./build-apk.sh`) | ✅ `Becetti-Internet.apk` **248 159 بايت**، v0.7 (versionCode 7)، R8، موقّع v2، sha256 `fb106354…` | هذه الجلسة |

## 1) نواة FUNP (`packages/funp-core`)

| الميزة | الملف | كيف أُثبتت | الحالة |
|---|---|---|---|
| تشفير Noise XX 25519/ChaChaPoly/SHA256 | `noise.mjs`, `link.mjs` | `frame-noise.test.mjs`, `crypto.test.mjs`, `engine.test.mjs` (صلة مشفّرة حقيقية بين عقدتين) | ✅ |
| الهوية Ed25519 / X25519 / ربط `FUNP-BIND-v1` | `identity.mjs`, `crypto.mjs` | `crypto.test.mjs`, `frame-noise.test.mjs`, واختبار Kotlin (توقيعات RFC 8032) | ✅ |
| إطار FUNP (13 بايت + GZIP) | `frame.mjs` | `frame-noise.test.mjs` + `packet.mjs` | ✅ |
| حزم موقّعة (`osig` + `sig` قفزة بقفزة) | `packet.mjs` | `packet.test.mjs` (تلاعب يُرفض)، + Kotlin `verifyOrigin` | ✅ |
| إعلانات link-state + طوبولوجيا + Dijkstra | `topology.mjs`, `engine.mjs` | `engine.test.mjs` (2–4 قفزات، تقارب) | ✅ |
| ROUTE_REQ/REP/ERR عند الطلب | `engine.mjs` | `engine.test.mjs` | ✅ |
| REQ/RES مع تجزئة الردود >128 KB وتوقيع | `engine.mjs` | `engine.test.mjs`, `gateway.test.mjs` | ✅ |
| إعادة اتصال بتراجع أسّي | `engine.mjs` | `engine.test.mjs` | ✅ |
| **دوال BNS** (سجلات موقّعة بلا خادم) | `names.mjs` | `names.test.mjs` + `own-internet.test.mjs` (نشر ثم حل من عقدة أخرى) | ✅ |
| أسماء ذاتية التصديق `<base32>.becetti` | `names.mjs` | `names.test.mjs` | ✅ |
| استضافة Becetti Web (`web.get`/`web.list`, منع `../` والروابط الرمزية) | `webhost.mjs` | `own-internet.test.mjs` | ✅ |
| اكتشاف LAN (UDP multicast 239.255.66.66) | `discovery.mjs` | `own-internet.test.mjs` (مقبس UDP حقيقي على loopback) | ✅ |
| rendezvous + relay.send | `relay.mjs` | `own-internet.test.mjs` | ✅ |
| Gateway HTTP + SSRF + سياسات + حد معدل + كاش | `gateway.mjs`, `httpfetch.mjs` | `gateway.test.mjs`, `gateway-health.test.mjs` (SSRF/allow-list/كاش/صحة) | ✅ |
| **كاش أوفلاين (الباقة نفدت): كل GET يُحفظ على القرص ويُخدَم بـ `offline:true`/`stale`/`ageMs`، ووضع `--offline` يمتنع عن أي اتصال بالإنترنت** | `gateway.mjs`, `engine.mjs`, CLI `--offline-cache/--offline/--offline-max-mb` | `offline-cache.test.mjs` (خادم الإنترنت يُطفأ → نفس الصفحة تُفتح من القرص) + تشغيل CLI يُظهر `[OFFLINE MODE]` | ✅ (حلقة) / 🟡 HTTPS لا يُخزَّن |
| تبديل البوابات عند الفشل | `engine.mjs#fetchUrl` | `gateway.test.mjs` + `tools/pilot.mjs` (43 ms) | ✅ |
| **أنفاق TCP (CONNECT-style)** | `tunnel.mjs` | `tunnel-dns.test.mjs` (بايتات إلى صدى عبر بوابة)، `station.test.mjs` (TLS حقيقي عبر النفق) | ✅ |
| **DNS عبر الشبكة** (`gateway.dns` + `MeshDnsResolver` + مُمرِّر UDP) | `dns.mjs`, `gateway.mjs` | `tunnel-dns.test.mjs`, `station.test.mjs` | ✅ |
| **أقمار: ملفات geo/leo + `LineNetwork` + `HybridNetwork` + `HubNetwork`** | `satellite.mjs` | `satellite.test.mjs` (3 اختبارات، منها **خط تأخير 600 ms RTT**) | ✅ (محاكى) |

## 2) الأوامر (`packages/cli`)

| الأمر | ما يُثبته | الحالة |
|---|---|---|
| `becetti node` | عقدة mesh عادية + إعلانات + إدارة peers | ✅ `daemon-api.test.mjs` (API) |
| `becetti gateway` | بوابة مصرّح بها + `--allow-tunnel` + `--allowed-hosts` | ✅ `gateway.test.mjs` |
| `becetti station` | بروكسي CONNECT + SOCKS5 + SNI شفّاف + HTTP + DNS | ✅ `station.test.mjs` (5 اختبارات) |
| `becetti relay` | توسط NAT + تمرير | ✅ `own-internet.test.mjs` |
| **`becetti sat-relay`** | مركز أقمار: Line + WebSocket + بروفايل `--sat geo/leo` | ✅ `satellite.test.mjs` #2 (HubNetwork) |
| `becetti names publish|resolve|list` | نشر/حل BNS من الطرفية | ✅ `names.test.mjs` + CLI |
| خادم الويب/API المحلي (5173) | `/api/status`, `/api/gateways`, `/api/fetch`, `/api/web`, `/api/peers` | ✅ `daemon-api.test.mjs` (HTTP حقيقي) |

## 3) تطبيق أندرويد (`apps/android`)

| الميزة | الملف | كيف أُثبتت | الحالة |
|---|---|---|---|
| محرك FUNP مدمج (Noise/Packet/Topology/WS) | `Freeweb{Crypto,Json,Noise,Packet,Ws,Node}.kt` | `kotlin-interop.test.mjs`: عقدة Kotlin ↔ نواة Node عبر قفزتين (مصافحة، إعلان موقّع، اكتشاف بوابة، DNS، HTTP، نفق) | ✅ (JVM، حلقة) |
| **`fetchHttp` داخل التطبيق** (gateway.http + تبديل) | `FreewebNode.kt` | `kotlin-interop.test.mjs` #7a (`fetchhttp` → 200 نص حقيقي) | ✅ (JVM، حلقة) |
| **أمان خيوط وصلة Kotlin** (قفل `tx`/`rx` حول nonce، وقفل `Topology`) | `FreewebNode.kt`, `FreewebPacket.kt` | إصلاح سباق أثبتته إعادة التشغيل: كان الرابط يُقطع (`link_down`) في 1 من ~5 تشغيلات؛ 14/14 بعده | ✅ |
| **سجل BNS داخل التطبيق + `web.get`** | `FreewebNode.kt` | `kotlin-interop.test.mjs` #7b (نشر سجل → يصل إلى Kotlin → `resolve` → `web` يرجّع HTML) | ✅ (JVM، حلقة) |
| **نقل Line + بروفايل geo على الهاتف** | `FreewebLine.kt`, `FreewebNode.kt` | `kotlin-interop.test.mjs` #8 (Kotlin → `HubNetwork` عبر Line → بوابة → fetchHttp + DNS) | ✅ (JVM، حلقة) |
| **VPN وضع المستخدم** (TUN + DNS + بروكسي CONNECT داخلي) | `BecettiVpnService.kt` | مبني في APK ومُدرج في `classes.dex` (R8) — **لم يُشغَّل على هاتف** | 🟡 |
| **اكتشاف المحطات** (multicast + مسح الشبكة) | `StationScanner.kt` | مبني في APK، كود مُراجَع — **لم يُجرَّب على Wi-Fi محطة حقيقية** | 🟡 |
| **قارئ المتصفح المدمج** (Becetti Web + gateway.http من العقدة المدمجة) | `BrowserActivity.kt` | الكود يُبنى؛ مسار الجلب مُختبَر على JVM عبر `FreewebNode.webGet/fetchHttp` | 🟡 (بلا WebView على جهاز) |
| **وضع العقدة** (الهاتف مرحّل) | `MainActivity.kt` + `FreewebNode` | نفس المحرك المُختبَر تبادلياً | 🟡 |
| بناء APK بلا Gradle/SDK + توقيع | `build-apk.sh` | `✅ APK 248 159 B، v0.7، R8` | ✅ |
| اختبارات JVM للأسماء | `test/NamingTest.kt` | `run-tests.sh` 23/23 | ✅ |
| **ربط مودم قمر حقيقي** (`sat-setup` خطط، `sat-bridge` جسر سيريال→TCP بلا مكتبات، `--lines line://…`) | `sat-setup.mjs`, `becetti sat-setup|sat-bridge`, `station --lines` | `sat-setup.test.mjs` 3/3 (pty + عقدة `line://` حقيقية) | ✅ (حلقة) / 🟡 بلا مودم حقيقي |
| **دليل البوابات** (`name | host:port | note`, JSON `parseJson`, تنسيق) | `GatewayDirectory.kt` (+ `DirectoryStore.kt`) | `test/DirectoryTest.kt` — 28/28 على JVM (نفس الحالات كاختبار Node) + مبني في `classes.dex` | ✅ |
| **التبديل التلقائي بين المحطات** عند `link_down` | `StationSwitcher.kt` + `BecettiVpnService.kt` | `test/DirectoryTest.kt`: يحاول بالترتيب حتى ينجح، ويدور عند انقطاع الرابط (dialer وهمي)؛ **مساره الحقيقي على هاتف 🟡** | ✅ منطق / 🟡 عتاد |
| **جلب الدليل من المحطة** `GET /__directory` | `MainActivity.kt` (`directoryFetchButton`) | الخادم مُختبر بـ curl؛ زر الواجهة 🟡 (بلا جهاز) | 🟡 |

## 4) المحطة الميدانية (`deploy/station`)

| العنصر | الحالة |
|---|---|
| `setup.sh` (hostapd + dnsmasq + nftables redirect + systemd) | ✅ `bash -n` و `--dry-run` (لا تنفيذ على Pi) |
| `tools/fieldtest.mjs` (فحص 6 طبقات على محطة حقيقية) | ✅ `node --check`؛ **لم يُشغَّل ضد محطة/إنترنت حقيقي** (لا إنترنت في بيئة البناء) |
| تغطية Wi-Fi لهواتف بلا إنترنت خلوي | 🟡 يحتاج Pi + هوائي + هاتف |

## 5) ما لم يُتحقق منه (بصراحة، ولا يُدَّعى عكسه)

1. **لا إنترنت عام من بيئة البناء** — كل «HTTP» في الاختبارات خادم محلي، وكل TLS
   شهادة موقّعة ذاتياً. لم يُفتح example.com فعلياً من هنا.
2. **لا هاتف حقيقي** — APK v0.7 لم يُثبَّت على جهاز؛ VPN وWebView وWi-Fi يحتاجانك.
   التوقيع بمفتاح تصحيح (debug) — للتوزيع الجدي أعد التوقيع بمفتاحك.
3. **لا Raspberry Pi / نقطة وصول حقيقية** — `setup.sh` لم يُنفَّذ على جهاز حقيقي.
4. **لا قمر صناعي / مودم أقمار** — GEO محاكى بتأخير 300 ms باتجاه واحد على مقبس محلي
   (لا فقدان حزم ولا حد باقة ولا مطر).
5. **DVB-S2 بث للأسفل (الخيار C في `docs/satellite.md`)** — تصميم مقترح فقط، غير منفَّذ.
6. **لا تدقيق أمني خارجي**، ولا فحص براءات/علامة.
7. **VPN لا يحمل TCP/UDP الخام** — التطبيقات التي تتجاهل بروكسي HTTP لا تمرّ (لا يوجد
   مكدّس TCP في فضاء المستخدم بعد)؛ المتصفحات تمر عبر بروكسي HTTP للـ VPN.
8. **أسماء BNS first-come** بلا إجماع عالمي (التعارض يُعلَن).

## 6) كيف تعيد إثبات كل شيء بنفسك (5 دقائق)

```bash
npm install
npm test                                   # يجب أن يطبع: pass 78 / fail 0
cd apps/android && ./test/run-tests.sh     # passed=23 failed=0
node ../../tools/pilot.mjs                 # checks passed: ALL
./build-apk.sh                             # ← Becetti-Internet.apk (v0.7)
cd ../.. && node tools/pilot.mjs --help >/dev/null
bash deploy/station/setup.sh --dry-run     # يطبع الخطة بلا تعديل
```

ثم على عتادك الحقيقي (الميدان):
1. Pi متصل بالإنترنت مع بوابَة مصرّح بها → `docs/deploy-station.md`
2. هاتف على Wi-Fi المحطة (`FREE-WEB`) → افتح `https://example.com`
3. أو ثبّت APK → «مستخدم» → «تشغيل VPN» → تصفّح
4. أو مع وصلة قمر: `docs/satellite.md` §4 → `sat-relay --sat geo`
5. `node tools/fieldtest.mjs --station 10.42.0.1` لطباعة تقرير ✔/✗ لكل طبقة
