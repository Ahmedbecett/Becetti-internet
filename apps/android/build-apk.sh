#!/usr/bin/env bash
# =============================================================================
#  Becetti Internet — بناء APK من داخل المستودع (بدون Android Studio ولا Gradle)
#  Build the Becetti Internet Android APK from inside this repository.
#
#  The app is framework-only (no AndroidX, no Material, no coroutines): plain
#  `android.app.Activity` + org.json + java.net. That is what makes a
#  Gradle-free, SDK-free build possible: all we need is
#     java (>=17)        -> pip wheel `jdk4py`     (if no JDK on PATH)
#     kotlinc            -> npm pack `kotlin-compiler`
#     android.jar        -> npm pack `@drxiaozhi/minapk`  (also gives d8, apksigner, ecj, debug.keystore)
#     aapt2              -> pip wheel `aapt2`       (or Android SDK build-tools)
#     zipalign           -> Android SDK if present, else the bundled `zipalign.py`
#
#  Usage:
#     ./build-apk.sh                 # build apps/android/build/Becetti-Internet.apk
#     ./build-apk.sh --install       # build + `adb install -r` (needs adb + a device)
#     ./build-apk.sh --clean         # drop build/ (and .toolchain/ with --toolchain)
#
#  Env:
#     BECETTI_TOOLCHAIN   where to cache the downloaded toolchain (default: ./.toolchain)
#     ANDROID_HOME        use a real Android SDK's platform + build-tools when present
#     BECETTI_OFFLINE=1   never download; fail with a clear message if a tool is missing
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")"

TC="${BECETTI_TOOLCHAIN:-$PWD/.toolchain}"
BUILD="$PWD/build"
PROJ="$PWD/app/src/main"
APK_NAME="Becetti-Internet"
OFFLINE="${BECETTI_OFFLINE:-0}"
DO_INSTALL=0
DO_CLEAN=0
CLEAN_TOOLCHAIN=0

for arg in "$@"; do
  case "$arg" in
    --install) DO_INSTALL=1 ;;
    --clean) DO_CLEAN=1 ;;
    --toolchain) CLEAN_TOOLCHAIN=1 ;;
    --offline) OFFLINE=1 ;;
    -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
  esac
done

say()  { printf '%s\n' "$*"; }
step() { printf '\033[1;36m▸ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m  ✔ %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

fetch() { # fetch <url> <out>
  local url="$1" out="$2"
  [ "$OFFLINE" = "1" ] && die "offline mode: need to download $url"
  mkdir -p "$(dirname "$out")"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --retry-delay 2 -o "$out" "$url" || die "download failed: $url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$out" "$url" || die "download failed: $url"
  else
    die "neither curl nor wget available to download $url"
  fi
}

if [ "$DO_CLEAN" = "1" ]; then
  rm -rf "$BUILD"
  if [ "$CLEAN_TOOLCHAIN" = "1" ]; then rm -rf "$TC"; say "cleaned: $BUILD and $TC"; else say "cleaned: $BUILD"; fi
  exit 0
fi

uname_s="$(uname -s)"; uname_m="$(uname -m)"
case "$uname_s" in
  Linux)  OS="Linux"; AAPT_DIR="Linux" ;;
  Darwin) OS="Darwin"; AAPT_DIR="Darwin" ;;
  *) die "unsupported OS: $uname_s (this script supports Linux and macOS; on Windows use WSL or Android Studio)" ;;
esac

mkdir -p "$TC" "$BUILD"

# ---------------------------------------------------------------------------
# 1) Java (>= 17). Prefer PATH, then cache, then pip wheel `jdk4py`.
# ---------------------------------------------------------------------------
step "1/8 Java runtime"
JAVA=""
if command -v java >/dev/null 2>&1; then
  jv="$(java -version 2>&1 | awk -F'"' '/version/ {print $2}' | cut -d. -f1)"
  if [ "${jv:-0}" -ge 17 ] 2>/dev/null; then JAVA="$(command -v java)"; ok "system java $jv"; fi
fi
if [ -z "$JAVA" ]; then
  cached_java="$(find "$TC/jdk" -maxdepth 4 -type f -path '*/java-runtime/bin/java' 2>/dev/null | head -1 || true)"
  if [ -n "${cached_java:-}" ] && [ -x "$cached_java" ]; then
    JAVA="$cached_java"; ok "cached jdk4py (java)"
  else
    step "  downloading jdk4py (JDK 25 runtime wheel from PyPI)…"
    mkdir -p "$TC/dl"
    python3 -m pip download --no-deps --only-binary=:all: -d "$TC/dl" jdk4py >/dev/null 2>&1 \
      || python3 -m pip download --no-deps -d "$TC/dl" jdk4py >/dev/null 2>&1 \
      || die "could not download jdk4py (install a JDK 17+ manually and put 'java' on PATH)"
    rm -rf "$TC/jdk"; mkdir -p "$TC/jdk"
    python3 - "$TC/dl" "$TC/jdk" <<'PY'
import glob, os, sys, zipfile
dl, out = sys.argv[1], sys.argv[2]
wheels = sorted(glob.glob(dl + "/jdk4py*.whl")) + sorted(glob.glob(dl + "/jdk4py*.zip"))
if not wheels:
    sys.exit("no jdk4py archive in " + dl)
zipfile.ZipFile(wheels[-1]).extractall(out)
# zipfile.extractall drops the unix mode bits: restore +x on java-runtime/bin/*
for root, _dirs, files in os.walk(out):
    if root.replace("\\", "/").endswith("/java-runtime/bin"):
        for f in files:
            os.chmod(os.path.join(root, f), 0o755)
PY
    JAVA="$(find "$TC/jdk" -maxdepth 4 -type f -path '*/java-runtime/bin/java' | head -1)"
    [ -n "$JAVA" ] && [ -x "$JAVA" ] || die "jdk4py extracted but java-runtime/bin/java not found"
    ok "jdk4py java ($JAVA)"
  fi
fi
JAVA_BIN="$(dirname "$JAVA")"
export JAVA_HOME="$(cd "$JAVA_BIN/.." && pwd)"
export PATH="$JAVA_BIN:$PATH"
"$JAVA" -version 2>&1 | head -1 | sed 's/^/    /'

# ---------------------------------------------------------------------------
# 2) Kotlin compiler. Prefer PATH, then cache, then npm `kotlin-compiler`.
# ---------------------------------------------------------------------------
step "2/8 Kotlin compiler"
# Resolve a kotlinc AND its kotlin-stdlib.jar. A distro kotlinc (e.g. the
# GitHub runner's /usr/bin/kotlinc) may keep the stdlib elsewhere or not ship
# it at all — in that case fall back to the cached/npm compiler which always
# bundles lib/kotlin-stdlib.jar.
stdlib_for() { # stdlib_for <kotlinc-path> -> prints the jar path or nothing
  local kc real home
  kc="$1"
  real="$(readlink -f "$kc" 2>/dev/null || echo "$kc")"
  for home in "$(dirname "$(dirname "$kc")")" "$(dirname "$(dirname "$real")")" /usr/share/kotlin /usr/lib/kotlin; do
    if [ -f "$home/lib/kotlin-stdlib.jar" ]; then echo "$home/lib/kotlin-stdlib.jar"; return 0; fi
  done
  # last resort: look next to the compiler jar
  local found
  found="$(find "$(dirname "$real")/.." -maxdepth 3 -name 'kotlin-stdlib.jar' 2>/dev/null | head -1 || true)"
  [ -n "$found" ] && echo "$found"
}
KOTLINC=""
KOTLIN_STDLIB=""
if [ -x "$TC/kotlinc/bin/kotlinc" ] && [ -f "$TC/kotlinc/lib/kotlin-stdlib.jar" ]; then
  KOTLINC="$TC/kotlinc/bin/kotlinc"; KOTLIN_STDLIB="$TC/kotlinc/lib/kotlin-stdlib.jar"; ok "cached kotlinc"
elif command -v kotlinc >/dev/null 2>&1 && KOTLIN_STDLIB="$(stdlib_for "$(command -v kotlinc)")" && [ -n "$KOTLIN_STDLIB" ]; then
  KOTLINC="$(command -v kotlinc)"; ok "system kotlinc (+ $KOTLIN_STDLIB)"
else
  if command -v kotlinc >/dev/null 2>&1; then
    say "    (system kotlinc has no kotlin-stdlib.jar — using the npm compiler instead)"
  fi
  step "  downloading kotlin-compiler (npm pack)…"
  command -v npm >/dev/null 2>&1 || die "need npm to download the Kotlin compiler (or install kotlinc manually)"
  mkdir -p "$TC/npm-kt"
  tgz="$(cd "$TC/npm-kt" && npm pack --silent kotlin-compiler 2>/dev/null | tail -1)" || true
  [ -n "${tgz:-}" ] && [ -f "$TC/npm-kt/$tgz" ] || die "npm pack kotlin-compiler failed"
  rm -rf "$TC/kotlinc"; mkdir -p "$TC/kotlinc"
  tar xzf "$TC/npm-kt/$tgz" -C "$TC/kotlinc" --strip-components=1
  KOTLINC="$TC/kotlinc/bin/kotlinc"
  [ -x "$KOTLINC" ] || die "kotlinc not found after extraction"
  ok "kotlinc $(cat "$TC/kotlinc/build.txt" 2>/dev/null || echo '')"
fi
if [ -z "${KOTLIN_STDLIB:-}" ]; then
  KOTLIN_STDLIB="$(dirname "$(dirname "$KOTLINC")")/lib/kotlin-stdlib.jar"
fi
[ -f "$KOTLIN_STDLIB" ] || die "kotlin-stdlib.jar not found (looked at $KOTLIN_STDLIB)"

# ---------------------------------------------------------------------------
# 3) android.jar + d8 + apksigner + ecj + debug.keystore
#    Prefer a real Android SDK; else use the npm `@drxiaozhi/minapk` bundle.
# ---------------------------------------------------------------------------
step "3/8 Android platform + build tools"
ANDROID_JAR=""; D8_JAR=""; APKSIGNER_JAR=""; ECJ_JAR=""; KEYSTORE=""; ZIPALIGN=""
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -n "$SDK" ] && [ -d "$SDK" ]; then
  # NOTE: `|| true` — with `set -e` a non-matching glob (GitHub runners ship an
  # ANDROID_HOME with no platforms/ installed) would exit the whole script.
  for p in "$SDK"/platforms/android-*/android.jar; do [ -f "$p" ] && ANDROID_JAR="$p" || true; done
  bt="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1 || true)"
  if [ -n "${bt:-}" ]; then
    for t in zipalign aapt2; do
      if [ -x "$bt/$t" ]; then
        # Prefer a REAL zipalign: the pip aapt2 wheel ships a stub `zipalign`
        # that does nothing, and an unaligned APK fails the integrity check.
        if [ "$t" = "zipalign" ] && ! "$bt/$t" 2>&1 | grep -qi "zip alignment"; then
          continue
        fi
        eval "$(echo "$t" | tr a-z A-Z)=\"$bt/$t\""
      fi
    done
  fi
fi
# A real Android SDK (e.g. the GitHub Actions runner) provides android.jar and
# the native tools aapt2/zipalign, but NOT the JVM jars d8.jar / apksigner.jar
# and not the compiler jars ecj/debug.keystore. So download the minapk bundle
# whenever ANY of those JVM jars is still missing, and fill the gaps from it.
NEED_MINAPK=0
[ -z "$ANDROID_JAR" ] && NEED_MINAPK=1
[ -z "$D8_JAR" ] && NEED_MINAPK=1
[ -z "$APKSIGNER_JAR" ] && NEED_MINAPK=1
[ -z "$ECJ_JAR" ] && NEED_MINAPK=1
[ -z "$KEYSTORE" ] && NEED_MINAPK=1
if [ "$NEED_MINAPK" = "1" ]; then
  if [ -f "$TC/minapk/tools/d8.jar" ]; then
    MINAPK="$TC/minapk/tools"; ok "cached minapk tools"
  else
    step "  downloading @drxiaozhi/minapk (npm pack: android.jar, d8, apksigner, ecj, debug.keystore)…"
    mkdir -p "$TC/npm-minapk"
    tgz="$(cd "$TC/npm-minapk" && npm pack --silent @drxiaozhi/minapk 2>/dev/null | tail -1)" || true
    [ -n "${tgz:-}" ] && [ -f "$TC/npm-minapk/$tgz" ] || die "npm pack @drxiaozhi/minapk failed"
    rm -rf "$TC/minapk"; mkdir -p "$TC/minapk"
    tar xzf "$TC/npm-minapk/$tgz" -C "$TC/minapk" --strip-components=1
    MINAPK="$TC/minapk/tools"
  fi
  [ -z "$ANDROID_JAR" ] && ANDROID_JAR="$MINAPK/android.jar"
  [ -z "$D8_JAR" ] && D8_JAR="$MINAPK/d8.jar"
  [ -z "$APKSIGNER_JAR" ] && APKSIGNER_JAR="$MINAPK/apksigner.jar"
  [ -z "$ECJ_JAR" ] && ECJ_JAR="$MINAPK/ecj-3.45.0.jar"
  [ -z "$KEYSTORE" ] && KEYSTORE="$MINAPK/debug.keystore"
fi
[ -f "$ANDROID_JAR" ] || die "android.jar not found"
[ -f "$D8_JAR" ] || die "d8.jar not found"
[ -f "$APKSIGNER_JAR" ] || die "apksigner.jar not found"
[ -f "$ECJ_JAR" ] || die "ecj jar not found"
[ -f "$KEYSTORE" ] || die "debug.keystore not found"
ok "android.jar ($(du -h "$ANDROID_JAR" | cut -f1)), d8, apksigner, ecj, debug.keystore"

# ---------------------------------------------------------------------------
# 4) aapt2
# ---------------------------------------------------------------------------
step "4/8 aapt2"
if [ -z "${AAPT2:-}" ] || [ ! -x "${AAPT2:-}" ]; then
  if [ -x "$TC/aapt2" ]; then
    AAPT2="$TC/aapt2"; ok "cached aapt2"
  else
    step "  downloading aapt2 (pip wheel)…"
    mkdir -p "$TC/dl-aapt2"
    python3 -m pip download --no-deps -d "$TC/dl-aapt2" aapt2 >/dev/null 2>&1 \
      || die "could not download the aapt2 wheel (set ANDROID_HOME to a real SDK instead)"
    python3 - "$TC/dl-aapt2" "$TC" "$AAPT_DIR" <<'PY'
import glob, sys, zipfile, os, shutil, stat
dl, tc, osname = sys.argv[1], sys.argv[2], sys.argv[3]
whls = sorted(glob.glob(dl + "/aapt2*.whl"))
if not whls:
    sys.exit("no aapt2 wheel in " + dl)
z = zipfile.ZipFile(whls[-1])
want = None
for n in z.namelist():
    if n.endswith("/bin/%s/aapt2" % osname):
        want = n
if not want:
    sys.exit("aapt2 binary for %s not in wheel" % osname)
out = os.path.join(tc, "aapt2")
with open(out, "wb") as f:
    f.write(z.read(want))
os.chmod(out, 0o755)
print("  aapt2 ->", out)
PY
    AAPT2="$TC/aapt2"
  fi
fi
"$AAPT2" version 2>&1 | head -1 | sed 's/^/    /'

# ---------------------------------------------------------------------------
# 5) zipalign (SDK if present, else bundled pure-Python zipalign.py)
# ---------------------------------------------------------------------------
step "5/8 zipalign"
if [ -z "${ZIPALIGN:-}" ] || [ ! -x "${ZIPALIGN:-}" ]; then
  if command -v zipalign >/dev/null 2>&1; then
    ZIPALIGN="$(command -v zipalign)"; ok "system zipalign"
  else
    ZIPALIGN="python3 $PWD/zipalign.py"; ok "bundled zipalign.py (pure Python, 4 KiB page alignment)"
  fi
fi

# ---------------------------------------------------------------------------
# 6) Resources: aapt2 compile + link (also generates R.java)
# ---------------------------------------------------------------------------
step "6/8 aapt2 compile + link"
rm -rf "$BUILD"; mkdir -p "$BUILD/res" "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$BUILD/apk"
find "$PROJ/res" -type f | sort | sed 's/^/    /'
"$AAPT2" compile --dir "$PROJ/res" -o "$BUILD/res/compiled.zip"
"$AAPT2" link \
  -o "$BUILD/apk/resources.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$PROJ/AndroidManifest.xml" \
  --java "$BUILD/gen" \
  --auto-add-overlay \
  --min-sdk-version 24 \
  --target-sdk-version 34 \
  "$BUILD/res/compiled.zip"
ok "resources.apk + R.java"

# ---------------------------------------------------------------------------
# 7) Compile: R.java (ecj) then all Kotlin (kotlinc) -> D8/R8 -> classes.dex
# ---------------------------------------------------------------------------
step "7/8 compile R.java + Kotlin, dex"
"$JAVA" -jar "$ECJ_JAR" -source 8 -target 8 -encoding UTF-8 -nowarn \
  -bootclasspath "$ANDROID_JAR" -classpath "$ANDROID_JAR" \
  -d "$BUILD/classes" $(find "$BUILD/gen" -name '*.java')
find "$PROJ/java" -name '*.kt' | sort > "$BUILD/kt.list"
sed 's/^/    /' "$BUILD/kt.list"
"$KOTLINC" $(cat "$BUILD/kt.list") \
  -classpath "$ANDROID_JAR:$BUILD/classes" \
  -jvm-target 1.8 -nowarn \
  -d "$BUILD/classes" 2>&1 | grep -v '^warning:' || true
[ -f "$BUILD/classes/internet/becetti/app/MainActivity.class" ] || die "kotlinc produced no MainActivity.class"
ok "kotlinc ok"

# R8 shrink (keeps the three manifest activities + R classes). Falls back to
# D8 (no shrinking) if R8 ever fails — R8 here is D8 8.2 from minapk.
find "$BUILD/classes" -name '*.class' | sort > "$BUILD/classes.list"
cat > "$BUILD/rules.pro" <<'EOF'
-keep public class internet.becetti.app.MainActivity { *; }
-keep public class internet.becetti.app.BrowserActivity { *; }
-keep public class internet.becetti.app.PeersActivity { *; }
-keep class internet.becetti.app.BecettiVpnService { *; }
-keep class internet.becetti.app.Freeweb* { *; }
-keep class internet.becetti.app.LineTransport { *; }
-keep class internet.becetti.app.FunpTransportKind { *; }
-keep class internet.becetti.app.FreewebTransport* { *; }
-keep class internet.becetti.app.StationScanner { *; }
-keep class internet.becetti.app.GatewayDirectory { *; }
-keep class internet.becetti.app.GatewayDirectory$* { *; }
-keep class internet.becetti.app.StationSwitcher { *; }
-keep class internet.becetti.app.StationSwitcher$* { *; }
-keep class internet.becetti.app.DirectoryStore { *; }
-keep class internet.becetti.app.IdentityStore { *; }
-keep class internet.becetti.app.R { *; }
-keep class internet.becetti.app.R$* { *; }
-keepattributes *Annotation*, InnerClasses, EnclosingMethod, Signature, Exceptions, MethodParameters
-dontwarn java.lang.invoke.**
-dontwarn kotlin.**
-dontwarn org.jetbrains.annotations.**
EOF
DEX_MODE="R8 (shrunk)"
if ! "$JAVA" -cp "$D8_JAR" com.android.tools.r8.R8 --release --min-api 24 \
      --lib "$ANDROID_JAR" --pg-conf "$BUILD/rules.pro" \
      --pg-map-output "$BUILD/mapping.txt" \
      --output "$BUILD/dex" @"$BUILD/classes.list" "$KOTLIN_STDLIB" \
      > "$BUILD/dex.log" 2>&1; then
  echo "    (R8 failed, falling back to D8 without shrinking)"
  DEX_MODE="D8 (unshrunk)"
  rm -rf "$BUILD/dex"; mkdir -p "$BUILD/dex"
  "$JAVA" -cp "$D8_JAR" com.android.tools.r8.D8 --release --min-api 24 \
    --lib "$ANDROID_JAR" --output "$BUILD/dex" @"$BUILD/classes.list" "$KOTLIN_STDLIB" \
    > "$BUILD/dex.log" 2>&1 || { tail -20 "$BUILD/dex.log" >&2; die "D8 failed"; }
fi
[ -f "$BUILD/dex/classes.dex" ] || die "no classes.dex produced"
ok "classes.dex ($(du -h "$BUILD/dex/classes.dex" | cut -f1), $DEX_MODE)"

# ---------------------------------------------------------------------------
# 8) Package -> align -> sign -> verify
# ---------------------------------------------------------------------------
step "8/8 package, align, sign, verify"
cp "$BUILD/apk/resources.apk" "$BUILD/unsigned.apk"
# classes.dex stored uncompressed (required for Android 9+ direct mmap)
(cd "$BUILD/dex" && zip -q -0 -u "$BUILD/unsigned.apk" classes.dex)
if [ "$ZIPALIGN" = "python3 $PWD/zipalign.py" ]; then
  $ZIPALIGN -p "$BUILD/unsigned.apk" "$BUILD/aligned.apk"
else
  $ZIPALIGN -f -p 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"
fi
unzip -t "$BUILD/aligned.apk" >/dev/null || die "aligned APK failed zip integrity check"

"$JAVA" -jar "$APKSIGNER_JAR" sign \
  --ks "$KEYSTORE" --ks-key-alias androiddebugkey \
  --ks-pass pass:android --key-pass pass:android \
  --v1-signing-enabled false --v2-signing-enabled true \
  --v3-signing-enabled false --v4-signing-enabled false \
  --out "$BUILD/$APK_NAME.apk" "$BUILD/aligned.apk" 2>/dev/null

"$JAVA" -jar "$APKSIGNER_JAR" verify --verbose --print-certs "$BUILD/$APK_NAME.apk" 2>/dev/null \
  | sed 's/^/    /' | head -16
"$JAVA" -jar "$APKSIGNER_JAR" verify "$BUILD/$APK_NAME.apk" 2>/dev/null \
  || die "apksigner verify failed"

# Stable, committable artifact path next to this script (build/ is gitignored).
cp "$BUILD/$APK_NAME.apk" "$PWD/$APK_NAME.apk"
SIZE="$(wc -c < "$PWD/$APK_NAME.apk")"
say ""
say "✔ APK: $PWD/$APK_NAME.apk  ($SIZE bytes, $(du -h "$PWD/$APK_NAME.apk" | cut -f1))"
say "       (also in $BUILD/$APK_NAME.apk)"
say "  dex mode: $DEX_MODE"
say ""
say "تثبيت على الهاتف (USB debugging مفعّل):"
say "  adb install -r \"$PWD/$APK_NAME.apk\""
say ""
say "بعد التثبيت، شغّل عقدة FUNP على الحاسوب ثم:"
say "  node packages/cli/bin/becetti.mjs daemon --peers <gateway-host>:46656 --local-port 46657"
say "  adb forward tcp:46657 tcp:46657"
say "ثم افتح التطبيق — يتصل بـ http://127.0.0.1:46657 افتراضياً."

if [ "$DO_INSTALL" = "1" ]; then
  command -v adb >/dev/null 2>&1 || die "adb not found on PATH (install Android platform-tools and connect a device)"
  adb install -r "$BUILD/$APK_NAME.apk"
  ok "installed on device"
fi
