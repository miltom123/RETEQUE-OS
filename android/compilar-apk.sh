#!/usr/bin/env bash
# Compila el APK de Retequeños sin Gradle: solo usa las herramientas del SDK de Android y un JDK.
#   bash android/compilar-apk.sh        -> android/build/Retequenos.apk
# Necesita: SDK de Android (plataforma android-34 y build-tools) y un JDK. Por defecto usa los de Android Studio.
# El APK sale firmado con la clave de depuración de Android: sirve para instalarlo a mano, no para Google Play.
set -euo pipefail
cd "$(dirname "$0")"

SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$LOCALAPPDATA/Android/Sdk}}"
JDK="${JAVA_HOME:-C:/Program Files/Android/Android Studio/jbr}"
PLATFORM="$SDK/platforms/android-34/android.jar"
BT="$SDK/build-tools/$(ls "$SDK/build-tools" | sort -V | tail -1)"
KEYSTORE="${RTQ_KEYSTORE:-$USERPROFILE/.android/debug.keystore}"
[ -f "$PLATFORM" ] || { echo "Falta la plataforma android-34 en $SDK"; exit 1; }
[ -x "$JDK/bin/javac" ] || [ -x "$JDK/bin/javac.exe" ] || { echo "No se encontró un JDK en $JDK (define JAVA_HOME)"; exit 1; }
[ -f "$KEYSTORE" ] || { echo "Falta la clave de depuración en $KEYSTORE (ábrela una vez con Android Studio o define RTQ_KEYSTORE)"; exit 1; }
export JAVA_HOME="$JDK" PATH="$JDK/bin:$PATH"

rm -rf build && mkdir -p build/res/mipmap-xxhdpi build/gen build/classes build/dex
cp -r res/. build/res/
# El ícono es el logo de la tienda: no se guarda otra copia en el repositorio
cp ../web/public/assets/brand/logo-retequenos.png build/res/mipmap-xxhdpi/ic_launcher.png

"$BT/aapt2" compile --dir build/res -o build/res.zip
"$BT/aapt2" link -o build/base.apk -I "$PLATFORM" --manifest AndroidManifest.xml --java build/gen build/res.zip
"$JDK/bin/javac" -nowarn -source 8 -target 8 -bootclasspath "$PLATFORM" -d build/classes \
  $(find src build/gen -name '*.java') 2>&1 | grep -v 'warning: \[options\]\|^[0-9]* warnings\?$' || true
[ -f build/classes/pe/retequenos/app/MainActivity.class ] || { echo "La compilación de Java falló"; exit 1; }
"$BT/d8.bat" --lib "$PLATFORM" --min-api 24 --output build/dex $(find build/classes -name '*.class')
(cd build/dex && "$BT/aapt" add ../base.apk classes.dex >/dev/null)
"$BT/zipalign" -f 4 build/base.apk build/aligned.apk
"$BT/apksigner.bat" sign --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android --out build/Retequenos.apk build/aligned.apk
"$BT/apksigner.bat" verify build/Retequenos.apk
"$BT/aapt2" dump badging build/Retequenos.apk | grep -E "^package|^sdkVersion|^targetSdkVersion|^application-label:" || true
echo "APK listo: $(pwd)/build/Retequenos.apk ($(du -k build/Retequenos.apk | cut -f1) KB)"
