# Becetti Internet — تطبيق أندرويد (غلاف Kotlin)

> **بصراحة:** هذا التطبيق في v0 هو **واجهة عميل** لمحرك FUNP يعمل على حاسوب (أو لاحقاً على الجهاز نفسه).
> لا يحتوي بعد على تنفيذ أصلي لبروتوكول FUNP بلغة Kotlin (Noise XX + mesh) — هذا في خارطة الطريق.

## ما يفعله التطبيق الآن

- شاشة رئيسية تعرض حالة العقدة (روابط، عقد، بوابات، RTT، حزم، أسماء BNS، حالة الاكتشاف) من `/api/status`.
- **قائمة بوابات الإنترنت** مع الصحة والتحميل والزمن، وزر **فحص البوابات (RTT حقيقي)** يستدعي `POST /api/gateways/probe`.
- متصفح بسيط يجلب الصفحات عبر الشبكة:
  - `اسم.becetti` (أو `اسم.freeweb`/`اسم.bns`/اسم مجرد) → من **داخل الشبكة** عبر `/api/web` (Becetti Web).
  - `https://…` → عبر **بوابة خروج مصرّح بها** من `/api/fetch`.
  ويعرض HTML/نصوص/صور.
- إدارة العقد: إضافة/إزالة peers (`POST/DELETE /api/peers`).
- إعداد عنوان الـ API المحلي وحفظه (SharedPreferences).

## كيف تشغّله محلياً

### 1) شغّل عقدة FUNP على حاسوبك
```bash
# على حاسوب على نفس الشبكة أو متصل بالبوابة:
node packages/cli/bin/becetti.mjs daemon --peers <عنوان-البوابة>:46656 --local-port 46657
```
الـ Daemon ينشر API على `127.0.0.1:46657` فقط (loopback) — آمن.

### 2) اربط الهاتف بالحاسوب عبر USB (بدون أي إعداد شبكة)
```bash
adb forward tcp:46657 tcp:46657
```
التطبيق يستعمل `http://127.0.0.1:46657` افتراضياً، فيصل إلى العقدة التي على الحاسوب.

> بديل: ضع عنوان الحاسوب في الـ LAN (مثل `http://192.168.1.10:46657`) في حقل الإعدادات، وذلك يتطلب تشغيل الـ Daemon مع `--local-host 0.0.0.0` (غير موصى به بلا جدار ناري).

### 3) ابنِ التطبيق
افتح المجلد `apps/android` في **Android Studio** (Hedgehog/Iguana أو أحدث) ثم Run.
أو من سطر الأوامر (مع JDK 17 وAndroid SDK platform 34):
```bash
cd apps/android
./build-apk.sh --install      # يتحقق من المتطلبات ثم يبني debug APK ويثبّته
# أو يدوياً:
gradle wrapper --gradle-version 8.7   # مرة واحدة لتوليد gradlew
./gradlew assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

> ⚠️ **بصراحة:** هذا المستودع لا يضمّ APK جاهزاً لأن بيئة التطوير التي بُني فيها الكود
> لا تحتوي JDK ولا Android SDK (ولا إنترنت لتنزيلهما). السكربت `build-apk.sh` يتحقق من
> المتطلبات ويتوقف برسالة واضحة إن كانت ناقصة — لا يزعم البناء دون أن يبنيه.

## القيود الحالية (معروفة)
- لا يعمل التطبيق بدون عقدة FUNP (daemon) تعمل على حاسوب أو LAN.
- WebView مع JavaScript معطّل افتراضياً (قرار أمني في v0).
- لا يوجد محرك FUNP داخل التطبيق بعد؛ غير ممكن حالياً أن يكون الهاتف عقدة mesh مستقلة.
- الاتصال بالعقدة المحلية عبر HTTP نصي (127.0.0.1 عبر adb forward أو عنوان LAN)؛ أُضيف `network_security_config.xml`
  وقيد معلن: Android لا يسمح بتحديد نطاقات IP في السياسة، لذا cleartext مسموح في الإعداد الأساسي — التطبيق
  لا يتحدث HTTP إلا مع عنوان العقدة المُعدّ، والـ mesh نفسه مشفّر (Noise XX).
- التطبيق **عميل** لعقدة FUNP على حاسوب؛ لا يحتوي تنفيذ Kotlin لبروتوكول FUNP (Noise/mesh) بعد.

## البنية
```
app/src/main/java/internet/becetti/app/
  BecettiApi.kt     — عميل JSON للـ local API (status, fetch, peers, gateways)
  (Settings class داخل BecettiApi.kt) — عنوان الـ API
  MainActivity.kt   — لوحة الحالة
  BrowserActivity.kt— متصفح عبر البوابة
  PeersActivity.kt  — إدارة العقد
```
