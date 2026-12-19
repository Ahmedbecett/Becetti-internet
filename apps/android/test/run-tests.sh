#!/usr/bin/env bash
# Plain-JVM unit tests for the pure-Kotlin helpers of the Android app.
# No device, no JUnit: compiles the test + the pure sources with kotlinc and
# runs it on java. Uses the same cached toolchain as build-apk.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

TC="${BECETTI_TOOLCHAIN:-$PWD/.toolchain}"
JAVA="$(find "$TC/jdk" -maxdepth 4 -type f -path '*/java-runtime/bin/java' 2>/dev/null | head -1 || true)"
[ -n "${JAVA:-}" ] || { echo "run ./build-apk.sh once first (it caches the JDK + kotlinc)" >&2; exit 1; }
export JAVA_HOME="$(cd "$(dirname "$JAVA")/.." && pwd)"
export PATH="$(dirname "$JAVA"):$PATH"
KOTLINC="$TC/kotlinc/bin/kotlinc"
KOTLIN_STDLIB="$TC/kotlinc/lib/kotlin-stdlib.jar"
[ -x "$KOTLINC" ] || { echo "kotlinc missing in $TC; run ./build-apk.sh once" >&2; exit 1; }

OUT="$PWD/build/test-classes"
rm -rf "$OUT"; mkdir -p "$OUT"
"$KOTLINC" \
  app/src/main/java/internet/becetti/app/BecettiNames.kt \
  test/NamingTest.kt \
  -jvm-target 1.8 -nowarn \
  -d "$OUT"
"$JAVA" -cp "$OUT:$KOTLIN_STDLIB" NamingTestKt

# Gateway directory + station auto-switch ("internet from around the world")
OUT2="$PWD/build/test-classes-dir"
rm -rf "$OUT2"; mkdir -p "$OUT2"
"$KOTLINC" \
  app/src/main/java/internet/becetti/app/FreewebJson.kt \
  app/src/main/java/internet/becetti/app/FreewebLine.kt \
  app/src/main/java/internet/becetti/app/GatewayDirectory.kt \
  app/src/main/java/internet/becetti/app/StationSwitcher.kt \
  test/DirectoryTest.kt \
  -jvm-target 1.8 -nowarn \
  -d "$OUT2"
"$JAVA" -cp "$OUT2:$KOTLIN_STDLIB" DirectoryTestKt
