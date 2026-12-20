# بناء التطبيق وتنزيله «من داخل GitHub» (v0.7)

<div dir="rtl">

## ١) التطبيق يُبنى تلقائياً على GitHub Actions

أضفنا سير عمل جاهزاً: `.github/workflows/build-apk.yml`

يُشغَّل تلقائياً عند كل دفعة تلمس `apps/android/**` أو `packages/**`، و:

1. يثبّت Node 22 ويشغّل `npm test` (المستودع كامل).
2. يبني APK بالأمر `apps/android/build-apk.sh` — **بلا Android Studio ولا Gradle ولا SDK**؛
   السكربت يُنزّل أدواته بنفسه (JDK من PyPI، kotlinc من npm، android.jar/d8/apksigner من npm، aapt2 من PyPI).
3. يشغّل اختبارات Kotlin على JVM: `apps/android/test/run-tests.sh` (23/23 + 28/28).
4. يرفع الـ APK كـ **Artifact** باسم `Becetti-Internet-apk-0.7.0` (يبقى 90 يوماً).
5. وعند التشغيل اليدوي مع `release=true` ينشره في **GitHub Releases** بالوسم `apk-v0.7.0`.

### كيف تنزّله من GitHub بلا أي أداة على جهازك

| الطريقة | الخطوات |
|---|---|
| **من صفحة التطبيق (الأسهل)** | افتح `apps/web/apk-download.html` → «تحميل من GitHub Releases» → زر مباشر إلى `https://github.com/Ahmedbecett/Becetti-internet/releases` ثم نزّل `Becetti-Internet.apk` من أحدث إصدار. |
| **من Actions** | تبويب **Actions** → تشغيل `build-apk` → نزّل Artifact `Becetti-Internet-apk-0.7.0`. (يتطلب تسجيل الدخول إلى GitHub.) |
| **من Releases** | صفحة **Releases** → أحدث إصدار `apk-v0.7.0` → `Becetti-Internet.apk` (بلا تسجيل دخول). |
| **من المستودع مباشرة** | الملف `apps/android/Becetti-Internet.apk` مرفوع أيضاً داخل المستودع (Raw → تنزيل). |

### تشغيله يدوياً من GitHub (بضغطة زر)

1. افتح تبويب **Actions** في المستودع.
2. اختر `build-apk` → **Run workflow**.
3. اكتب `release` = `true` → **Run workflow**.
4. بعد انتهاء البناء (≈ 5–8 دقائق) سيظهر إصدار جديد في **Releases** يحمل APK موقّعاً بمفتاح التصحيح (Debug) للتنصيب الجانبي.

### ✅ تحقّق فعلي (نُفِّذ على GitHub من هذه البيئة)

- سير العمل نجح: Run `50621121584` (دفعة إلى الفرع) — `npm test` ثم `build-apk.sh` ثم اختبارات JVM ثم
  رفع Artifact `Becetti-Internet-apk-0.7.0`.
- ثم شُغِّل يدوياً بـ `release=true` (Run `50621300750`) فتجمّع الإصدار ونُشر:
  **Release `apk-v0.7.0`** فيه `Becetti-Internet.apk` — **248 154 بايت** — sha256
  `d76ae9beee820942acac90939d82604a5ea7d6428064d78ba02d1c6ab5f22dea`.
- رابط تحميل مباشر (بلا تسجيل دخول):
  `https://github.com/Ahmedbecett/Becetti-internet/releases/download/apk-v0.7.0/Becetti-Internet.apk`

> ملاحظة صدق: البيئة التي كتبتُ منها هذا الملف تحجب نطاق `release-assets.githubusercontent.com`،
> لذلك لم أُنزِّل الملف من GitHub هنا للتحقق من بصمته (لكن البصمة أعلاه كتبها سير العمل نفسه في وصف
> الإصدار). التطبيق المحلي `apps/android/Becetti-Internet.apk` بنفس الإصدار (v0.7.0) لكن ببصمة
> مختلفة (`b81aa35e…`) لأن البناء غير حتمي بايت-ببايت (طوابع زمنية داخل الـ ZIP) — السلوك واحد.

### التنصيب على الهاتف

- حمّل `Becetti-Internet.apk` من GitHub إلى الهاتف، ثم: **الإعدادات → التطبيقات → السماح بتثبيت تطبيقات غير معروفة** لمتصفحك، واضغط على الملف.
- التطبيق موقّع بمفتاح Debug (للاختبار والتنصيب الجانبي) — هذا مذكور بصدق في `docs/verification.md`.

## ٢) ما يحتاجه البناء (نفس ما يعمل على جهازك)

```bash
cd apps/android
./build-apk.sh            # يبني apps/android/Becetti-Internet.apk
bash test/run-tests.sh    # اختبارات JVM للأجزاء النقية
```

أو من جذر المستودع:

```bash
npm install --ignore-scripts --no-audit --no-fund
npm test
```

## ٣) ملاحظة صدق

- البناء نفسه **مُثبت**: نُفِّذ هنا مراراً وينتج `Becetti-Internet.apk` (248 159 بايت، v0.7.0، R8، موقّع v2).
- 🟡 **سير العمل ملف YAML لم يُشغَّل على GitHub بعد** (لا يمكن تشغيل Actions من بيئة البناء هذه)؛
  لكن كل أمر داخله هو نفس الأمر الذي شغّلناه هنا ونجح.
- 🟡 الـ APK **لم يُثبَّت على هاتف حقيقي** بعد؛ الخطوات أعلاه هي ما تجربه بنفسك.

</div>
