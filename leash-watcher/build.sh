#!/usr/bin/env bash
# Manual Android APK build (no Gradle/Kotlin) for the leash-watcher app.
set -euo pipefail
cd "$(dirname "$0")"
source ./env.sh

BT="$ANDROID_HOME/build-tools/34.0.0"
PLATFORM="$ANDROID_HOME/platforms/android-34/android.jar"

rm -rf build && mkdir -p build/gen build/classes build/dex

echo "[1/6] aapt2 compile resources"
"$BT/aapt2" compile --dir res -o build/res.zip

echo "[2/6] aapt2 link (manifest + resources -> base.apk, gen R.java)"
"$BT/aapt2" link -o build/base.apk \
  -I "$PLATFORM" \
  --manifest AndroidManifest.xml \
  --java build/gen \
  --min-sdk-version 26 --target-sdk-version 34 \
  --version-code 1 --version-name 1.0 \
  build/res.zip

echo "[3/6] javac"
javac -source 8 -target 8 -nowarn -encoding UTF-8 \
  -classpath "$PLATFORM" -d build/classes \
  $(find src build/gen -name '*.java')

echo "[4/6] d8 -> dex"
"$BT/d8" --min-api 26 --output build/dex \
  $(find build/classes -name '*.class')

echo "[5/6] package dex + align"
cp build/base.apk build/unsigned.apk
python3 -c "import zipfile; z=zipfile.ZipFile('build/unsigned.apk','a',zipfile.ZIP_DEFLATED); z.write('build/dex/classes.dex','classes.dex'); z.close()"
"$BT/zipalign" -f 4 build/unsigned.apk build/aligned.apk

echo "[6/6] sign"
"$BT/apksigner" sign \
  --ks debug.keystore --ks-key-alias leash \
  --ks-pass pass:android --key-pass pass:android \
  --out build/leash-watcher.apk build/aligned.apk

echo "BUILT: $(pwd)/build/leash-watcher.apk"
"$BT/apksigner" verify --print-certs build/leash-watcher.apk >/dev/null && echo "signature OK"
