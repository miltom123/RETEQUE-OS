// Pruebas de WhatsApp (Meta) + n8n con servidores simulados en local. Nunca llama a Meta de verdad.
// Con RTQ_STORAGE=postgres (test-postgres.js) corre contra la base real del clúster temporal.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');
const { verifySignature, parseWebhook, findOrderCode } = require('./backend/whatsapp');

const STORAGE = process.env.RTQ_STORAGE === 'postgres' ? 'postgres' : 'json';
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const cleanup = [];
const APP_SECRET = 'secreto-de-app-de-prueba';
const VERIFY = 'token-verificacion-prueba';
const SERVICE = 'token-servicio-n8n-prueba-0123456789';

// Meta (Graph API) y n8n simulados: guardan lo que reciben
async function fakeServer(handler) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const entry = { url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
      received.push(entry);
      const [status, data] = handler(entry);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => server.close());
  return { received, url: `http://127.0.0.1:${server.address().port}` };
}

async function run() {
  // 1. Funciones puras: firma, lectura del aviso y código del pedido
  const rawSample = Buffer.from('{"a":1}');
  const goodSig = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(rawSample).digest('hex');
  assert.equal(verifySignature(rawSample, goodSig, APP_SECRET), true);
  assert.equal(verifySignature(rawSample, goodSig.slice(0, -2) + '00', APP_SECRET), false, 'Firma alterada');
  assert.equal(verifySignature(rawSample, goodSig, ''), false, 'Sin App Secret no se acepta nada');
  assert.equal(verifySignature(rawSample, undefined, APP_SECRET), false);
  assert.equal(findOrderCode('hola quiero confirmar mi pedido rtq-0a1b2c3d4e5f gracias'), 'RTQ-0A1B2C3D4E5F');
  assert.equal(findOrderCode('RTQ-123'), null);
  assert.deepEqual(parseWebhook({ entry: [{ changes: [{ field: 'messages', value: { messages: [{ id: 'x', from: 'no-numero', type: 'text', text: { body: 'a' } }] } }] }] }).messages, [], 'Remitente inválido');

  // 2. App con Meta y n8n simulados
  let metaRejects = false;
  const meta = await fakeServer(entry => metaRejects
    ? [400, { error: { code: 131047, message: 'Re-engagement message' } }]
    : [200, { messages: [{ id: 'wamid.salida.' + crypto.randomBytes(4).toString('hex') }] }]);
  const n8n = await fakeServer(() => [200, { ok: true }]);
  let clock = Date.now();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-whatsapp-test-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = {
    META_APP_SECRET: APP_SECRET, META_WEBHOOK_VERIFY_TOKEN: VERIFY, META_ACCESS_TOKEN: 'token-meta-prueba', META_PHONE_NUMBER_ID: '123456789012345',
    META_GRAPH_URL: meta.url + '/v23.0', RTQ_N8N_WHATSAPP_URL: n8n.url + '/webhook/rtq-whatsapp', RTQ_N8N_TOKEN: SERVICE,
  };
  const app = createApp({ dataDir, logger: silent, storage: STORAGE, env, now: () => clock });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  cleanup.push(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (route, { method = 'GET', headers = {}, body, raw } = {}) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = text; try { data = JSON.parse(text); } catch {}
    return { status: res.status, body: data };
  };
  const internal = (route, body) => call(route, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-rtq-token': SERVICE }, body });
  const unique = Date.now().toString().slice(-8);
  const waId = '519' + unique;
  const phone = '9' + unique;
  const webhook = messages => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', contacts: [{ wa_id: waId, profile: { name: 'Ana Prueba' } }], ...messages } }] }] });
    return call('/webhooks/whatsapp', { method: 'POST', raw, headers: { 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(raw).digest('hex') } });
  };
  const textMessage = (id, body) => ({ messages: [{ id, from: waId, timestamp: String(Math.floor(clock / 1000)), type: 'text', text: { body } }] });

  // 3. Verificación del webhook por Meta
  assert.equal((await call(`/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=otro&hub.challenge=123`)).status, 403);
  const verified = await call(`/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=987654`);
  assert.equal(verified.status, 200); assert.equal(verified.body, 987654);

  // 4. Avisos sin firma o con firma falsa se rechazan
  assert.equal((await call('/webhooks/whatsapp', { method: 'POST', raw: '{}' })).status, 401);
  assert.equal((await call('/webhooks/whatsapp', { method: 'POST', raw: '{}', headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } })).status, 401);

  // 5. Pedido web por confirmar y mensaje del cliente con el código
  const created = await call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': `wa-prueba-${unique}-1` },
    body: { mode: 'pickup', customer: { name: 'Ana Prueba', phone }, items: [{ productId: 'clasicos', qty: 1 }] } });
  assert.equal(created.status, 201);
  const code = created.body.code;
  const wamid = `wamid.entrada.${unique}`;
  assert.equal((await webhook(textMessage(wamid, `Hola, quiero confirmar mi pedido ${code} (total S/ 16.00).`))).status, 200);
  const events = () => n8n.received.filter(e => e.body.waId === waId);
  assert.equal(events().length, 1);
  assert.equal(events()[0].body.event, 'whatsapp.message_received');
  assert.equal(events()[0].body.orderCode, code);
  assert.equal(events()[0].headers['x-rtq-token'], SERVICE, 'n8n recibe el token compartido');
  assert.equal((await webhook(textMessage(wamid, 'repetido'))).status, 200);
  assert.equal(events().length, 1, 'Meta reenvía el aviso: el mismo wamid no se procesa dos veces');

  // 6. Rutas internas: token obligatorio, contexto y confirmación
  assert.equal((await call(`/api/internal/whatsapp/context/${waId}`)).status, 401);
  assert.equal((await call(`/api/internal/whatsapp/context/${waId}`, { headers: { 'x-rtq-token': 'otro-token-que-no-es-el-de-servicio' } })).status, 401);
  const ctx = await internal(`/api/internal/whatsapp/context/${waId}`);
  assert.equal(ctx.body.known, true); assert.equal(ctx.body.insideWindow, true); assert.equal(ctx.body.handoff, false);
  const confirmed = await internal('/api/internal/whatsapp/confirm', { code, waId });
  assert.equal(confirmed.status, 200); assert.equal(confirmed.body.state, 'confirmed');
  assert.equal(confirmed.body.order.status, 'new', 'El pedido pasa a Nuevos');
  assert.equal(confirmed.body.phoneMatches, true);
  assert.equal(confirmed.body.order.firstName, 'Ana');
  assert.equal((await internal('/api/internal/whatsapp/confirm', { code, waId })).body.state, 'already_confirmed');
  assert.equal((await internal('/api/internal/whatsapp/confirm', { code: 'RTQ-000000000000', waId })).status, 404);
  assert.equal((await internal('/api/internal/whatsapp/confirm', { code: 'hola', waId })).status, 400);
  assert.equal((await internal(`/api/internal/whatsapp/context/${waId}`)).body.order.id, code, 'La conversación queda ligada al pedido');

  // 7. Envío dentro de las 24 horas, sin duplicar con la misma clave
  const sent = await internal('/api/internal/whatsapp/send', { waId, text: '¡Gracias, Ana! Tu pedido quedó confirmado.', orderId: code, idempotencyKey: `confirmado-${code}` });
  assert.equal(sent.status, 200); assert.equal(sent.body.kind, 'text');
  const toMeta = () => meta.received.filter(e => e.body && e.body.to === waId);
  assert.equal(toMeta().length, 1);
  assert.equal(toMeta()[0].url, '/v23.0/123456789012345/messages');
  assert.equal(toMeta()[0].headers.authorization, 'Bearer token-meta-prueba');
  assert.equal(toMeta()[0].body.text.body, '¡Gracias, Ana! Tu pedido quedó confirmado.');
  const again = await internal('/api/internal/whatsapp/send', { waId, text: 'otra vez', idempotencyKey: `confirmado-${code}` });
  assert.equal(again.body.duplicate, true); assert.equal(toMeta().length, 1, 'Un reintento de n8n no envía dos veces');
  assert.equal((await internal('/api/internal/whatsapp/send', { waId, text: 'sin clave' })).status, 400);

  // 8. Cambio de estado desde el panel: se avisa a n8n
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'administrador', password: '1234' }) });
  const admin = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await call('/api/pedidos/' + code, { method: 'PATCH', headers: admin, body: { status: 'kitchen' } })).status, 200);
  await new Promise(r => setTimeout(r, 200));
  const statusEvent = events().find(e => e.body.event === 'order.status_changed');
  assert.ok(statusEvent, 'n8n recibe el cambio de estado');
  assert.equal(statusEvent.body.status, 'kitchen'); assert.equal(statusEvent.body.waId, waId); assert.equal(statusEvent.body.insideWindow, true);

  // 9. Pasadas 24 horas: texto libre no, plantilla sí
  clock += 25 * 60 * 60 * 1000;
  const closed = await internal('/api/internal/whatsapp/send', { waId, text: 'Tu pedido está listo', idempotencyKey: `listo-${code}` });
  assert.equal(closed.status, 409); assert.equal(closed.body.code, 'window_closed');
  const viaTemplate = await internal('/api/internal/whatsapp/send', { waId, text: 'Tu pedido está listo', template: { name: 'rtq_estado_pedido', language: 'es', params: [code, 'listo para recoger'] }, idempotencyKey: `listo-plantilla-${code}` });
  assert.equal(viaTemplate.status, 200); assert.equal(viaTemplate.body.kind, 'template');
  const templateMsg = toMeta()[toMeta().length - 1].body;
  assert.equal(templateMsg.type, 'template'); assert.equal(templateMsg.template.name, 'rtq_estado_pedido');
  assert.deepEqual(templateMsg.template.components[0].parameters.map(p => p.text), [code, 'listo para recoger']);
  assert.equal((await internal('/api/internal/whatsapp/send', { waId, template: { name: 'Mala Plantilla!' }, idempotencyKey: `mala-${code}` })).status, 400);

  // 10. Meta rechaza un envío: n8n recibe el error y puede reintentar con la misma clave
  metaRejects = true;
  const rejected = await internal('/api/internal/whatsapp/send', { waId, template: { name: 'rtq_estado_pedido', params: [code, 'x'] }, idempotencyKey: `rechazo-${code}` });
  assert.equal(rejected.status, 502); assert.equal(rejected.body.code, 'meta_rejected'); assert.match(rejected.body.error, /131047/);
  metaRejects = false;
  assert.equal((await internal('/api/internal/whatsapp/send', { waId, template: { name: 'rtq_estado_pedido', params: [code, 'x'] }, idempotencyKey: `rechazo-${code}` })).status, 200, 'El reintento con la misma clave sí sale');

  // 11. Atención humana y estados de entrega
  assert.equal((await internal('/api/internal/whatsapp/handoff', { waId, active: true })).body.handoff, true);
  assert.equal((await internal('/api/internal/whatsapp/handoff', { waId, active: 'sí' })).status, 400);
  assert.equal((await webhook(textMessage(`wamid.entrada2.${unique}`, 'quiero hablar con una persona'))).status, 200);
  const last = events().filter(e => e.body.event === 'whatsapp.message_received').pop();
  assert.equal(last.body.handoff, true, 'n8n sabe que la conversación está con una persona');
  assert.equal(last.body.activeOrderId, code);
  assert.equal((await internal(`/api/internal/whatsapp/context/${waId}`)).body.insideWindow, true, 'El mensaje nuevo reabre la ventana de 24 horas');
  assert.equal((await webhook({ statuses: [{ id: toMeta()[0].body ? sent.body.messageId : '', status: 'read', recipient_id: waId }] })).status, 200);

  // 12. Pedido anulado: no se confirma
  const second = await call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': `wa-prueba-${unique}-2` },
    body: { mode: 'pickup', customer: { name: 'Ana Prueba', phone }, items: [{ productId: 'clasicos', qty: 2 }] } });
  await call('/api/pedidos/' + second.body.code, { method: 'PATCH', headers: admin, body: { status: 'cancelled' } });
  const cancelledTry = await internal('/api/internal/whatsapp/confirm', { code: second.body.code, waId });
  assert.equal(cancelledTry.status, 409); assert.equal(cancelledTry.body.code, 'cancelled');

  // 13. Los textos del flujo de n8n con las respuestas reales de la API (se ejecuta el código de sus nodos)
  const workflow = JSON.parse(fs.readFileSync(path.join(root, 'automation', 'n8n', 'whatsapp-pedidos.workflow.json'), 'utf8'));
  const codeOf = name => workflow.nodes.find(n => n.name === name).parameters.jsCode;
  const runNode = (name, { json, ev }) => new Function('$json', '$', '$input', codeOf(name))(json, () => ({ item: { json: { body: ev } } }), { first: () => ({ json: { body: ev } }) });
  const inbound = events().find(e => e.body.event === 'whatsapp.message_received').body;
  const reply = runNode('Redactar confirmación', { json: confirmed.body, ev: inbound }).json;
  assert.match(reply.text, new RegExp(code)); assert.ok(reply.text.includes('S/ 16.00')); assert.match(reply.text, /^¡Listo, Ana!/);
  assert.equal(reply.waId, waId); assert.equal(reply.key, 'confirmacion-' + wamid);
  assert.match(runNode('Redactar confirmación', { json: cancelledTry.body, ev: inbound }).json.text, /anulado o venció/);
  assert.match(runNode('Redactar confirmación', { json: { ok: false, code: 'not_found' }, ev: inbound }).json.text, /No encontramos/);
  const kitchenText = runNode('Redactar estado', { ev: statusEvent.body });
  assert.equal(kitchenText.length, 1); assert.match(kitchenText[0].json.text, /en cocina/); assert.equal(kitchenText[0].json.statusText, 'ya está en cocina');
  assert.deepEqual(runNode('Redactar estado', { ev: { ...statusEvent.body, status: 'new' } }), [], 'En estados sin aviso no se envía nada');
  assert.match(runNode('Redactar ayuda', { ev: { ...inbound, activeOrderId: null } }).json.text, /RTQ-/);
  const sendNode = workflow.nodes.find(n => n.name === 'Enviar por WhatsApp');
  assert.ok(sendNode.parameters.url.endsWith('/api/internal/whatsapp/send'));
  assert.ok(!JSON.stringify(workflow).match(/sb_secret|EAA[A-Za-z0-9]{20}/), 'El flujo no lleva claves');

  // 14. El historial persiste tras reiniciar (archivo o base de datos)
  const restarted = createApp({ dataDir, logger: silent, storage: STORAGE, env, now: () => clock });
  const conversation = await restarted.repos.whatsapp.getConversation(waId);
  assert.equal(conversation.orderId, code); assert.equal(conversation.handoff, true);
  assert.equal(Boolean(await restarted.repos.whatsapp.findOutbound(`confirmado-${code}`)), true);

  console.log('WhatsApp y n8n: firma de Meta, verificación, duplicados, confirmación por código, ventana de 24 h, plantillas, errores de Meta, avisos de estado, atención humana y persistencia: PASS');
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { for (const fn of cleanup.reverse()) { try { fn(); } catch {} } });
