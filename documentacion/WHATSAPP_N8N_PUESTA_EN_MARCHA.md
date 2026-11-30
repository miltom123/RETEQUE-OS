# WhatsApp con WAHA y n8n: puesta en marcha

WAHA (WhatsApp HTTP API, edición Core) es la **única** integración de WhatsApp del sistema. Funciona vinculando un número como "dispositivo vinculado" (se escanea un QR una vez), sin cuenta de Meta Business ni plantillas ni ventana de 24 horas.

La API decide y n8n solo redacta: precios, estados y confirmaciones viven en la API. n8n nunca guarda datos del negocio.

```mermaid
sequenceDiagram
    participant C as Cliente
    participant W as WAHA
    participant A as API (RETEQUE-OS)
    participant N as n8n
    C->>A: Arma el pedido en la web (queda "por confirmar", código RTQ-…)
    C->>W: "Hola, quiero confirmar mi pedido RTQ-…"
    W->>A: POST /webhooks/waha (firma HMAC-SHA512, red interna)
    A->>A: Verifica la firma y guarda el mensaje una sola vez
    A->>N: whatsapp.message_received
    N->>A: POST /api/internal/whatsapp/confirm (el pedido pasa a "nuevo")
    N->>A: POST /api/internal/whatsapp/send (idempotencyKey)
    A->>W: POST /api/sendText
    W->>C: "¡Listo, Ana! Pedido RTQ-… por S/ …"
    Note over A,N: Cada cambio de estado en el KDS avisa a n8n (order.status_changed) y n8n pide el aviso al cliente
```

## Qué hace cada pieza

| Pieza | Archivo |
|---|---|
| Webhook de WAHA con firma `X-Webhook-Hmac` (SHA-512), mensajes propios y grupos ignorados | `tools/backend/routes/whatsapp.routes.js`, `tools/backend/whatsapp.js` |
| Confirmación por código, envío idempotente por WAHA, atención humana, estado de la sesión | `tools/backend/whatsapp.js` |
| Conversaciones y mensajes (una sola vez por id) | `tools/backend/repositories/whatsapp.repository.js`, tablas `whatsapp_*` en `supabase/migrations/20261130000000_whatsapp.sql` |
| Flujos de n8n | `automation/n8n/whatsapp-pedidos.workflow.json` (se genera con `generar-whatsapp-pedidos.js`) y `despacho-motorizado.workflow.json` |
| WAHA en el despliegue | `deploy/aws/docker-compose.yml`, `Caddyfile`, `instalar.sh`, `waha-sesion.sh` |
| Pruebas con WAHA y n8n simulados | `tools/test-whatsapp.js` (también corre contra PostgreSQL en `test-postgres.js`) |

## 1. Variables

En el despliegue de AWS las genera `instalar.sh` (`deploy/aws/.env`, permiso 600). Para correr la API a mano, ver `.env.example`.

| Variable | Para qué |
|---|---|
| `WAHA_URL` | Dirección de WAHA vista desde la API (`http://waha:3000` en Docker) |
| `WAHA_API_KEY` | Clave de WAHA (cabecera `X-Api-Key`); la usan la API y el flujo de despacho |
| `WAHA_SESSION` | Nombre de la sesión (`default`) |
| `WAHA_HOOK_HMAC_KEY` | Firma de cada aviso de WAHA a la API; en WAHA es `WHATSAPP_HOOK_HMAC_KEY` |
| `WAHA_DASHBOARD_USERNAME` y `WAHA_DASHBOARD_PASSWORD` | Acceso al panel de WAHA, donde se escanea el QR |
| `WAHA_GROUP_CHAT_ID` | Opcional: grupo de motorizados (termina en `@g.us`), para el flujo de despacho |
| `RTQ_N8N_WHATSAPP_URL` y `RTQ_N8N_TOKEN` | Webhook del flujo de pedidos y token compartido con n8n |

## 2. Vincular el número (una sola vez)

1. Ejecutar `bash /opt/reteque-os/deploy/aws/waha-sesion.sh`. Revisa la sesión `default`: si ya existe no la toca; si no, la crea.
2. Abrir `https://<WAHA_HOST>/dashboard` (usuario y contraseña de WAHA).
3. En la sesión `default` pulsar **Start** y escanear el QR desde el celular del negocio: WhatsApp → Ajustes → Dispositivos vinculados → Vincular un dispositivo.
4. Volver a ejecutar `waha-sesion.sh`: debe decir `WORKING`. La sesión queda guardada en el volumen `waha-sessions` y sobrevive a reinicios.

La API también responde `GET /api/internal/whatsapp/status` (con `x-rtq-token`) con el estado de la sesión.

## 3. n8n

1. Abrir el editor de n8n y crear el usuario dueño.
2. Activar "RETEQUE-OS · Pedidos por WhatsApp" (y el de despacho si se usa). Si no se importaron solos: menú → Import from file con los JSON de `automation/n8n/`.
3. El flujo usa `$env.RTQ_API_URL` y `$env.RTQ_N8N_TOKEN` (y el despacho también `WAHA_*`); el compose ya las define.
4. El nodo "Enviar por WhatsApp" reintenta 3 veces con la misma `idempotencyKey`: un reintento nunca manda dos veces el mismo mensaje.

## 4. Duplicados, reintentos y mensajes propios

- WAHA reintenta los avisos (política exponencial, 8 intentos): la API guarda cada id de mensaje una sola vez.
- Si n8n no responde, la API contesta 500 para que WAHA reintente y el mensaje se procesa entonces; confirmar el pedido y enviar son idempotentes.
- Los mensajes que envía el propio número (`fromMe`), los grupos, estados y canales se ignoran: no hay bucles ni pedidos duplicados.
- Si WAHA no responde o la sesión no está vinculada, el envío da error 502 y n8n lo reintenta; nada queda registrado como enviado.
- Si el remitente llega como `@lid`, la API busca su celular en WAHA (`GET /api/{session}/lids/{lid}`); si no se conoce, el mensaje se ignora con un aviso en el registro.

## 5. Límites conocidos

- WAHA no es la API oficial de WhatsApp: usa el protocolo de WhatsApp Web. Hay riesgo de bloqueo del número si se envían mensajes masivos o no solicitados. Este sistema solo responde a clientes que escribieron primero y avisa de sus propios pedidos.
- No se probó contra WAHA ni n8n reales: las pruebas usan servidores simulados con la forma documentada de los eventos. La prueba con un número real queda pendiente de vincular el QR.
- La forma exacta de la respuesta de `/api/sendText` y del campo del celular en los `@lid` depende del motor (NOWEB); la API tolera la ausencia de ambos.
