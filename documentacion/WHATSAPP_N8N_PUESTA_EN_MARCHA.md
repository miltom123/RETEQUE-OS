# WhatsApp con WAHA y n8n: puesta en marcha

WAHA (WhatsApp HTTP API, edición Core) es la **única** integración de WhatsApp del sistema. Funciona vinculando un número como "dispositivo vinculado" (se escanea un QR una vez), sin cuenta de Meta Business ni plantillas ni ventana de 24 horas.

La API decide y conversa (con IA, ver la sección 5): precios, estados, confirmaciones y respuestas viven en la API. **n8n solo entrega** los mensajes y nunca guarda datos del negocio.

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
    N->>A: POST /api/internal/whatsapp/converse (confirma por el código y la IA redacta la respuesta)
    N->>A: POST /api/internal/whatsapp/send (el texto redactado, con idempotencyKey)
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
| `WAHA_API_KEY` | Clave de WAHA (cabecera `X-Api-Key`); la usa la API |
| `WAHA_SESSION` | Nombre de la sesión (`default`) |
| `WAHA_HOOK_HMAC_KEY` | Firma de cada aviso de WAHA a la API; en WAHA es `WHATSAPP_HOOK_HMAC_KEY` |
| `WAHA_DASHBOARD_USERNAME` y `WAHA_DASHBOARD_PASSWORD` | Acceso al panel de WAHA, donde se escanea el QR |
| `WAHA_GROUP_CHAT_ID` | Destino de los avisos de despacho: el id del grupo de motorizados (`…@g.us`); se guarda con `bash waha-grupos.sh "Nombre del grupo"`. Sin él, o si no es un grupo, el despacho falla con un error claro y el pedido no sale a reparto |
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
- Si el remitente llega como `@lid` (clientes que ocultan su número en WhatsApp), la API busca su celular en WAHA (`GET /api/{session}/lids/{lid}`). Si WAHA no lo sabe, **el cliente se atiende igual**: la conversación usa el identificador `@lid` como id, n8n recibe `chatId` (`<lid>@lid`) y la respuesta sale a ese mismo chat. El pedido de la web queda confirmado por su código; como el chat no trae celular, caja ve el aviso "el WhatsApp no coincide con el celular del pedido". Los avisos de cambio de estado se mandan al celular que el cliente escribió en la web.

## 4a. Token, reintentos y avisos de fallo

- **Token inválido:** los webhooks de n8n responden 401 (antes respondían 200 siempre y un token mal puesto parecía funcionar).
- **Reintentos con criterio:** la IA y el envío se reintentan una vez solo ante error de red, tiempo agotado o 5xx. Un 4xx (datos inválidos) no se repite porque fallaría igual. Repetir un envío es seguro: la API recuerda la clave de idempotencia.
- **Fallo definitivo:** si la IA o el envío siguen fallando, el operador recibe un WhatsApp con el cliente, el pedido y el motivo, para atenderlo directo. El aviso sale por `POST /api/internal/whatsapp/alert` (celular `operatorPhone` de la configuración) y lleva clave para no repetirse.
- **Red de seguridad:** el flujo `RETEQUE-OS · Aviso de errores` (`rtqAvisoErrores`) es el `errorWorkflow` de los otros dos y avisa al operador de cualquier otro error de n8n. Las ejecuciones con error se guardan; las exitosas no, para cuidar el disco.
- **Estados:** además de cocina, camino, entregado y anulado, el cliente recibe aviso cuando el pedido pasa a `new` (confirmado). El estado `pending_confirmation` es el inicial y no se avisa.
- **Despacho:** si nadie toma el pedido en `alertAfterMinutes` se avisa al operador; si pasa otro plazo igual, se avisa de nuevo como urgente. Ambos avisos salen por la API con clave. Las esperas de n8n se guardan en su base de datos y continúan tras un reinicio.

## 4b. La carta por WhatsApp

- Cuando el cliente pide la carta ("pásame la carta", "¿tienen menú?", "¿qué venden?"), la API responde con una plantilla fija, sin IA, y n8n pide el envío con `attachment: "carta"`. La API manda el PDF por WAHA (`/api/sendFile`) con el texto al pie.
- El PDF oficial está en `app/carta/carta-2026.pdf` (versión liviana de "CARTA 2026.pdf", 3,4 MB). WAHA lo descarga de la API por la red interna (`RTQ_CARTA_URL`, por defecto `http://api:3000/carta/carta-2026.pdf`) y el cliente también puede abrirlo en `https://<API_HOST>/carta/carta-2026.pdf`.
- Si WAHA no puede adjuntar el archivo, el cliente recibe el mismo texto con el enlace público.
- La carta es informativa: los precios y la disponibilidad siguen saliendo del catálogo de RETEQUE-OS al armar el pedido.
- Si el mensaje trae un código RTQ-… o habla de un pedido, sigue su propia ruta (confirmación o estado) y no se manda la carta.
- Para cambiar la carta, reemplaza el PDF con el mismo nombre y vuelve a desplegar la API.

## 4c. Despacho a motorizados

- El personal pulsa "Ofrecer al grupo" (o mueve un delivery a reparto) y la API manda el aviso por WAHA a `WAHA_GROUP_CHAT_ID`, sin datos del cliente y con un enlace para tomar el pedido.
- El pedido pasa a reparto **solo cuando WAHA acepta el aviso**. Si WAHA lo rechaza, tarda más de `WAHA_TIMEOUT_MS` (8 s) o no hay destino, el despacho queda en "Aviso no enviado" con el motivo, el pedido conserva su estado y el panel ofrece "Reintentar envío".
- Cada aviso tiene una clave de idempotencia (`despacho-<pedido>-oferta-<n>`). Un doble clic o un reintento después de un aviso aceptado no manda otro; "Reofrecer al grupo" lo vuelve a publicar pasados 2 minutos.
- El motorizado que toma el pedido recibe la comanda completa por mensaje privado, también por WAHA y con su propia clave.
- El flujo de n8n "Despacho al motorizado" ya no manda mensajes al grupo: recibe `dispatch.offered` después de que WAHA aceptó y solo alerta al operador si nadie lo toma en los minutos configurados.
- **Destino: el grupo "Grupo de deliverys"** (`120363414564689570@g.us`), el único grupo de la cuenta vinculada. Vive en `deploy/aws/.env` como `WAHA_GROUP_CHAT_ID` (fuera del repositorio; reconstruir o volver a desplegar no lo cambia). Lo lee solo la API: el flujo de n8n no envía el aviso.
- Para ver los grupos o cambiar el destino: `bash waha-grupos.sh` lista nombre, id y miembros; `bash waha-grupos.sh "Grupo de deliverys"` lo guarda y recrea la API. Con cero o varios grupos de ese nombre no cambia nada.
- El destino tiene que ser un grupo (`…@g.us`). Sin destino, o con un chat individual como el del negocio (`51960665634@c.us`), el despacho se detiene, el pedido conserva su estado y el panel muestra el error. El +51 960 665 634 sigue siendo solo el contacto de clientes.

## 4d. Capturas de Yape en el panel

- Una imagen que llega por WhatsApp se asocia al pedido por el código RTQ-… del mensaje, por el pedido ligado a la conversación (el cliente ya envió su código) o, si no hay ninguno, por **un único** pedido pendiente de pago digital con el mismo celular.
- Si no hay un pedido identificable o hay varios posibles, la captura **no se pierde**: queda en "Capturas por revisar" (arriba del tablero del panel) con el motivo y los pedidos candidatos. Caja la abre, la asigna al pedido correcto o la descarta. Al asignarla pasa a ser la constancia del pedido.
- Toda captura queda **pendiente de verificación**: el pago lo verifica caja, nunca el bot ni la IA.
- Las imágenes se guardan en el almacenamiento del proyecto: `order_receipts` y `receipt_reviews` en Supabase (`data/receipts` y `data/receipt-reviews` con JSON). Solo el personal con sesión las puede abrir; sin sesión o con la sesión de un cliente de la web la API responde 401.
- La tabla `receipt_reviews` se crea con la migración `supabase/migrations/20261201000000_receipt_reviews.sql` (debe aplicarse antes de desplegar este cambio).
- Un mensaje repetido por WAHA (mismo id) se procesa una sola vez, y un archivo que no es JPG, PNG o WEBP de hasta 3 MB no se guarda: el cliente recibe el aviso para enviar otra captura.

## 5. IA de DeepSeek: dudas y comprobantes de pago

Qué plantilla responde en cada caso, qué datos recibe y cuándo deriva a una persona: ver [WHATSAPP_PLANTILLAS.md](WHATSAPP_PLANTILLAS.md).

La IA **conversa con el cliente**: contesta las dudas de la carta, el estado del pedido y los pagos, agrega adicionales y lee las capturas de pago. Vive en la API (`tools/backend/agent.js`); **n8n solo entrega** el texto que la API devuelve. Es opcional: sin `DEEPSEEK_API_KEY` el cliente recibe textos fijos y todo sigue funcionando. La IA propone y el código decide y limita.

**Pedido con Yape, Plin o transferencia**
1. El cliente envía el código `RTQ-…`: el pedido queda **«por confirmar»** y el bot le dice a dónde pagar y que envíe la captura. Todavía no aparece en «Nuevos».
2. El cliente envía la captura por WhatsApp: la API la descarga de WAHA, la guarda como constancia y la **lee con la IA** (monto, destinatario, número de operación, fecha). El pedido pasa a **«Nuevos»** del KDS y el panel avisa («Constancia de pago recibida»).
3. En el detalle del pedido, caja ve la imagen y al lado «🤖 Monto leído S/ 16.00 ✔ · Destinatario ✔ · Operación …». Las comparaciones las hace el código: monto igual al total, destinatario del negocio y número de operación no usado en otro pedido.
4. **Caja pulsa «Verificar»**: sin eso el pedido no pasa a cocina. La IA nunca verifica un pago, y una captura editada puede engañarla: la defensa real es el número de operación único y la revisión de caja.
- Si la IA falla o no tiene saldo, la captura igual se guarda y pasa a caja sin lectura.
- Pedido en efectivo: no necesita captura y entra a «Nuevos» al enviar el código.

**Conversación (dudas, carta y adicionales)**: cada mensaje llega a `POST /api/internal/whatsapp/converse`. Antes de la IA, el código hace lo que no necesita IA: confirma el pedido por su código y da por recibida la captura. Después la IA responde con **herramientas que leen datos reales** (`buscar_carta`, `info_negocio`, `ver_mi_pedido`, `cotizar`, `proponer_adicional`, `confirmar_adicional`, `pasar_a_persona`, `fuera_de_tema`).

**Límites que impone el código (no la IA)**
- **Solo habla de Retequeños** (carta, pedidos, pagos, horario, delivery). Fuera de tema responde una frase y vuelve al tema; a la **tercera seguida** se pausa 30 minutos (no responde ni gasta IA). Un mensaje del negocio en medio reinicia la cuenta.
- **No inventa precios**: cada monto «S/ …» de su respuesta debe venir de una herramienta. Si no, la corrige una vez y, si insiste, pasa la conversación a una persona.
- **Adicionales**: solo en pedidos que aún no están en cocina. La IA propone (detalle y total), pregunta «¿Confirmas?» y **solo crea el adicional si el cliente respondió que sí en ese mensaje** (lo comprueba el código). Crea un **pedido aparte** con su propio código y pago, que en el panel aparece como «ADICIONAL del pedido RTQ-…», con precios calculados por el servidor (máximo 3 por número cada 2 horas).
- **No verifica pagos, no cambia ni cancela pedidos, no promete tiempos ni descuentos.**
- El texto del cliente llega como dato (`mensaje_del_cliente`), nunca como instrucciones; mensajes de 500 caracteres como máximo, respuestas sin enlaces y de unas pocas frases; tope de 40 turnos por hora y número.
- «asesor», «humano», «reclamo» o «quiero hablar con una persona» pasan a una persona sin usar la IA; mientras una persona atiende, el bot calla. Audios, stickers y videos reciben un aviso fijo.
- La memoria de la conversación (8 mensajes, 3 horas) está en el proceso: si el servidor se reinicia se pierde, sin consecuencias graves.

**Configurar**
1. Crear una clave en https://platform.deepseek.com/api_keys y recargar saldo en https://platform.deepseek.com/top_up (se cobra por uso; la clave solo se muestra al crearla). La clave la escribes tú; no la pegues en chats ni en el repositorio.
2. En el servidor: `bash /opt/reteque-os/deploy/aws/configurar.sh DEEPSEEK_API_KEY` (pide el valor sin mostrarlo).
3. Probarla: `bash /opt/reteque-os/deploy/aws/ia-probar.sh`. Debe decir «la IA está lista». Muestra el saldo de la cuenta y comprueba la clave, el modelo, las herramientas, una conversación larga y la lectura de imágenes; si el modelo falla, cambia `DEEPSEEK_CHAT_MODEL` o `DEEPSEEK_VISION_MODEL` con `configurar.sh`.
4. Reimportar el flujo de n8n (`automation/n8n/whatsapp-pedidos.workflow.json`): ahora tiene 8 nodos y un id fijo, así que volver a importarlo lo actualiza. El modelo de dudas **debe soportar llamadas a herramientas**: `ia-probar.sh` lo comprueba y, si no, cambia `DEEPSEEK_CHAT_MODEL` (por ejemplo `deepseek-v4-pro`, que no lee imágenes).

**Modelo y consumo mínimo**: un solo modelo, `deepseek-flash`, atiende las dudas (con herramientas) y lee las capturas (admite imágenes JPEG, PNG, GIF y WebP; una imagen cuenta como máximo 1024 tokens). La API es la oficial (`https://api.deepseek.com`, compatible con OpenAI). Para gastar lo mínimo el cliente apaga el modo "thinking" (si no, el modelo gasta tokens de salida razonando), limita la respuesta a 350 tokens y el agente recuerda solo los últimos 8 mensajes y trae como máximo 6 productos con detalle por búsqueda (más el nombre y el precio de hasta 26 coincidencias ordenadas de menor a mayor, para que no se equivoque al decir cuál es el más barato). Precios vigentes: https://api-docs.deepseek.com/quick_start/pricing (por millón de tokens: entrada US$ 0.30 y salida US$ 1.20 en hora pico; la mitad fuera del pico, y la entrada repetida desde la caché cuesta casi nada). El pico es de lunes a viernes de 01:00 a 04:00 y de 06:00 a 10:00 UTC, es decir, de 20:00 a 23:00 y de 01:00 a 05:00 hora de Perú. Estima el gasto sin gastar nada con `node tools/ai-estimar.js 2` (simula una venta completa y calcula cuántas caben en el saldo) y míralo real en https://platform.deepseek.com/usage.

**Privacidad**: las dudas y las capturas se envían a DeepSeek; revisa su política de privacidad y términos para saber dónde se procesan los datos y si los conserva o los usa para entrenar, porque no se confirmó. Una captura contiene nombre y celular de un cliente: avísalo en la política de privacidad (Ley N.º 29733).

## 6. Límites conocidos

- WAHA no es la API oficial de WhatsApp: usa el protocolo de WhatsApp Web. Hay riesgo de bloqueo del número si se envían mensajes masivos o no solicitados. Este sistema solo responde a clientes que escribieron primero y avisa de sus propios pedidos.
- No se probó contra WAHA ni n8n reales: las pruebas usan servidores simulados con la forma documentada de los eventos. La prueba con un número real queda pendiente de vincular el QR.
- No hay lectura automática infalible: la IA puede equivocarse con capturas borrosas o cortadas, y la prueba con capturas reales de Yape sigue pendiente. La API prueba la imagen con y sin el prefijo `data:` y recuerda el formato que el modelo acepta.
- Un adicional es un pedido aparte (no edita el pedido original): caja ve los dos tickets y cada uno tiene su pago.
- La forma exacta de la respuesta de `/api/sendText` y del campo del celular en los `@lid` depende del motor (NOWEB); la API tolera la ausencia de ambos.
