#!/usr/bin/env bash
# Build the Becetti Internet Android app (debug APK).
#
# This script is intentionally honest: it needs a JDK 17 and the Android SDK.
# In a sandbox without them (or without internet to download Gradle), it prints
# exactly what is missing and exits non-zero instead of pretending to build.
#
#   ./build-apk.sh              # build debug APK
#   ./build-apk.sh --install    # build + adb install (needs a connected device)
#
# Requirements:
#   - JDK 17 (e.g. Temurin: https://adoptium.net)
#   - Android SDK platform 34 + build-tools 34 (Android Studio or cmdline-tools)
#   - ANDROID_HOME (or ANDROID_SDK_ROOT) set to the SDK directory
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
die() { printf '❌ %s\n' "$*" >&2; exit 1; }

need() {
  command -v "$1" >/dev/null 2>&1 || die "missing '$1' — $2"
}

say "== Becetti Internet Android build =="

# 1) JDK
if ! command -v java >/dev/null 2>&1; then
  die "no 'java' on PATH. Install JDK 17 (https://adoptium.net) and re-run."
fi
JAVA_VER=$(java -version 2>&1 | awk -F'"' '/version/ {print $2}' | cut -d. -f1)
[ "${JAVA_VER:-0}" -ge 17 ] || die "JDK 17+ required (found ${JAVA_VER:-unknown})."
say "✔ JDK ${JAVA_VER}"

# 2) Android SDK
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -z "$SDK" ] || [ ! -d "$SDK" ]; then
  die "ANDROID_HOME is not set or not a directory. Install Android SDK (Android Studio or cmdline-tools) and 'export ANDROID_HOME=/path/to/sdk'."
fi
[ -d "$SDK/platforms" ] || die "no platforms in $SDK/platforms — install 'platforms;android-34' via sdkmanager."
say "✔ Android SDK at $SDK"

# 3) Gradle wrapper jar (not committed — generated once with a local Gradle)
if [ ! -f gradlew ]; then
  if command -v gradle >/dev/null 2>&1; then
    say "• generating Gradle wrapper (gradle wrapper --gradle-version 8.7)…"
    gradle wrapper --gradle-version 8.7
  else
    die "no ./gradlew and no 'gradle' on PATH. Either install Gradle 8.7+ ('gradle wrapper --gradle-version 8.7') or open apps/android in Android Studio, which generates the wrapper for you."
  fi
fi

# 4) Build
say "• assembling debug APK…"
./gradlew --no-daemon assembleDebug

APK="app/build/outputs/apk/debug/app-debug.apk"
[ -f "$APK" ] || die "Gradle finished but $APK is missing."
say "✔ built: $(pwd)/$APK  ($(du -h "$APK" | cut -f1))"

if [ "${1:-}" = "--install" ]; then
  need adb "install Android platform-tools (adb) and connect a device with USB debugging."
  adb install -r "$APK"
  say "✔ installed on device"
fi

say ""
say "Next (on a computer with a running FUNP node):"
say "  node packages/cli/bin/becetti.mjs daemon --peers <gateway-host>:46656 --local-port 46657"
say "  adb forward tcp:46657 tcp:46657"
say "Then open the app: it connects to http://127.0.0.1:46657 and shows gateways/names."
