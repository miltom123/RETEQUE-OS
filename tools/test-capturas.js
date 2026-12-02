// Capturas de Yape por WhatsApp: asociadas al pedido (por código, por la conversación o por un único pedido del mismo
// celular), en revisión manual cuando no hay pedido identificable o hay varios posibles, evento repetido, archivo inválido,
// persistencia al recargar y acceso solo del personal. Usa imágenes de prueba y WAHA y n8n simulados (sin pagos reales).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');

const STORAGE = process.env.RTQ_STORAGE === 'postgres' ? 'postgres' : 'json';
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const HMAC = 'clave-hmac-capturas-0123456789abcdef';
const TOKEN = 'token-servicio-capturas-0123456789';
// PNG de prueba: firma real del formato y bytes al azar (no es una captura de un cliente)
const testPng = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(96)]);
const cleanup = [];

async function fakeServer(handler) {
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch (e) {}
      received.push({ url: req.url, body });
      const [status, data, type] = handler({ url: req.url, body });
      res.writeHead(status, { 'Content-Type': type || 'application/json' });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => server.close());
  return { received, url: `http://127.0.0.1:${server.address().port}` };
}

async function run() {
  const files = new Map(); // archivo de WAHA -> bytes
  const waha = await fakeServer(({ url }) => {
    const name = url.split('/').pop();
    if (url.startsWith('/api/files/')) return files.has(name) ? [200, files.get(name), 'application/octet-stream'] : [404, { message: 'no existe' }];
    if (url.startsWith('/api/send')) return [201, { id: 'true_' + crypto.randomBytes(4).toString('hex') }];
    return [200, { status: 'WORKING' }];
  });
  const n8n = await fakeServer(() => [200, { ok: true }]);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-capturas-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = { WAHA_URL: waha.url, WAHA_API_KEY: 'clave-waha', WAHA_SESSION: 'default', WAHA_HOOK_HMAC_KEY: HMAC, RTQ_N8N_WHATSAPP_URL: n8n.url + '/webhook/rtq-whatsapp', RTQ_N8N_TOKEN: TOKEN };
  const start = async () => {
    const app = createApp({ dataDir, logger: silent, storage: STORAGE, env });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    cleanup.push(() => app.server.close());
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (route, { method = 'GET', headers = {}, body, raw } = {}) => {
      const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
      const buffer = Buffer.from(await res.arrayBuffer());
      let data = buffer.toString(); try { data = JSON.parse(data); } catch (e) {}
      return { status: res.status, body: data, buffer, type: res.headers.get('content-type') };
    };
    const login = async username => {
      const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: '1234' }) });
      return { Cookie: res.headers.get('set-cookie').split(';')[0] };
    };
    return { app, call, login };
  };
  const t = await start();
  const admin = await t.login('administrador');
  const caja = await t.login('caja');
  const unique = String(Date.now()).slice(-6);
  let n = 0;
  const order = async (phone, payMethod = 'Yape') => {
    n += 1;
    const r = await t.call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': `capturas-${unique}-${n}` }, body: { mode: 'pickup', customer: { name: 'Prueba Captura', phone }, items: [{ productId: 'clasicos', qty: 1 }], payMethod } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.code;
  };
  const phoneOf = i => '9' + unique + String(i).padStart(2, '0');
  const image = (waId, id, { caption = '', file, bytes = testPng() } = {}) => {
    const name = file || `${id}.png`;
    files.set(name, bytes);
    return { id: 'evt_' + id, event: 'message', session: 'default', payload: { id: `false_${waId}@c.us_${id}`, timestamp: Math.floor(Date.now() / 1000), from: `${waId}@c.us`, fromMe: false, body: caption, hasMedia: true, media: { url: `http://localhost:3000/api/files/default/${name}`, mimetype: 'image/png' }, _data: { notifyName: 'Cliente' } } };
  };
  const webhook = payload => {
    const raw = JSON.stringify(payload);
    return t.call('/webhooks/waha', { method: 'POST', raw, headers: { 'x-webhook-hmac': crypto.createHmac('sha512', HMAC).update(raw).digest('hex'), 'x-webhook-hmac-algorithm': 'sha512' } });
  };
  const eventOf = payload => n8n.received.filter(e => e.body && e.body.messageId === payload.payload.id);

  // 1. Captura válida asociada: el cliente confirmó con su código y luego manda la captura sin código
  const p1 = phoneOf(1); const w1 = '51' + p1;
  const code1 = await order(p1);
  await t.call('/api/internal/whatsapp/confirm', { method: 'POST', headers: { 'x-rtq-token': TOKEN }, body: { code: code1, waId: w1 } });
  const shot1 = image(w1, 'VALIDA');
  assert.equal((await webhook(shot1)).status, 200);
  assert.equal(eventOf(shot1)[0].body.receipt.state, 'saved');
  let o = (await t.call('/api/pedidos/' + code1, { headers: caja })).body;
  assert.equal(o.status, 'new'); assert.equal(o.payVerified, false, 'Queda pendiente de verificación');
  assert.equal(o.receipt.source, 'whatsapp');
  const view1 = await t.call(`/api/pedidos/${code1}/receipt`, { headers: caja });
  assert.equal(view1.status, 200); assert.equal(view1.type, 'image/png');
  assert.ok(view1.buffer.equals(files.get('VALIDA.png')), 'La imagen guardada es la recibida');
  // Asociación inequívoca sin conversación previa: un único pedido pendiente con ese celular
  const p2 = phoneOf(2); const w2 = '51' + p2;
  const code2 = await order(p2);
  const shot2 = image(w2, 'UNICO');
  await webhook(shot2);
  assert.equal(eventOf(shot2)[0].body.receipt.state, 'saved');
  assert.equal(eventOf(shot2)[0].body.receipt.orderId, code2);

  // 2. Captura sin pedido identificable: queda en revisión manual, pendiente de verificación
  const w3 = '51' + phoneOf(3);
  const shot3 = image(w3, 'SINPEDIDO');
  await webhook(shot3);
  const ev3 = eventOf(shot3)[0].body.receipt;
  assert.equal(ev3.state, 'review'); assert.equal(ev3.reason, 'sin_pedido');
  let reviews = (await t.call('/api/receipt-reviews', { headers: caja })).body.reviews;
  const r3 = reviews.find(r => r.id === ev3.reviewId);
  assert.ok(r3, 'Aparece en el panel'); assert.equal(r3.status, 'pendiente'); assert.equal(r3.waId, w3);
  const img3 = await t.call(`/api/receipt-reviews/${r3.id}/image`, { headers: caja });
  assert.equal(img3.status, 200); assert.ok(img3.buffer.equals(files.get('SINPEDIDO.png')));
  const reply3 = await t.call('/api/internal/whatsapp/converse', { method: 'POST', headers: { 'x-rtq-token': TOKEN }, body: eventOf(shot3)[0].body });
  assert.match(reply3.body.reply, /caja la revisará/, 'El cliente sabe que su captura llegó');

  // 3. Varios pedidos posibles: revisión manual con los candidatos; caja la asigna al correcto
  const p4 = phoneOf(4); const w4 = '51' + p4;
  const code4a = await order(p4); const code4b = await order(p4);
  const shot4 = image(w4, 'VARIOS');
  await webhook(shot4);
  const ev4 = eventOf(shot4)[0].body.receipt;
  assert.equal(ev4.state, 'review'); assert.equal(ev4.reason, 'varios_pedidos'); assert.equal(ev4.candidates, 2);
  reviews = (await t.call('/api/receipt-reviews', { headers: caja })).body.reviews;
  assert.deepEqual(reviews.find(r => r.id === ev4.reviewId).candidates.sort(), [code4a, code4b].sort());
  assert.equal((await t.app.repos.orders.getById(code4a)).receipt, null, 'No se asigna sola a ninguno');
  const assigned = await t.call('/api/receipt-reviews/' + ev4.reviewId, { method: 'POST', headers: caja, body: { action: 'assign', orderId: code4b } });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  o = (await t.call('/api/pedidos/' + code4b, { headers: caja })).body;
  assert.equal(o.status, 'new'); assert.equal(o.payVerified, false); assert.ok(o.receipt);
  assert.ok((await t.call(`/api/pedidos/${code4b}/receipt`, { headers: caja })).buffer.equals(files.get('VARIOS.png')));
  assert.equal((await t.call('/api/receipt-reviews/' + ev4.reviewId, { method: 'POST', headers: caja, body: { action: 'assign', orderId: code4a } })).status, 409, 'No se asigna dos veces');

  // 4. Mismo evento recibido dos veces: se procesa una sola vez
  const reviewsBefore = (await t.call('/api/receipt-reviews', { headers: caja })).body.reviews.length;
  await webhook(shot3); await webhook(shot3);
  assert.equal(eventOf(shot3).length, 1, 'n8n recibe el evento una sola vez');
  assert.equal((await t.call('/api/receipt-reviews', { headers: caja })).body.reviews.length, reviewsBefore, 'No se duplica la captura');
  await webhook(shot1);
  assert.equal(eventOf(shot1).length, 1);

  // 5. Archivo inválido: no es una imagen, no se guarda nada y el cliente recibe el aviso
  const w5 = '51' + phoneOf(5);
  const shot5 = image(w5, 'INVALIDO', { bytes: Buffer.from('<html>no soy una imagen</html>') });
  await webhook(shot5);
  assert.equal(eventOf(shot5)[0].body.receipt.state, 'invalid_image');
  assert.ok(!(await t.call('/api/receipt-reviews', { headers: caja })).body.reviews.some(r => r.waId === w5), 'Un archivo inválido no entra a revisión');
  const reply5 = await t.call('/api/internal/whatsapp/converse', { method: 'POST', headers: { 'x-rtq-token': TOKEN }, body: eventOf(shot5)[0].body });
  assert.match(reply5.body.reply, /No pudimos abrir la imagen/);

  // 6. Recargar el panel (reiniciar la API): las capturas siguen disponibles
  const t2 = await start();
  const caja2 = await t2.login('caja');
  const again = (await t2.call('/api/receipt-reviews', { headers: caja2 })).body.reviews;
  assert.ok(again.some(r => r.id === ev3.reviewId), 'La captura en revisión sigue tras recargar');
  assert.ok(!again.some(r => r.id === ev4.reviewId), 'La asignada ya no está pendiente');
  assert.ok((await t2.call(`/api/receipt-reviews/${ev3.reviewId}/image`, { headers: caja2 })).buffer.equals(files.get('SINPEDIDO.png')));
  assert.ok((await t2.call(`/api/pedidos/${code1}/receipt`, { headers: caja2 })).buffer.equals(files.get('VALIDA.png')));

  // 7. Sin acceso del personal no se ven: sin sesión ni con la sesión de un cliente de la web
  const customer = await t.call('/api/customers/register', { method: 'POST', body: { email: `capturas${unique}@correo.pe`, password: 'clave123', name: 'Cliente Web', phone: phoneOf(6) } });
  assert.equal(customer.status, 201);
  const asCustomer = { 'x-customer-token': customer.body.token };
  for (const headers of [{}, asCustomer]) {
    assert.equal((await t.call('/api/receipt-reviews', { headers })).status, 401);
    assert.equal((await t.call(`/api/receipt-reviews/${ev3.reviewId}/image`, { headers })).status, 401);
    assert.equal((await t.call(`/api/pedidos/${code1}/receipt`, { headers })).status, 401);
    assert.equal((await t.call('/api/receipt-reviews/' + ev3.reviewId, { method: 'POST', headers, body: { action: 'discard' } })).status, 401);
  }
  // El personal puede descartar una captura que no corresponde
  assert.equal((await t.call('/api/receipt-reviews/' + ev3.reviewId, { method: 'POST', headers: admin, body: { action: 'discard' } })).body.review.status, 'descartada');

  console.log('Capturas de Yape: asociada al pedido, sin pedido identificable, varios pedidos posibles, evento repetido, archivo inválido, recarga del panel y acceso solo del personal: PASS');
}

run().then(() => cleanup.forEach(f => f())).catch(error => { cleanup.forEach(f => f()); console.error(error); process.exit(1); });
