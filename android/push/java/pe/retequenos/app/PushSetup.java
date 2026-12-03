package pe.retequenos.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;

import com.google.firebase.messaging.FirebaseMessaging;

/**
 * Prepara las notificaciones: crea el canal, pide el permiso (Android 13 o más) y registra el celular en el servidor
 * con su token de Firebase. Si el celular no tiene Google Play o Firebase falla, la tienda sigue funcionando igual.
 */
final class PushSetup {
    static final String CHANNEL_ID = "cupones";
    private static final int NOTIFICATION_REQUEST = 3;

    private PushSetup() {}

    static void start(Activity activity) {
        createChannel(activity);
        if (Build.VERSION.SDK_INT >= 33
                && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, NOTIFICATION_REQUEST);
        }
        try {
            FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
                if (task.isSuccessful() && task.getResult() != null) PushRegistrar.register(activity.getApplicationContext(), task.getResult());
            });
        } catch (RuntimeException ignored) {
            // sin Google Play o con Firebase mal configurado: la app funciona sin avisos
        }
    }

    static void createChannel(Context context) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, context.getString(R.string.canal_cupones), NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(context.getString(R.string.canal_cupones_desc));
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }
}
