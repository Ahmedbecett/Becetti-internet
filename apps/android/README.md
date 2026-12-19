# Becetti Internet — تطبيق أندرويد (غلاف Kotlin)

> **بصراحة:** هذا التطبيق في v0 هو **واجهة عميل** لمحرك FUNP يعمل على حاسوب (أو لاحقاً على الجهاز نفسه).
> لا يحتوي بعد على تنفيذ أصلي لبروتوكول FUNP بلغة Kotlin (Noise XX + mesh) — هذا في خارطة الطريق.

## ما يفعله التطبيق الآن

- شاشة رئيسية تعرض حالة العقدة (روابط، عقد، بوابات، RTT، حزم) من `/api/status`.
- متصفح بسيط يجلب الصفحات عبر الشبكة من `/api/fetch` (أي عبر بوابة FUNP) ويعرض HTML/نصوص/صور.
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
أو من سطر الأوامر (مع Android SDK):
```bash
cd apps/android
gradle wrapper --gradle-version 8.7   # مرة واحدة لتوليد gradlew
./gradlew assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

## القيود الحالية (معروفة)
- لا يعمل التطبيق بدون عقدة FUNP (daemon) تعمل على حاسوب أو LAN.
- WebView مع JavaScript معطّل افتراضياً (قرار أمني في v0).
- لا يوجد محرك FUNP داخل التطبيق بعد؛ غير ممكن حالياً أن يكون الهاتف عقدة mesh مستقلة.
- `usesCleartextTraffic=true` ضروري للاتصال بـ 127.0.0.1؛ للإنتاج يجب Network Security Config يسمح فقط بـ localhost.

## البنية
```
app/src/main/java/internet/becetti/app/
  BecettiApi.kt     — عميل JSON للـ local API (status, fetch, peers, gateways)
  Settings.kt       — عنوان الـ API
  MainActivity.kt   — لوحة الحالة
  BrowserActivity.kt— متصفح عبر البوابة
  PeersActivity.kt  — إدارة العقد
```
