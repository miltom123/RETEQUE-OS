# Plantillas y respuestas del bot de WhatsApp

El bot responde con **plantillas fijas** cuando la respuesta no necesita interpretación (carta, confirmación, estados, comprobantes, atención humana) y con **DeepSeek** para preguntas abiertas. Los precios, montos, estados y decisiones de pago siempre salen de la API; el modelo solo redacta con datos que le devuelven las herramientas.

El código está en `tools/backend/agent.js` (plantillas de conversación), `tools/backend/whatsapp.js` (confirmación y comprobantes) y en el nodo "Redactar estado" del flujo de n8n (`automation/n8n/generar-whatsapp-pedidos.js`).

## Orden en que se decide cada mensaje

1. Atención humana vigente (hasta 30 minutos desde que se registró) → el bot no responde. Al vencer, el siguiente mensaje se procesa solo.
2. Conversación pausada por temas ajenos (3 seguidas) → no responde durante 30 minutos.
3. Audio, sticker o video → aviso fijo.
4. Pide explícitamente una persona ("asesor", "quiero hablar con una persona", "quiero poner un reclamo") → atención humana. Los demás casos (un reclamo dicho con otras palabras, "¿puedo hablar con alguien?") los decide la IA por contexto; preguntar cómo contactar a un asesor o tener una duda no pausa.
5. Pide la carta (sin código ni captura) → carta.
6. Trae un código RTQ-… → confirmación; trae una imagen → comprobante.
7. El resto lo contesta DeepSeek con herramientas. Si DeepSeek falla, plantilla de respaldo.

## Plantillas

| Plantilla | Cuándo se activa | Datos que recibe | Respuesta | Deriva a asesor |
|---|---|---|---|---|
| Carta | "pásame la carta", "¿tienen menú?", "¿qué venden?", "catálogo" (sin código ni captura y sin hablar de un pedido) | Ninguno | "¡Con mucho gusto! Aquí tienes nuestra carta 2026…" con el PDF oficial adjunto; si WAHA no puede adjuntarlo, el enlace público | No |
| Ayuda | El cliente saluda o pregunta algo y la IA está apagada o falla, sin pedido ligado | Ninguno | Saluda, agradece por escribir, explica cómo pedir en la web y enviar el código RTQ-…; ofrece escribir "asesor" | Ofrece la opción |
| Confirmación | Mensaje con un código RTQ-… válido | Código, total, forma de pago, nombre de pila, productos y (si es Yape/Plin) número y titular de Yape | "¡Listo, Ana! Pedido RTQ-… por S/ …" o, si falta el pago digital, a dónde pagar y que envíe la captura | No |
| Código no válido | Código que no existe, anulado o vencido | Código | Pide revisar el código o hacer un pedido nuevo | Si la IA lo decide (no puede resolverlo) |
| Estados del pedido | Caja mueve el pedido a cocina, reparto, entregado o anulado | Código, estado y modalidad | "Tu pedido RTQ-… ya está en cocina", "…va en camino", "…fue entregado / está listo para recoger", "…fue anulado" | No |
| Comprobante recibido | Imagen de un pedido con Yape, Plin, transferencia o "Por coordinar", que la IA reconoce como comprobante y cuyo monto y fecha coinciden con el pedido | Código, total, monto y fecha leídos | "Recibimos tu captura… caja la revisa". Caja sigue verificando el pago | No |
| Comprobante rechazado | La IA leyó la imagen y no es un comprobante, no se leen el monto y la fecha, el monto no es el del pedido, la fecha es anterior al pedido o la operación ya está en otro pedido | Código, total, monto y fecha leídos | Texto fijo con el motivo concreto ("Ese comprobante es por S/ 68.00 y tu pedido RTQ-… es de S/ 32.90…"). No se guarda ni llega a caja; el pedido sigue esperando | Ofrece la opción (no pausa) |
| Comprobante sin pedido | Imagen sin código y sin pedido identificable | Ninguno | Pide hacer el pedido en la web y enviar el código con la captura | No |
| Comprobante en pedido cerrado, en efectivo o ya verificado | Imagen para un pedido que no la necesita | Código y forma de pago | Explica por qué no hace falta | No |
| Pago pendiente | La respuesta de la IA afirma que un pago está aprobado o verificado y caja aún no lo verificó | Estado de verificación del pedido | "Tu captura queda pendiente de revisión: caja verifica el pago…" | No |
| Monto no verificado | La IA da un monto que no devolvió ninguna herramienta, dos veces | Ninguno | "No pude confirmar ese precio exacto. Lo encuentras en la carta y en la web; si prefieres que lo revise una persona, escribe *asesor*." | Ofrece la opción (no pausa) |
| Dato no disponible | La IA dice que pasó la consulta al equipo o que "en breve te responden" sin haber registrado la derivación, dos veces | Ninguno | "No tengo ese dato confirmado. Si quieres que el equipo lo revise, escribe *asesor*. También puedo ayudarte con la carta o las promociones." | Ofrece la opción (no pausa) |
| Gluten y alérgenos | La IA afirma que algo es apto, que contiene o no contiene gluten, o que sirve para celíacos (la carta no trae ese dato), dos veces | Ninguno | "No tengo confirmado si nuestros productos contienen gluten u otros alérgenos. Si quieres que el equipo revise los ingredientes, escribe *asesor*…" | Ofrece la opción (no pausa) |
| Fuera de tema | La IA marca el mensaje como ajeno al negocio | Ninguno | Una frase que vuelve a la carta, los pedidos y los pagos; a la tercera seguida, pausa de 30 minutos | No |
| Atención humana | El cliente pide hablar con una persona o presenta un reclamo claro | Ninguno | "Dejé registrada tu solicitud para que una persona del equipo pueda revisar esta conversación." Se dice una sola vez; el bot calla 30 minutos en ese chat y después vuelve a responder solo | Sí |
| Límite de uso | Más de 40 turnos por hora desde un número | Ninguno | Un aviso único y ofrece "asesor" | Ofrece la opción |
| Formato no soportado | Audio, sticker o video | Ninguno | "Por ahora solo puedo leer mensajes de texto y capturas de pago…" | No |
| Respaldo (IA caída) | Clave inválida, límite de DeepSeek, timeout o error | Lo mismo que la plantilla que aplique | La confirmación o el comprobante si los hubo; si no, Ayuda o "tu pedido RTQ-… está registrado" | Ofrece la opción |

## Dudas sin respuesta, recomendaciones y atención humana

- **Que falte un dato no pausa la conversación.** El bot dice que no lo tiene confirmado, ofrece escribir "asesor" y sigue respondiendo lo demás. Si el cliente pregunta dos cosas, responde la que sí puede verificar.
- **Ingredientes y alérgenos.** Solo dice lo que trae la descripción del producto en la carta. La carta no guarda gluten, alérgenos ni contaminación cruzada, así que nunca presenta un producto como apto.
- **Recomendaciones.** Consulta la carta y recomienda una o dos opciones disponibles, con lo que incluyen, su precio y por qué encajan. Usa lo que el cliente ya dijo (cuántos son, presupuesto). Con presupuesto, la búsqueda devuelve solo lo disponible que entra; si nada entra, devuelve la alternativa más cercana con su precio real. El único enlace que puede escribir es el de la web para pedir (`RTQ_PUBLIC_URL`).
- **Pausa de 30 minutos.** Se guarda en la conversación: vence sola, sobrevive a reinicios y no se alarga si el cliente repite el mensaje o WAHA reentrega el evento. Durante la pausa n8n no pide respuesta para ese chat; los demás siguen igual. No hay columna propia para el vencimiento: se cuenta desde `lastInboundAt`, que se fija al pausar y no se toca mientras dura.
- **Pausas anteriores a este cambio.** Las que quedaron sin vencimiento (por ejemplo, por una consulta sin respuesta) se dan por vencidas a los 30 minutos de su último mensaje: el siguiente mensaje del cliente las libera y se responde normalmente.
- **Límite conocido.** Durante la pausa tampoco se confirma un código RTQ-… por WhatsApp (la captura sí se guarda para caja); lo atiende la persona o se procesa al vencer.

Pruebas: `node tools/test-whatsapp-pausa.js` (reloj simulado).

## Qué comprobantes se registran

- La IA lee la captura y devuelve si es un comprobante, el monto y la fecha del pago (en formato AAAA-MM-DD). El servidor, no el modelo, compara: el monto debe ser el total del pedido y la fecha debe ser el día del pedido o posterior (hora de Lima).
- Si algo no coincide, la captura **no se guarda** y el cliente recibe el motivo con un texto fijo. Así caja solo revisa comprobantes que corresponden al pedido.
- Los pedidos "Por coordinar" (los de la tienda de escritorio, que no pregunta la forma de pago) también aceptan captura; los de efectivo no.
- Si DeepSeek está caído o apagado no hay lectura: la captura se guarda igual y queda para revisión manual de caja.
- El destinatario leído se sigue mostrando a caja como dato, pero no rechaza la captura: los nombres suelen venir recortados.

Las decisiones (confirmar el pedido, guardar la captura, pasar a "Nuevos") las hace el código antes de redactar: aunque DeepSeek falle, el pedido sigue su flujo. Ninguna plantilla ni la IA verifica pagos: solo caja.

## Qué se envía a DeepSeek

- Las reglas del asistente, la dirección, el horario y el Yape del negocio.
- El texto del cliente como dato (`mensaje_del_cliente`), hasta 500 caracteres, y los últimos 8 mensajes de la conversación.
- Para el saludo: si es el primer mensaje de la conversación (`primer_mensaje`) y el nombre de pila del cliente (`nombre_cliente`, tomado del pedido o del perfil de WhatsApp, solo si son letras). Con eso el bot da la bienvenida una sola vez y con tono cálido.
- Lo que el sistema hizo con el mensaje (`eventos_del_sistema`): código, total y forma de pago.
- Los resultados de las herramientas: carta (hasta 6 productos con su descripción, más nombre y precio de hasta 26 coincidencias), estado y productos del pedido, cotizaciones.
- No se envían el celular, el apellido, la dirección de entrega ni la ubicación del cliente.
- Las capturas se envían a DeepSeek para leer monto, destinatario y número de operación.

## Configuración de DeepSeek

La API llama a DeepSeek directamente; n8n no la usa, así que no necesita una credencial propia de DeepSeek. La clave vive como secreto del entorno del servidor:

| Variable | Valor |
|---|---|
| `DEEPSEEK_API_KEY` | Clave de https://platform.deepseek.com/api_keys (se escribe en el servidor, nunca en el repositorio) |
| `DEEPSEEK_CHAT_MODEL` | Opcional. Por defecto `deepseek-flash` (texto, herramientas e imágenes) |
| `DEEPSEEK_VISION_MODEL` | Opcional. Por defecto `deepseek-flash` |
| `DEEPSEEK_TIMEOUT_MS` | Opcional. Espera máxima por respuesta, de 1000 a 60000 (25000 por defecto) |

Cambiar o rotar la clave:

1. Crear una clave nueva en https://platform.deepseek.com/api_keys (la clave solo se muestra una vez).
2. En el servidor: `bash /opt/reteque-os/deploy/aws/configurar.sh DEEPSEEK_API_KEY` y pegarla una sola vez (no se muestra). El script reinicia los servicios.
3. Verificar: `bash /opt/reteque-os/deploy/aws/ia-probar.sh`. Debe mostrar el saldo, el modelo y terminar en "la IA está lista". No imprime la clave.
4. Revocar la clave anterior en el mismo panel de DeepSeek.

Si se prefiere guardar la clave en n8n, se crea una credencial "Header Auth" llamada `DeepSeek RETEQUE-OS` con `Authorization: Bearer <clave>`; hoy ningún nodo la usa, porque la IA corre dentro de la API.
