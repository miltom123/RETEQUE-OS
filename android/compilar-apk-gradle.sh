#!/usr/bin/env bash
# Compila el APK de Retequeños con Gradle, la vía estándar de Android (el APK de compilar-apk.sh se arma a mano).
#   bash android/compilar-apk-gradle.sh   -> android/build/Retequenos.apk
# Usa las mismas fuentes de android/ y arma el proyecto Gradle en android/build/gradle. Necesita el SDK de Android
# (android-34), el JDK de Android Studio y un Gradle 9 con el plugin de Android 9.1 (los que instala Android Studio).
# El APK sale firmado con la clave de depuración de Android: sirve para instalarlo a mano, no para Google Play.
set -euo pipefail
cd "$(dirname "$0")"

SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$LOCALAPPDATA/Android/Sdk}}"
export JAVA_HOME="${JAVA_HOME:-C:/Program Files/Android/Android Studio/jbr}"
GRADLE="${GRADLE:-$(ls -d "$USERPROFILE"/.gradle/wrapper/dists/gradle-9*/*/gradle-9*/bin/gradle.bat 2>/dev/null | tail -1)}"
[ -n "$GRADLE" ] || { echo "No se encontró Gradle 9 (define GRADLE con la ruta de gradle.bat)"; exit 1; }
OFFLINE="--offline"; [ -z "${RTQ_GRADLE_ONLINE:-}" ] || OFFLINE=""
# En Windows, Java no puede abrir su conexión local si la carpeta temporal tiene la ruta larga del usuario
SHORT_TMP="${RTQ_TMP:-C:/tmp/rtq}"; mkdir -p "$SHORT_TMP"
export TMP="$SHORT_TMP" TEMP="$SHORT_TMP"

G=build/gradle
rm -rf $G && mkdir -p $G/app/src/main/java $G/app/src/main/res/mipmap-xxhdpi
cp -r src/pe $G/app/src/main/java/
cp -r res/values res/drawable $G/app/src/main/res/
# El ícono es el logo de la tienda: no se guarda otra copia en el repositorio
cp ../web/public/assets/brand/logo-retequenos.png $G/app/src/main/res/mipmap-xxhdpi/ic_launcher.png
# Gradle pone package, versión y SDK desde build.gradle: se quitan del manifiesto
sed 's/ package="pe.retequenos.app"//; s/ *android:versionCode="[0-9]*"//; s/ *android:versionName="[^"]*"//; /<uses-sdk/d; /targetSdk 34/d' AndroidManifest.xml > $G/app/src/main/AndroidManifest.xml
cat > $G/settings.gradle <<'G1'
pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositories { google(); mavenCentral() } }
rootProject.name = "Retequenos"
include ':app'
G1
# Notificaciones push: solo si está android/google-services.json (se baja de la consola de Firebase). Sin él, la app
# se compila igual, sin avisos. Con él hacen falta las librerías de Firebase: se descargan (RTQ_GRADLE_ONLINE=1).
PUSH=0; [ -f google-services.json ] && PUSH=1
if [ "$PUSH" = 1 ]; then
  echo "plugins { id 'com.android.application' version '9.1.0' apply false; id 'com.google.gms.google-services' version '4.4.2' apply false }" > $G/build.gradle
  GMS_PLUGIN="id 'com.google.gms.google-services'"
  PUSH_DEPS="dependencies { implementation platform('com.google.firebase:firebase-bom:33.7.0'); implementation 'com.google.firebase:firebase-messaging' }"
  cp google-services.json $G/app/google-services.json
  cp -r push/java/. $G/app/src/main/java/
  mkdir -p $G/app/src/release && cp push/AndroidManifest.xml $G/app/src/release/AndroidManifest.xml
  [ -n "${RTQ_GRADLE_ONLINE:-}" ] || { echo "Con Firebase hay que bajar librerías: ejecuta con RTQ_GRADLE_ONLINE=1"; exit 1; }
else
  echo "plugins { id 'com.android.application' version '9.1.0' apply false }" > $G/build.gradle
  GMS_PLUGIN=''; PUSH_DEPS=''
fi
cat > $G/app/build.gradle <<G2
plugins { id 'com.android.application'; $GMS_PLUGIN }
android {
  namespace 'pe.retequenos.app'
  compileSdk 34
  defaultConfig { applicationId 'pe.retequenos.app'; minSdk 24; targetSdk 34; versionCode 2; versionName '1.1' }
  buildTypes { release { minifyEnabled false; signingConfig signingConfigs.debug } }
  compileOptions { sourceCompatibility JavaVersion.VERSION_17; targetCompatibility JavaVersion.VERSION_17 }
}
$PUSH_DEPS
G2
echo "sdk.dir=$(cygpath -m "$SDK")" > $G/local.properties
echo "org.gradle.jvmargs=-Xmx1536m -Djdk.net.unixdomain.tmpdir=$SHORT_TMP -Djava.io.tmpdir=$SHORT_TMP" > $G/gradle.properties

(cd $G && "$GRADLE" $OFFLINE --no-daemon -q assembleRelease)
cp $G/app/build/outputs/apk/release/app-release.apk build/Retequenos.apk
echo "Notificaciones push: $([ "$PUSH" = 1 ] && echo ACTIVAS || echo 'no incluidas (falta android/google-services.json)')"
echo "APK listo: $(pwd)/build/Retequenos.apk ($(du -k build/Retequenos.apk | cut -f1) KB)"
