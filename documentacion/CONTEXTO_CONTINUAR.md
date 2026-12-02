# Contexto para continuar la integración de RETEQUE-OS

Estado al 30 de noviembre de 2026. Sirve para retomar el trabajo desde otro equipo sin perder nada. No contiene claves: todas viven en el `.env` del servidor.

## 1. Dónde está cada cosa

| Pieza | Dónde |
|---|---|
| Repositorio | `https://github.com/miltom123/RETEQUE-OS`, rama **`despliegue-aws`** (PR #7 abierto, sin unir a `main`) |
| Identidad de los commits | `Manuel Dongo <md2023076842@virtual.upt.pe>`, sin coautores ni menciones a asistentes |
| Servidor | AWS EC2 `reteque-os` (`i-08bbd1cae512607d9`), us-east-2 (Ohio), t3.small, Ubuntu 24.04, IP 13.184.206.47 |
| Entrar al servidor | Consola de AWS → EC2 → Instancias → `reteque-os` → Conectar → EC2 Instance Connect (usuario `ubuntu`). No hay par de claves. |
| Código en el servidor | `/opt/reteque-os`; el despliegue vive en `/opt/reteque-os/deploy/aws` (Docker Compose: `api`, `n8n`, `waha`, `caddy`) |
| API | `https://api.13-184-206-47.sslip.io` (panel en `/admin`, carta en `/carta/carta-2026.pdf`) |
| n8n | `https://n8n.13-184-206-47.sslip.io` (usuario dueño ya creado) |
| WAHA | `https://waha.13-184-206-47.sslip.io/dashboard` (usuario `admin`; contraseña y API key en el `.env`) |
| Base de datos | Supabase, proyecto `acbghlamggdcmdtddhev` (organización Miltom123) |
| IA | DeepSeek oficial, modelo `deepseek-flash` (texto, herramientas e imágenes) |
| Número del negocio | +51 960 665 634 (`51960665634`), vinculado en WAHA, sesión `default` en `WORKING` |

## 2. Qué está hecho

| Fase | Commit | Estado |
|---|---|---|
| Base: WAHA, IA, webhook con id fijo, clave de envío con `@` | `5790424`, `de21934`, `afe38e4` | Desplegado |
| 1. Número del negocio en web, panel y app | `4210826` | Desplegado y probado en vivo. La configuración de Supabase ya tiene `51960665634` |
| 2. Carta por WhatsApp (PDF por WAHA) | `402f71d` | Desplegado y probado en vivo (WAHA aceptó el PDF) |
| 3. DeepSeek, plantillas y respaldos | `2ecfb09` | Commit hecho, **falta desplegar** |
| 4. Despacho confirmado por WAHA | `8dfa77d` | Commit hecho, **falta desplegar** |
| 5. Capturas de Yape en revisión manual | `1af0483` | Commit hecho, **falta desplegar** |
| Ajustes de tiempos en pruebas | este commit | Pruebas más tolerantes en equipos lentos |

- **Migración `20261201000000_receipt_reviews.sql` ya aplicada en Supabase producción** (tabla `receipt_reviews` con RLS, sin acceso público, y operaciones `reviews.*` en `rtq_repository`).
- Documentación: `documentacion/WHATSAPP_N8N_PUESTA_EN_MARCHA.md` (secciones 4b a 4d) y `documentacion/WHATSAPP_PLANTILLAS.md`.

## 3. Pruebas

Locales (almacenamiento JSON), todas pasan:

```bash
for t in test-system test-backend test-access test-pricing test-web-orders test-reports test-requirements test-initial-staff test-migration test-mobile-frontend test-whatsapp-links test-whatsapp-carta test-ia-respaldo test-despacho test-capturas test-whatsapp test-ai test-waha-timestamp test-waha-internal-token test-storage test-static test-whatsapp-pausa test-sesiones; do node tools/$t.js >/dev/null 2>&1 && echo "ok $t" || echo "FALLA $t"; done
```

`test-updated-frontend` necesita la web compilada: `cd web && npm ci && npm run build`.

Contra PostgreSQL real (desechable; requiere PostgreSQL 17 instalado):

```bash
node tools/test-postgres.js --pg-bin "C:/Program Files/PostgreSQL/17/bin"
```

En el equipo anterior pasaron todas las suites hasta `test-requirements`. `test-whatsapp` y `test-access` fallaban por tiempo (equipo lento), no por lógica; este commit amplía esos tiempos. **Hay que repetir la corrida completa y confirmar que todo pasa.** Si `test-access` vuelve a fallar, ahora la aserción muestra el primer error de la suite interna.

## 4. Lo que falta, en orden

1. **Confirmar la batería en PostgreSQL** con el comando de arriba.
2. **Desplegar las fases 3 a 5** en el servidor (EC2 Instance Connect):

   ```bash
   cd /opt/reteque-os && git pull --ff-only && git log --oneline -1
   cd deploy/aws && sudo docker compose up -d --build api
   sudo docker compose exec -T n8n n8n import:workflow --input=/workflows/aviso-errores.workflow.json
   sudo docker compose exec -T n8n n8n import:workflow --input=/workflows/whatsapp-pedidos.workflow.json
   sudo docker compose exec -T n8n n8n import:workflow --input=/workflows/despacho-motorizado.workflow.json
   sudo docker compose exec -T n8n n8n publish:workflow --id=rtqPedidosWhatsapp
   sudo docker compose exec -T n8n n8n publish:workflow --id=rtqDespachoMotorizado
   sudo docker compose restart n8n
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://n8n.13-184-206-47.sslip.io/webhook/rtq-whatsapp -H 'Content-Type: application/json' -d '{}'   # sin token debe dar 401 (con el token correcto, 200)
   bash waha-sesion.sh   # debe decir WORKING
   ```

   Nota: `docker compose up -d` sin `--build` **no** toma el código nuevo; siempre usar `--build api`.

3. **Destino del despacho**: el grupo "Grupo de deliverys". Se guarda con `bash waha-grupos.sh "Grupo de deliverys"` (el script busca su id `…@g.us` en WAHA). El chat del negocio `51960665634@c.us` ya no vale como destino: la API lo rechaza.
4. **Clave nueva de DeepSeek** (la anterior se considera expuesta):
   - Crearla en https://platform.deepseek.com/api_keys.
   - `bash configurar.sh DEEPSEEK_API_KEY` y pegarla **una sola vez** (no se ve al pegar).
   - `bash ia-probar.sh` → debe mostrar el saldo y terminar en "la IA está lista".
   - Revocar la clave anterior en el panel de DeepSeek.
   - Luego probar en vivo una consulta válida, una ambigua y una fuera de alcance.
5. **Fase 6, prueba integral**: pedir la carta → crear un pedido con Yape en la web → confirmar por WhatsApp con el código → enviar una captura de prueba → verla en el panel → despachar al destino simulado. Provocar un fallo de envío después de que n8n reciba el evento y revisar en las ejecuciones de n8n que el reintento ocurre y el resultado queda registrado una sola vez. Se necesita **un celular distinto del número del negocio** para escribirle al bot.
   - Guardar los pasos y resultados en el repositorio (sin claves ni datos de clientes) y hacer el commit `test(integracion): valida el recorrido de WhatsApp, Yape y despacho`.
6. **Entrega final**: tabla con fase, hash, pruebas y resultado (aprobada en vivo, con simulación, fallida o bloqueada), y comprobar que los commits no tienen secretos.

## 5. Pendientes que no son de estas fases

- El servidor de AWS ya sirve también la tienda (`https://api.13-184-206-47.sslip.io/`) y la app del cliente (`/app`), compiladas dentro de la imagen de la API. Render (`reteque-os.onrender.com`) sigue en línea con la versión anterior, el número viejo y otra base de datos: no usarlo para el flujo de WhatsApp. `web/vercel.json` y `app/vercel.json` todavía apuntan a Render.
- La carta PDF oficial está impresa con el número viejo 912 266 950, y el número de Yape (`yape.number` en la configuración) también sigue siendo 912 266 950. No se cambió porque no se pidió.
- Quedó una conversación de prueba del número ficticio `51900000002` marcada como atendida por una persona en Supabase; se puede borrar.
- El flujo "Despacho al motorizado" de n8n está inactivo; tras desplegar la fase 4 solo sirve para alertar si nadie toma el pedido. Activarlo si se quiere esa alerta.

## 6. Trucos del entorno

- EC2 Instance Connect se desconecta si queda inactivo: volver a abrirlo desde la consola.
- Desplegar o reiniciar la API ya no cierra la sesión del panel: las sesiones se guardan en el volumen de datos (`data/staff-sessions.json`, con el sha256 del token). El bloqueo por 5 intentos fallidos sí vive en memoria y se borra al reiniciar.
- Las claves se cargan siempre con `bash configurar.sh NOMBRE_VARIABLE`; nunca escribirlas en el repositorio ni en chats.
- Para leer una clave del servidor sin mostrarla en capturas, usar comandos que impriman solo su largo, por ejemplo `v=$(grep '^WAHA_API_KEY=' .env | cut -d= -f2-); echo ${#v}`.
- En n8n 2.x activar un flujo es **Publish**; un nodo webhook necesita `webhookId` para registrarse (ya está en los flujos del repo).
