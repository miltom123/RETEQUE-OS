package pe.retequenos.app;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

/**
 * Recibe los avisos de Firebase. Con la app cerrada o en segundo plano, Android los muestra solo; este servicio los
 * dibuja cuando la app está abierta, y renueva el registro del celular si Firebase le cambia el token.
 */
public class RtqMessagingService extends FirebaseMessagingService {
    @Override
    public void onNewToken(String token) {
        PushRegistrar.register(getApplicationContext(), token);
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        RemoteMessage.Notification content = message.getNotification();
        String title = content != null && content.getTitle() != null ? content.getTitle() : getString(R.string.app_name);
        String body = content != null && content.getBody() != null ? content.getBody() : "";
        String url = message.getData().get("url");

        PushSetup.createChannel(this);
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (url != null) open.putExtra("url", url);
        int id = (int) (System.currentTimeMillis() & 0x7fffffff);
        PendingIntent tap = PendingIntent.getActivity(this, id, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, PushSetup.CHANNEL_ID) : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_stat_notification)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setContentIntent(tap);
        getSystemService(NotificationManager.class).notify(id, builder.build());
    }
}
