# Validación del despacho a motorizados y de los comprobantes por WhatsApp

Registro de las pruebas del 30 de noviembre de 2026 sobre el servidor de AWS. Solo usa pedidos ficticios marcados "PRUEBA NO DESPACHAR". No contiene claves, celulares de clientes ni adjuntos.

## Qué estaba corriendo

| Elemento | Valor |
|---|---|
| Rama y versión desplegada | `despliegue-aws`, commit `3a9238b` |
| Sesión de WAHA | `default`, en `WORKING`, vinculada al número del negocio |
| Quién envía el aviso de despacho | La API, directo por WAHA (`tools/backend/dispatch.js`) |
| Flujos de n8n | Activo: `rtqPedidosWhatsapp`. Inactivo: `rtqDespachoMotorizado` (solo alerta al operador si nadie toma el pedido) |
| Destino del despacho | Grupo "Grupo de deliverys", `120363414564689570@g.us` (`WAHA_GROUP_CHAT_ID` en `deploy/aws/.env`) |

## Fase 2 — Despacho desde el panel

### Pasos para repetirla

1. Crear un pedido de delivery con el nombre `PRUEBA NO DESPACHAR` y un celular que **no exista en WhatsApp**. Comprobarlo antes con WAHA: `GET /api/contacts/check-exists?phone=51…&session=default` debe responder `numberExists: false`.
2. Confirmarlo con su código (como lo haría el cliente por WhatsApp): pasa a "Nuevos".
3. En el panel, "Pedidos KDS": pulsar **Aceptar** (pasa a "En cocina") y luego **Pasar a delivery**.
4. Abrir el detalle del pedido y leer la sección "Despacho al motorizado".
5. Pulsar dos veces seguidas **Reofrecer al grupo** antes de que pasen dos minutos.
6. Comprobar en el servidor el estado del despacho y los mensajes del grupo en WAHA (`GET /api/default/chats/<grupo>/messages`).
7. Anular el pedido de prueba al terminar.

### Resultado en vivo

| Punto del recorrido | Observado |
|---|---|
| Código de prueba | `RTQ-23CB01C002F9` |
| Panel | Tras "Pasar a delivery" el pedido pasó a "En camino / Delivery". Detalle: "Ofrecido al grupo de motorizados a las 05:08 p. m.; esperando que alguien lo tome" |
| API | Pedido en `delivery`; despacho `offered`, `notify: sent`, 1 intento, clave `despacho-RTQ-23CB01C002F9-oferta-1`, sin error |
| Ejecución de n8n | Ninguna, por diseño: el aviso no pasa por n8n y el flujo de alerta está inactivo |
| WAHA | Un mensaje en el grupo, enviado por la cuenta del negocio, id `true_120363414564689570@g.us_3EB0F52163A2441630B7DF` |
| Texto del aviso | "🧪 PRUEBA — NO DESPACHAR. 🛵 Pedido RTQ-23CB01C002F9 listo para despacho (Cobrar S/ 4.00 (Efectivo)). ¿Quién lo toma?" más el enlace para tomarlo. Sin datos del cliente |
| Doble clic en "Reofrecer al grupo" | El panel respondió "El aviso de RTQ-23CB01C002F9 ya estaba enviado: no se repitió". WAHA siguió con un solo mensaje en el grupo |

El panel mostró "ofrecido" solo después de que WAHA aceptó el mensaje: el pedido cambia a reparto cuando `dispatcher.offer` devuelve aceptado, no antes.

### Lo que quedó solo simulado

Forzar un rechazo o un timeout de WAHA en producción dejaría sin WhatsApp a los clientes reales, así que esos casos se cubren con WAHA simulado en `tools/test-despacho.js`:

| Caso | Prueba | Resultado |
|---|---|---|
| Rechazo de WAHA | Caso 2 | El despacho queda `failed` con el error, el pedido sigue en cocina y el panel permite reintentar |
| Reintento tras el rechazo | Caso 3 | Usa la misma clave de idempotencia: se envía una vez y el pedido pasa a reparto |
| Timeout de WAHA | Caso 4 | Queda `failed` y el pedido sigue en cocina. Si el primer intento sí llegó a WAHA, el reintento con la misma clave no lo duplica |
| Doble clic simultáneo | Caso 5 | Un solo aviso |
| Destino ausente o chat individual | Casos 6 y 6b | Error visible, pedido en cocina y ningún mensaje hacia WAHA |
| Aviso de un pedido de prueba | Caso 1 | Sale con "🧪 PRUEBA — NO DESPACHAR." al inicio |

Envío incierto: mientras el aviso está en curso el despacho queda `sending`. Para reconciliarlo antes de reenviar se mira el registro del envío por su clave (`despacho-<pedido>-oferta-<n>`) y los mensajes del grupo en WAHA; reintentar con la misma clave nunca manda dos veces.

### Incidencia de la prueba

Al aceptar y despachar desde el panel, el sistema envía al cliente los avisos "ya está en cocina" y "va en camino". El celular de prueba elegido parecía ficticio pero existía en WhatsApp, así que un tercero recibió esos dos mensajes. Por eso el paso 1 exige comprobar antes que el número no exista. El pedido se anuló sin más avisos.

### Confirmación en el grupo

Un miembro del grupo confirmó con una captura de WhatsApp Web que el aviso aparece en "Grupo de deliverys" a las 17:08, enviado por la cuenta del negocio, con la vista previa "Tomar pedido RTQ-23CB01C002F9" y el texto que empieza con "🧪 PRUEBA — NO DESPACHAR". WAHA lo seguía reportando con acuse `PENDING`: ese acuse no sirve para saber si un mensaje de grupo llegó.

Con esto la fase queda cerrada: el aviso se ve en el grupo correcto y el panel refleja el resultado real.
