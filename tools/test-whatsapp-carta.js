// Carta por WhatsApp: "pásame la carta", "¿tienen menú?" y "¿qué venden?" reciben el PDF oficial por WAHA;
// el estado del pedido y un código válido siguen sus rutas; un evento repetido manda la carta una sola vez.
// Usa WAHA y n8n simulados (no escribe a nadie). Con RTQ_STORAGE=postgres corre contra la base temporal.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');
const { wantsCarta } = require('./backend/agent');

const STORAGE = process.env.RTQ_STORAGE === 'postgres' ? 'postgres' : 'json';
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const HMAC = 'clave-hmac-carta-0123456789abcdef';
const TOKEN = 'token-servicio-carta-0123456789';
const cleanup = [];

async function fakeServer(handler) {
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch (e) {}
      const entry = { method: req.method, url: req.url, body };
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
  // 1. Qué cuenta como pedir la carta (texto sin tildes ni signos)
  for (const t of ['pásame la carta', '¿Tienen menú?', '¿qué venden?', 'Hola, me mandas el menu porfa', 'CARTA', 'qué ofrecen']) assert.ok(wantsCarta(t), t);
  for (const t of ['¿Cómo va mi pedido?', 'Hola, quiero confirmar mi pedido RTQ-0A1B2C3D4E5F', '¿ya llega mi pedido de la carta?', 'gracias', '¿cuánto cuesta el tequeño de queso?']) assert.ok(!wantsCarta(t), t);

  let wahaFails = false;
  const waha = await fakeServer(entry => {
    if (entry.url === '/api/sendFile' && wahaFails) return [422, { message: 'no se pudo adjuntar' }];
    if (entry.url.startsWith('/api/send')) return [201, { id: 'true_' + crypto.randomBytes(5).toString('hex') }];
    return [200, { status: 'WORKING' }];
  });
  const n8n = await fakeServer(() => [200, { ok: true }]);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-carta-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = {
    WAHA_URL: waha.url, WAHA_API_KEY: 'clave-waha-prueba', WAHA_SESSION: 'default', WAHA_HOOK_HMAC_KEY: HMAC,
    RTQ_N8N_WHATSAPP_URL: n8n.url + '/webhook/rtq-whatsapp', RTQ_N8N_TOKEN: TOKEN,
    RTQ_PUBLIC_URL: 'https://api.ejemplo.pe', RTQ_CARTA_URL: 'http://api:3000/carta/carta-2026.pdf',
  };
  const app = createApp({ dataDir, logger: silent, storage: STORAGE, env });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  cleanup.push(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (route, { method = 'GET', headers = {}, body, raw } = {}) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (e) {}
    return { status: res.status, body: data, headers: res.headers };
  };
  const internal = (route, body) => call(route, { method: 'POST', headers: { 'x-rtq-token': TOKEN }, body });
  const unique = String(Date.now()).slice(-7);
  const waId = '519' + unique + '1';

  // 2. El PDF de la carta se sirve desde la API (WAHA lo descarga por la red interna; el cliente puede abrir el enlace)
  const pdf = await fetch(base + '/carta/carta-2026.pdf');
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-', 'Es un PDF válido');
  assert.ok(bytes.length < 16 * 1024 * 1024, 'Cabe en un documento de WhatsApp');

  // 3. Las tres frases piden la carta: la API responde con la plantilla y el adjunto, sin IA
  const say = (id, text) => internal('/api/internal/whatsapp/converse', { waId, messageId: `false_${waId}@c.us_${id}`, kind: 'text', text });
  for (const [i, text] of ['pásame la carta', '¿tienen menú?', '¿qué venden?'].entries()) {
    const r = await say('CARTA' + i, text);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.attachment, 'carta', text);
    assert.equal(r.body.source, 'template');
    const sent = await internal('/api/internal/whatsapp/send', { waId, text: r.body.reply, idempotencyKey: `conv-false_${waId}@c.us_CARTA${i}`, attachment: r.body.attachment });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.kind, 'document');
  }
  const files = waha.received.filter(e => e.url === '/api/sendFile');
  assert.equal(files.length, 3, 'Se mandó la carta tres veces, una por pedido');
  assert.equal(files[0].body.chatId, `${waId}@c.us`);
  assert.equal(files[0].body.file.url, 'http://api:3000/carta/carta-2026.pdf');
  assert.equal(files[0].body.file.mimetype, 'application/pdf');
  assert.match(files[0].body.caption, /carta 2026/);

  // 4. Estado del pedido y código válido siguen sus rutas (sin carta)
  const status = await say('ESTADO', '¿Cómo va mi pedido?');
  assert.equal(status.body.attachment, undefined, 'La consulta de estado no recibe la carta');
  const created = await call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': 'carta-' + unique }, body: { mode: 'pickup', customer: { name: 'Ana Carta', phone: '9' + unique + '1' }, items: [{ productId: 'clasicos', qty: 1 }], payMethod: 'Efectivo' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const withCode = await internal('/api/internal/whatsapp/converse', { waId, messageId: `false_${waId}@c.us_CODIGO`, kind: 'text', text: `Hola, quiero confirmar mi pedido ${created.body.code}. ¿Me pasas la carta también?`, orderCode: created.body.code });
  assert.equal(withCode.body.attachment, undefined, 'Con un código se confirma el pedido');
  assert.match(withCode.body.reply, new RegExp(created.body.code));
  assert.equal((await app.repos.orders.getById(created.body.code)).status, 'new', 'El pedido quedó confirmado');

  // 5. Evento repetido (WAHA reintenta con el mismo id): n8n lo recibe una vez y la carta sale una sola vez
  const payload = { id: 'evt_rep', event: 'message', session: 'default', payload: { id: `false_${waId}@c.us_REPETIDO`, timestamp: Math.floor(Date.now() / 1000), from: `${waId}@c.us`, fromMe: false, body: 'pásame la carta', hasMedia: false, _data: { notifyName: 'Ana' } } };
  const raw = JSON.stringify(payload);
  const sign = { 'x-webhook-hmac': crypto.createHmac('sha512', HMAC).update(raw).digest('hex'), 'x-webhook-hmac-algorithm': 'sha512' };
  assert.equal((await call('/webhooks/waha', { method: 'POST', raw, headers: sign })).status, 200);
  assert.equal((await call('/webhooks/waha', { method: 'POST', raw, headers: sign })).status, 200);
  const events = n8n.received.filter(e => e.body && e.body.messageId === payload.payload.id);
  assert.equal(events.length, 1, 'El mismo mensaje llega a n8n una sola vez');
  // n8n también podría reintentar: converse recuerda el resultado y el envío es idempotente
  const ev = events[0].body;
  const filesBefore = waha.received.filter(e => e.url === '/api/sendFile').length;
  for (let i = 0; i < 2; i++) {
    const r = await internal('/api/internal/whatsapp/converse', ev);
    assert.equal(r.body.attachment, 'carta');
    const s = await internal('/api/internal/whatsapp/send', { waId, text: r.body.reply, idempotencyKey: 'conv-' + ev.messageId, attachment: 'carta' });
    assert.equal(s.body.duplicate, i === 1, 'El segundo envío es duplicado');
  }
  assert.equal(waha.received.filter(e => e.url === '/api/sendFile').length, filesBefore + 1, 'La carta se mandó una sola vez');

  // 6. Si WAHA no puede adjuntar el archivo, el cliente recibe la carta como enlace
  wahaFails = true;
  const fallback = await internal('/api/internal/whatsapp/send', { waId, text: 'Aquí tienes nuestra carta 2026.', idempotencyKey: `conv-false_${waId}@c.us_ENLACE`, attachment: 'carta' });
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  assert.equal(fallback.body.kind, 'text');
  const lastText = waha.received.filter(e => e.url === '/api/sendText').pop();
  assert.match(lastText.body.text, /https:\/\/api\.ejemplo\.pe\/carta\/carta-2026\.pdf/);
  wahaFails = false;
  assert.equal((await internal('/api/internal/whatsapp/send', { waId, text: 'x', idempotencyKey: 'conv-adjunto-raro', attachment: 'virus.exe' })).status, 400, 'Solo se adjunta la carta');

  // 7. El flujo de n8n pasa el adjunto: se ejecuta el código del nodo "Preparar mensaje" con datos de ejemplo
  const workflow = JSON.parse(fs.readFileSync(path.join(root, 'automation/n8n/whatsapp-pedidos.workflow.json'), 'utf8'));
  const prepare = workflow.nodes.find(n => n.name === 'Preparar mensaje').parameters.jsCode;
  const out = vm.runInNewContext(`(function(){${prepare}})()`, {
    $input: { first: () => ({ json: { statusCode: 200, body: { reply: 'Aquí tienes nuestra carta', attachment: 'carta' } } }) },
    $: () => ({ first: () => ({ json: { body: { waId, messageId: `false_${waId}@c.us_N8N`, activeOrderId: null } } }) }),
  });
  assert.equal(out[0].json.attachment, 'carta');
  assert.match(out[0].json.key, /^conv-false_\d+@c\.us_N8N$/);
  const sendNode = workflow.nodes.find(n => n.name === 'Enviar por WhatsApp');
  assert.match(sendNode.parameters.jsonBody, /attachment: m.attachment/);

  console.log('Carta por WhatsApp: las tres frases reciben el PDF, estado y código siguen su ruta, evento repetido una sola vez, respaldo con enlace y flujo de n8n: PASS');
}

run().then(() => cleanup.forEach(f => f())).catch(error => { cleanup.forEach(f => f()); console.error(error); process.exit(1); });
