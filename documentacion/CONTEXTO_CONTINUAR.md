# Contexto para continuar RETEQUE-OS (SIMAP-R, Retequeños, Tacna)

Estado al **2 de diciembre de 2026**. Sirve para retomar el trabajo desde otro equipo sin perder nada. No contiene claves: todas viven en el `.env` del servidor.

## 1. Dónde está cada cosa

| Pieza | Dónde |
|---|---|
| Repositorio | `https://github.com/miltom123/RETEQUE-OS`, rama **`despliegue-aws`** (PR #7 abierto, **sin unir a `main`**) |
| Último commit desplegado | `993be41` (el servidor está en ese commit) |
| Identidad de los commits | Autor "Manuel Dongo" (nombre y correo ya están en la configuración de git del equipo). Mensajes en minúscula y en lenguaje natural, **sin coautores ni menciones a asistentes** |
| Servidor | AWS EC2 `reteque-os` (`i-08bbd1cae512607d9`), us-east-2 (Ohio), t3.small, Ubuntu 24.04, IP 13.184.206.47 |
| Entrar al servidor | Consola de AWS, EC2, Instancias, `reteque-os`, Conectar, EC2 Instance Connect (usuario `ubuntu`). No hay par de claves |
| Código en el servidor | `/opt/reteque-os`; el despliegue vive en `/opt/reteque-os/deploy/aws` (Docker Compose: `api`, `n8n`, `waha`, `caddy`) |
| Tienda | `https://api.13-184-206-47.sslip.io/` (app del cliente en `/app`, panel en `/admin`, carta en `/carta/carta-2026.pdf`) |
| APK | `https://api.13-184-206-47.sslip.io/retequenos.apk` (archivo en `app/retequenos.apk`) |
| n8n | `https://n8n.13-184-206-47.sslip.io` |
| WAHA | `https://waha.13-184-206-47.sslip.io/dashboard` (usuario `admin`; contraseña y API key en el `.env`) |
| Base de datos | Supabase, proyecto `acbghlamggdcmdtddhev` (organización Miltom123, marcado como PRODUCTION) |
| IA | DeepSeek oficial, modelo `deepseek-flash` |
| Número del negocio | +51 960 665 634 (`51960665634`), vinculado en WAHA, sesión `default` en `WORKING` |

Copia de trabajo usada hasta ahora: `C:\Users\Manuel_Dongo\Videos\RETEQUE-OS-aws` (la carpeta `RETEQUE-OS-main` es otra copia, en la rama `master`). En otro equipo basta con `git clone` y `git checkout despliegue-aws`.

## 2. Qué se hizo

### 2.1 Integración de WhatsApp, IA y despacho (fases 1 a 6)

Las fases 1 a 5 del contexto anterior (número del negocio, carta por WhatsApp, DeepSeek con plantillas y respaldos, despacho confirmado por WAHA, capturas de Yape en revisión) **ya están desplegadas** en el servidor. La **fase 6, la prueba integral, ya se corrió** y pasa: `node tools/test-integracion.js` ejecuta en orden `test-whatsapp`, `test-whatsapp-links`, `test-whatsapp-carta`, `test-whatsapp-pausa`, `test-ai`, `test-ia-respaldo`, `test-capturas` y `test-despacho` (commit `0024ed5`).

### 2.2 Cliente con el número oculto (@lid), commit `7fb3e65`

Un cliente (Renzo Taco) escribió al bot y no recibió respuesta: WhatsApp oculta el número de algunos usuarios y el mensaje llega con un identificador `<número>@lid`, no con el celular. Antes se descartaba. Ahora la conversación usa ese identificador y la respuesta se manda a ese mismo chat (`chatId`). Cambios en `tools/backend/whatsapp.js` (acepta `@lid` como destino y propaga `chatId`), `routes/whatsapp.routes.js` y el flujo de n8n. Se le mandó una disculpa a Renzo con autorización del usuario.

### 2.3 Mejoras del flujo de n8n (puntos 1 a 7), commit `6eb10df`

Los generadores en `automation/n8n/` producen los tres flujos (importar con `n8n import:workflow`, luego **Publish**):

| Generador | Flujo | Id |
|---|---|---|
| `generar-whatsapp-pedidos.js` | `whatsapp-pedidos.workflow.json` (22 nodos) | `rtqPedidosWhatsapp`, webhook `rtq-whatsapp` |
| `generar-despacho-motorizado.js` | `despacho-motorizado.workflow.json` (15 nodos) | `rtqDespachoMotorizado`, webhook `rtq-despacho` |
| `generar-aviso-errores.js` | `aviso-errores.workflow.json` (3 nodos) | `rtqAvisoErrores` (es el `errorWorkflow` de los otros dos) |

Los helpers compartidos están en `automation/n8n/lib.js`. Qué cambió:
1. Los webhooks responden **401** con token inválido y 200 con token válido (antes siempre 200).
2. Si la IA o el envío fallan tras reintentar, el **operador recibe un WhatsApp** (ruta nueva `POST /api/internal/whatsapp/alert`, función `alertOperator` en `whatsapp.js`).
3. El cliente recibe aviso cuando su pedido pasa a `new` (confirmado).
4. Los avisos de estado conservan el `chatId` si el evento lo trae.
5. La alerta de despacho sale por la API (con clave de idempotencia), no por WAHA directo; avisa a los 5 min y repite como urgente a los 10 min. Los nodos Wait de n8n sí sobreviven a reinicios (se guardan en su base).
6. Reintentos solo ante error de red, tiempo agotado o 5xx; un 4xx va directo al aviso al operador.
7. n8n guarda las ejecuciones con error y no las exitosas.

### 2.4 Filtros de datos del pedido, commit `607e7bf`

El usuario hizo un pedido de prueba con celular 911111111 y la dirección "AV VETE ALA MRD" y no había filtro. Ahora (en `tools/backend/sanitize.js`, usado por pedido web, caja y direcciones guardadas):
- `hasProfanity()` rechaza groserías en nombre, dirección, referencia y notas (sin tildes, con cifras parecidas a letras, y con letras separadas como "m r d"). Palabras cortas solo cuentan como palabra completa, así que "Pinganilla" pasa.
- `normalizePeruMobile()` rechaza celulares con el mismo dígito repetido tras el 9 (911111111, 999999999, 900000000). **No** bloquea 912345678 porque las pruebas lo usan como ejemplo válido.
- Las pruebas que usaban `955555555` ahora usan `956784123`.

### 2.5 App Android (APK)

La app (`android/`) es un WebView que abre `https://api.13-184-206-47.sslip.io/app`; no guarda pedidos. **Historia importante:**
- El script original `android/compilar-apk.sh` arma el APK a mano con las herramientas del SDK (57 KB). Se instala en un emulador con Android 17, pero **el celular real del usuario (Android 14 o más) lo rechazaba** con "el paquete no es válido". Se probó agregar firma v1 y no bastó.
- **Solución:** compilarlo con Gradle, la vía estándar. `android/compilar-apk-gradle.sh` arma un proyecto Gradle en `android/build/gradle` con las mismas fuentes y deja `android/build/Retequenos.apk` (690 KB). **Ese sí se instaló y funciona en el celular del usuario.** Está publicado en `app/retequenos.apk` (commit `8e8e1de`).
- Gradle fallaba con "Unable to establish loopback connection" porque la carpeta temporal de Windows tiene la ruta larga del usuario; el script usa `C:/tmp/rtq` como temporal. Usa Gradle 9.3.1 y el plugin de Android 9.1.0 desde la caché de Android Studio, en modo `--offline` (con `RTQ_GRADLE_ONLINE=1` baja lo que falte). Requiere el JDK de Android Studio y la plataforma `android-34`.
- Va firmado con la clave de depuración de Android: sirve para instalar a mano, **no para Google Play** (haría falta una clave propia).
- Instalación en el celular: permitir "instalar apps desconocidas" para el navegador; si sale Play Protect, "Instalar de todos modos".

### 2.6 Fotos de bebidas y limpieza de pedidos (2 de diciembre)

- **Fotos:** las 10 bebidas del catálogo web (`web/src/data/catalog/bebidas.ts` y `configuratorData.ts`) apuntaban todas a `coca-cola-600ml.jpg`. Ahora solo la Coca-Cola 600 ml la usa; las demás usan una ilustración neutra, `web/public/assets/products/bebidas/bebida.svg` (commit `993be41`). **No existen fotos reales de las demás bebidas en el repositorio ni en la PC**; el usuario pidió "poner las fotos reales" y falta que las aporte (ver sección 4). Los 5 pastelitos comparten `promos/antojo-criollo.jpg`, que sí muestra pastelitos; se dejó.
- **Pedidos:** se revisó la tabla `public.orders` de Supabase (17 pedidos). Con autorización se anularon, con un `UPDATE` directo (sin disparar WhatsApp) `RTQ-7838E36D3D58`, `RTQ-3048BC1A27A8` y `RTQ-CE82CB338877`. Quedan 8 cancelados, 7 `new`, 2 `pending_confirmation`.

## 3. Pruebas

Locales (almacenamiento JSON):

```bash
for t in test-system test-backend test-access test-pricing test-web-orders test-reports test-requirements test-initial-staff test-migration test-mobile-frontend test-whatsapp-links test-whatsapp-carta test-ia-respaldo test-despacho test-capturas test-whatsapp test-ai test-waha-timestamp test-waha-internal-token test-storage test-static test-whatsapp-pausa test-sesiones; do node tools/$t.js >/dev/null 2>&1 && echo "ok $t" || echo "FALLA $t"; done
node tools/test-integracion.js
```

En esta sesión pasaron `test-web-orders`, `test-requirements`, `test-access`, `test-whatsapp`, `test-ai`, `test-backend`, `test-static` y la integral. **No se repitió la batería completa ni la de PostgreSQL** (`node tools/test-postgres.js --pg-bin "C:/Program Files/PostgreSQL/17/bin"`, requiere PostgreSQL 17). `test-updated-frontend` necesita la web compilada (`cd web && npm ci && npm run build`).

## 4. Lo que falta, en orden

1. **Fotos reales de las bebidas.** Pedir al usuario las fotos de Inka Cola, Pepsi 1 L y 2 L, chicha, limonada, agua e infusiones; guardarlas en `web/public/assets/products/bebidas/` y apuntar cada producto a su archivo en `bebidas.ts` y `configuratorData.ts`. No inventar ni bajar fotos de marcas sin permiso. Hay otra copia de la foto de la Coca-Cola en `app/img/products/bebidas/` (panel).
2. **Clave nueva de DeepSeek** (la anterior se considera expuesta): crearla en https://platform.deepseek.com/api_keys, `bash configurar.sh DEEPSEEK_API_KEY` en el servidor (pegarla una sola vez), `bash ia-probar.sh` hasta "la IA está lista" y revocar la anterior.
3. **Validar en vivo** lo que no se pudo: una falla real de la IA o del envío que dispare el aviso al operador y el `errorWorkflow`; la respuesta a Renzo Taco por la vía `@lid`.
4. **Pedidos activos dudosos** en Supabase: "draurgr" (`RTQ-7BD9094BE82D`, `new`), varios de Milton Flores y Christiam, y el de Renzo Taco (dirección "Xxjj 123", por confirmar). Preguntar al usuario cuáles son pruebas antes de anular.
5. **Repetir la batería completa**, incluida la de PostgreSQL.
6. Decisiones del usuario aún abiertas: unir la PR #7 a `main` (no se hizo a propósito), cambiar `web/vercel.json` y `app/vercel.json` (apuntan a Render), actualizar el número 912 266 950 en la carta PDF y en `yape.number`.
7. Opcionales de negocio propuestos y no hechos: recordatorio de pedido sin confirmar a los 15 o 30 min, encuesta de 1 a 5 tras la entrega, respuesta fija fuera de horario.
8. Si se quiere publicar en Google Play: crear una clave de firma propia y compilar una versión release.

## 5. Despliegue en el servidor

```bash
cd /opt/reteque-os && git pull origin despliegue-aws
cd deploy/aws && sudo docker compose up -d --build api
sudo docker compose ps --format '{{.Name}} {{.Status}}'
```

Si cambian los flujos de n8n, además: `n8n import:workflow --input=/workflows/<archivo>.workflow.json` y `n8n publish:workflow --id=<id>` (importar desactiva el flujo; hay que publicarlo de nuevo). `docker compose up -d` sin `--build` **no** toma código nuevo. Probar que un webhook sin token da 401.

## 6. Trucos del entorno

- **GitHub:** la sesión de Git de la PC expira y el Administrador de credenciales se cuelga esperando una ventana que no se ve; el `git push` se queda sin terminar. Solución: iniciar sesión (`gh auth login --hostname github.com --git-protocol https --web` en la terminal del usuario) y repetir el push. El usuario escribe sus contraseñas y códigos; nunca pedirlas ni guardarlas.
- **EC2 Instance Connect:** se desconecta por inactividad (vuelve a abrirse desde la consola) y no acepta lo que se escribe antes de que termine de conectar. Con las pestañas controladas de Chrome, las capturas fallan si la pestaña está en segundo plano; `get_page_text` sí funciona.
- **Supabase:** el editor SQL del navegador sirve para consultas puntuales. La tabla de resultados carga por tramos: pedir las filas con `offset` y `limit`. Las claves y el `.env` viven solo en el servidor.
- **Emulador Android:** el AVD `PortalesPrueba` (Android 17) arranca en unos minutos con `-gpu swiftshader_indirect`; el aviso "System UI isn't responding" es lentitud del emulador, no un fallo de la app. El `Medium_Phone_API_37.0` no terminó de arrancar.
- Las claves se cargan siempre con `bash configurar.sh NOMBRE_VARIABLE`; nunca en el repositorio ni en chats. Para leer una sin mostrarla: `v=$(grep '^WAHA_API_KEY=' .env | cut -d= -f2-); echo ${#v}`.
- Desplegar o reiniciar la API no cierra la sesión del panel (`data/staff-sessions.json`); el bloqueo por 5 intentos fallidos vive en memoria.
- n8n 2.x: activar un flujo es **Publish**; un webhook necesita `webhookId` fijo (ya está en los flujos del repo).

## 7. Reglas de trabajo del usuario

Responder en español y sin emojis; mostrar los errores tal como salen; confirmar antes de gastar en AWS; no unir a `main` ni tocar Render o Vercel sin aprobación; no hacer trabajo en segundo plano; el usuario escribe las claves y las contraseñas.
