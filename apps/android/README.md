# Becetti Internet — تطبيق أندرويد (Kotlin، بدون أي مكتبات خارجية)

## تنزيل مباشر

[تحميل Becetti-Internet.apk v0.6.0 من GitHub](https://github.com/Ahmedbecett/Becetti-internet/raw/refs/heads/arena/5f6392ee-becetti-internet/apps/android/Becetti-Internet.apk)

على Android قد تحتاج إلى السماح بالتثبيت من مصدر خارجي. افحص الملف/المصدر قبل التثبيت، ولا تثبّته إلا إذا كنت تثق بالمشروع.

> **مهم جداً:** هذا التطبيق لا يفتح الإنترنت من دون اتصال، ولا يتجاوز انتهاء باقة الهاتف أو نظام الفوترة. للوصول إلى المواقع بعد نفاد باقتك، يجب أن يكون هاتفك متصلاً عبر Wi‑Fi/LAN إلى بوابة إنترنت حقيقية يملكها أو أذن مشغّلها بمشاركتها (مثلاً جامعة أو مقهى أو شبكة مجتمعية). من دون Wi‑Fi أو اتصال مُصرّح به، سيبقى الإنترنت غير متاح. مشاركة البوابة قد تستهلك بيانات صاحبها وتخضع لشروط مزوّده والقانون المحلي.

> **بصراحة:** التطبيق **عميل** لعقدة FUNP تعمل على حاسوب (أو على الشبكة المحلية).
> لا يحتوي بعد على محرك FUNP أصلي بلغة Kotlin (Noise XX + mesh) — ذلك في خارطة الطريق.
> ما يلي **مُتحقَّق منه فعلياً** في هذا المستودع: تم بناء APK موقّع هنا، وتم فحصه
> (`apksigner verify` + `aapt2 dump badging` + فحص الـ dex). لم يُشغَّل على هاتف حقيقي
> بعد (لا يوجد جهاز/محاكي في بيئة البناء) — هذه حدود معلنة، لا ادعاء.

## ✅ APK جاهز — من داخل المستودع

```
apps/android/Becetti-Internet.apk              (86,802 bytes ≈ 87 KB، v0.6.0، موقّع بمفتاح debug، APK Signature Scheme v2)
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
لكل ملفات `.kt` ← **R8** (shrinking، يحافظ على الأنشطة الثلاثة + R، ويضمّ stdlib)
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
- `aapt2 dump badging`: ‏`package internet.becetti.app`, `versionCode 6`, `versionName 0.6.0`,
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

- **حالة اتصال الهاتف**: يوضح Wi‑Fi/الشبكة الخلوية/لا اتصال، وهل تحقق Android من توفر الإنترنت.
- **اختيار Wi‑Fi**: يفتح لوحة إعدادات Wi‑Fi الرسمية في Android ليختار المستخدم شبكة مسموحاً بها بنفسه؛ التطبيق لا يمسح الشبكات ولا يخزن كلمات مرورها ولا يتصل خفية.
- **الشاشة الرئيسية**: حالة العقدة من `/api/status` (روابط، عقد، بوابات، RTT، حزم،
  أسماء BNS، حالة الاكتشاف)، وقائمة البوابات مع اسم المشغّل والسياسة المعلنة والصحة/التحميل/الزمن؛ هذه البيانات لا تثبت الهوية التجارية. وزر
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

## تجربة واقعية قانونية عبر Wi‑Fi مُصرّح به

هذا المسار يحتاج **حاسوباً متصلاً فعلياً بالإنترنت** (وصاحبه موافق على مشاركة اتصاله)، وهاتفاً وحاسوباً على شبكة Wi‑Fi/LAN واحدة. لا تستخدم اتصال شخص آخر من دون إذنه، وتأكد من شروط مزوّد الخدمة.

على الحاسوب، بعد تثبيت Node.js 20+ وتنزيل المشروع:

```bash
npm install
# الطرفية الأولى: بوابة على جهاز يملك اتصال الإنترنت أو لديه إذن بمشاركته.
node packages/cli/bin/becetti.mjs gateway \
  --listen 127.0.0.1:46656 --name community-gateway \
  --operator "اسم الجهة بموافقتها" --policy-note "وصول مجتمعي تجريبي" \
  --allowed-hosts wikipedia.org,example.org
# الطرفية الثانية: عقدة الهاتف/العميل على الجهاز نفسه.
node packages/cli/bin/becetti.mjs daemon \
  --listen 127.0.0.1:46658 --peers 127.0.0.1:46656 --local-host 0.0.0.0 --local-port 46657
```

بعد تثبيت APK، اجعل الهاتف والحاسوب على **شبكة محلية موثوقة واحدة**، واكتب في إعداد عنوان API داخل التطبيق `http://عنوان-IP-الحاسوب:46657` ثم احفظ. جرّب فقط نطاقاً تسمح به البوابة (مثل `wikipedia.org` في المثال). اسمح بمنفذ TCP ‏46657 فقط من الشبكة المحلية الموثوقة في جدار الحماية؛ منافذ FUNP ‏46656 و46658 في هذا المثال مرتبطة بـ localhost. لأن API المحلية لا تستخدم مصادقة/HTTPS في هذا النموذج، لا تعرضها على الإنترنت العام، وأوقفها بعد التجربة.

> هذه تجربة أولية وليست خدمة إنترنت مجانية مستقلة: الحاسوب والبوابة يجب أن يبقيا قيد التشغيل، وحركة البيانات تستهلك اتصال مشغّل البوابة. APK الحالي موقّع بمفتاح debug عام؛ لا تستخدمه كإصدار إنتاجي.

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
