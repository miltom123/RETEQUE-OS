# Plantillas y respuestas del bot de WhatsApp

El bot responde con **plantillas fijas** cuando la respuesta no necesita interpretación (carta, confirmación, estados, comprobantes, atención humana) y con **DeepSeek** para preguntas abiertas. Los precios, montos, estados y decisiones de pago siempre salen de la API; el modelo solo redacta con datos que le devuelven las herramientas.

El código está en `tools/backend/agent.js` (plantillas de conversación), `tools/backend/whatsapp.js` (confirmación y comprobantes) y en el nodo "Redactar estado" del flujo de n8n (`automation/n8n/generar-whatsapp-pedidos.js`).

## Orden en que se decide cada mensaje

1. Una persona atiende la conversación → el bot no responde.
2. Conversación pausada por temas ajenos (3 seguidas) → no responde durante 30 minutos.
3. Audio, sticker o video → aviso fijo.
4. Pide una persona o hace un reclamo → atención humana.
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
| Comprobante recibido | Imagen de un pedido con Yape, Plin o transferencia | Código, total y, si la IA la leyó, el monto leído | "Recibimos tu captura… caja la revisa"; avisa si el monto leído no coincide | No |
| Comprobante sin pedido | Imagen sin código y sin pedido identificable | Ninguno | Pide hacer el pedido en la web y enviar el código con la captura | No |
| Comprobante en pedido cerrado, en efectivo o ya verificado | Imagen para un pedido que no la necesita | Código y forma de pago | Explica por qué no hace falta | No |
| Pago pendiente | La respuesta de la IA afirma que un pago está aprobado o verificado y caja aún no lo verificó | Estado de verificación del pedido | "Tu captura queda pendiente de revisión: caja verifica el pago…" | No |
| Monto no verificado | La IA da un monto que no devolvió ninguna herramienta, dos veces | Ninguno | "Para darte el precio exacto te paso con una persona…" | Sí |
| Fuera de tema | La IA marca el mensaje como ajeno al negocio | Ninguno | Una frase que vuelve a la carta, los pedidos y los pagos; a la tercera seguida, pausa de 30 minutos | No |
| Atención humana | "asesor", "humano", "reclamo", "quiero hablar con una persona" | Ninguno | "Te comunicamos con una persona del equipo…"; el bot calla hasta que una persona libere la conversación | Sí |
| Límite de uso | Más de 40 turnos por hora desde un número | Ninguno | Un aviso único y ofrece "asesor" | Ofrece la opción |
| Formato no soportado | Audio, sticker o video | Ninguno | "Por ahora solo puedo leer mensajes de texto y capturas de pago…" | No |
| Respaldo (IA caída) | Clave inválida, límite de DeepSeek, timeout o error | Lo mismo que la plantilla que aplique | La confirmación o el comprobante si los hubo; si no, Ayuda o "tu pedido RTQ-… está registrado" | Ofrece la opción |

Las decisiones (confirmar el pedido, guardar la captura, pasar a "Nuevos") las hace el código antes de redactar: aunque DeepSeek falle, el pedido sigue su flujo. Ninguna plantilla ni la IA verifica pagos: solo caja.

## Qué se envía a DeepSeek

- Las reglas del asistente, la dirección, el horario y el Yape del negocio.
- El texto del cliente como dato (`mensaje_del_cliente`), hasta 500 caracteres, y los últimos 8 mensajes de la conversación.
- Para el saludo: si es el primer mensaje de la conversación (`primer_mensaje`) y el nombre de pila del cliente (`nombre_cliente`, tomado del pedido o del perfil de WhatsApp, solo si son letras). Con eso el bot da la bienvenida una sola vez y con tono cálido.
- Lo que el sistema hizo con el mensaje (`eventos_del_sistema`): código, total y forma de pago.
- Los resultados de las herramientas: carta (hasta 6 productos), estado y productos del pedido, cotizaciones.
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
