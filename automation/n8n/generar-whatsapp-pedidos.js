// Genera whatsapp-pedidos.workflow.json (flujo de n8n para importar). Ejecutar:
//   node automation/n8n/generar-whatsapp-pedidos.js
// n8n solo ENTREGA los mensajes: la conversación (dudas, carta, adicionales, comprobantes) la lleva la IA dentro de
// la API (/api/internal/whatsapp/converse) y n8n envía el texto que ella devuelve. Los avisos de estado del pedido
// son plantillas fijas. El flujo no guarda credenciales: usa variables de entorno de n8n (RTQ_API_URL, RTQ_N8N_TOKEN).
const fs = require('fs');
const path = require('path');

const api = route => `={{ $env.RTQ_API_URL }}${route}`;
const tokenHeader = { parameters: [{ name: 'x-rtq-token', value: '={{ $env.RTQ_N8N_TOKEN }}' }] };
const event = expr => `$('Evento RETEQUE-OS').item.json.body${expr}`;

let x = 0;
const nodes = [];
function node(name, type, typeVersion, parameters, position, extra = {}) {
  nodes.push({ id: `rtq-wa-${++x}`, name, type: `n8n-nodes-base.${type}`, typeVersion, position, parameters, ...extra });
  return name;
}
const post = (name, route, jsonBody, position, extra = {}, options = {}) => node(name, 'httpRequest', 4.2, {
  method: 'POST', url: api(route), sendHeaders: true, headerParameters: tokenHeader,
  sendBody: true, specifyBody: 'json', jsonBody, options,
}, position, extra);
const equals = (left, right, id) => ({ id, leftValue: left, rightValue: right, operator: { type: 'string', operation: 'equals' } });
const condition = (conditions, combinator = 'and') => ({ conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, conditions, combinator }, options: {} });

// webhookId fijo: sin él, n8n deja el flujo activo pero no registra la URL de producción del webhook
node('Evento RETEQUE-OS', 'webhook', 2, { httpMethod: 'POST', path: 'rtq-whatsapp', responseMode: 'onReceived', options: {} }, [0, 300], { webhookId: 'rtq-whatsapp' });
node('Token válido', 'if', 2, condition([equals('={{ $json.headers["x-rtq-token"] }}', '={{ $env.RTQ_N8N_TOKEN }}', 't1')]), [220, 300]);
node('Tipo de evento', 'switch', 3, { rules: { values: [
  { conditions: condition([equals('={{ $json.body.event }}', 'whatsapp.message_received', 's1')]).conditions, renameOutput: true, outputKey: 'Mensaje' },
  { conditions: condition([equals('={{ $json.body.event }}', 'order.status_changed', 's2')]).conditions, renameOutput: true, outputKey: 'Estado' },
] }, options: {} }, [440, 300]);

// --- Mensaje del cliente: si una persona atiende la conversación el bot calla; si no, contesta la IA ---
node('¿Lo atiende una persona?', 'if', 2, condition([{ id: 'h1', leftValue: '={{ $json.body.handoff }}', rightValue: true, operator: { type: 'boolean', operation: 'equals' } }]), [660, 160]);
// La API ya confirmó el pedido por su código, guardó y leyó la captura si la hubo, y la IA redactó la respuesta.
// Si la API falla se reintenta una vez más (la API no repite el trabajo: recuerda el resultado de cada mensaje).
post('Conversar con la IA', '/api/internal/whatsapp/converse', '={{ JSON.stringify($json.body) }}', [880, 240], { retryOnFail: true, maxTries: 2, waitBetweenTries: 3000 }, { timeout: 90000 });
node('Preparar mensaje', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `// reply vacío = no hay nada que contestar (conversación pausada por temas ajenos al negocio)
const r = $input.first().json || {};
const ev = $('Evento RETEQUE-OS').first().json.body;
if (!r.reply) return [];
// La clave de envío sale del id del mensaje de WAHA; se limpia y se acorta para que la API siempre la acepte
const key = 'conv-' + String(ev.messageId || '').replace(/[^A-Za-z0-9._:@-]/g, '_').slice(0, 110);
// attachment: 'carta' cuando el cliente pidió la carta (la API manda el PDF con el texto al pie)
// chatId: solo cuando el cliente tiene el número oculto (llega como @lid): se responde a ese mismo chat
return [{ json: { waId: ev.waId, chatId: ev.chatId || null, orderId: ev.activeOrderId || null, text: r.reply, key, attachment: r.attachment || null } }];` }, [1100, 240]);

// --- Cambio de estado del pedido ---
node('Redactar estado', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `// Solo se escribe en los estados que le importan al cliente; en los demás no sale nada
const ev = $input.first().json.body;
const delivery = ev.mode === 'delivery';
const texts = {
  kitchen: '¡Tu pedido ' + ev.orderId + ' ya está en cocina!',
  delivery: '🛵 Tu pedido ' + ev.orderId + ' va en camino.',
  delivered: delivery ? 'Tu pedido ' + ev.orderId + ' fue entregado. ¡Gracias por elegir Retequeños!' : '¡Tu pedido ' + ev.orderId + ' está listo para recoger en Calle Alto Lima 1488!',
  cancelled: 'Tu pedido ' + ev.orderId + ' fue anulado. Si es un error, escríbenos por aquí.',
};
const text = texts[ev.status];
if (!text) return [];
return [{ json: { waId: ev.waId, orderId: ev.orderId, text, key: 'estado-' + ev.orderId + '-' + ev.status } }];` }, [660, 460]);

// Un solo nodo de envío. La API manda el texto por WAHA y no duplica: si el envío falla (WAHA caído,
// sesión sin vincular) el nodo da error y reintenta 3 veces con la misma idempotencyKey.
post('Enviar por WhatsApp', '/api/internal/whatsapp/send', `={{ JSON.stringify({ waId: $json.waId, chatId: $json.chatId || undefined, orderId: $json.orderId, text: $json.text, idempotencyKey: $json.key, attachment: $json.attachment || undefined }) }}`, [1320, 300],
  { retryOnFail: true, maxTries: 3, waitBetweenTries: 4000 }, {});

const link = to => [{ node: to, type: 'main', index: 0 }];
const connections = {
  'Evento RETEQUE-OS': { main: [link('Token válido')] },
  'Token válido': { main: [link('Tipo de evento'), []] },
  'Tipo de evento': { main: [link('¿Lo atiende una persona?'), link('Redactar estado')] },
  '¿Lo atiende una persona?': { main: [[], link('Conversar con la IA')] },
  'Conversar con la IA': { main: [link('Preparar mensaje')] },
  'Preparar mensaje': { main: [link('Enviar por WhatsApp')] },
  'Redactar estado': { main: [link('Enviar por WhatsApp')] },
};

const workflow = {
  // id fijo: volver a importar el flujo lo actualiza en vez de crear una copia
  id: 'rtqPedidosWhatsapp',
  name: 'RETEQUE-OS · Pedidos por WhatsApp',
  nodes,
  connections,
  active: false,
  settings: { executionOrder: 'v1' },
  meta: { templateCredsSetupCompleted: true },
  pinData: {},
};
fs.writeFileSync(path.join(__dirname, 'whatsapp-pedidos.workflow.json'), JSON.stringify(workflow, null, 2) + '\n');
module.exports = { workflow };
if (require.main === module) console.log(`whatsapp-pedidos.workflow.json: ${nodes.length} nodos`);
