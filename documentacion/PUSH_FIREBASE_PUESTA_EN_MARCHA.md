# Notificaciones push a la app Android

Los avisos (por ejemplo un cupón nuevo) llegan al celular aunque la app esté cerrada. Funcionan así:

1. La app Android pide permiso de notificaciones y se registra en la API con su token de Firebase (`POST /api/public/push/register`).
2. El administrador envía el aviso desde el panel (Clientes y Push, o el interruptor al guardar un cupón). La API lo manda a Firebase y Firebase lo entrega.
3. Al tocar el aviso, la app abre la página de la tienda indicada.

Mientras no se haga la configuración de abajo, el panel muestra "Firebase todavía no está configurado" y no envía nada. La tienda y el resto de la app siguen funcionando igual.

## Qué hace falta (una sola vez)

### 1. Crear el proyecto de Firebase (gratis, plan Spark)
1. Entrar a https://console.firebase.google.com con la cuenta de Google del negocio y crear un proyecto (por ejemplo `retequenos`). Se puede desactivar Google Analytics.
2. En el proyecto: Agregar app, Android. Nombre del paquete: **`pe.retequenos.app`** (exacto). Apodo: Retequeños. No hace falta el SHA-1.
3. Descargar **`google-services.json`** y guardarlo en `android/google-services.json` de este repositorio. No es un secreto (va dentro del APK), pero no se sube a GitHub por costumbre: guarda una copia aparte.

### 2. Dar permiso al servidor para enviar
1. En Firebase: Configuración del proyecto, Cuentas de servicio, **Generar nueva clave privada**. Baja un archivo `.json`. **Este archivo es un secreto**: quien lo tenga puede enviar avisos a tus clientes. No lo pegues en chats ni lo subas a GitHub.
2. Subirlo al servidor como `/opt/reteque-os/deploy/aws/secrets/firebase-service-account.json` (carpeta `secrets`, ya excluida de Git). Desde EC2 Instance Connect:

   ```bash
   cd /opt/reteque-os/deploy/aws && sudo mkdir -p secrets && sudo nano secrets/firebase-service-account.json
   # pega el contenido del archivo, guarda con Ctrl+O, Enter, Ctrl+X
   sudo chmod 600 secrets/firebase-service-account.json
   ```
3. Reiniciar la API para que lo tome: `sudo docker compose up -d --build api`.
4. Comprobar: en el panel, pestaña Clientes y Push, debe decir "Todos los celulares con la app instalada: N" (sin el aviso de Firebase).

### 3. Base de datos
Aplicar la migración `supabase/migrations/20261202000000_push_devices.sql` en Supabase (SQL Editor). Es solo aditiva: crea las tablas `push_devices` y `push_campaigns` y la función `rtq_push`. No toca pedidos ni usuarios.

### 4. Compilar el APK con push
Con `android/google-services.json` en su lugar (requiere internet la primera vez, para bajar las librerías de Firebase):

```bash
RTQ_GRADLE_ONLINE=1 bash android/compilar-apk-gradle.sh
```

Debe terminar con `Notificaciones push: ACTIVAS`. Sin ese archivo el script compila el APK sin avisos. El APK nuevo (versión 1.1, `versionCode 2`) se instala encima del anterior sin desinstalar, porque lleva la misma firma. Copiarlo a `app/retequenos.apk` y desplegar para que el enlace de descarga entregue la versión nueva.

## Probar
1. Instalar el APK nuevo en un celular y abrirlo una vez. Aceptar las notificaciones (Android 13 o más lo pregunta).
2. En el panel debe aparecer 1 celular. Enviar un aviso de prueba desde Clientes y Push.
3. Cerrar la app y repetir: el aviso debe llegar igual, y al tocarlo abrir la página elegida.

## Qué no cubre
- Solo Android con Google Play. Los celulares sin Google Play (algunos Huawei) no reciben avisos.
- No hay segmentos: el aviso llega a todos los celulares con la app.
- Si un cliente desinstala la app, su token se borra solo en el siguiente envío.
- Límite de 20 avisos por hora, para no molestar a los clientes por error.

## Seguridad
- La cuenta de servicio solo se lee en el servidor (`FCM_SERVICE_ACCOUNT_FILE`) y nunca se registra en los logs ni se devuelve por la API.
- Solo el administrador puede enviar. Los avisos pasan por el mismo filtro de groserías que los pedidos.
- Si la clave se filtra: en Firebase, Cuentas de servicio, eliminar esa clave y generar otra.
