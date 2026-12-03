package pe.retequenos.app;

import android.app.Activity;

/**
 * Sin notificaciones push: esta versión vacía es la que se compila cuando no hay android/google-services.json.
 * Con Firebase configurado, compilar-apk-gradle.sh la reemplaza por push/java/.../PushSetup.java.
 */
final class PushSetup {
    private PushSetup() {}

    static void start(Activity activity) { /* sin push */ }
}
