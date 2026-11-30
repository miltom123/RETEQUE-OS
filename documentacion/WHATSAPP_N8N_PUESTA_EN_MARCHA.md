# Pedidos por WhatsApp con n8n: puesta en marcha

Qué hace: el cliente arma su pedido en la web, recibe un código `RTQ-…` y lo envía por WhatsApp. El mensaje llega a la API, que lo guarda y avisa a n8n; n8n confirma el pedido con la API (pasa de "por confirmar" a "nuevo" en el KDS) y le responde al cliente. Después, cada cambio de estado en el panel (cocina, en camino, entregado, anulado) le llega al cliente por WhatsApp.

La API decide y n8n solo redacta: precios, estados y la regla de las 24 horas viven en la API. n8n nunca llama a Meta directamente.

```mermaid
sequenceDiagram
    participant C as Cliente
    participant M as Meta (WhatsApp)
    participant A as API RETEQUE-OS
    participant N as n8n
    C->>M: "Quiero confirmar mi pedido RTQ-…"
    M->>A: POST /webhooks/whatsapp (firmado)
    A->>A: verifica firma, guarda el mensaje una sola vez
    A->>N: whatsapp.message_received (con orderCode)
    N->>A: POST /api/internal/whatsapp/confirm
    A->>A: pedido → "nuevo"
    N->>A: POST /api/internal/whatsapp/send (texto)
    A->>M: envía el mensaje
    M->>C: "¡Listo! Pedido RTQ-… por S/ …"
    Note over A,N: Luego, cada cambio de estado del panel → order.status_changed → n8n → send
```

## Lo que ya está en el código

| Pieza | Dónde |
|---|---|
| Webhook de Meta con verificación de firma `X-Hub-Signature-256` | `tools/backend/routes/whatsapp.routes.js` |
| Confirmación por código, envío con ventana de 24 h, plantillas, atención humana | `tools/backend/whatsapp.js` |
| Conversaciones y mensajes (JSON o PostgreSQL) | `tools/backend/repositories/whatsapp.repository.js`, migración `20261130000000_whatsapp.sql` |
| Flujo de n8n para importar | `automation/n8n/whatsapp-pedidos.workflow.json` (se genera con `generar-whatsapp-pedidos.js`) |
| Pruebas con Meta y n8n simulados | `tools/test-whatsapp.js` (también corre contra PostgreSQL en `test-postgres.js`) |

## 1. Meta (lo hace el propietario)

1. En business.facebook.com, crear o usar la cuenta de Meta Business de Retequeños.
2. En developers.facebook.com, crear una app de tipo **Business** y agregarle el producto **WhatsApp**.
3. Decidir el número. El 51 912 266 950 hoy está en la app de WhatsApp: confirmar en WhatsApp Manager si se puede conectar en modalidad de coexistencia o si hace falta otro número. Anotar el **Phone number ID** (no es el número).
4. Crear un **usuario del sistema** en la configuración del negocio, darle la app y el permiso `whatsapp_business_messaging`, y generar un **token permanente**.
5. En Billing Hub, agregar un **método de pago**. Desde el 1 de octubre de 2026 cada número tiene 1.000 mensajes de servicio gratis al mes; sin método de pago, al pasar ese límite los mensajes dejan de salir.
6. Crear la plantilla de utilidad `rtq_estado_pedido` (idioma español) para los avisos que salen después de 24 horas sin mensajes del cliente. Cuerpo sugerido, con dos variables:
   `Hola, tu pedido {{1}} {{2}}. Gracias por elegir Retequeños.`
   Mientras no esté aprobada, los avisos fuera de las 24 horas no salen (la API responde que la ventana está cerrada).

## 2. Variables de la API

En el servidor donde corre la API (Render hoy, la VPS después):

| Variable | Valor |
|---|---|
| `META_APP_SECRET` | App Secret (App settings → Basic) |
| `META_WEBHOOK_VERIFY_TOKEN` | un texto largo que inventes; se repite en el paso 3 |
| `META_ACCESS_TOKEN` | token permanente del usuario del sistema |
| `META_PHONE_NUMBER_ID` | Phone number ID |
| `RTQ_N8N_WHATSAPP_URL` | URL del webhook del flujo en n8n (`…/webhook/rtq-whatsapp`) |
| `RTQ_N8N_TOKEN` | el mismo secreto que ya usa el despacho (32 caracteres o más) |

## 3. Webhook en Meta

En la app, WhatsApp → Configuration → Webhook:
- Callback URL: `https://<dominio-de-la-api>/webhooks/whatsapp` (directo a la API, no por Vercel).
- Verify token: el mismo `META_WEBHOOK_VERIFY_TOKEN`.
- Suscribirse al campo **messages**.

Meta llama una vez con `hub.challenge`; si la API responde con el mismo número, queda verificado.

## 4. n8n

1. Variables de entorno de n8n: `RTQ_API_URL` (dirección de la API, por ejemplo `http://api:3000` dentro de Docker), `RTQ_N8N_TOKEN` (el mismo de la API), `WHATSAPP_TEMPLATE_ESTADO` (opcional, `rtq_estado_pedido` por defecto) y `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` para que los nodos lean esas variables.
2. Importar `automation/n8n/whatsapp-pedidos.workflow.json` y activarlo.
3. El flujo:
   - **Mensaje con código RTQ-…** → confirma el pedido y responde con el resumen, el total y, si paga por Yape o Plin, el número para pagar.
   - **"asesor", "persona"…** → pausa el bot para esa conversación y avisa que lo atiende una persona.
   - **Otro texto** → explica cómo pedir por la web.
   - **Cambio de estado** → avisa "en cocina", "va en camino", "entregado o listo para recoger" o "anulado". Dentro de las 24 horas va como texto; fuera, con la plantilla.
   - Si la conversación está con una persona, el bot no responde.

## 5. Prueba de punta a punta

1. Hacer un pedido en la web y enviar el mensaje de WhatsApp que se abre.
2. En el panel, el pedido debe pasar solo de "Por confirmar" a "Nuevos", y el cliente recibe la confirmación.
3. Pasarlo a cocina: el cliente recibe "ya está en cocina".
4. Escribir "asesor": el bot deja de responder en esa conversación.

## Lo que todavía no hace

- Las capturas de Yape o Plin enviadas por WhatsApp no se descargan todavía: el cliente las sube desde el enlace de la web (constancia) o caja las revisa en WhatsApp.
- No hay bandeja de conversaciones en el panel; las pausas de atención humana se quitan llamando a `/api/internal/whatsapp/handoff` con `active: false`.
- El despacho a motorizados (`despacho-motorizado.workflow.json`) sigue enviando por su propia pasarela (`WHATSAPP_API_URL`); se puede pasar a `/api/internal/whatsapp/send` más adelante.
- No se probó contra Meta ni contra un n8n real: las pruebas usan servidores simulados.
