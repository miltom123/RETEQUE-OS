// RF-14 / RF-08: genera el flujo de n8n que atiende WhatsApp y avisa los cambios de estado del pedido.
// Genera whatsapp-pedidos.workflow.json (flujo de n8n para importar). Ejecutar:
//   node automation/n8n/generar-whatsapp-pedidos.js
// El flujo no guarda credenciales: usa variables de entorno de n8n (RTQ_API_URL, RTQ_N8N_TOKEN,
// WHATSAPP_TEMPLATE_ESTADO). Los textos para el cliente viven aquí; montos y estados vienen de la API.
const fs = require('fs');
const path = require('path');

const api = route => `={{ $env.RTQ_API_URL }}${route}`;
const tokenHeader = { parameters: [{ name: 'x-rtq-token', value: '={{ $env.RTQ_N8N_TOKEN }}' }] };
const event = expr => `$('Evento RETEQUE-OS').item.json.body${expr}`;
const neverError = { response: { response: { neverError: true } } };

let x = 0;
const nodes = [];
function node(name, type, typeVersion, parameters, position) {
  nodes.push({ id: `rtq-wa-${++x}`, name, type: `n8n-nodes-base.${type}`, typeVersion, position, parameters });
  return name;
}
const post = (name, route, jsonBody, position) => node(name, 'httpRequest', 4.2, {
  method: 'POST', url: api(route), sendHeaders: true, headerParameters: tokenHeader,
  sendBody: true, specifyBody: 'json', jsonBody, options: neverError,
}, position);
const equals = (left, right, id) => ({ id, leftValue: left, rightValue: right, operator: { type: 'string', operation: 'equals' } });
const condition = (conditions, combinator = 'and') => ({ conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, conditions, combinator }, options: {} });

node('Evento RETEQUE-OS', 'webhook', 2, { httpMethod: 'POST', path: 'rtq-whatsapp', responseMode: 'onReceived', options: {} }, [0, 300]);
node('Token válido', 'if', 2, condition([equals('={{ $json.headers["x-rtq-token"] }}', '={{ $env.RTQ_N8N_TOKEN }}', 't1')]), [220, 300]);
node('Tipo de evento', 'switch', 3, { rules: { values: [
  { conditions: condition([equals('={{ $json.body.event }}', 'whatsapp.message_received', 's1')]).conditions, renameOutput: true, outputKey: 'Mensaje' },
  { conditions: condition([equals('={{ $json.body.event }}', 'order.status_changed', 's2')]).conditions, renameOutput: true, outputKey: 'Estado' },
] }, options: {} }, [440, 300]);

// Flujo del mensaje del cliente (confirmar pedido por código).
// --- Mensaje del cliente ---
node('¿Lo atiende una persona?', 'if', 2, condition([{ id: 'h1', leftValue: '={{ $json.body.handoff }}', rightValue: true, operator: { type: 'boolean', operation: 'equals' } }]), [660, 160]);
node('¿Qué escribió?', 'switch', 3, { rules: { values: [
  { conditions: condition([{ id: 'q1', leftValue: '={{ $json.body.orderCode }}', rightValue: '', operator: { type: 'string', operation: 'notEmpty', singleValue: true } }]).conditions, renameOutput: true, outputKey: 'Código' },
  { conditions: condition([{ id: 'q2', leftValue: '={{ ($json.body.text || "").toLowerCase() }}', rightValue: '(asesor|persona|humano|atenci[oó]n|reclamo)', operator: { type: 'string', operation: 'regex' } }]).conditions, renameOutput: true, outputKey: 'Persona' },
] }, options: { fallbackOutput: 'extra', renameFallbackOutput: 'Otro' } }, [880, 240]);

post('Confirmar pedido', '/api/internal/whatsapp/confirm', `={{ JSON.stringify({ code: ${event('.orderCode')}, waId: ${event('.waId')} }) }}`, [1100, 100]);
node('Redactar confirmación', 'code', 2, { mode: 'runOnceForEachItem', jsCode: `// La API ya confirmó (o explicó por qué no): aquí solo se redacta el mensaje
const r = $json;
const ev = $('Evento RETEQUE-OS').item.json.body;
const soles = n => 'S/ ' + Number(n || 0).toFixed(2);
let text;
if (r.ok && r.order) {
  const o = r.order;
  const lines = [
    (r.state === 'confirmed' ? '¡Listo, ' : 'Tu pedido ya estaba confirmado, ') + (o.firstName || 'gracias') + '! Pedido ' + o.id + ' por ' + soles(o.total) + '.',
    (o.items || []).map(i => '• ' + i).join('\\n'),
    o.mode === 'delivery' ? 'Te avisamos por aquí cuando salga a reparto.' : 'Te avisamos por aquí cuando esté listo para recoger en Calle Alto Lima 1488.',
  ];
  if (r.payment && r.payment.number) lines.push('Para pagar por ' + o.payMethod + ': ' + r.payment.number + (r.payment.holder ? ' (' + r.payment.holder + ')' : '') + '. Envíanos la captura por aquí.');
  if (r.phoneMatches === false) lines.push('Vemos que escribes desde otro número; caja lo revisará.');
  text = lines.filter(Boolean).join('\\n');
} else if (r.code === 'cancelled') {
  text = 'Ese pedido ya fue anulado o venció. Puedes hacer uno nuevo en la web o escribirnos aquí.';
} else {
  text = 'No encontramos el pedido ' + (ev.orderCode || '') + '. Revisa el código o escríbenos y te ayudamos.';
}
return { json: { waId: ev.waId, orderId: r.order ? r.order.id : null, text, key: 'confirmacion-' + ev.messageId } };` }, [1320, 100]);

post('Pasar a una persona', '/api/internal/whatsapp/handoff', `={{ JSON.stringify({ waId: ${event('.waId')}, active: true }) }}`, [1100, 260]);
node('Redactar aviso de persona', 'code', 2, { mode: 'runOnceForEachItem', jsCode: `const ev = $('Evento RETEQUE-OS').item.json.body;
return { json: { waId: ev.waId, orderId: ev.activeOrderId || null, text: 'Te comunicamos con una persona del equipo. En un momento te responden por aquí.', key: 'persona-' + ev.messageId } };` }, [1320, 260]);

node('Redactar ayuda', 'code', 2, { mode: 'runOnceForEachItem', jsCode: `const ev = $('Evento RETEQUE-OS').item.json.body;
const text = ev.activeOrderId
  ? 'Hola' + (ev.name ? ', ' + ev.name.split(' ')[0] : '') + '. Tu pedido ' + ev.activeOrderId + ' está registrado. Si necesitas algo más, escribe "asesor" y te atiende una persona.'
  : '¡Hola! Para pedir entra a nuestra web y al terminar envíanos el código RTQ-… que te aparece. Si prefieres que te atienda una persona, escribe "asesor".';
return { json: { waId: ev.waId, orderId: ev.activeOrderId || null, text, key: 'ayuda-' + ev.messageId } };` }, [1100, 420]);

// Flujo del cambio de estado del pedido (seguimiento).
// --- Cambio de estado del pedido ---
node('Redactar estado', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `// Solo se escribe en los estados que le importan al cliente; en los demás no sale nada
const ev = $input.first().json.body;
const delivery = ev.mode === 'delivery';
const texts = {
  kitchen: ['ya está en cocina', '¡Tu pedido ' + ev.orderId + ' ya está en cocina!'],
  delivery: ['va en camino', '🛵 Tu pedido ' + ev.orderId + ' va en camino.'],
  delivered: [delivery ? 'fue entregado' : 'está listo', delivery ? 'Tu pedido ' + ev.orderId + ' fue entregado. ¡Gracias por elegir Retequeños!' : '¡Tu pedido ' + ev.orderId + ' está listo para recoger en Calle Alto Lima 1488!'],
  cancelled: ['fue anulado', 'Tu pedido ' + ev.orderId + ' fue anulado. Si es un error, escríbenos por aquí.'],
};
const t = texts[ev.status];
if (!t) return [];
return [{ json: { waId: ev.waId, orderId: ev.orderId, text: t[1], statusText: t[0], key: 'estado-' + ev.orderId + '-' + ev.status } }];` }, [660, 460]);

// Un solo nodo de envío: la API usa el texto dentro de las 24 horas y la plantilla fuera de ellas
post('Enviar por WhatsApp', '/api/internal/whatsapp/send', `={{ JSON.stringify({ waId: $json.waId, orderId: $json.orderId, text: $json.text, idempotencyKey: $json.key, template: $json.statusText ? { name: $env.WHATSAPP_TEMPLATE_ESTADO || 'rtq_estado_pedido', language: 'es', params: [$json.orderId, $json.statusText] } : undefined }) }}`, [1560, 300]);

// Une los nodos del flujo y arma el archivo final.
const connections = {
  'Evento RETEQUE-OS': { main: [[{ node: 'Token válido', type: 'main', index: 0 }]] },
  'Token válido': { main: [[{ node: 'Tipo de evento', type: 'main', index: 0 }], []] },
  'Tipo de evento': { main: [[{ node: '¿Lo atiende una persona?', type: 'main', index: 0 }], [{ node: 'Redactar estado', type: 'main', index: 0 }]] },
  // Si una persona atiende la conversación, el bot no responde
  '¿Lo atiende una persona?': { main: [[], [{ node: '¿Qué escribió?', type: 'main', index: 0 }]] },
  '¿Qué escribió?': { main: [
    [{ node: 'Confirmar pedido', type: 'main', index: 0 }],
    [{ node: 'Pasar a una persona', type: 'main', index: 0 }],
    [{ node: 'Redactar ayuda', type: 'main', index: 0 }],
  ] },
  'Confirmar pedido': { main: [[{ node: 'Redactar confirmación', type: 'main', index: 0 }]] },
  'Pasar a una persona': { main: [[{ node: 'Redactar aviso de persona', type: 'main', index: 0 }]] },
  'Redactar confirmación': { main: [[{ node: 'Enviar por WhatsApp', type: 'main', index: 0 }]] },
  'Redactar aviso de persona': { main: [[{ node: 'Enviar por WhatsApp', type: 'main', index: 0 }]] },
  'Redactar ayuda': { main: [[{ node: 'Enviar por WhatsApp', type: 'main', index: 0 }]] },
  'Redactar estado': { main: [[{ node: 'Enviar por WhatsApp', type: 'main', index: 0 }]] },
};

const workflow = {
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
