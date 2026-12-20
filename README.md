# Becetti Internet — FREEWEB Universal Internet Engine

<p align="center">
  <strong>الإنترنت للجميع، دون الاعتماد على باقات الاتصالات التقليدية.</strong><br/>
  <em>A New Vision for Global Connectivity — Connecting People. Beyond Traditional Networks.</em>
</p>

<p align="center">
  <code>FUNP v1</code> · <code>Node.js 22</code> · <code>78 tests passing</code> · <code>R&amp;D prototype</code>
</p>

---

## ما هذا المشروع؟ (بصدق)

**Becetti Internet** مشروع بحث وتطوير لبناء **محرك اتصال موزّع** (FREEWEB) وبروتوكول خاص به
اسمه **FUNP (Freeweb Universal Network Protocol)**:

- **شبكة Mesh مُشفّرة** بين الأجهزة والعقد (تشفير Noise XX، مصادقة متبادلة Ed25519).
- **توجيه متعدد القفزات**: كل عقدة تعلن جوارها، والمسار يُحسب تلقائياً، والحزم تُمرَّر وتُوقَّع.
- **بوابات إنترنت مصرّح بها**: أي عقدة تملك اتصالاً حقيقياً (بيت، مقهى، جامعة، جمعية) تشغّل
  `gateway` فتتيح لمن في الشبكة الوصول إلى الويب عبر اتصالها — بسياسات يفرضها المشغّل.

### «إنترنت خاص بنا» — مُنفَّذ فعلاً (v0.2)

بدل الاعتماد الكامل على الإنترنت العام، صار للشبكة **طبقة إنترنت خاصة بها** تعمل داخل الـ mesh:

| القدرة | الحالة | كيف تعمل |
|---|---|---|
| **نظام أسماء BNS** (`names.mjs`) | ✅ منفّذ ومختبَر | اسم مثل `alice.becetti` = سجل **موقّع** بمفتاح Ed25519 مالكه (`createNameRecord`). لا DNS ولا سجل مركزي. أعلى `seq` يفوز، وأي تعارض يُعلَن. أسماء ذاتية التصديق `<base32>.<tld>` قابلة للحل بدون أي سجل. TLDs: `.becetti` `.freeweb` `.bns`. |
| **استضافة مواقع داخل الشبكة** (`webhost.mjs`, Becetti Web) | ✅ منفّذ ومختبَر | أي عقدة تستضيف مجلداً ثابتاً (`--site DIR`) وتخدمه عبر خدمتي `web.get` و`web.list` مع منع اجتياز المسارات (`../`) وروابط رمزية خارج الجذر، وحدود حجم، وMIME. تُفتح بـ `welcome.becetti/about.html` عبر `fetchAny()`. |
| **اكتشاف تلقائي على LAN** (`discovery.mjs`) | ✅ منفّذ ومختبَر | إعلانات UDP دورية على المجموعة `239.255.66.66:46656` — العقد على نفس الشبكة المحلية تجد بعضها **بدون إدخال عناوين**. يشتغل تلقائياً في `node`/`gateway`/`daemon` (`--no-discovery` للتعطيل). |
| **توسيط NAT (rendezvous) ومعرّف تمرير** (`relay.mjs`) | ✅ منفّذ ومختبَر (منطق التنسيق) | عقدة مشتركة (`becetti relay`) تبادل العناوين المرصودة بين طرفين غير مترابطين ليقوما بـ hole punching؛ وخدمة `relay.send` تمرّر رسائل عند فشل الاختراق. التمرير لا يقرأ المحتوى (تشفير مزدوج). |
| **تخزين مؤقت على البوابة (توفير بيانات)** | ✅ منفّذ ومختبَر | طلبات GET المتكررة تُخدم من كاش LRU داخل البوابة (`cacheHits`, `cacheSavedBytes` في `gateway.stats`). **مُتحقَّق حياً**: طلبان متطابقان → نداء واحد للمصدر (`upstreamRequests: 1, cacheHits: 1`). |
| **تعدد البوابات + تبَدُّل عند الفشل** | ✅ منفّذ ومختبَر | `fetchUrl` مرتّب البوابات حسب كلفة المسار، وإذا فشلت الأقرب (معدّل/مهلة/سياسة) يجرّب التالية حتى 3، ثم يعرض آخر خطأ ذي معنى. |
| **واجهة ويب للشبكة الخاصة** | ✅ يعمل | تبويب «شبكتنا»: أسماء BNS القابلة للنقر (تفتح في المتصفح الداخلي)، حالة الاستضافة، حالة الاكتشاف. شريط العنوان يقبل `welcome.becetti` مباشرة. |

> ⚠️ حدود معلنة: أسماء BNS **first-come** على مستوى الـ mesh (لا يوجد إجماع/طابور حجز عالمي بعد — `seq` متزايد، والتعارض يُعلَن بدل حسمه قسراً).
> الاستضافة بلا TLS داخل الـ mesh لأن الـ mesh مشفّر أصلاً على مستوى الرابط (Noise XX). hole punching يعتمد على نوع NAT (المتماثل يحتاج relay).

### v0.4: تصفّح حقيقي عبر الشبكة — أنفاق TCP + DNS + محطة + VPN الهاتف

ما كان ينقص v0.3 هو أن يتصفّح **متصفح عادي** (TLS إلى 443) عبر الشبكة. v0.4 يضيف:

| القدرة | الحالة | كيف تعمل |
|---|---|---|
| **أنفاق TCP داخل الـ mesh** (`tunnel.mjs`) | ✅ منفّذ ومختبَر | فتح نفق يشبه `CONNECT`: `gateway.tunnel.open {host,port}` ثم بايتات على قناة NOTIFY موضوعها `tunnel` (شرائح 16 KiB × نافذة 32، إعادة ترتيب، ack، إغلاق). **TLS يبقى طرفاً لطرف** بين الجهاز والخادم الحقيقي — البوابة ترى اسم المضيف والمنفذ فقط، لا MITM. سياسة البوابة: `allowTunnel` (افتراضياً **مغلق**)، `tunnelPorts` (افتراضياً 443/80)، حدود لكل عقدة ولكل نفق، مهلة خمول، وميزانية بايتات. |
| **DNS عبر الـ mesh** (`dns.mjs`) | ✅ منفّذ ومختبَر | مُرمِّز/مُفكِّك حزم DNS + `MeshDnsResolver` (كاش + اختيار بوابة + تحويل) + مُمرِّر UDP/53 محلي (`startDnsForwarder`). خدمة البوابة `gateway.dns` تفرض نفس سياسة السماح/المنع وتُرجع NXDOMAIN (rcode 3) للأسماء غير الموجودة. |
| **محطة FREEWEB** (`becetti station` + `deploy/station/setup.sh`) | ✅ منفّذ ومختبَر (حلقة محلية) | جهاز Raspberry Pi/Linux يشغّل: نقطة وصول Wi-Fi (hostapd)، DHCP/DNS (dnsmasq → المُمرِّر المحلي)، **إعادة توجيه nftables** لـ tcp/443 إلى وكيل SNI وtcp/80 إلى وكيل HTTP (يقرآن SNI/Host ويفتحان نفقاً عبر الـ mesh)، وكيل CONNECT صريح، SOCKS5، ونفق DNS. **أي هاتف يتصل بـ Wi-Fi المحطة يتصفّح بلا تطبيق ولا إعداد بروكسي.** سكربت التثبيت: `deploy/station/setup.sh` (يدعم `--dry-run`). |
| **محرك FUNP داخل تطبيق أندرويد** (Kotlin خالص) | ✅ منفّذ ومختبَر ضد نواة Node | `FreewebCrypto.kt` (SHA-256/512، HKDF، ChaCha20-Poly1305، X25519، Ed25519 — متحقَّق من متجهات RFC)، `FreewebNoise.kt` (Noise XX + إطارات + gzip + ربط الهوية)، `FreewebPacket.kt` (توقيع الحزم + الطوبولوجيا + Dijkstra)، `FreewebWs.kt` (WebSocket مصغّر)، `FreewebNode.kt` (إعلانات، توجيه، REQ/RES، أنفاق، DNS). **اختبار تبادل تشغيلي حقيقي** (`kotlin-interop.test.mjs`): عقدة Kotlin ↔ نواة Node عبر مسار قفزتين: مصافحة Noise، إعلان موقّع، اكتشاف بوابة، DNS، HTTP، ونفق صدى بايتات. |
| **VPN الهاتف — وضع المستخدم** (`BecettiVpnService.kt`) | ✅ مبني في APK + 🟡 لم يُجرَّب على هاتف حقيقي | `VpnService` + TUN: DNS يُجاب عبر `gateway.dns` فوق الـ tun، وHTTP(S) عبر بروكسي CONNECT داخلي (127.0.0.1) يعمل بأنفاق الـ mesh؛ أندرويد 10+ يوجّه المتصفحات إليه عبر `setHttpProxy`. TLS يبقى طرفاً لطرف. **حدود معلنة:** التطبيقات التي تتجاهل بروكسي HTTP وتستخدم TCP/UDP خاماً لا تُحمَل (لا يوجد مكدّس TCP في فضاء المستخدم بعد). |
| **اكتشاف المحطات تلقائياً على الهاتف** (`StationScanner.kt`) | ✅ مبني في APK | يستمع لإعلانات `FUNP-DISCOVER/1` على UDP multicast 239.255.66.66:46656 + مسح منفذ 46656 في شبكة الـ Wi-Fi الفرعية، ويختار أول محطة. |
| **وضع العقدة في الهاتف** (`FreewebNode` داخل التطبيق + واجهة الوضعين) | ✅ مبني في APK | تطبيق واحد بوضعين: **مستخدم** (VPN + محطات) و**عقدة/محطة** (الهاتف يشغّل عقدة FUNP حقيقية بهوية Ed25519 محفوظة على الجهاز، يتصل بمحطة/مرحّل ويمرّر الحزم للشبكة). |

> ⚠️ **حدود معلنة (بصراحة):** اختبارات الأنفاق/DNS/المحطة/تبادل Kotlin هي **على الحلقة المحلية فقط** (شهادات TLS موقّعة ذاتياً، خوادم صدى/HTTP محلية، بذرة DNS للاختبار) — لا إنترنت عام من بيئة البناء، ولا هاتف حقيقي، ولا Raspberry Pi حقيقي، ولا نقطة وصول Wi-Fi حقيقية. اختبار الميدان الحقيقي (هاتف بلا رصيد + محطة Pi + بوابة حقيقية) يجب أن يجريه المستخدم على شبكته. APK v0.4 لم يُثبَّت/يُشغَّل على جهاز بعد، وموقّع بمفتاح تصحيح (debug).

### v0.5: أقمار صناعية + متصفح مدمج بلا daemon + مصفوفة تحقق شاملة

أُضيف في هذه النسخة:

| القدرة | الحالة | كيف تعمل |
|---|---|---|
| **نقل الأقمار الصناعية (`satellite.mjs`)** | ✅ منفّذ ومختبَر (محاكى) | ملفّان للمهلات: `geo` (~600 ms RTT، طلب 45 s، مصافحة 25 s، إعلان كل 30 s لتوفير الباقة) و`leo` (~40 ms). **`LineNetwork`**: إطار بطول 4 بايت فوق TCP (بلا HTTP Upgrade ولا masking — ما يعرضه جسر مودم VSAT/Iridium). **`HubNetwork`**: يستمع Line + WebSocket معاً. |
| **`becetti sat-relay` + `--sat geo\|leo`** | ✅ منفّذ ومختبَر | مركز أقمار: Line للقمر، WebSocket للمحطات المحلية، وWebSocket للخارج نحو البوابات. `--sat` متاح على `node`/`gateway`/`station`/`relay`/`sat-relay`، وعلى المحطة يرفع مهلة النفق إلى 40 s. |
| **اختبار GEO حقيقي التأخير** | ✅ `satellite.test.mjs` | خط TCP يُدخل **300 ms لكل اتجاه = 600 ms RTT**: عميل بملف geo ← مركز أقمار ← بوابة: اكتشاف، DNS، HTTP، ونفق CONNECT — كلها تنجح، والـ RTT المقيس ≥ 500 ms. |
| **الهاتف: زرّ «قمر صناعي» + «الوصلة: Line»** | ✅ في APK v0.5 + 🟡 لم يُجرَّب على هاتف | `FreewebLine.kt` (`LineTransport`) + مهلات GEO/LEO داخل `FreewebNode` + `EXTRA_PROFILE`/`EXTRA_TRANSPORT` لخدمة الـ VPN. |
| **متصفح التطبيق بلا daemon خارجي** | ✅ في APK + 🟡 لم يُجرَّب على جهاز | `BrowserActivity` يجلب من **العقدة المدمجة**: `fetchHttp` (gateway.http مع تبديل بوابات) و`webGet` + سجل BNS داخل التطبيق (`names.list` + `bns.name`). مُختبَر تبادلياً مع نواة Node (اختبار #7a/#7b/#8 في `kotlin-interop.test.mjs`). |
| **APK v0.5** | ✅ مبني | `apps/android/Becetti-Internet.apk` — 232 485 بايت، versionCode 5 / 0.5.0، R8، v2-signed (debug)، minSdk 24 / target 34. |
| **مصفوفة تحقق شاملة** | ✅ `docs/verification.md` | جدول لكل ميزة في المستودع: ما أثبتها، بأي اختبار، وحالتها (✅ / 🟡). |
| **بناء APK من GitHub** (Actions → Artifact/Release) | ✅ `.github/workflows/build-apk.yml`, `docs/github-apk.md` | ✅ نجح على GitHub (Run `50621121584`) ونُشر **Release `apk-v0.7.0`** (248 154 بايت): https://github.com/Ahmedbecett/Becetti-internet/releases/download/apk-v0.7.0/Becetti-Internet.apk |
| **ربط مودم قمر حقيقي** | ✅ `sat-setup.mjs`, `becetti sat-setup`, `becetti sat-bridge`, `station --lines line://…` | `sat-setup.test.mjs` 3/3 (جسر على pty + عقدة `line://` حقيقية) — بلا مودم حقيقي 🟡 |
| **التصفّح عند نفاد الباقة (كاش أوفلاين)** | ✅ `gateway --offline-cache/--offline`, `docs/offline.md` | كل صفحة تُفتح أثناء وجود إنترنت تُحفظ على القرص وتُفتح لاحقاً بلا إنترنت (`offline:true`, `stale`, `ageMs`). HTTPS لا يُخزَّن إطلاقاً. |
| **دليل البوابات (عربي)** | ✅ `docs/directory.md` | صيغة الدليل، `becetti dir add/show/probe/import/networks`، `/__directory` على المحطة، والتبديل التلقائي في التطبيق. |
| **تصميم الأقمار (اقتراح)** | 📄 `docs/satellite.md` | النموذج المصرّح به، الخيارات الثلاثة (VSAT GEO / LEO / DVB-S2 بث للأسفل)، العتاد الدنيا، المخاطر التنظيمية، وخطة تنفيذ الخيار C. |

> ⚠️ حدود v0.5 المعلنة: لا قمر ولا مودم أقمار (GEO محاكى بتأخير 300 ms لكل اتجاه)، ولا
> هاتف/Pi/AP حقيقي، ولا DVB-S2 منفَّذ (تصميم فقط). APK v0.5 لم يُثبَّت بعد. انظر
> `docs/verification.md` §5 لقائمة صريحة بكل ما لم يُتحقق منه.

### وما لا يفعله المشروع (بصراحة تامة)

| ❌ ليس صحيحاً | الحقيقة |
|---|---|
| «إنترنت بلا أي مصدر اتصال» | مستحيل. بدون بوابة متصلة فعلياً بالإنترنت لن تُفتح المواقع. الشبكة الموزّعة تنقل، لا تخلق اتصالاً. |
| «تجاوز رصيد المشغّل / استخدام شبكة الآخرين» | مرفوض قانونياً وأخلاقياً. البوابة يجب أن تكون **مملوكة أو مصرّحاً بها**. لا يوجد في الكود أي كسر حماية أو تجاوز فوترة. |
| «بديل كامل للإنترنت الحالي» | لا. FUNP يعمل **فوق** الشبكات الموجودة (Wi-Fi، LAN، محمول) كثُقل (overlay) لتقاسم اتصال مصرّح به. |
| «مجاني بلا تكلفة» | التكلفة تنتقل إلى مشغّل البوابة. النموذج الاقتصادي غير مُثبت — انظر `docs/research/03-economics.md`. |

---

## الحالة الحقيقية لكل مكوّن

| المكوّن | الحالة | ملاحظات |
|---|---|---|
| نواة FUNP (`packages/funp-core`) | ✅ **منفّذة ومختبَرة** (78 اختباراً) | Noise XX, Ed25519, source routing, link-state, ROUTE_REQ, gateway/SSRF, BNS, Becetti Web, LAN discovery, rendezvous/relay, cache, multi-gateway, **أنفاق TCP (CONNECT-style)، DNS عبر الشبكة، `gateway.dns`/`gateway.tunnel.open`** |
| CLI (`packages/cli`) | ✅ **يعمل** | `node`, `gateway`, `daemon`, **`station`** (بروكسي CONNECT + وكيل SNI شفّاف + SOCKS5 + DNS)، `relay`, `names`, `info` |
| API محلي + SSE + Web UI (`apps/web`) | ✅ **يعمل** | لوحة الشبكة، متصفح عبر البوابة + أسماء BNS، **«البوابات»** (صحة/تحميل/فحص/قياس/اختيار)، «شبكتنا» (أسماء/استضافة/اكتشاف)، إدارة العقد |
| **توزيع البوابات + التحويل عند التعطل** | ✅ **منفّذ ومختبَر** | اختيار حسب الصحة/التحميل/الكلفة، فحص RTT حقيقي، إسقاط سريع للبوابة الميتة، **تحويل مقيس 16–21 ms** (`tools/pilot.mjs`) |
| تطبيق سطح المكتب (`apps/desktop`) | 🟡 كود Electron جاهز | لم يُشغَّل هنا (لا شاشة في بيئة البناء) — شغّله على جهازك: `npm run start:no-sandbox -w @becetti/desktop` |
| تطبيق أندرويد (`apps/android`) | ✅ **APK v0.5 مبني وموقّع** (`apps/android/Becetti-Internet.apk`, 232 485 B) + 🟡 لم يُشغَّل على هاتف | `./build-apk.sh` بلا Gradle/SDK (kotlinc + aapt2 + R8 + apksigner). 0.5.0، `internet.becetti.app`، 23/23 اختبار أسماء على JVM. محرك FUNP أصلي بالكوتلن + **نقل Line للأقمار** + `fetchHttp`/`webGet`/BNS مدمج + VPN + اكتشاف المحطات + وضع العقدة + زرّا «قمر صناعي» و«الوصلة» |
| Docker (`deploy/`) | 🟡 ملفات جاهزة | لم تُبنَ هنا (لا Docker في البيئة) |
| محطة FREEWEB (`deploy/station/`) | ✅ سكربت تثبيت جاهز + 🟡 لم يُشغَّل على Pi حقيقي | `setup.sh`: hostapd + dnsmasq + nftables redirect + systemd + `becetti station`؛ يدعم `--dry-run`. `--sat geo\|leo` لوصلة قمرية |
| **أقمار صناعية (`satellite.mjs`, `sat-relay`)** | ✅ منفّذ ومختبَر بمحاكاة تأخير GEO (600 ms) + 🟡 بلا مودم/قمر حقيقي | `docs/satellite.md` |
| **دليل البوابات («الإنترنت من أنحاء العالم»)** | ✅ `directory.mjs`, `becetti dir`, `/__directory`, APK v0.7 | قائمة عناوين **حقيقية** يملكها مشغّلون/شبكات مجتمعية؛ لا شريحة بيانات ولا رصيد. الصيغة والأوامر وحدود الصدق في `docs/directory.md` |
| **مصفوفة التحقق** | ✅ `docs/verification.md` | حالة كل ميزة بالدليل |
| قياسات (`tools/benchmark.mjs`) | ✅ **أرقام حقيقية** | انظر `docs/research/04-results.md` |
| مواصفة البروتوكول | ✅ `docs/whitepaper/02-funp-spec.md` | قابلة للتنفيذ بلغات أخرى |
| تحليل الأمان | ✅ `docs/whitepaper/04-threat-model.md` | يذكر ما هو محمي وما ليس محمياً |
| دراسة المشاريع المشابهة | ✅ `docs/research/01-landscape.md` | BATMAN, OLSR, Babel, cjdns, Yggdrasil, libp2p, Tor, Guifi.net… |
| فحص براءات/علامة | ❌ لم يُجرَ | مطلوب قبل أي ادعاء «اختراع» أو حفظ علامة |
| تدقيق أمني خارجي | ❌ لم يُجرَ | ضروري قبل أي شبكة حقيقية |

---

## البنية في سطر واحد

```
[UI: Web / Desktop / Android] ──(HTTP 127.0.0.1)──▶ [MeshNode A] ◀═ Noise/TCP ═▶ [MeshNode B] ◀═...═▶ [Gateway] ──HTTP──▶ الإنترنت
        (Becetti Internet)                              (FUNP: حزم موقّعة، توجيه مصدري، تعدد قفزات، إعادة اتصال)        (بوابة مصرّح بها)
```

التفاصيل الكاملة: `docs/whitepaper/01-architecture.md`.

---

## التشغيل السريع (3 دقائق)

```bash
# 1) تثبيت
npm install

# 2) الاختبارات (78 اختباراً حقيقياً: تشفير، توجيه، بوابة، SSRF، أسماء، استضافة، اكتشاف، كاش، أنفاق، DNS، أقمار)
npm test

# 3) تجربة التوزيع: 5 بوابات + 2 محطة + مركز + قياس كامل (7 فحوص)
node tools/pilot.mjs --gateways 5 --stations 2 --requests 40 --json pilot.json

# 4) شبكة تجريبية محلية: 5 عقد + بوابة وهمية + واجهات ويب
node tools/sim.mjs --nodes 5 --gateway
#   ثم افتح http://127.0.0.1:42000  (أي عقدة) وجرّب:  http://site.example:8080/

# 5) تطبيق أندرويد: ابنِ الـ APK من داخل المستودع (بلا Android Studio/Gradle/SDK)
cd apps/android && ./build-apk.sh           # ← Becetti-Internet.apk (v0.5، موقّع، ~227 KB)
./test/run-tests.sh                         # 23/23 اختبار لمنطق الأسماء (JVM عادي)
adb install -r Becetti-Internet.apk         # على هاتف USB debugging مفعّل
adb forward tcp:46657 tcp:46657             # ← التطبيق يتصل بـ http://127.0.0.1:46657
```

### تشغيل يدوي: بوابة + عقدة (جهازان)

```bash
# على الجهاز المتصل بالإنترنت (المشغّل):
node packages/cli/bin/becetti.mjs gateway \
  --listen 0.0.0.0:46656 --name my-gateway \
  --allowed-hosts example.com,wikipedia.org --rate-limit 120 --web-port 8080

# على جهاز آخر في نفس الشبكة (المستخدم):
node packages/cli/bin/becetti.mjs daemon \
  --peers <IP-الجهاز-الأول>:46656 --local-port 46657
#   ثم افتح http://127.0.0.1:46657 واستخدم تبويب «المتصفح».
```

### تشغيل عقدة عادية

```bash
node packages/cli/bin/becetti.mjs node --listen 0.0.0.0:46656 --peers ip1:46656,ip2:46656
```

> كل أمر ينشئ هوية Ed25519+X25519 في `~/.becetti/identity.json` (حدّد `--data-dir` لتغييرها).

---

## ما الذي يجعله «حقيقياً» وليس وهماً؟

1. **كل شيء مُختبَر**: 64 اختباراً آلياً تغطي التشفير (Ed25519/X25519/ChaCha20-Poly1305/HKDF)،
   مصافحة Noise XX (بما فيها هجمات MITM والتزوير)، توقيع الحزم للمصدر ولكل قفزة، تعدد القفزات،
   الشفاء الذاتي عند قطع الروابط، إعادة الاتصال، حماية SSRF على البوابة، حدود المعدل،
   سجلات BNS الموقّعة ومقاومة الانتحال، استضافة المواقع وحماية المسارات، الاكتشاف التلقائي عبر UDP،
   الكاش والبوابات المتعددة، وتنسيق rendezvous.
2. **أرقام قياس مُعلنة**: `node tools/benchmark.mjs` — انظر `docs/research/04-results.md`
   (مثلاً: 20 عقدة تتقارب في ~1.5–2.6 ثانية، 3 قفزات: 5.3ms p50، 0% فشل).
3. **مواصفة بروتوكول مكتوبة**: `docs/whitepaper/02-funp-spec.md` — يمكن لأي مطور تنفيذها بلغة أخرى.
4. **تجربة قابلة للقياس**: `node tools/pilot.mjs` يشغّل 5 بوابات + مركز + محطتين ويختبر 7 أمور:
   ربط البوابات، اتصال عقدتين، نقل بيانات، توجيه عبر بوابة، **التحويل عند إيقاف بوابة (16–21 ms)**،
   السرعة/التأخير/الاستقرار، وإضافة عقدة جديدة بلا إعادة بناء — ويطبع تقرير JSON.
5. **حدود معلنة**: `docs/whitepaper/04-threat-model.md` و`docs/research/02-legal-constraints.md`
   و`docs/research/03-economics.md` تشرح ما ليس محمياً وما لا يفعله المشروع.
6. **لا خداع**: لا يوجد في الكود أي آلية لكسر حماية Wi-Fi أو تجاوز فوترة أو انتحال هوية.

---

## خريطة الطريق (الفعلي)

**v0.1 (الآن)**: نواة FUNP + بوابة + CLI + Web UI + غلاف سطح مكتب + غلاف أندرويد + توثيق + قياسات.

**v0.2**:
- طبقة نقل UDP/QUIC (بديل TCPلشبكات عالية الفقدان) + NAT traversal (hole punching).
- CBOR/Protobuf بدل JSON للحزم الصغيرة (تقليل الحمل).
- تخزين مؤقت (cache) على البوابة + ضغط الصور + تقييد الموارد (توفير بيانات فعلي قابل للقياس).
- دعم سياسات متعددة للبوابة + سمعة/توقيع للبوابات.

**v0.3**:
- محرك FUNP أصلي في Kotlin (أندرويد) — جعل الهاتف عقدة مستقلة.
- مقاومة Sybil/Eclipse/Blackhole (سمعة، تنويع مسارات، حد معدل لكل رابط).
- مراقبة Prometheus + Grafana، حزم Linux (systemd) وحزم Windows (MSI/NSIS).

**v1.0 (تجريبي ميداني)**:
- شبكة تجريبية محدودة (جامعة/حي) + قياس ميداني حقيقي + تدقيق أمني خارجي + مراجعة قانونية/براءات.

---

## المستودع

```
packages/funp-core/   نواة البروتوكول (المحرك، التشفير، الحزم، البوابة، SSRF، BNS، الاستضافة، الاكتشاف، الـ relay) + 64 اختباراً
packages/cli/         أداة becetti (node/gateway/daemon/info) + الـ API المحلي + خادم الواجهة
apps/web/             واجهة الويب (RTL عربية): لوحة الشبكة، متصفح عبر البوابة، العقد
apps/desktop/         تطبيق Electron (Windows/Linux/macOS)
apps/android/         تطبيق Kotlin (غلاف يتصل بالـ API المحلي)
tools/                benchmark.mjs (قياسات حقيقية)، sim.mjs (شبكة تجريبية)
deploy/               Dockerfile + docker-compose
docs/whitepaper/      01-architecture، 02-funp-spec، 04-threat-model
docs/research/        01-landscape، 02-legal-constraints، 03-economics، 04-results
```

## أوامر npm

| الأمر | ماذا يفعل |
|---|---|
| `npm test` | كل الاختبارات (64) |
| `npm run bench` | قياسات حقيقية (زمن مصافحة، قفزات، 20 عقدة، بوابة) |
| `npm run node -- ...` | تشغيل عقدة |
| `npm run gateway -- ...` | تشغيل بوابة |
| `npm run sim -- --nodes 5 --gateway` | شبكة تجريبية + واجهات ويب |
| `npm run pilot -- --gateways 5 --stations 2` | **تجربة FREEWEB**: توزيع 5 بوابات + قياس + تحويل عند التعطل + تقرير JSON |

## الترخيص
Apache-2.0 (مقترح — يجب إقراره من صاحب المشروع).

## تنبيه
هذا مشروع **بحث وتطوير** (v0.1). لم يخضع لتدقيق أمني خارجي، ولم يُختبر ميدانياً،
ولا يجب استخدامه لبيانات حساسة أو في بيئات إنتاجية بعد. أي تشغيل لبوابة يعني أنك
مسؤول عن الاتصال الذي تشاركه وعن الالتزام بشروط مزوّد الخدمة والقانون المحلي.
