# FREEWEB SAT — ربط FREEWEB بالأقمار الصناعية (v0.5)

> **بصدق أولاً:** لا يوجد في هذا المستودع قمر صناعي، ولا هوائي، ولا مودم أقمار، ولا اشتراك
> في خدمة أقمار. ما تجده هنا هو **طبقة نقل (transport) حقيقية ومختبَرة على الحلقة المحلية**
> تجعل محرك FUNP يعمل فوق وصلة أقمار صناعية عندما يوفّرها المُشغّل (VSAT / Starlink / Iridium /
> 4G NTN …). القدرة الترددية تأتي من **اشتراك القمر المصرّح به** — الكود لا يخلق إنترنت من الهواء.

---

## 1) لماذا يحتاج FREEWEB طبقة أقمار أصلاً؟

المحطة (`becetti station`) تحتاج وصلةً إلى بوابة مصرّح بها. في القرية أو المخيم أو المدرسة
التي لا يوجد فيها كبل ولا تغطية خلوية، تكون وصلة القمر هي **الخيار الوحيد** للبوابة.
لكن وصلة القمر ليست ككبل LAN:

| الخاصية | GEO (مثل VSAT / Tooway / Eutelsat) | LEO (مثل Starlink / OneWeb / Iridium Certus) | LAN / Wi-Fi |
|---|---|---|---|
| زمن الذهاب والعودة RTT | **~550–700 ms** | ~30–80 ms | 1–10 ms |
| التكلفة لكل ميغابايت | مرتفعة (اشتراك محدود) | متوسطة | صفر تقريباً |
| فقدان الحزم | متقطع عند المطر | منخفض | منخفض |
| اتجاه الإشارة | غالباً للأسفل فقط (DVB-S2) | ثنائي الاتجاه | ثنائي |

محرك FUNP الافتراضي مضبوط على LAN: `pingIntervalMs: 3000`، `routeDiscoveryTimeoutMs: 4000`،
`requestTimeoutMs: 15000`، مصافحة Noise بمهلة 8 ثوانٍ. **على وصلة GEO هذا ينهار**:
مصافحة TLS عبر نفق تحتاج ذهاباً وإيابين = 1.3 ثانية قبل أول بايت، ومصافحة Noise XX تحتاج
3 رسائل = ~1.8 ثانية، وطلب `gateway.http` قد يتجاوز 15 ثانية عند أول اتصال.

لذلك أضفنا **ملفّي تعريف (profiles) للأقمار** + **نقل Line** + **مركز أقمار (sat-relay)**.

---

## 2) ما هو مُنفَّذ فعلاً (v0.5)

### 2.1 ملفّات تعريف الأقمار — `packages/funp-core/src/satellite.mjs`

```js
import { satProfile } from '@becetti/funp-core';
const geo = satProfile('geo');  // ~600 ms RTT
const leo = satProfile('leo');  // ~40 ms RTT
```

| الحقل | عادي (LAN) | `leo` | `geo` |
|---|---|---|---|
| `handshakeTimeoutMs` | 8000 | 12000 | **25000** |
| `requestTimeoutMs` | 15000 | 25000 | **45000** |
| `routeDiscoveryTimeoutMs` | 4000 | 6000 | **15000** |
| `pingIntervalMs` (كل نبضة تكلّف بيانات) | 3000 | 4000 | **10000** |
| `linkIdleTimeoutMs` | 15000 | 20000 | **45000** |
| `announceIntervalMs` | 10000 | 15000 | **30000** |
| `announceFloodIntervalMs` (طوفان الإعلانات) | 30000 | 45000 | **90000** |
| `topoMaxAgeMs` | 45000 | 90000 | **180000** |
| `routeCacheTtlMs` | 60000 | 90000 | **180000** |
| `reconnectBaseMs` / `reconnectMaxMs` | 500 / 15000 | 800 / 10000 | **2000 / 30000** |

الفكرة: **توسيع المهلات** كي تنجح المصافحات، و**إبعاد الإعلانات** كي لا يحرق الـ mesh
باقة القمر في حركة إدارية.

### 2.2 نقل Line — `LineNetwork` (إطار بطول 4 بايت)

`packages/funp-core/src/satellite.mjs`:

```
[ 4 بايت طول big-endian ][ حمولة Noise المشفّرة ]
```

بديل عن WebSocket فوق TCP. لماذا؟
- لا يوجد HTTP Upgrade (توفير ذهاب وإياب = ~1.2 ثانية على GEO).
- لا يوجد قناع إطارات (masking) لكل رسالة (توفير بايتات مدفوعة).
- هذا هو **بالضبط** ما يعرضه جسر المودم: منفذ تسلسلي → TCP، أو جسر DVB-S2 للقناة العائدة،
  أو محوّل Iridium/Thuraya.

`LineNetwork` مطابق الواجهة لـ `WsNetwork` (`listen` / `dial` / `close`) فيعمل معه المحرك
بلا أي تغيير.

### 2.3 مركّب الشبكة — `HybridNetwork` / `HubNetwork` ومركز الأقمار `becetti sat-relay`

```
        [مودم القمر / جسر المودم]
                  │ Line (46656)
                  ▼
        ┌──────────────────────┐   WebSocket (46663)   ┌────────────┐
        │  becetti sat-relay   │◀──────────────────────│ station/هاتف │
        │  (HubNetwork)        │                       └────────────┘
        └──────────┬───────────┘
                   │ WebSocket uplink (--peers gateway:46656)
                   ▼
          [بوابة مصرّح بها] ──▶ الإنترنت
```

```bash
# على جهاز مركز الأقمار (متصل بمودم القمر من جهة، وشبكة المحطة من جهة أخرى):
node packages/cli/bin/becetti.mjs sat-relay \
  --name sat-hub --port 46656 --ws-port 46663 \
  --peers home-gateway.example:46656 --sat leo

# على جهاز المحطة البعيدة (خلف مودم القمر):
node packages/cli/bin/becetti.mjs station \
  --peers <ip-مركز-الأقمار>:46656 --sat geo --data-dir /etc/freeweb
```

- `sat-relay` يستمع على منفذي **Line** (46656) و**WebSocket** (46663) معاً، ويتصل بالبوابات عبر WebSocket.
- ملف `sat-relay` الافتراضي هو **`leo`** (لأن المركز عادةً على LAN/backhaul بجوار المودم، والطرفان
  يضبطان ملفهما: `station --sat geo` للطرف البعيد). مرّر `--sat geo` للمركز فقط إذا كانت
  وصلته هو نفسه إلى البوابة قمرية GEO أيضاً.
- كل الأوامر (`node` / `gateway` / `station` / `relay` / `sat-relay`) تقبل `--sat geo|leo`.
- على المحطة، `--sat geo` يرفع مهلة فتح النفق من 12 ثانية إلى **40 ثانية** (TLS ذهاباً
  وإيابين + مصافحة Noise + إعادة توجيه عبر الـ mesh).

### 2.4 على الهاتف (تطبيق أندرويد v0.5)

- زر **«قمر صناعي: عادي → GEO → LEO»** يضبط مهلات المحرك المدمج (طلب 45/25 ثانية، اكتشاف
  مسار 15/6 ثانية، إعلان 30/15 ثانية، نفق 40/20 ثانية، DNS 20/10 ثانية).
- زر **«الوصلة: WebSocket / Line»**: `LineTransport.kt` ينفّذ بروتوكول Line نفسه، فيتصل
  الهاتف مباشرة بمركز أقمار عبر جسر المودم (أو بمحطة خلف القمر).
- **المتصفح المدمج** صار يجلب من **العقدة المدمجة في التطبيق** (لا حاجة لـ daemon):
  `gateway.http` مع تبديل البوابات عند الفشل، و`web.get` + سجل أسماء BNS داخل التطبيق.

### 2.5 التحقق (كل ما هو مكتوب أعلاه مختبَر)

| الاختبار | ماذا يثبت | الحالة |
|---|---|---|
| `test/satellite.test.mjs` #1 | عقدتان تبنيان وصلة Noise حقيقية عبر `LineNetwork` وتتبادلان طلباً موقّعاً | ✅ يعمل |
| `test/satellite.test.mjs` #2 | **خط تأخير 300 ms كل اتجاه (= 600 ms RTT كقمر GEO)**: عميل بملف `geo` يكتشف البوابة عبر مركز `HubNetwork` (Line للداخل، WebSocket للخارج)، ثم **DNS + HTTP + نفق CONNECT** عبر البوابة، ويتحقق أن RTT المقيس ≥ 500 ms | ✅ يعمل |
| `test/satellite.test.mjs` #3 | ملفات التعريف تحمل المهلات اللازمة | ✅ يعمل |
| `test/kotlin-interop.test.mjs` #8 | عقدة Kotlin (داخل التطبيق) تتصل بمركز أقمار عبر **Line** بملف `geo`، تكتشف البوابة خلفه، ثم **fetchHttp + DNS** | ✅ يعمل (حلقة محلية) |

> ⚠️ **حدود معلنة:** لا قمر حقيقي، ولا مودم حقيقي، ولا تأخير قمر حقيقي غير المحاكى (300 ms
> لكل اتجاه على مقبس محلي). «GEO» هنا = التأخير فقط؛ لا فقدان حزم، ولا تقطّع مطر، ولا حد
> باقة حقيقي. كل ذلك يجب أن يُجرَّب على وصلة قمر فعلية.

---

## 3) الاقتراح الهندسي: كيف تصبح الأقمار جزءاً من FREEWEB (تصميم)

### 3.1 النموذج المصرّح به (وهو الوحيد المسموح)

```
   مشغّل الأقمار (Eutelsat / Starlink / Iridium / مشغّل وطني)
        │ اشتراك مدفوع ومصرّح به
        ▼
   [بوابة FREEWEB]  ← اتصال عادي بالإنترنت عبر القمر
        │ FUNP (Noise)
        ▼
   [مركز أقمار sat-relay]  ← جهاز واحد في القرية/المخيم
        │ Line أو Wi-Fi
        ▼
   [محطة station] → Wi-Fi → هواتف الناس
```

**ممنوع** كسر فوترة أي مشترك، أو إعادة بث باقة SIM للآخرين، أو استخدام هوائي طرف ثالث
بلا إذن. البوابة **يشتريها/يصرّح بها** المشغّل (جمعية، بلدية، جامعة، مدرسة، منظمة).

### 3.2 الخيارات الثلاثة للوصلة الفضائية

| الخيار | متى يُستخدم | ما نحتاجه | التكلفة التقديرية للمشغّل |
|---|---|---|---|
| **A — VSAT / GEO ثنائي الاتجاه** (Eutelsat Tooway، SES، YahClick) | قرية/مدرسة بلا أي بنية | طبق 0.75–1.2 m + مودم + اشتراك شهري | 40–150 $/شهر لباقة 20–50 GB |
| **B — LEO** (Starlink / Iridium Certus / 4G NTN) | مكان فيه تغطية LEO ورؤية سماء مفتوحة | طبق Starlink / هوائي Certus + اشتراك | 50–120 $/شهر + عتاد 300–600 $ |
| **C — DVB-S2/S2X بث للأسفل فقط** (Eutelsat Konnect / بث مجتمعي) | توزيع **محتوى شائع** (ويكيبيديا، دروس، تحديثات) بتكلفة لكل مشترك ~صفر | طبق استقبال + كارت DVB-S2 + قناة عائدة رخيصة (LoRa/GSM/VSAT صغير) | اشتراك بث واحد للمنطقة كلها |

**الخيار C هو «الاقتراح» الأطمح** لأنه يغيّر المعادلة: تُرسل مرة واحدة عبر القمر (multicast)،
وتستقبلها ألف محطة في نفس المنطقة في وقت واحد، ثم توزّعها شبكة FUNP على الهواتف عبر
**كاش البوابة المشترك** (`cacheMaxEntries`/`cacheTtlMs`) و**شبكة الـ mesh** بلا حرق باقة.

### 3.3 كيف سيعمل الخيار C داخل الكود (التصميم، غير منفَّذ)

```
[منتج المحتوى] ──HTTP──▶ [بوابة البث] ──DVB-S2 (multicast)──▶ [طبق الاستقبال]
                                                                    │
                                                          demod → TS → IP
                                                                    ▼
                                                    [freedvb → تغذية كاش FUNP]
                                                                    │
                                                  FUNP (Gateway cache / relayed http)
                                                                    ▼
                                                               [الهواتف]
```

الافتراض: ملفات المحتوى (HTML/JSON/تحديثات) تحمل عنواناً عليها توقيع (hash + Ed25519)
فتتحقق المحطة من سلامتها قبل وضعها في الكاش. الأسماء تبقى في BNS (`<name>.becetti`).
**العائد (uplink)** يبقى صغيراً جداً (تسجيل، طلبات صغيرة) عبر LoRa أو GSM ضيّق أو VSAT صغير —
وهذا يشبه `gateway.http` بـ `method: POST` الصغير جداً.

ما نحتاجه لتنفيذه فعلاً (ليس موجوداً في v0.5):
1. مُفكِّك TS/IP من كارت DVB-S2 (مثل `dvb-tools`/`libdvbv5`) → منفذ UDP محلي.
2. `dvb-feed.mjs`: يستقبل الحِزم، يتحقق من التوقيع، ويضعها في كاش الـ Gateway (مفتاح = URL).
3. خدمة `gateway.http` تُعيد `cached: true` من ذلك الكاش.
4. مسار العائد الدنيا (LoRa / GSM): `becetti station --uplink serial:/dev/ttyUSB0`.

هذه خطة **مقترحة** بصدق، لا ادعاء منفَّذ.

### 3.4 قائمة العتاد الدنيا للميدان (للشراء/الاقتراح)

| القطعة | الغرض | ملاحظة |
|---|---|---|
| Raspberry Pi 4 (2–4 GB) أو أي Linux | يشغّل `sat-relay` + `station` | يكفي لـ 20–50 هاتف |
| طبق VSAT 0.75 m + مودم + اشتراك | الخيار A (ثنائي الاتجاه) | من مزوّد مرخّص |
| كارت DVB-S2 + طبق استقبال 1.0 m | الخيار C (بث للأسفل) | بث مجاني/مدفوع للمنطقة |
| كابل إيثرنت + مبدّل صغير | ربط المودم بالـ Pi | — |
| بطارية UPS 12V/7Ah + منظم شمسي 50W | تشغيل خارج الكهرباء | 10–14 ساعة |
| هوائي Wi-Fi خارجي (اختياري) | يغطي ساحة/قاعة | hostapd في `deploy/station/setup.sh` |

### 3.5 مخاطر يجب قولها بصراحة

- **الترخيص والتنظيم:** في دول كثيرة يخضع تشغيل طبق VSAT/BUC وشبكة Wi-Fi عامة لترخيص
  من هيئة الاتصالات. حدّد مشغّلك المصرّح قبل الشراء.
- **قانون/سياسة باقة الأقمار:** بعض مشغّلي الأقمار يمنعون إعادة البيع أو المشاركة؛ تأكد من
  شروط الخدمة (ToS) واتفق كتابياً مع المزوّد.
- **البيانات ليست مجانية:** باقة GEO محدودة بالجيجابايت؛ التخزين المؤقت على البوابة
  (`cacheHits`/`cacheSavedBytes`) ليس ترفاً بل **ضرورة** على القمر.
- **GEO جودة عالية التأخير:** الصوت/الفيديو التفاعلي سيجرب تجربةً سيئةً (RTT 600 ms)؛
  التصفّح والتخزين المؤقت هما الاستخدام الواقعي.
- **الطقس/الطبق:** المطر الغزير وفقدان التوجيه يقطعان الوصلة؛ أضف مساراً بديلاً
  (`--sat leo` أو وصلة محلية) في `--peers`.

---

## 4) أوامر جاهزة للتجربة الآن (على جهازك، بلا قمر)

```bash
# 1) الاختبارات (78): تشمل خط تأخير 600 ms يحاكي GEO
npm test

# 2) مركز أقمار محلي مع بوابة
node packages/cli/bin/becetti.mjs gateway --name home-gw --allow-tunnel --tunnel-ports 443,80 --web-port 0 &
node packages/cli/bin/becetti.mjs sat-relay --name sat-hub --port 46656 --ws-port 46663 \
     --peers 127.0.0.1:46656 --sat geo

# 3) محطة خلف «القمر» (عنوان مركز الأقمار كما يراه جسر المودم)
node packages/cli/bin/becetti.mjs station --peers 127.0.0.1:46656 --sat geo \
     --proxy-port 46661 --dns-port 46662 --transparent-tls-port 46659 --transparent-http-port 46660

# 4) اختبر من الطرفية (بدّل <station-ip>)
node tools/fieldtest.mjs --station <station-ip>
```

على وصلة قمر حقيقية: ضع عنوان **جسر المودم** بدل `127.0.0.1` في `--peers` (ستكون عادةً
`192.168.100.1` أو `192.168.0.1` حسب المودم). لا يوجد أي شيء آخر يلزم.

---

## 5) الملفات ذات الصلة

- `packages/funp-core/src/satellite.mjs` — ملفات التعريف + `LineNetwork` + `HybridNetwork` + `HubNetwork`
- `packages/funp-core/test/satellite.test.mjs` — 3 اختبارات (منها GEO 600 ms)
- `packages/cli/bin/becetti.mjs` — `sat-relay` + `--sat geo|leo` على كل الأوامر
- `packages/cli/src/station.mjs` — مهلة نفاق مُوسّعة مع `--sat`
- `apps/android/.../FreewebLine.kt` — `LineTransport` على الهاتف
- `apps/android/.../FreewebNode.kt` — ملفات المهلات (`PROFILE_GEO`/`PROFILE_LEO`) + `fetchHttp` + `webGet` + سجل BNS
- `apps/android/.../MainActivity.kt` / `activity_main.xml` — زرا «قمر صناعي» و«الوصلة»
- `packages/funp-core/test/kotlin-interop.test.mjs` — اختبار #8 (Kotlin عبر Line إلى مركز أقمار)
- `docs/deploy-station.md` — دليل المحطة الميداني
- `docs/verification.md` — مصفوفة «كل ميزة ومدى التحقق منها»


---

## 6) ربط مودم قمر حقيقي (v0.7)

أمر واحد يعطيك الخطوات بأرقامها (لا يخترع أي عنوان — يستخدم ما تعطيه):

```bash
# مودم سيريال (Iridium / Thuraya / VSAT بمنفذ USB-سيريال)
node packages/cli/bin/becetti.mjs sat-setup --modem serial --device /dev/ttyUSB0

# مودم يفتح منفذ TCP
node packages/cli/bin/becetti.mjs sat-setup --modem tcp --device 192.168.100.1:5000 --profile leo

# وصلة إنترنت عادية من مودم VSAT/Starlink (router IP)
node packages/cli/bin/becetti.mjs sat-setup --modem vsat --uplink 192.168.100.2:46656
```

أو شغّل الجسر مباشرة (بلا أي مكتبة أصلية — `fs` + `net` فقط):

```bash
node packages/cli/bin/becetti.mjs sat-bridge --device /dev/ttyUSB0 --bridge-port 46664
node packages/cli/bin/becetti.mjs station --sat geo --lines 127.0.0.1:46664
```

- `--lines host:port` في المحطة يفتح وصلة FUNP ببروتوكول **Line** (إطار بطول 4 بايت) — نفس ما
  يتكلمه `sat-relay` وجسر السيريال.
- العناوين `line://host:port` صارت مقبولة مباشرة في `--lines` وفي الدليل (`directory`) وفي `sat-setup`.

**ما أُثبت:** `packages/funp-core/test/sat-setup.test.mjs` — 3 اختبارات ✅: خطة لكل نوع مودم،
جسر سيريال حقيقي على pseudo-terminal ينقل بايتات ذهاباً وإياباً، وعقدة تتصل بعنوان `line://` وتُنشئ
وصلة FUNP مع `HubNetwork`. **ما لم يُثبَت:** 🟡 لا مودم قمر ولا قمر صناعي هنا.
