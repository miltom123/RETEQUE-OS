// Pruebas de WhatsApp (WAHA) + n8n con servidores simulados en local. Nunca llama a WhatsApp de verdad:
// los eventos de WAHA son simulados con la forma documentada (message, session.status, firma HMAC-SHA512).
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
const HMAC_KEY = 'clave-hmac-de-prueba-0123456789';
const WAHA_KEY = 'clave-waha-de-prueba';
const SERVICE = 'token-servicio-n8n-prueba-0123456789';

// WAHA y n8n simulados: guardan lo que reciben
async function fakeServer(handler) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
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
  // 1. Funciones puras: firma HMAC-SHA512, lectura del aviso y código del pedido
  const rawSample = Buffer.from('{"event":"message","session":"default"}');
  const goodSig = crypto.createHmac('sha512', HMAC_KEY).update(rawSample).digest('hex');
  assert.equal(verifySignature(rawSample, goodSig, 'sha512', HMAC_KEY), true);
  assert.equal(verifySignature(rawSample, goodSig.slice(0, -2) + '00', 'sha512', HMAC_KEY), false, 'Firma alterada');
  assert.equal(verifySignature(rawSample, goodSig, 'sha512', ''), false, 'Sin clave no se acepta nada');
  assert.equal(verifySignature(rawSample, goodSig, 'sha256', HMAC_KEY), false, 'Otro algoritmo no se acepta');
  assert.equal(verifySignature(rawSample, undefined, 'sha512', HMAC_KEY), false);
  assert.equal(findOrderCode('hola quiero confirmar mi pedido rtq-0a1b2c3d4e5f gracias'), 'RTQ-0A1B2C3D4E5F');
  assert.equal(findOrderCode('RTQ-123'), null);
  const ev = payload => ({ event: 'message', session: 'default', payload });
  assert.deepEqual(parseWebhook(ev({ id: 'x', from: '123@g.us', fromMe: false, body: 'hola' })).messages, [], 'Grupos ignorados');
  assert.deepEqual(parseWebhook(ev({ id: 'x', from: 'status@broadcast', fromMe: false, body: 'a' })).messages, [], 'Estados ignorados');
  assert.deepEqual(parseWebhook(ev({ id: 'true_51912345678@c.us_AAA', from: '51912345678@c.us', fromMe: true, body: 'a' })).messages, [], 'Mensajes propios ignorados');
  assert.deepEqual(parseWebhook(ev({ id: 'false_x_AAA', from: '51912345678@c.us', fromMe: true, body: 'a' })).messages, [], 'fromMe ignorado aunque el id no lo diga');
  assert.equal(parseWebhook(ev({ id: 'false_x_AAA', from: '519123@c.us', fromMe: false, body: 'a' })).messages.length, 0, 'Número demasiado corto');
  assert.equal(parseWebhook({ event: 'message.reaction', payload: {} }).messages.length, 0);
  assert.equal(parseWebhook({ event: 'session.status', payload: { status: 'WORKING' } }).sessionStatus, 'WORKING');
  const lidAlt = parseWebhook(ev({ id: 'false_y_AAA', from: '99887766554433@lid', fromMe: false, body: 'a', _data: { key: { remoteJidAlt: '51912345678@s.whatsapp.net' } } })).messages[0];
  assert.equal(lidAlt.waId, '51912345678', 'El @lid se resuelve con el celular que trae el motor');
  assert.equal(parseWebhook(ev({ id: 'false_z_AAA', from: '99887766554433@lid', fromMe: false, body: 'a' })).messages[0].lid, '99887766554433', 'Sin celular se devuelve el lid para consultarlo');

  // 2. App con WAHA y n8n simulados
  let wahaDown = false, wahaRejects = false, lidPhone = '';
  const sessionStatus = { status: 'WORKING' };
  const waha = await fakeServer(entry => {
    if (wahaDown) return [503, { message: 'down' }];
    if (entry.url.startsWith('/api/sessions/')) return [200, { name: 'default', status: sessionStatus.status }];
    if (entry.url.includes('/lids/')) return lidPhone ? [200, { lid: '1', pn: lidPhone + '@c.us' }] : [404, {}];
    if (wahaRejects) return [422, { message: 'Session status is not as expected', status: 'SCAN_QR_CODE' }];
    return [201, { id: 'true_' + entry.body.chatId + '_' + crypto.randomBytes(4).toString('hex').toUpperCase(), _data: {} }];
  });
  let n8nDown = false;
  const n8n = await fakeServer(() => n8nDown ? [502, {}] : [200, { ok: true }]);
  let clock = Date.now();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-whatsapp-test-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = {
    WAHA_URL: waha.url, WAHA_API_KEY: WAHA_KEY, WAHA_SESSION: 'default', WAHA_HOOK_HMAC_KEY: HMAC_KEY,
    RTQ_N8N_WHATSAPP_URL: n8n.url + '/webhook/rtq-whatsapp', RTQ_N8N_TOKEN: SERVICE,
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
  const signed = payload => {
    const raw = JSON.stringify(payload);
    return { raw, headers: { 'x-webhook-hmac': crypto.createHmac('sha512', HMAC_KEY).update(raw).digest('hex'), 'x-webhook-hmac-algorithm': 'sha512' } };
  };
  const webhook = payload => { const s = signed(payload); return call('/webhooks/waha', { method: 'POST', raw: s.raw, headers: s.headers }); };
  const textMessage = (id, body, extra = {}) => ({
    id: `evt_${id}`, event: 'message', session: 'default', me: { id: '51900000000@c.us', pushName: 'Retequeños' },
    payload: { id, timestamp: Math.floor(clock / 1000), from: `${waId}@c.us`, fromMe: false, to: '51900000000@c.us', body, hasMedia: false, _data: { notifyName: 'Ana Prueba' }, ...extra },
    engine: 'NOWEB', environment: { tier: 'CORE' },
  });

  // 3. El webhook solo acepta avisos firmados por WAHA
  assert.equal((await call('/webhooks/waha', { method: 'POST', raw: '{}' })).status, 401);
  assert.equal((await call('/webhooks/waha', { method: 'POST', raw: '{}', headers: { 'x-webhook-hmac': '0'.repeat(128), 'x-webhook-hmac-algorithm': 'sha512' } })).status, 401);
  assert.equal((await call('/webhooks/waha')).status, 405);
  assert.equal((await call('/webhooks/whatsapp', { method: 'POST', raw: '{}' })).status, 404, 'La ruta anterior de WhatsApp ya no existe');
  const badJson = '{no es json';
  assert.equal((await call('/webhooks/waha', { method: 'POST', raw: badJson, headers: { 'x-webhook-hmac': crypto.createHmac('sha512', HMAC_KEY).update(badJson).digest('hex') } })).status, 400);

  // 4. Pedido web por confirmar y mensaje del cliente con el código
  const created = await call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': `wa-prueba-${unique}-1` },
    body: { mode: 'pickup', customer: { name: 'Ana Prueba', phone }, items: [{ productId: 'clasicos', qty: 1 }] } });
  assert.equal(created.status, 201);
  const code = created.body.code;
  const messageId = `false_${waId}@c.us_3EB0${unique}`;
  assert.equal((await webhook(textMessage(messageId, `Hola, quiero confirmar mi pedido ${code} (total S/ 16.00).`))).status, 200);
  const events = () => n8n.received.filter(e => e.body.waId === waId);
  assert.equal(events().length, 1);
  assert.equal(events()[0].body.event, 'whatsapp.message_received');
  assert.equal(events()[0].body.orderCode, code);
  assert.equal(events()[0].body.name, 'Ana Prueba');
  assert.equal(events()[0].headers['x-rtq-token'], SERVICE, 'n8n recibe el token compartido');
  assert.equal((await webhook(textMessage(messageId, 'repetido'))).status, 200);
  assert.equal(events().length, 1, 'WAHA reintenta el aviso: el mismo mensaje no se procesa dos veces');

  // 5. Mensajes propios, grupos y estados que llegan por el webhook no generan nada
  const before = n8n.received.length;
  assert.equal((await webhook(textMessage(`true_${waId}@c.us_SALIDA1`, 'Tu pedido quedó confirmado', { fromMe: true }))).status, 200);
  assert.equal((await webhook(textMessage('false_grupo_1', 'hola grupo', { from: '120363000000000000@g.us' }))).status, 200);
  assert.equal((await webhook({ event: 'session.status', session: 'default', payload: { status: 'WORKING' } })).status, 200);
  assert.equal(n8n.received.length, before, 'Mensajes propios, grupos y estado de sesión no avisan a n8n');

  // 6. Rutas internas: token obligatorio, contexto y confirmación
  assert.equal((await call(`/api/internal/whatsapp/context/${waId}`)).status, 401);
  assert.equal((await call(`/api/internal/whatsapp/context/${waId}`, { headers: { 'x-rtq-token': 'otro-token-que-no-es-el-de-servicio' } })).status, 401);
  const ctx = await internal(`/api/internal/whatsapp/context/${waId}`);
  assert.equal(ctx.body.known, true); assert.equal(ctx.body.handoff, false);
  assert.equal('insideWindow' in ctx.body, false, 'WAHA no tiene ventana de 24 horas');
  const confirmed = await internal('/api/internal/whatsapp/confirm', { code, waId });
  assert.equal(confirmed.status, 200); assert.equal(confirmed.body.state, 'confirmed');
  assert.equal(confirmed.body.order.status, 'new', 'El pedido pasa a Nuevos');
  assert.equal(confirmed.body.phoneMatches, true);
  assert.equal(confirmed.body.order.firstName, 'Ana');
  assert.equal((await internal('/api/internal/whatsapp/confirm', { code, waId })).body.state, 'already_confirmed', 'Confirmar dos veces no duplica el pedido');
  assert.equal((await internal('/api/internal/whatsapp/confirm', { code: 'RTQ-000000000000', waId })).status, 404);
  assert.equal((await internal('/api/internal/whatsapp/confirm', { code: 'hola', waId })).status, 400);
  assert.equal((await internal(`/api/internal/whatsapp/context/${waId}`)).body.order.id, code, 'La conversación queda ligada al pedido');

  // 7. Envío por WAHA, sin duplicar con la misma clave
  const sent = await internal('/api/internal/whatsapp/send', { waId, text: '¡Gracias, Ana! Tu pedido quedó confirmado.', orderId: code, idempotencyKey: `confirmado-${code}` });
  assert.equal(sent.status, 200); assert.equal(sent.body.kind, 'text');
  const toWaha = () => waha.received.filter(e => e.url === '/api/sendText');
  assert.equal(toWaha().length, 1);
  assert.equal(toWaha()[0].method, 'POST');
  assert.equal(toWaha()[0].headers['x-api-key'], WAHA_KEY);
  assert.deepEqual(toWaha()[0].body, { session: 'default', chatId: `${waId}@c.us`, text: '¡Gracias, Ana! Tu pedido quedó confirmado.' });
  const again = await internal('/api/internal/whatsapp/send', { waId, text: 'otra vez', idempotencyKey: `confirmado-${code}` });
  assert.equal(again.body.duplicate, true); assert.equal(toWaha().length, 1, 'Un reintento de n8n no envía dos veces');
  assert.equal((await internal('/api/internal/whatsapp/send', { waId, text: 'sin clave' })).status, 400);
  assert.equal((await internal('/api/internal/whatsapp/send', { waId, idempotencyKey: `vacio-${code}` })).status, 400, 'Sin texto no se envía');
  // La respuesta a un mensaje usa el id de WAHA, que trae "@": la API debe aceptarla
  const wahaKey = await internal('/api/internal/whatsapp/send', { waId, text: 'Hola, ¿en qué te ayudo?', idempotencyKey: `conv-false_${waId}@c.us_3EB0A1B2C3D4` });
  assert.equal(wahaKey.status, 200, JSON.stringify(wahaKey.body));
  const concurrent = await Promise.all([1, 2].map(() => internal('/api/internal/whatsapp/send', { waId, text: 'doble clic', idempotencyKey: `concurrente-${code}` })));
  assert.equal(toWaha().filter(e => e.body.text === 'doble clic').length, 1, 'Dos envíos simultáneos con la misma clave salen una sola vez');
  assert.ok(concurrent.some(r => r.status === 200), 'Uno de los dos se envió');

  // 8. Cambio de estado desde el panel: se avisa a n8n
  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'administrador', password: '1234' }) });
  const admin = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await call('/api/pedidos/' + code, { method: 'PATCH', headers: admin, body: { status: 'kitchen' } })).status, 200);
  // El aviso a n8n sale en segundo plano: se espera hasta 5 s (con PostgreSQL tarda más que con archivos)
  for (let i = 0; i < 50 && !events().some(e => e.body.event === 'order.status_changed'); i++) await new Promise(r => setTimeout(r, 100));
  const statusEvent = events().find(e => e.body.event === 'order.status_changed');
  assert.ok(statusEvent, 'n8n recibe el cambio de estado');
  assert.equal(statusEvent.body.status, 'kitchen'); assert.equal(statusEvent.body.waId, waId);
  assert.equal('insideWindow' in statusEvent.body, false);

  // 9. Fallos de WAHA: error claro, sin guardar el envío, y el reintento con la misma clave sale
  wahaDown = true;
  const down = await internal('/api/internal/whatsapp/send', { waId, text: 'Tu pedido está listo', idempotencyKey: `listo-${code}` });
  assert.equal(down.status, 502); assert.equal(down.body.code, 'waha_rejected');
  wahaDown = false; wahaRejects = true;
  const rejected = await internal('/api/internal/whatsapp/send', { waId, text: 'Tu pedido está listo', idempotencyKey: `listo-${code}` });
  assert.equal(rejected.status, 502); assert.equal(rejected.body.code, 'waha_rejected'); assert.match(rejected.body.error, /Session status/);
  wahaRejects = false;
  const retried = await internal('/api/internal/whatsapp/send', { waId, text: 'Tu pedido está listo', idempotencyKey: `listo-${code}` });
  assert.equal(retried.status, 200); assert.equal(retried.body.duplicate, false, 'El reintento con la misma clave sí sale');
  assert.equal(toWaha().filter(e => e.body.text === 'Tu pedido está listo' && e.body.chatId === `${waId}@c.us`).length, 3, 'Se intentó tres veces; solo la última quedó registrada');
  assert.equal((await internal('/api/internal/whatsapp/send', { waId, text: 'Tu pedido está listo', idempotencyKey: `listo-${code}` })).body.duplicate, true);

  // 10. Si n8n no responde, el aviso falla para que WAHA reintente y el mensaje no se pierde ni se duplica
  const retryId = `false_${waId}@c.us_3EB0REINTENTO`;
  n8nDown = true;
  assert.equal((await webhook(textMessage(retryId, 'quiero hablar con una persona'))).status, 500, 'WAHA reintentará: la API responde 500');
  n8nDown = false;
  const beforeRetry = events().length;
  assert.equal((await webhook(textMessage(retryId, 'quiero hablar con una persona'))).status, 200, 'La reentrega de WAHA se procesa');
  assert.equal(events().length, beforeRetry + 1, 'n8n recibe el mensaje una sola vez');
  assert.equal((await webhook(textMessage(retryId, 'quiero hablar con una persona'))).status, 200);
  assert.equal(events().length, beforeRetry + 1, 'Y la tercera entrega ya no se repite');

  // 11. Atención humana
  assert.equal((await internal('/api/internal/whatsapp/handoff', { waId, active: true })).body.handoff, true);
  assert.equal((await internal('/api/internal/whatsapp/handoff', { waId, active: 'sí' })).status, 400);
  assert.equal((await webhook(textMessage(`false_${waId}@c.us_3EB0TRES`, 'hola otra vez'))).status, 200);
  const last = events().filter(e => e.body.event === 'whatsapp.message_received').pop();
  assert.equal(last.body.handoff, true, 'n8n sabe que la conversación está con una persona');
  assert.equal(last.body.activeOrderId, code);

  // 12. Remitente @lid: se resuelve con WAHA; si no se conoce, se ignora sin romper
  const lidMessage = (id, extra) => textMessage(id, 'hola', { from: '99887766554433@lid', ...extra });
  lidPhone = waId;
  const beforeLid = events().length;
  assert.equal((await webhook(lidMessage('false_lid_1'))).status, 200);
  assert.equal(events().length, beforeLid + 1, 'El @lid se resolvió con GET /lids/{lid}');
  assert.ok(waha.received.some(e => e.url === '/api/default/lids/99887766554433' && e.headers['x-api-key'] === WAHA_KEY));
  lidPhone = '';
  assert.equal((await webhook(lidMessage('false_lid_2'))).status, 200);
  // Número oculto en WhatsApp: sin celular conocido el cliente igual se atiende, con su identificador como conversación
  const hiddenEvents = n8n.received.filter(e => e.body.chatId === '99887766554433@lid');
  assert.equal(hiddenEvents.length, 1, 'Un @lid sin celular conocido también se atiende');
  assert.equal(events().length, beforeLid + 1, 'El evento del número oculto va con su propio identificador');
  const hidden = hiddenEvents[0].body;
  assert.equal(hidden.waId, '99887766554433'); assert.equal(hidden.chatId, '99887766554433@lid', 'n8n recibe el chat al que responder');
  const sendsBefore = toWaha().length;
  const hiddenSend = await internal('/api/internal/whatsapp/send', { waId: hidden.waId, chatId: hidden.chatId, text: 'Hola, ¿en qué te ayudo?', idempotencyKey: 'conv-' + hidden.messageId });
  assert.equal(hiddenSend.status, 200, JSON.stringify(hiddenSend.body));
  assert.equal(toWaha().length, sendsBefore + 1);
  assert.equal(toWaha().pop().body.chatId, '99887766554433@lid', 'La respuesta sale al mismo chat, sin necesitar el celular');
  assert.equal((await internal('/api/internal/whatsapp/send', { waId: hidden.waId, chatId: '51900000000@g.us', text: 'x', idempotencyKey: 'conv-grupo-prohibido' })).status, 200, 'Un chatId que no es @lid se ignora y se usa el celular');
  assert.equal(toWaha().pop().body.chatId, '99887766554433@c.us', 'n8n no puede escribir a grupos por esta ruta');
  // El mismo cliente confirma su pedido con el código y la conversación queda ligada al identificador
  const hiddenOrder = await internal('/api/internal/whatsapp/confirm', { code, waId: hidden.waId });
  assert.equal(hiddenOrder.status, 200); assert.equal(hiddenOrder.body.phoneMatches, false, 'Caja revisa que el celular del pedido no coincide con el chat');

  // 13. Estado de la sesión (para saber si falta vincular el QR)
  assert.equal((await call('/api/internal/whatsapp/status')).status, 401);
  assert.deepEqual((await internal('/api/internal/whatsapp/status')).body, { session: 'default', status: 'WORKING', lastEvent: 'WORKING', ai: { enabled: false, chatModel: 'deepseek-flash', visionModel: 'deepseek-flash' } });
  sessionStatus.status = 'SCAN_QR_CODE';
  assert.equal((await internal('/api/internal/whatsapp/status')).body.status, 'SCAN_QR_CODE');
  wahaDown = true;
  assert.equal((await internal('/api/internal/whatsapp/status')).status, 502);
  wahaDown = false;

  // 14. Pedido anulado: no se confirma
  const second = await call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': `wa-prueba-${unique}-2` },
    body: { mode: 'pickup', customer: { name: 'Ana Prueba', phone }, items: [{ productId: 'clasicos', qty: 2 }] } });
  await call('/api/pedidos/' + second.body.code, { method: 'PATCH', headers: admin, body: { status: 'cancelled' } });
  const cancelledTry = await internal('/api/internal/whatsapp/confirm', { code: second.body.code, waId });
  assert.equal(cancelledTry.status, 409); assert.equal(cancelledTry.body.code, 'cancelled');

  // 15. Sin IA, converse() contesta con los textos fijos de la API (n8n solo los entrega)
  const inbound = events().find(e => e.body.event === 'whatsapp.message_received').body;
  assert.equal((await internal('/api/internal/whatsapp/converse', { ...inbound, messageId: 'conv-pausado' })).body.source, 'handoff', 'Con una persona atendiendo el bot calla');
  await internal('/api/internal/whatsapp/handoff', { waId, active: false });
  const fixed = await internal('/api/internal/whatsapp/converse', { ...inbound, messageId: 'conv-fijo-1', orderCode: code });
  assert.equal(fixed.status, 200); assert.equal(fixed.body.source, 'fallback'); assert.equal(fixed.body.fallback, 'ai_disabled');
  assert.match(fixed.body.reply, new RegExp(code)); assert.match(fixed.body.reply, /^Tu pedido ya estaba confirmado, Ana!/); assert.ok(fixed.body.reply.includes('S/ 16.00'));
  const cancelledText = await internal('/api/internal/whatsapp/converse', { waId, messageId: 'conv-fijo-2', kind: 'text', text: 'x', orderCode: second.body.code });
  assert.match(cancelledText.body.reply, /anulado o venció/);
  assert.match((await internal('/api/internal/whatsapp/converse', { waId, messageId: 'conv-fijo-3', kind: 'text', text: 'x', orderCode: 'RTQ-000000000000' })).body.reply, /No encontramos/);
  const help = await internal('/api/internal/whatsapp/converse', { waId: '519' + (Number(unique) + 7).toString().slice(-8), messageId: 'conv-fijo-4', kind: 'text', text: 'hola' });
  assert.match(help.body.reply, /RTQ-/, 'Sin IA sale la ayuda fija');
  // Los avisos de estado siguen siendo plantillas fijas de n8n
  const workflow = JSON.parse(fs.readFileSync(path.join(root, 'automation', 'n8n', 'whatsapp-pedidos.workflow.json'), 'utf8'));
  const codeOf = name => workflow.nodes.find(n => n.name === name).parameters.jsCode;
  const runNode = (name, { ev }) => new Function('$json', '$', '$input', codeOf(name))({}, () => ({ item: { json: { body: ev } }, first: () => ({ json: { body: ev } }) }), { first: () => ({ json: { body: ev } }) });
  const kitchenText = runNode('Redactar estado', { ev: statusEvent.body });
  assert.equal(kitchenText.length, 1); assert.match(kitchenText[0].json.text, /en cocina/);
  assert.equal(kitchenText[0].json.key, `estado-${code}-kitchen`, 'La clave evita avisar dos veces el mismo estado');
  assert.match(runNode('Redactar estado', { ev: { ...statusEvent.body, status: 'new' } })[0].json.text, /Confirmamos tu pedido/, 'Al confirmarse el pedido el cliente recibe aviso');
  assert.deepEqual(runNode('Redactar estado', { ev: { ...statusEvent.body, status: 'pending_confirmation' } }), [], 'En estados sin aviso no se envía nada');
  assert.equal(runNode('Redactar estado', { ev: { ...statusEvent.body, chatId: '123456789012345@lid' } })[0].json.chatId, '123456789012345@lid', 'Un número oculto conserva su chat');
  const sendNode = workflow.nodes.find(n => n.name === 'Enviar por WhatsApp');
  assert.ok(sendNode.parameters.url.endsWith('/api/internal/whatsapp/send'));
  // Reintento solo cuando sirve: red caída, tiempo agotado o 5xx; un 4xx no se repite y avisa al operador
  assert.equal(sendNode.onError, 'continueRegularOutput');
  assert.equal(workflow.nodes.find(n => n.name === 'Enviar por WhatsApp: ¿vale reintentar?').parameters.conditions.conditions[0].leftValue, '={{ !$json.statusCode || $json.statusCode >= 500 }}');
  assert.ok(workflow.nodes.some(n => n.name === 'Enviar por WhatsApp: reintento'));
  assert.ok(!JSON.stringify(sendNode.parameters).includes('template'), 'Sin plantillas');
  // El webhook responde 401 con token inválido (antes respondía 200 siempre)
  assert.equal(workflow.nodes.find(n => n.name === 'Evento RETEQUE-OS').parameters.responseMode, 'responseNode');
  assert.equal(workflow.nodes.find(n => n.name === 'Responder 401').parameters.options.responseCode, 401);
  assert.equal(workflow.settings.errorWorkflow, 'rtqAvisoErrores');
  const graph = (w, name) => {
    const names = new Set(w.nodes.map(n => n.name));
    for (const [from, c] of Object.entries(w.connections)) { assert.ok(names.has(from), name + ': origen desconocido ' + from); for (const out of c.main) for (const l of out) assert.ok(names.has(l.node), name + ': destino desconocido ' + l.node); }
  };
  graph(workflow, 'pedidos');
  const failNote = runNode('Aviso: falló el envío', { ev: { ...statusEvent.body, waId: '51987654321' } });
  assert.match(failNote[0].json.text, /No se pudo enviar/); assert.match(failNote[0].json.key, /^fallo-envio-/);
  assert.ok(!JSON.stringify(workflow).match(/sb_secret|EAA[A-Za-z0-9]{20}/), 'El flujo no lleva claves');
  const dispatch = JSON.parse(fs.readFileSync(path.join(root, 'automation', 'n8n', 'despacho-motorizado.workflow.json'), 'utf8'));
  graph(dispatch, 'despacho');
  // Los avisos al grupo y la comanda los manda la API (con idempotencia); n8n solo alerta al operador si nadie lo toma,
  // dos veces (normal y urgente) y siempre por la API, nunca directo a WAHA
  assert.equal(dispatch.nodes.filter(n => /sendText/.test(n.parameters.url || '')).length, 0, 'El despacho ya no llama a WAHA directo');
  assert.ok(!JSON.stringify(dispatch).includes('WAHA_API_KEY'));
  assert.equal(dispatch.nodes.filter(n => /whatsapp[/]alert$/.test(n.parameters.url || '')).length, 2, 'Aviso normal y aviso urgente');
  assert.equal(dispatch.nodes.find(n => n.name === 'Responder 401').parameters.options.responseCode, 401);
  const dispatchEvent = { alertAfterMinutes: 5 };
  const alertText = n => new Function('$', '$input', dispatch.nodes.find(x => x.name === 'Armar aviso ' + n).parameters.jsCode)(() => ({ first: () => ({ json: { body: dispatchEvent } }) }), { first: () => ({ json: { orderId: 'RTQ-AAAAAAAAAAAA' } }) })[0].json;
  assert.equal(alertText(1).key, 'despacho-alerta-RTQ-AAAAAAAAAAAA-1'); assert.equal(alertText(2).key, 'despacho-alerta-RTQ-AAAAAAAAAAAA-2');
  assert.match(alertText(2).text, /URGENTE/);
  const errorFlow = JSON.parse(fs.readFileSync(path.join(root, 'automation', 'n8n', 'aviso-errores.workflow.json'), 'utf8'));
  graph(errorFlow, 'errores'); assert.equal(errorFlow.nodes[0].type, 'n8n-nodes-base.errorTrigger');
  assert.equal(dispatch.settings.errorWorkflow, 'rtqAvisoErrores');
  // La alerta al operador pasa por la API: sin celular de operador configurado falla con un error claro, y repetir la clave no duplica
  const alertRes = await internal('/api/internal/whatsapp/alert', { text: 'Prueba de alerta', idempotencyKey: 'alerta-prueba-' + unique });
  assert.ok([200, 409].includes(alertRes.status), 'La ruta de alerta responde: ' + alertRes.status);
  assert.equal((await internal('/api/internal/whatsapp/alert', { text: 'sin clave' })).status, 400);

  await internal('/api/internal/whatsapp/handoff', { waId, active: true });

  // 16. El historial persiste tras reiniciar (archivo o base de datos)
  const restarted = createApp({ dataDir, logger: silent, storage: STORAGE, env, now: () => clock });
  const conversation = await restarted.repos.whatsapp.getConversation(waId);
  assert.equal(conversation.orderId, code); assert.equal(conversation.handoff, true);
  assert.equal(Boolean(await restarted.repos.whatsapp.findOutbound(`confirmado-${code}`)), true);

  console.log('WhatsApp (WAHA) y n8n: firma HMAC, duplicados, mensajes propios/grupos, confirmación por código, envío idempotente, fallos y reintentos, @lid, estado de sesión, avisos de estado, atención humana y persistencia: PASS');
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { for (const fn of cleanup.reverse()) { try { fn(); } catch {} } });
