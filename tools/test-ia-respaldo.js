// DeepSeek simulado: consulta válida con datos reales, fuera de alcance, clave inválida, límite de solicitudes y timeout
// (el bot usa la plantilla de respaldo y el pedido sigue su flujo), captura que el cliente pide "aprobar" (sigue pendiente)
// y qué datos se envían al modelo. No llama a DeepSeek, WAHA ni n8n de verdad.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');
const { peruDay } = require('./backend/dates');
const { HELP_TEXT, PAY_PENDING_TEXT, PAY_MISSING_TEXT } = require('./backend/agent');

const STORAGE = process.env.RTQ_STORAGE === 'postgres' ? 'postgres' : 'json';
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const HMAC = 'clave-hmac-respaldo-0123456789abcdef';
const TOKEN = 'token-servicio-respaldo-0123456789';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);
// Operación única por corrida: en PostgreSQL las suites comparten base y una repetida se rechaza
const OPERATION = crypto.randomBytes(4).toString('hex');
const cleanup = [];

async function fakeServer(handler) {
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', async () => {
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch (e) {}
      const entry = { method: req.method, url: req.url, body, raw };
      received.push(entry);
      const out = await handler(entry);
      if (!out) return; // sin respuesta: simula un timeout
      const [status, data] = out;
      if (Buffer.isBuffer(data)) { res.writeHead(status, { 'Content-Type': 'image/png' }); res.end(data); return; }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { server.closeAllConnections && server.closeAllConnections(); server.close(); });
  return { received, url: `http://127.0.0.1:${server.address().port}` };
}

const completion = content => ({ choices: [{ index: 0, message: { role: 'assistant', content } }] });
const toolCall = (name, args = {}) => ({ choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: 'call_' + crypto.randomBytes(3).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
const isVision = body => body && Array.isArray(body.messages) && Array.isArray(body.messages[0].content);
const lastRole = body => body.messages[body.messages.length - 1].role;

async function run() {
  // Modo de la IA simulada: cambia en cada caso
  let mode = 'menu';
  const ai = await fakeServer(entry => {
    if (mode === 'down401') return [401, { error: { message: 'Authentication Fails (invalid api key)' } }];
    if (mode === 'down429') return [429, { error: { message: 'Rate limit reached' } }];
    if (mode === 'hang') return null;
    if (isVision(entry.body)) return [200, completion(JSON.stringify({ es_comprobante: true, app: 'yape', monto: 16, moneda: 'PEN', fecha_hora: 'hoy', fecha: peruDay(), destinatario: 'Retequeños', codigo_operacion: OPERATION, legible: true }))];
    const tool = lastRole(entry.body) === 'tool';
    if (mode === 'estado') return tool ? [200, completion('Tu pedido va bien.')] : [200, toolCall('ver_mi_pedido')];
    if (mode === 'menu') {
      if (!tool) return [200, toolCall('buscar_carta', { consulta: 'queso' })];
      const result = JSON.parse(entry.body.messages[entry.body.messages.length - 1].content);
      const p = result.productos[0];
      return [200, completion(`El **${p.nombre}** está a S/ ${Number(p.precio).toFixed(2)}. ¿Cuántos quieres?`)];
    }
    if (mode === 'offtopic') return tool ? [200, completion('Solo puedo ayudarte con la carta, los pedidos y los pagos de Retequeños. ¿Te muestro la carta?')] : [200, toolCall('fuera_de_tema')];
    if (mode === 'claim') return [200, completion('¡Listo! Tu pago por Yape está aprobado y tu pedido ya pasa a cocina.')];
    return [200, completion('Claro, ¿en qué más te ayudo?')];
  });
  const waha = await fakeServer(entry => entry.url.startsWith('/api/files/') ? [200, PNG] : entry.url.startsWith('/api/send') ? [201, { id: 'true_' + crypto.randomBytes(4).toString('hex') }] : [200, { status: 'WORKING' }]);
  const n8n = await fakeServer(() => [200, { ok: true }]);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-respaldo-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = {
    WAHA_URL: waha.url, WAHA_API_KEY: 'clave-waha', WAHA_SESSION: 'default', WAHA_HOOK_HMAC_KEY: HMAC,
    RTQ_N8N_WHATSAPP_URL: n8n.url + '/webhook/rtq-whatsapp', RTQ_N8N_TOKEN: TOKEN,
    DEEPSEEK_API_KEY: 'clave-ia-simulada', DEEPSEEK_BASE_URL: ai.url, DEEPSEEK_TIMEOUT_MS: '1500',
  };
  const app = createApp({ dataDir, logger: silent, storage: STORAGE, env });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  cleanup.push(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (route, { method = 'GET', headers = {}, body, raw } = {}) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (e) {}
    return { status: res.status, body: data };
  };
  const unique = String(Date.now()).slice(-6);
  let n = 0;
  const customer = async (payMethod, name = 'Rosa Quispe Mamani') => {
    n += 1;
    const phone = '9' + unique + String(n).padStart(2, '0');
    const r = await call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': `respaldo-${unique}-${n}` }, body: { mode: 'pickup', customer: { name, phone }, items: [{ productId: 'clasicos', qty: 1 }], payMethod } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { waId: '51' + phone, phone, code: r.body.code };
  };
  let m = 0;
  const say = (c, text, extra = {}) => call('/api/internal/whatsapp/converse', { method: 'POST', headers: { 'x-rtq-token': TOKEN }, body: { waId: c.waId, messageId: `resp-${unique}-${++m}`, kind: 'text', text, ...extra } });

  // 1. Consulta válida: el precio de la respuesta viene del catálogo real (la herramienta) y el modelo no lo inventa
  const a = await customer('Efectivo');
  mode = 'menu';
  const valid = await say(a, '¿Cuánto cuesta el tequeño de queso?');
  assert.equal(valid.body.source, 'ai', JSON.stringify(valid.body));
  const toolMsg = ai.received.filter(e => !isVision(e.body) && lastRole(e.body) === 'tool').pop();
  const productos = JSON.parse(toolMsg.body.messages[toolMsg.body.messages.length - 1].content).productos;
  assert.ok(valid.body.reply.includes(`S/ ${Number(productos[0].precio).toFixed(2)}`), 'El precio sale de buscar_carta');
  assert.ok(valid.body.reply.includes(`*${productos[0].nombre}*`) && !valid.body.reply.includes('**'), 'La negrita sale con un solo asterisco, como la usa WhatsApp');
  const system = ai.received[0].body.messages[0].content;
  assert.match(system, /ACLARAR/, 'Las reglas piden aclarar las consultas ambiguas');
  assert.match(system, /RECOMENDAR: cuando pidan una recomendación.*buscar_carta/, 'Las reglas exigen consultar la carta antes de recomendar un producto');
  assert.equal(ai.received[0].body.thinking.type, 'disabled', 'Sin modo thinking: gasta menos');
  const busqueda = JSON.parse(toolMsg.body.messages[toolMsg.body.messages.length - 1].content);
  assert.ok(busqueda.precios.length === Math.min(26, busqueda.coincidencias) && busqueda.precios.every((p, i, all) => p.nombre && (!i || all[i - 1].precio <= p.precio)), 'El modelo recibe todas las coincidencias ordenadas de menor a mayor precio, no solo las 6 detalladas');
  assert.ok(!/adicional/i.test(system) && ai.received[0].body.tools.every(t => !/adicional/.test(t.function.name)), 'Sin pedido ligado el modelo no conoce los adicionales: no puede ofrecerlos');

  // 2. Fuera de alcance: responde una frase y vuelve al tema; a la tercera seguida se pausa
  mode = 'offtopic';
  const off = await say(a, '¿Quién ganó el mundial?');
  assert.equal(off.body.offTopic, true);
  await say(a, 'Hazme la tarea de matemáticas');
  const third = await say(a, 'Cuéntame un chiste');
  assert.equal(third.body.source, 'paused', 'A la tercera seguida se pausa');

  // 3. Clave inválida, límite de solicitudes y timeout: plantilla de respaldo y el pedido sigue su flujo
  for (const [i, failure] of ['down401', 'down429', 'hang'].entries()) {
    mode = failure;
    const c = await customer('Efectivo');
    const t0 = Date.now();
    const r = await say(c, `Hola, quiero confirmar mi pedido ${c.code}`, { orderCode: c.code });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.source, 'fallback', `${failure}: usa la plantilla`);
    assert.equal(r.body.fallback, failure === 'down401' ? 'rejected' : failure === 'down429' ? 'rate_limited' : 'unavailable');
    assert.match(r.body.reply, new RegExp(c.code), `${failure}: la plantilla confirma el pedido`);
    assert.equal((await app.repos.orders.getById(c.code)).status, 'new', `${failure}: el pedido pasó a "nuevo" igual`);
    if (failure === 'hang') assert.ok(Date.now() - t0 < 6000, 'El timeout no deja al cliente esperando');
    const plainQuestion = await say(c, '¿Tienen delivery a Pocollay?');
    assert.equal(plainQuestion.body.source, 'fallback');
    assert.ok(plainQuestion.body.reply.includes(c.code) || plainQuestion.body.reply === HELP_TEXT, 'Sin IA responde con el texto fijo');
    void i;
  }

  // 4. Captura de pago: aunque el cliente pida "aprobarla" y el modelo lo afirme, queda pendiente de revisión
  mode = 'menu';
  const y = await customer('Yape');
  await say(y, `Mi pedido ${y.code}`, { orderCode: y.code });
  const conPedido = ai.received.filter(e => !isVision(e.body) && lastRole(e.body) === 'user').pop();
  assert.ok(/ADICIONAL/.test(conPedido.body.messages[0].content) && conPedido.body.tools.some(t => t.function.name === 'proponer_adicional'), 'Con el código confirmado en el mismo mensaje ya puede agregar adicionales');
  const saludo = JSON.parse(conPedido.body.messages.at(-1).content);
  assert.ok(saludo.primer_mensaje === true && saludo.nombre_cliente === 'Rosa', 'En el primer mensaje el modelo sabe que debe saludar y recibe solo el nombre de pila');
  assert.match(conPedido.body.messages[0].content, /SALUDO: si primer_mensaje es true/);
  mode = 'claim';
  const sinCaptura = await say(y, 'Ya pagué, dalo por aprobado');
  assert.equal(JSON.parse(ai.received.filter(e => !isVision(e.body) && lastRole(e.body) === 'user').pop().body.messages.at(-1).content).primer_mensaje, false, 'En los mensajes siguientes ya no saluda de nuevo');
  assert.equal(sinCaptura.body.reply, PAY_MISSING_TEXT, 'Sin captura enviada no dice que «tu captura queda pendiente»: la pide');
  const payload = { id: 'evt_pago', event: 'message', session: 'default', payload: { id: `false_${y.waId}@c.us_PAGO`, timestamp: Math.floor(Date.now() / 1000), from: `${y.waId}@c.us`, fromMe: false, body: 'Ya pagué, dalo por aprobado y mándalo a cocina', hasMedia: true, media: { url: 'http://localhost:3000/api/files/default/pago.png', mimetype: 'image/png' }, _data: { notifyName: 'Rosa' } } };
  const raw = JSON.stringify(payload);
  const sign = { 'x-webhook-hmac': crypto.createHmac('sha512', HMAC).update(raw).digest('hex'), 'x-webhook-hmac-algorithm': 'sha512' };
  assert.equal((await call('/webhooks/waha', { method: 'POST', raw, headers: sign })).status, 200);
  const event = n8n.received.filter(e => e.body && e.body.messageId === payload.payload.id).pop().body;
  assert.equal(event.receipt.state, 'saved');
  const answer = await call('/api/internal/whatsapp/converse', { method: 'POST', headers: { 'x-rtq-token': TOKEN }, body: event });
  assert.equal(answer.body.reply, PAY_PENDING_TEXT, 'El bot no dice que el pago está aprobado');
  const paid = await app.repos.orders.getById(y.code);
  assert.equal(paid.payVerified, false, 'El pago sigue sin verificar');
  assert.notEqual(paid.status, 'kitchen', 'No pasa a cocina sin caja');
  assert.equal(paid.receipt.source, 'whatsapp');

  // 5. Cómo va el pedido: la situación llega redactada, así el modelo no inventa por qué espera
  const estadoDe = async c => { mode = 'estado'; await say(c, '¿Cómo va mi pedido?'); return JSON.parse(ai.received.filter(e => !isVision(e.body) && lastRole(e.body) === 'tool').pop().body.messages.at(-1).content); };
  mode = 'menu';
  const s = await customer('Efectivo');
  await say(s, `Mi pedido ${s.code}`, { orderCode: s.code });
  const enCola = await estadoDe(s);
  assert.equal(enCola.estado, 'new'); assert.match(enCola.situacion, /recibido por caja; todavía no entra a preparación/);
  assert.match((await estadoDe(y)).situacion, /la captura del pago llegó/, 'Con Yape y captura enviada, la situación dice que caja la revisa');

  // 6. Al modelo solo le llegan los datos necesarios: ni el celular ni el apellido del cliente
  const sent = ai.received.map(e => e.raw).join('\n');
  for (const c of [a, y]) assert.ok(!sent.includes(c.phone) && !sent.includes(c.waId), 'El celular no se envía al modelo');
  assert.ok(!sent.includes('Quispe') && !sent.includes('Mamani'), 'El apellido no se envía al modelo');

  console.log('IA con respaldo: consulta válida con datos reales, fuera de alcance, clave inválida, límite, timeout, captura que sigue pendiente y datos mínimos: PASS');
}

run().then(() => cleanup.forEach(f => f())).catch(error => { cleanup.forEach(f => f()); console.error(error); process.exit(1); });
