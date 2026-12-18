# Becetti Internet — FREEWEB Universal Internet Engine

<p align="center">
  <strong>الإنترنت للجميع، دون الاعتماد على باقات الاتصالات التقليدية.</strong><br/>
  <em>A New Vision for Global Connectivity — Connecting People. Beyond Traditional Networks.</em>
</p>

<p align="center">
  <code>FUNP v1</code> · <code>Node.js 22</code> · <code>45 tests passing</code> · <code>R&amp;D prototype</code>
</p>

---

## ما هذا المشروع؟ (بصدق)

**Becetti Internet** مشروع بحث وتطوير لبناء **محرك اتصال موزّع** (FREEWEB) وبروتوكول خاص به
اسمه **FUNP (Freeweb Universal Network Protocol)**:

- **شبكة Mesh مُشفّرة** بين الأجهزة والعقد (تشفير Noise XX، مصادقة متبادلة Ed25519).
- **توجيه متعدد القفزات**: كل عقدة تعلن جوارها، والمسار يُحسب تلقائياً، والحزم تُمرَّر وتُوقَّع.
- **بوابات إنترنت مصرّح بها**: أي عقدة تملك اتصالاً حقيقياً (بيت، مقهى، جامعة، جمعية) تشغّل
  `gateway` فتتيح لمن في الشبكة الوصول إلى الويب عبر اتصالها — بسياسات يفرضها المشغّل.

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
| نواة FUNP (`packages/funp-core`) | ✅ **منفّذة ومختبَرة** (45 اختباراً) | Noise XX, Ed25519, source routing, link-state, ROUTE_REQ, gateway/SSRF |
| CLI (`packages/cli`) | ✅ **يعمل** | `node`, `gateway`, `daemon`, `info` |
| API محلي + SSE + Web UI (`apps/web`) | ✅ **يعمل** | لوحة الشبكة، متصفح عبر البوابة، إدارة العقد |
| تطبيق سطح المكتب (`apps/desktop`) | 🟡 كود Electron جاهز | لم يُشغَّل هنا (لا شاشة في بيئة البناء) — شغّله على جهازك: `npm run start:no-sandbox -w @becetti/desktop` |
| تطبيق أندرويد (`apps/android`) | 🟡 كود Kotlin كامل | يحتاج Android Studio للبناء — **غلاف** يتصل بعقدة محلية عبر API (ليس محرك FUNP أصلي بعد) |
| Docker (`deploy/`) | 🟡 ملفات جاهزة | لم تُبنَ هنا (لا Docker في البيئة) |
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

# 2) الاختبارات (45 اختباراً حقيقياً: تشفير، توجيه، بوابة، SSRF)
npm test

# 3) شبكة تجريبية محلية: 5 عقد + بوابة وهمية + واجهات ويب
node tools/sim.mjs --nodes 5 --gateway
#   ثم افتح http://127.0.0.1:42000  (أي عقدة) وجرّب:  http://site.example:8080/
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

1. **كل شيء مُختبَر**: 45 اختباراً آلياً تغطي التشفير (Ed25519/X25519/ChaCha20-Poly1305/HKDF)،
   مصافحة Noise XX (بما فيها هجمات MITM والتزوير)، توقيع الحزم للمصدر ولكل قفزة، تعدد القفزات،
   الشفاء الذاتي عند قطع الروابط، إعادة الاتصال، حماية SSRF على البوابة، حدود المعدل.
2. **أرقام قياس مُعلنة**: `node tools/benchmark.mjs` — انظر `docs/research/04-results.md`
   (مثلاً: 20 عقدة تتقارب في ~1.5–2.6 ثانية، 3 قفزات: 5.3ms p50، 0% فشل).
3. **مواصفة بروتوكول مكتوبة**: `docs/whitepaper/02-funp-spec.md` — يمكن لأي مطور تنفيذها بلغة أخرى.
4. **حدود معلنة**: `docs/whitepaper/04-threat-model.md` و`docs/research/02-legal-constraints.md`
   و`docs/research/03-economics.md` تشرح ما ليس محمياً وما لا يفعله المشروع.
5. **لا خداع**: لا يوجد في الكود أي آلية لكسر حماية Wi-Fi أو تجاوز فوترة أو انتحال هوية.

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
packages/funp-core/   نواة البروتوكول (المحرك، التشفير، الحزم، البوابة، SSRF) + 45 اختباراً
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
| `npm test` | كل الاختبارات (45) |
| `npm run bench` | قياسات حقيقية (زمن مصافحة، قفزات، 20 عقدة، بوابة) |
| `npm run node -- ...` | تشغيل عقدة |
| `npm run gateway -- ...` | تشغيل بوابة |
| `npm run sim -- --nodes 5 --gateway` | شبكة تجريبية + واجهات ويب |

## الترخيص
Apache-2.0 (مقترح — يجب إقراره من صاحب المشروع).

## تنبيه
هذا مشروع **بحث وتطوير** (v0.1). لم يخضع لتدقيق أمني خارجي، ولم يُختبر ميدانياً،
ولا يجب استخدامه لبيانات حساسة أو في بيئات إنتاجية بعد. أي تشغيل لبوابة يعني أنك
مسؤول عن الاتصال الذي تشاركه وعن الالتزام بشروط مزوّد الخدمة والقانون المحلي.
