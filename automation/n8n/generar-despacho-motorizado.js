// Genera despacho-motorizado.workflow.json. Ejecutar: node automation/n8n/generar-despacho-motorizado.js
// El aviso al grupo y la comanda los manda la API (con idempotencia). n8n solo vigila: si nadie toma el pedido en
// `alertAfterMinutes` avisa al operador, y si sigue sin tomarlo tras el mismo plazo, vuelve a avisar como urgente.
// Los avisos salen por la API (/api/internal/whatsapp/alert), no directo a WAHA, así llevan clave y no se repiten.
// Las esperas largas las guarda n8n en su base de datos y sobreviven a un reinicio.
const fs = require('fs');
const path = require('path');
const { link, equals, condition, isTrue, createBuilder, guardedWebhook, alertBody, finish } = require('./lib');

const b = createBuilder('rtq-dsp');
const { node, post } = b;
const connections = guardedWebhook(b, { path: 'rtq-despacho', webhookId: 'rtq-despacho', next: 'Tipo de evento' });
node('Tipo de evento', 'switch', 3, { rules: { values: [
  { conditions: condition([equals('={{ $json.body.event }}', 'dispatch.offered', 'e1')]).conditions, renameOutput: true, outputKey: 'Ofrecido' },
  { conditions: condition([equals('={{ $json.body.event }}', 'dispatch.assigned', 'e2')]).conditions, renameOutput: true, outputKey: 'Asignado' },
] }, options: {} }, [660, 300]);
connections['Tipo de evento'] = { main: [link('Esperar plazo para tomarlo'), []] };

const event = `$('Evento RETEQUE-OS').first().json.body`;
// Dos vueltas: aviso normal y aviso urgente. La clave incluye el número de aviso para que cada uno salga una sola vez.
let prev = null;
[1, 2].forEach((n, i) => {
  const x = 900 + i * 1320, wait = n === 1 ? 'Esperar plazo para tomarlo' : 'Esperar otro plazo';
  node(wait, 'wait', 1.1, { amount: `={{ ${event}.alertAfterMinutes || 5 }}`, unit: 'minutes' }, [x, 300], { webhookId: n === 1 ? 'rtq-espera' : 'rtq-espera-2' });
  node(`¿Alguien lo tomó? ${n}`, 'httpRequest', 4.2, { url: `={{ ${event}.statusUrl }}`, sendHeaders: true, headerParameters: { parameters: [{ name: 'x-rtq-token', value: '={{ $env.RTQ_N8N_TOKEN }}' }] }, options: {} }, [x + 220, 300], { retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
  node(`Nadie lo tomó ${n}`, 'if', 2, condition([
    { id: `a${n}`, leftValue: '={{ $json.assigned }}', rightValue: false, operator: { type: 'boolean', operation: 'equals' } },
    { id: `s${n}`, leftValue: '={{ $json.orderStatus }}', rightValue: 'delivery', operator: { type: 'string', operation: 'equals' } },
  ]), [x + 440, 300]);
  node(`Armar aviso ${n}`, 'code', 2, { mode: 'runOnceForAllItems', jsCode: n === 1
    ? `const ev = ${event};\nconst id = $input.first().json.orderId;\nreturn [{ json: { text: '⚠ Nadie tomó el pedido ' + id + ' en ' + ev.alertAfterMinutes + ' min. Asígnalo desde el panel (KDS > Ver detalle > Despacho).', key: 'despacho-alerta-' + id + '-1' } }];`
    : `const ev = ${event};\nconst id = $input.first().json.orderId;\nreturn [{ json: { text: '🚨 URGENTE: el pedido ' + id + ' lleva ' + (ev.alertAfterMinutes * 2) + ' min sin motorizado. Asígnalo ya desde el panel o llama a un motorizado.', key: 'despacho-alerta-' + id + '-2' } }];` }, [x + 660, 240]);
  post(`Alertar al operador ${n}`, '/api/internal/whatsapp/alert', alertBody, [x + 880, 240], { retryOnFail: true, maxTries: 3, waitBetweenTries: 4000, onError: 'continueRegularOutput' }, {});
  connections[wait] = { main: [link(`¿Alguien lo tomó? ${n}`)] };
  connections[`¿Alguien lo tomó? ${n}`] = { main: [link(`Nadie lo tomó ${n}`)] };
  connections[`Nadie lo tomó ${n}`] = { main: [link(`Armar aviso ${n}`), []] };
  connections[`Armar aviso ${n}`] = { main: [link(`Alertar al operador ${n}`)] };
  if (n === 1) connections[`Alertar al operador 1`] = { main: [link('Esperar otro plazo')] };
});

const workflow = finish(b, { id: 'rtqDespachoMotorizado', name: 'RETEQUE-OS · Despacho al motorizado', connections, settings: { errorWorkflow: 'rtqAvisoErrores' } });
fs.writeFileSync(path.join(__dirname, 'despacho-motorizado.workflow.json'), JSON.stringify(workflow, null, 2) + '\n');
module.exports = { workflow };
if (require.main === module) console.log(`despacho-motorizado.workflow.json: ${b.nodes.length} nodos`);
