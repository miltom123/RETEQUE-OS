package pe.retequenos.app;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Message;
import android.text.TextUtils;
import android.webkit.GeolocationPermissions;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

/**
 * Muestra la app del cliente (/app) que sirve la API de Retequeños. Todo lo que el cliente hace aquí (armar el
 * pedido, adjuntar la captura, ver el estado) va a la misma API del panel; la confirmación sale por WhatsApp y de
 * ahí al flujo de n8n. La app no guarda pedidos: solo hace que la web funcione como una app instalada:
 *   - los enlaces de fuera (WhatsApp, mapas, teléfono) se abren en su aplicación;
 *   - "adjuntar constancia" abre el selector de archivos;
 *   - la ubicación para el delivery pide el permiso de Android.
 */
public class MainActivity extends Activity {
    private static final int FILE_REQUEST = 1;
    private static final int LOCATION_REQUEST = 2;

    private WebView web;
    private String home;
    private String host;
    private ValueCallback<Uri[]> fileCallback;
    private String geoOrigin;
    private GeolocationPermissions.Callback geoCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        home = getString(R.string.app_url);
        host = Uri.parse(home).getHost();
        web = new WebView(this);
        setContentView(web);

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true); // el carrito y los pedidos del cliente viven en localStorage
        settings.setGeolocationEnabled(true);
        // La web abre WhatsApp con window.open y target="_blank": así esos enlaces llegan a onCreateWindow
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return openOutside(request.getUrl());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) view.loadDataWithBaseURL(null, offlinePage(), "text/html", "utf-8", null);
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean dialog, boolean userGesture, Message result) {
                // Ventana temporal: solo sirve para saber a dónde iba el enlace y abrirlo donde corresponde
                final WebView popup = new WebView(MainActivity.this);
                popup.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView p, WebResourceRequest request) {
                        if (!openOutside(request.getUrl())) web.loadUrl(request.getUrl().toString());
                        p.destroy();
                        return true;
                    }
                });
                ((WebView.WebViewTransport) result.obj).setWebView(popup);
                result.sendToTarget();
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), FILE_REQUEST);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                // Solo la propia tienda puede pedir la ubicación
                if (!TextUtils.equals(Uri.parse(origin).getHost(), host)) { callback.invoke(origin, false, false); return; }
                if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    callback.invoke(origin, true, false);
                    return;
                }
                geoOrigin = origin;
                geoCallback = callback;
                requestPermissions(new String[] { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, LOCATION_REQUEST);
            }
        });

        // Notificaciones: se prepara el aviso de cupones y, si la app se abrió tocando uno, se va a su página
        PushSetup.start(this);
        String target = targetFromIntent(getIntent());
        if (target != null) web.loadUrl(target);
        else if (state == null || web.restoreState(state) == null) web.loadUrl(home);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String target = targetFromIntent(intent);
        if (target != null) web.loadUrl(target);
    }

    /** Página de la tienda indicada por una notificación (solo una ruta relativa); cualquier otra cosa se ignora. */
    private String targetFromIntent(Intent intent) {
        String path = intent == null ? null : intent.getStringExtra("url");
        if (path == null || path.startsWith("//") || !path.matches("/[A-Za-z0-9._~/?=&%-]{0,200}")) return null;
        Uri base = Uri.parse(home);
        return base.getScheme() + "://" + base.getAuthority() + path;
    }

    /** Las páginas de la tienda se quedan dentro; cualquier otro enlace se abre en su aplicación. */
    private boolean openOutside(Uri uri) {
        String scheme = uri.getScheme() == null ? "" : uri.getScheme();
        if ((scheme.equals("https") || scheme.equals("http")) && TextUtils.equals(uri.getHost(), host)) return false;
        if (scheme.equals("about") || scheme.equals("data")) return false;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, R.string.sin_app, Toast.LENGTH_LONG).show();
        }
        return true;
    }

    private String offlinePage() {
        return "<html><head><meta name='viewport' content='width=device-width, initial-scale=1'></head>"
                + "<body style='font-family:sans-serif;text-align:center;padding:48px 24px;color:#1F1A17;background:#FFFDF9'>"
                + "<h2 style='color:#C5161D'>" + TextUtils.htmlEncode(getString(R.string.app_name)) + "</h2>"
                + "<p>" + TextUtils.htmlEncode(getString(R.string.sin_conexion)) + "</p>"
                + "<p><a href='" + TextUtils.htmlEncode(home) + "' style='display:inline-block;padding:12px 28px;border-radius:999px;"
                + "background:#C5161D;color:#fff;text-decoration:none;font-weight:bold'>" + TextUtils.htmlEncode(getString(R.string.reintentar)) + "</a></p>"
                + "</body></html>";
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != FILE_REQUEST || fileCallback == null) return;
        fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
        fileCallback = null;
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request != LOCATION_REQUEST || geoCallback == null) return;
        boolean granted = false;
        for (int result : results) granted = granted || result == PackageManager.PERMISSION_GRANTED;
        geoCallback.invoke(geoOrigin, granted, false);
        geoCallback = null;
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    protected void onDestroy() {
        web.destroy();
        super.onDestroy();
    }
}
