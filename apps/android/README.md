# Becetti Internet — تطبيق أندرويد (Kotlin، بدون أي مكتبات خارجية)

> **v0.5 — تحديث:** يضيف **نقل Line للأقمار الصناعية** (`FreewebLine.kt`: إطار بطول
> 4 بايت فوق TCP، بلا HTTP Upgrade ولا masking)، **ملفّي مهلات GEO/LEO** داخل المحرك
> (طلب 45/25 ثانية، إعلان 30/15، نفق 40/20)، **متصفحاً مدمجاً بلا daemon**
> (`fetchHttp` + `webGet` + سجل BNS داخل التطبيق)، وزرّين في الواجهة: «قمر صناعي:
> عادي/GEO/LEO» و«الوصلة: WebSocket/Line». اختبار Kotlin↔Node يشمل الآن: fetchHttp،
> نشر/حل BNS + `web.get`، والاتصال بمركز أقمار (`HubNetwork`) عبر Line.
> `docs/satellite.md` للتفاصيل. (بقية التحديث v0.4 أدناه.)
>
> **v0.4 — تحديث كبير:** التطبيق صار يحمل **محرك FUNP أصلياً بلغة Kotlin** داخل الـ APK
> (`FreewebCrypto/Noise/Packet/Node.kt`): مصافحة Noise XX، توقيع Ed25519 للحزم،
> إعلانات link-state، توجيه متعدد القفزات، REQ/RES، **أنفاق TCP (CONNECT-style)**،
> وDNS عبر `gateway.dns`. المحرك **مختبَر تبادلياً** ضد نواة Node.js
> (`packages/funp-core/test/kotlin-interop.test.mjs`: قفزتان، Noise، إعلان، اكتشاف
> بوابة، DNS، HTTP، ونفق صدى بايتات).
>
> **وضعان في تطبيق واحد:**
> - **وضع المستخدم:** اكتشاف المحطات تلقائياً على Wi-Fi (`StationScanner`) + **VPN**
>   (`BecettiVpnService`): DNS عبر الـ tun يُجاب من `gateway.dns`، وHTTP(S) عبر بروكسي
>   CONNECT داخلي يمرّ بأنفاق mesh (TLS يبقى طرفاً لطرف، بلا MITM). المتصفحات على
>   أندرويد 10+ تُوجَّه تلقائياً عبر `setHttpProxy`.
> - **وضع العقدة/المحطة:** الهاتف يشغّل عقدة FUNP حقيقية (هوية Ed25519 محفوظة على
>   الجهاز) ويمرّر الحزم للشبكة.
>
> **حدود معلنة:** لم يُثبَّت/يُشغَّل APK v0.4 على هاتف حقيقي بعد (لا جهاز في بيئة
> البناء). التطبيقات التي تتجاهل بروكسي HTTP وتستخدم TCP/UDP خاماً لا تُحمَل عبر VPN
> (لا يوجد مكدّس TCP في فضاء المستخدم بعد). APK موقّع بمفتاح debug.
> اختبار الميدان: `docs/deploy-station.md` + `node tools/fieldtest.mjs --station <ip>`.

## ✅ APK جاهز — من داخل المستودع

```
apps/android/Becetti-Internet.apk              (232,485 bytes ≈ 227 KB، v0.5.0 / versionCode 5، موقّع بمفتاح debug، APK Signature Scheme v2)
apps/android/build/Becetti-Internet.apk        (نفس الملف، ناتج البناء في build/ المستثناة من Git)
```
الملف مضمّن في المستودع أيضاً (`apps/android/Becetti-Internet.apk`) حتى تستطيع تنزيله
مباشرة من GitHub دون إعادة البناء.

البناء كامل ومُعاد إنتاجه من الصفر (بدون Android Studio، بدون Gradle، بدون Android SDK):

```bash
cd apps/android
./build-apk.sh               # يبني Becetti-Internet.apk + build/Becetti-Internet.apk
./build-apk.sh --install     # + adb install -r (يتطلب adb وهاتف موصول)
./build-apk.sh --clean       # يحذف build/
./test/run-tests.sh          # 23 اختبار وحدة لمنطق الأسماء (JVM عادي)
```

### ماذا يفعل `build-apk.sh` بالضبط؟

التطبيق **framework-only** (بدون AndroidX / Material / coroutines)، لذلك لا يحتاج
Gradle ولا حزم Android SDK. السكربت يحمّل الأدوات مرة واحدة ويخزّنها في `.toolchain/`
(مستثناة من Git) ثم يبني:

| الخطوة | الأداة | من أين |
|---|---|---|
| 1 | `java` (JDK 25 runtime) | `pip download jdk4py` — أو أي JDK 17+ على PATH |
| 2 | `kotlinc` 2.5.0 + `kotlin-stdlib.jar` | `npm pack kotlin-compiler` |
| 3 | `android.jar` (API 34)، `d8.jar`/`r8`، `apksigner.jar`، `ecj`، `debug.keystore` | `npm pack @drxiaozhi/minapk` |
| 4 | `aapt2` (2.19) | `pip download aapt2` |
| 5 | `zipalign` | Android SDK إن وُجد، وإلا `zipalign.py` المرفق (تنفيذ Python نقي) |

ثم: `aapt2 compile` ← `aapt2 link --java` (R.java) ← `ecj` لـ R.java ← `kotlinc`
لكل ملفات `.kt` ← **R8** (shrinking، يحافظ على الأنشطة + `BecettiVpnService` + `Freeweb*` + `StationScanner` + `IdentityStore` + R، ويضمّ stdlib)
← `zip -0 classes.dex` ← `zipalign` (محاذاة 4KB لـ `resources.arsc` و`classes.dex`)
← `apksigner sign` ← `apksigner verify`.

نتيجة تشغيل حقيقي في بيئة نظيفة (مُختصر):

```
▸ 1/8 Java runtime         openjdk version "25.0.5.1"
▸ 2/8 Kotlin compiler      kotlinc 2.5.0
▸ 3/8 Android platform     android.jar (26M), d8, apksigner, ecj, debug.keystore
▸ 4/8 aapt2                Android Asset Packaging Tool (aapt) 2.19-7832930
▸ 5/8 zipalign             bundled zipalign.py (4 KiB page alignment)
▸ 6/8 aapt2 compile + link resources.apk + R.java
▸ 7/8 compile Kotlin, dex  classes.dex (60K, R8 (shrunk))
▸ 8/8 package/align/sign   Verified using v2 scheme: true
✔ APK: apps/android/Becetti-Internet.apk  (82897 bytes, 84K)
```

فحوص ما بعد البناء (مُنفَّذة):
- `aapt2 dump badging`: ‏`package internet.becetti.app`, `versionCode 3`, `versionName 0.3.0`,
  `sdkVersion 24`, `targetSdkVersion 34`, `launchable-activity .MainActivity`.
- `apksigner verify`: `Verifies` — v2 scheme = true؛ الشهادة `CN=Android Debug`.
- `unzip -v`: ‏`resources.arsc` و`classes.dex` **Stored** ومحاذَيان على 4KB (‏`mod 4096 == 0`).
- إعادة تمرير `classes.dex` على `d8 --lib android.jar`: بلا أخطاء (كل الأنواع المرجعية موجودة).
- كل `R.id.*`/`R.layout.*` المستعملة في Kotlin موجودة في `R.java` المولّد (0 مفقود).
- `./test/run-tests.sh`: 23/23 ناجحة (تحليل أسماء `.becetti`/`.freeweb`/`.bns` مقابل عناوين الإنترنت).

> ⚠️ **ما لم يُتحقق منه:** تشغيل الـ APK على هاتف/محاكي، والتحدث مع daemon حقيقي من
> داخل التطبيق. تم التحقق من *عقد الـ API* الذي يستدعيه التطبيق بنداءات curl فعلية على
> daemon يعمل (انظر أدناه)، لكن لا شيء يغني عن تجربة على جهاز.

## ما يفعله التطبيق

- **الشاشة الرئيسية**: حالة العقدة من `/api/status` (روابط، عقد، بوابات، RTT، حزم،
  أسماء BNS، حالة الاكتشاف)، وقائمة البوابات مع الصحة/التحميل/الزمن، وزر
  **فحص البوابات (RTT حقيقي)** → `POST /api/gateways/probe`، وتحديث كل 2.5 ثانية.
- **المتصفح**:
  - `اسم.becetti` / `.freeweb` / `.bns` / اسم مجرد / `becetti://…` → من **داخل الشبكة**
    عبر `/api/web?name=&path=` (Becetti Web، لا إنترنت عام).
  - `https://…` → عبر **بوابة خروج مصرّح بها** من `/api/fetch?url=`.
  - يعرض HTML (WebView بلا JavaScript)، نصوصاً، صوراً. النقر على الروابط داخل الصفحة
    يُعترَض ويُمرَّر عبر الشبكة نفسها (لا يخرج الجهاز للإنترنت مباشرة).
  - شريط الحالة يُظهر: HTTP، الحجم، الزمن، ومن أين (داخل الشبكة / عبر أي عقدة).
- **إدارة العقد**: `GET/POST/DELETE /api/peers`، والضغط المطوّل للإزالة.
- **إعداد عنوان API** (SharedPreferences)، الافتراضي `http://127.0.0.1:46657`.

## كيف تجرّبه على هاتف

1) شغّل عقدة FUNP على حاسوبك:
```bash
node packages/cli/bin/becetti.mjs daemon --peers <عنوان-البوابة>:46656 --local-port 46657
# أو للتجربة الكاملة بأمر واحد:  npm run demo
```
2) ثبّت الـ APK (USB debugging مفعّل):
```bash
adb install -r apps/android/Becetti-Internet.apk
```
3) اربط الهاتف بالعقدة عبر USB (بدون أي إعداد شبكة):
```bash
adb forward tcp:46657 tcp:46657
```
التطبيق يتصل بـ `http://127.0.0.1:46657` افتراضياً. أو ضع عنوان الحاسوب في الـ LAN
(مثل `http://192.168.1.10:46657`) في حقل الإعدادات — يتطلب تشغيل الـ daemon مع
`--local-host 0.0.0.0` (غير موصى به بلا جدار ناري).

4) افتح التطبيق ← الشاشة الرئيسية تعرض العقد/البوابات ← **المتصفح** ← اكتب
`welcome.becetti` (داخل الشبكة) أو `http://…` عبر بوابة.

### عقد الـ API المُستدعى (تم فحصه بـ curl على daemon حيّ)

| استدعاء التطبيق | الاستجابة الفعلية |
|---|---|
| `GET /api/status` | `{nodeId,name,links[],topology{nodes[]},gateways[{nodeId,cost,info{name},health{ok,latencyMs,load}}],names[],discovery{enabled},stats{rttMs,packetsSent,…}}` |
| `GET /api/gateways` | مصفوفة `[{nodeId,cost,info{name,allowedHostsPattern},health{…}}]` |
| `POST /api/gateways/probe` | `{ok, gateways:[{name,ok,rttMs}]}` |
| `POST /api/gateway/test` | `{ok,nodeId,via,status,bytes,cached,elapsedMs,url}` |
| `GET /api/fetch?url=` | محتوى الصفحة + ترويسات `x-becetti-via`, `x-becetti-cached` |
| `GET /api/web?name=&path=` | محتوى موقع Becetti Web + ترويسة `x-becetti-host` |
| `GET/POST/DELETE /api/peers` | `[{address,connected,failures}]` |

## القيود الحالية (معروفة وصريحة)

- **يحتاج عقدة FUNP تعمل** (daemon على حاسوب أو LAN)؛ لا محرك FUNP داخل التطبيق بعد.
- **WebView بلا JavaScript** (قرار أمني في v0).
- **الإنترنت الحقيقي غير مُختبَر:** بوابات العرض في `npm run demo` تخدم **إنترنت وهمياً
  محلياً** (`127.0.0.1:8080`، مصادر source-A/B/C موسومة). بيئة البناء هذه لا تصل إلى
  الإنترنت العام أصلاً (كل `curl https://example.com` يفشل)، لذلك "جلب صفحة حقيقية من
  الإنترنت عبر بوابة" **لم يُنفَّذ بعد** — يحتاج حاسوباً متصلاً بالإنترنت يشغّل
  `becetti gateway` مع نطاقات مسموحة.
- **مفتاح التوقيع هو مفتاح debug** المرفق مع `minapk` (معروف علناً). للتوزيع الفعلي:
  أنشئ مفتاحك بـ `keytool` ومرّر `--ks` لـ `apksigner` (أو بدّل `KEYSTORE` في السكربت).
- الاتصال بالعقدة المحلية عبر HTTP نصي (127.0.0.1 عبر adb forward أو عنوان LAN)؛
  `network_security_config.xml` يسمح بالنص في الإعداد الأساسي (Android لا يسمح بنطاقات
  IP في السياسة)، والتطبيق لا يتحدث HTTP إلا مع عنوان العقدة المُعدّ؛ الـ mesh نفسه
  مشفّر (Noise XX).
- `versionCode/versionName` مضبوطان في `AndroidManifest.xml` (لأن `aapt2 link` هنا
  يستعمل manifest مباشرة بلا Gradle).

## البنية

```
apps/android/
├─ build-apk.sh                 # البناء الكامل بدون Studio/Gradle/SDK
├─ zipalign.py                  # بديل zipalign بلغة Python النقية (محاذاة 4KB)
├─ test/
│  ├─ run-tests.sh              # اختبارات JVM عادية (kotlinc + java)
│  └─ NamingTest.kt             # 23 اختباراً لمنطق الأسماء/المسارات
├─ app/build.gradle.kts         # مسار Android Studio (بلا أي تبعيات)
└─ app/src/main/
   ├─ AndroidManifest.xml
   ├─ res/{layout,values,drawable,xml}/
   └─ java/internet/becetti/app/
      ├─ BecettiNames.kt        # منطق نقي: isBecettiName / parseBecetti (مُختبَر)
      ├─ BecettiApi.kt          # عميل JSON متزامن (java.net + org.json)
      ├─ Bg.kt                  # تنفيذ خلفي بسيط (بديل coroutines)
      ├─ MainActivity.kt
      ├─ BrowserActivity.kt
      └─ PeersActivity.kt
```
