package pe.retequenos.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.net.Uri;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Le dice a la API de Retequeños qué celular debe recibir los avisos (token de Firebase). Se repite en cada apertura. */
final class PushRegistrar {
    private PushRegistrar() {}

    static void register(Context context, String token) {
        final String origin = originOf(context.getString(R.string.app_url));
        final String version = versionOf(context);
        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(origin + "/api/public/push/register").openConnection();
                connection.setRequestMethod("POST");
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(15000);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                byte[] body = ("{\"token\":\"" + token + "\",\"appVersion\":\"" + version + "\"}").getBytes(StandardCharsets.UTF_8);
                try (OutputStream out = connection.getOutputStream()) { out.write(body); }
                connection.getResponseCode();
            } catch (Exception ignored) {
                // sin internet: se reintenta en la próxima apertura
            } finally {
                if (connection != null) connection.disconnect();
            }
        }, "rtq-push-register").start();
    }

    static String originOf(String url) {
        Uri uri = Uri.parse(url);
        return uri.getScheme() + "://" + uri.getAuthority();
    }

    private static String versionOf(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            String version = info.versionName == null ? "" : info.versionName;
            return version.matches("[A-Za-z0-9._-]{0,20}") ? version : "";
        } catch (Exception e) {
            return "";
        }
    }
}
