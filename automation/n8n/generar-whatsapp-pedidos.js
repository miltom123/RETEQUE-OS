// Genera whatsapp-pedidos.workflow.json (flujo de n8n para importar). Ejecutar:
//   node automation/n8n/generar-whatsapp-pedidos.js
// n8n solo ENTREGA los mensajes: la conversación (dudas, carta, adicionales, comprobantes) la lleva la IA dentro de
// la API (/api/internal/whatsapp/converse) y n8n envía el texto que ella devuelve. Los avisos de estado del pedido
// son plantillas fijas. Si la IA o el envío fallan después de reintentar, el operador recibe un aviso por WhatsApp.
const fs = require('fs');
const path = require('path');
const { link, equals, condition, isTrue, createBuilder, guardedWebhook, resilientPost, alertBody, cleanKey, finish } = require('./lib');

const b = createBuilder('rtq-wa');
const { node, post } = b;

const connections = guardedWebhook(b, { path: 'rtq-whatsapp', webhookId: 'rtq-whatsapp', next: 'Tipo de evento' });
node('Tipo de evento', 'switch', 3, { rules: { values: [
  { conditions: condition([equals('={{ $json.body.event }}', 'whatsapp.message_received', 's1')]).conditions, renameOutput: true, outputKey: 'Mensaje' },
  { conditions: condition([equals('={{ $json.body.event }}', 'order.status_changed', 's2')]).conditions, renameOutput: true, outputKey: 'Estado' },
] }, options: {} }, [660, 240]);
connections['Tipo de evento'] = { main: [link('¿Lo atiende una persona?'), link('Redactar estado')] };

// --- Mensaje del cliente: si una persona atiende la conversación el bot calla; si no, contesta la IA ---
node('¿Lo atiende una persona?', 'if', 2, condition([isTrue('={{ $json.body.handoff }}', 'h1')]), [880, 120]);
// La API ya confirmó el pedido por su código, guardó y leyó la captura si la hubo, y la IA redactó la respuesta.
Object.assign(connections, resilientPost(b, {
  name: 'Conversar con la IA', route: '/api/internal/whatsapp/converse', jsonBody: "={{ JSON.stringify($('Evento RETEQUE-OS').first().json.body) }}",
  position: [1100, 220], timeout: 90000, onOk: 'Preparar mensaje', onFail: 'Aviso: falló la IA',
}));
connections['¿Lo atiende una persona?'] = { main: [[], link('Conversar con la IA')] };

node('Preparar mensaje', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `// reply vacío = no hay nada que contestar (conversación pausada por temas ajenos al negocio)
const r = ($input.first().json || {}).body || {};
const ev = $('Evento RETEQUE-OS').first().json.body;
if (!r.reply) return [];
// La clave de envío sale del id del mensaje de WAHA; se limpia y se acorta para que la API siempre la acepte
const key = 'conv-' + String(ev.messageId || '').replace(/[^A-Za-z0-9._:@-]/g, '_').slice(0, 110);
// attachment: 'carta' cuando el cliente pidió la carta (la API manda el PDF con el texto al pie)
// chatId: solo cuando el cliente tiene el número oculto (llega como @lid): se responde a ese mismo chat
return [{ json: { waId: ev.waId, chatId: ev.chatId || null, orderId: ev.activeOrderId || null, text: r.reply, key, attachment: r.attachment || null } }];` }, [1980, 120]);
connections['Preparar mensaje'] = { main: [link('Mensaje a enviar')] };

// --- Cambio de estado del pedido ---
node('Redactar estado', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `// Solo se escribe en los estados que le importan al cliente; en los demás no sale nada
const ev = $input.first().json.body;
const delivery = ev.mode === 'delivery';
const texts = {
  new: 'Confirmamos tu pedido ' + ev.orderId + '. Te avisamos cuando pase a cocina.',
  kitchen: '¡Tu pedido ' + ev.orderId + ' ya está en cocina!',
  delivery: '🛵 Tu pedido ' + ev.orderId + ' va en camino.',
  delivered: delivery ? 'Tu pedido ' + ev.orderId + ' fue entregado. ¡Gracias por elegir Retequeños!' : '¡Tu pedido ' + ev.orderId + ' está listo para recoger en Calle Alto Lima 1488!',
  cancelled: 'Tu pedido ' + ev.orderId + ' fue anulado. Si es un error, escríbenos por aquí.',
};
const text = texts[ev.status];
if (!text) return [];
// chatId solo si el evento lo trae (cliente con número oculto); si no, se escribe al celular del pedido
return [{ json: { waId: ev.waId, chatId: ev.chatId || null, orderId: ev.orderId, text, key: 'estado-' + ev.orderId + '-' + ev.status } }];` }, [880, 460]);
connections['Redactar estado'] = { main: [link('Mensaje a enviar')] };
// Punto común de los dos caminos: el envío y su reintento leen siempre de aquí, no del resultado del intento anterior
node('Mensaje a enviar', 'noOp', 1, {}, [1760, 360]);
connections['Mensaje a enviar'] = { main: [link('Enviar por WhatsApp')] };

// Un solo envío para ambos caminos. La API no duplica: repetir con la misma clave devuelve el mismo mensaje.
Object.assign(connections, resilientPost(b, {
  name: 'Enviar por WhatsApp', route: '/api/internal/whatsapp/send',
  jsonBody: `={{ JSON.stringify((m => ({ waId: m.waId, chatId: m.chatId || undefined, orderId: m.orderId, text: m.text, idempotencyKey: m.key, attachment: m.attachment || undefined }))($('Mensaje a enviar').first().json)) }}`,
  position: [1980, 360], timeout: 30000, onOk: null, onFail: 'Aviso: falló el envío',
}));

// --- Fallos definitivos: el operador se entera y atiende al cliente por WhatsApp ---
const who = `const ev = $('Evento RETEQUE-OS').first().json.body;
const r = $input.first().json || {};
const who = (ev.name || ev.firstName || 'un cliente') + (ev.chatId ? ' (número oculto)' : ' (+' + ev.waId + ')');
const order = ev.activeOrderId || ev.orderId;
const reason = (r.statusCode ? 'error ' + r.statusCode : 'sin respuesta') + ((r.body && r.body.error) ? ': ' + String(r.body.error).slice(0, 120) : '');`;
node('Aviso: falló la IA', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `${who}
const text = '⚠ El bot no pudo contestar a ' + who + (order ? ' (pedido ' + order + ')' : '') + '. ' + reason + '. Atiéndelo directo por WhatsApp.';
return [{ json: { text, key: 'fallo-ia-' + ${cleanKey("ev.messageId || ev.waId")} } }];` }, [2900, 60]);
node('Aviso: falló el envío', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `${who}
const text = '⚠ No se pudo enviar un mensaje a ' + who + (order ? ' (pedido ' + order + ')' : '') + '. ' + reason + '. Escríbele directo desde el celular del negocio.';
return [{ json: { text, key: 'fallo-envio-' + ${cleanKey("ev.messageId || (ev.orderId + '-' + ev.status)")} } }];` }, [2900, 460]);
post('Avisar al operador', '/api/internal/whatsapp/alert', alertBody, [3140, 260], { retryOnFail: true, maxTries: 3, waitBetweenTries: 4000, onError: 'continueRegularOutput' }, {});
connections['Aviso: falló la IA'] = { main: [link('Avisar al operador')] };
connections['Aviso: falló el envío'] = { main: [link('Avisar al operador')] };

const workflow = finish(b, {
  // id fijo: volver a importar el flujo lo actualiza en vez de crear una copia
  id: 'rtqPedidosWhatsapp', name: 'RETEQUE-OS · Pedidos por WhatsApp', connections,
  settings: { errorWorkflow: 'rtqAvisoErrores' },
});
fs.writeFileSync(path.join(__dirname, 'whatsapp-pedidos.workflow.json'), JSON.stringify(workflow, null, 2) + '\n');
module.exports = { workflow };
if (require.main === module) console.log(`whatsapp-pedidos.workflow.json: ${b.nodes.length} nodos`);
