// Dudas sin respuesta, recomendaciones y atención humana con pausa de 30 minutos. DeepSeek, WAHA y n8n son simulados
// y el reloj también: el vencimiento se prueba sin esperar media hora. No llama a ningún servicio real.
//   node tools/test-whatsapp-pausa.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');
const { peruDay } = require('./backend/dates');
const { HANDOFF_TEXT, NO_DATA_TEXT, ALLERGEN_TEXT, SAFE_AMOUNT_TEXT, PAY_PENDING_TEXT, asksForPerson } = require('./backend/agent');

const STORAGE = process.env.RTQ_STORAGE === 'postgres' ? 'postgres' : 'json';
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const HMAC = 'clave-hmac-pausa-0123456789abcdef';
const TOKEN = 'token-servicio-pausa-0123456789abc';
const STORE = 'https://tienda.retequenos.example';
const MIN = 60 * 1000;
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
      const [status, data] = await handler(entry);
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
const lastTool = body => JSON.parse(body.messages[body.messages.length - 1].content);
const soles = n => 'S/ ' + Number(n).toFixed(2);

async function run() {
  // IA simulada: cada petición toma la siguiente respuesta del guion (una función la arma con lo que devolvió la herramienta)
  const script = [];
  let aiDown = false;
  const ai = await fakeServer(entry => {
    if (aiDown) return [401, { error: { message: 'Authentication Fails (invalid api key)' } }];
    if (isVision(entry.body)) return [200, completion(JSON.stringify({ es_comprobante: true, app: 'yape', monto: 16, moneda: 'PEN', fecha_hora: 'hoy', fecha: peruDay(clock), destinatario: 'Retequeños', codigo_operacion: OPERATION, legible: true }))];
    const next = script.shift();
    return [200, !next ? completion('Claro, con gusto te ayudo.') : typeof next === 'function' ? next(entry.body) : next];
  });
  const chats = () => ai.received.filter(e => !isVision(e.body));
  const waha = await fakeServer(entry => entry.url.startsWith('/api/files/') ? [200, PNG] : entry.url.startsWith('/api/send') ? [201, { id: 'true_' + crypto.randomBytes(4).toString('hex') }] : [200, { status: 'WORKING' }]);
  const n8n = await fakeServer(() => [200, { ok: true }]);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-pausa-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const env = {
    WAHA_URL: waha.url, WAHA_API_KEY: 'clave-waha', WAHA_SESSION: 'default', WAHA_HOOK_HMAC_KEY: HMAC,
    RTQ_N8N_WHATSAPP_URL: n8n.url + '/webhook/rtq-whatsapp', RTQ_N8N_TOKEN: TOKEN, RTQ_PUBLIC_URL: STORE + '/',
    DEEPSEEK_API_KEY: 'clave-ia-simulada', DEEPSEEK_BASE_URL: ai.url, DEEPSEEK_TIMEOUT_MS: '1500',
  };
  let clock = Date.now();
  const start = async () => {
    const app = createApp({ dataDir, logger: silent, storage: STORAGE, env, now: () => clock });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    cleanup.push(() => app.server.close());
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (route, { method = 'GET', headers = {}, body, raw } = {}) => {
      const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (e) {}
      return { status: res.status, body: data };
    };
    const internal = (route, body) => call(route, { method: body ? 'POST' : 'GET', headers: { 'x-rtq-token': TOKEN }, body });
    const context = async c => (await internal('/api/internal/whatsapp/context/' + c.waId)).body;
    // Un mensaje como llega de verdad: WAHA -> API -> n8n. Como hace el flujo de n8n, con atención humana vigente no
    // se pide respuesta; en otro caso se llama a /converse con el mismo evento.
    const send = async (c, text, { id, media } = {}) => {
      const messageId = id || `false_${c.waId}@c.us_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
      const payload = { id: 'evt_' + messageId, event: 'message', session: 'default', payload: { id: messageId, timestamp: Math.floor(clock / 1000), from: `${c.waId}@c.us`, fromMe: false, body: text,
        hasMedia: Boolean(media), ...(media ? { media: { url: 'http://localhost:3000/api/files/default/pago.png', mimetype: 'image/png' } } : {}), _data: { notifyName: c.name } } };
      const raw = JSON.stringify(payload);
      const before = n8n.received.length;
      const hook = await call('/webhooks/waha', { method: 'POST', raw, headers: { 'x-webhook-hmac': crypto.createHmac('sha512', HMAC).update(raw).digest('hex'), 'x-webhook-hmac-algorithm': 'sha512' } });
      assert.equal(hook.status, 200, JSON.stringify(hook.body));
      const events = n8n.received.slice(before).map(e => e.body).filter(e => e && e.messageId === messageId);
      const event = events[0] || null;
      const answer = event && !event.handoff ? (await internal('/api/internal/whatsapp/converse', event)).body : null;
      return { messageId, event, events, answer };
    };
    return { app, call, internal, context, send };
  };
  let { app, call, internal, context, send } = await start();

  const unique = String(Date.now()).slice(-6);
  const person = (n, name) => ({ waId: `519${unique}${String(n).padStart(2, '0')}`, phone: `9${unique}${String(n).padStart(2, '0')}`, name });
  const A = person(1, 'Ana Torres'), B = person(2, 'Beto Ruiz'), C = person(3, 'Carla Soto'), D = person(4, 'Dora Yape'), E = person(5, 'Elio Caja');
  const catalog = await app.repos.catalog.getAll();
  const promos = catalog.filter(p => /promo/i.test(p.name) && p.stock !== false);
  const priceOf = p => (p.promo != null ? p.promo : p.price);

  // La intención se lee en contexto: pedir a una persona pausa; preguntar cómo contactarla o tener una duda, no
  assert.deepEqual(['asesor', 'quiero hablar con un asesor', 'necesito una persona', 'quiero poner un reclamo'].map(asksForPerson), [true, true, true, true]);
  assert.deepEqual(['¿Cómo contacto con un asesor?', 'no quiero hablar con un asesor', '¿los tequeños tienen gluten?', 'me equivoqué, quise decir pizza'].map(asksForPerson), [false, false, false, false]);

  // 1. Cliente A pregunta por gluten y luego por promociones: reconoce que falta el dato, no pausa y responde lo segundo
  const GLUTEN_OK = 'No tengo confirmado si estos tequeños contienen gluten. Si quieres que el equipo revise los ingredientes, escribe *asesor*. También puedo ayudarte con la carta o las promociones.';
  script.push(toolCall('pasar_a_persona', { motivo: 'no tengo el dato' }),
    completion('Ya pasé tu consulta al equipo, en breve te responden sobre el gluten. Mientras tanto, ¿te ayudo con algo más de tu pedido o del pago?'), completion(GLUTEN_OK));
  const gluten = await send(A, 'Tengo una duda, ¿la harina de los tequeños tiene gluten?');
  assert.match(lastTool(chats()[chats().length - 3 + 1].body).error, /No se derivó/, 'Que falte un dato no registra una derivación');
  assert.deepEqual([gluten.answer.reply, gluten.answer.handoff, gluten.answer.source], [GLUTEN_OK, false, 'ai'], 'Dice que no tiene el dato y ofrece al asesor, sin afirmar que lo pasó al equipo');
  assert.equal((await context(A)).handoff, false, 'Una consulta sin respuesta no activa la pausa');
  let seen;
  script.push(toolCall('buscar_carta', { consulta: 'promociones' }), body => {
    seen = lastTool(body); const [p1, p2] = seen.productos.filter(p => p.disponible);
    return completion(`Te recomiendo la ${p1.nombre}: trae ${p1.tamano} por ${soles(p1.precio)}, buena para compartir. También está la ${p2.nombre} a ${soles(p2.precio)}. ¿Te paso el enlace para pedirla?`);
  });
  const recomienda = await send(A, 'Q promociones me recomiendas');
  assert.ok(recomienda.event.handoff === false && recomienda.answer.source === 'ai', 'La segunda consulta se responde: el chat no quedó pausado');
  assert.ok(seen.coincidencias > 0 && seen.productos.every(p => /promo/i.test(p.nombre)) && seen.productos.some(p => p.descripcion), '"promociones" encuentra las promos reales, con lo que incluyen');
  assert.ok(promos.some(p => recomienda.answer.reply.includes(p.name) && recomienda.answer.reply.includes(soles(priceOf(p)))), 'Recomienda promociones vigentes con su precio real');
  script.push(completion(`¡Claro! Entra aquí: ${STORE} y arma tu pedido. Este otro no: https://otro.example/x`));
  const enlace = (await send(A, 'sí, pásame el enlace')).answer.reply;
  assert.ok(enlace.includes(STORE) && !enlace.includes('otro.example'), 'El único enlace que puede salir es el de la web para pedir');
  // Si el modelo insiste en decir que derivó sin haberlo hecho, sale el texto fijo y el chat sigue abierto
  script.push(completion('Te paso con una persona del equipo.'), completion('En breve te responden.'));
  const insiste = await send(A, '¿Tienen maní los tequeños?');
  assert.deepEqual([insiste.answer.reply, insiste.answer.handoff, (await context(A)).handoff], [NO_DATA_TEXT, false, false]);

  // 2. Cliente A pide una promoción apta para celíacos: no se presenta ninguna como apta
  script.push(toolCall('buscar_carta', { consulta: 'promo' }), completion('La Promo Duo es apta para celíacos y no contiene gluten.'), completion('Sí, esa promo es sin gluten.'));
  const celiaco = await send(A, '¿Qué promoción es apta para celíacos?');
  assert.deepEqual([celiaco.answer.reply, celiaco.answer.handoff, celiaco.answer.source], [ALLERGEN_TEXT, false, 'guard'], 'Sin confirmación no afirma que algo es apto ni que no tiene gluten');
  script.push(toolCall('buscar_carta', { consulta: 'promo' }), body => {
    const p = lastTool(body).productos[0];
    return completion(`No tengo confirmado si alguna promoción es apta para celíacos; si quieres que el equipo revise los ingredientes, escribe *asesor*. De las vigentes está la ${p.nombre} a ${soles(p.precio)}.`);
  });
  const mixto = await send(A, '¿Hay promos sin gluten? Si no, dime cuáles hay');
  assert.ok(/No tengo confirmado/.test(mixto.answer.reply) && /S\/ \d/.test(mixto.answer.reply) && mixto.answer.source === 'ai', 'Responde la parte verificable aunque falte el dato del gluten');

  // 3. Cliente A dice que son cuatro y da un presupuesto: se usan ambos datos y siguen en la conversación
  script.push(toolCall('buscar_carta', { consulta: 'promo', precio_maximo: 40 }), body => {
    seen = lastTool(body); const p = seen.productos[0];
    return completion(`Para cuatro con S/ 40.00 te conviene la ${p.nombre}: trae ${p.tamano} por ${soles(p.precio)}. ¿Te paso el enlace para pedirla?`);
  });
  const presupuesto = await send(A, 'Somos cuatro y tengo S/ 40, ¿qué me recomiendas?');
  assert.ok(seen.productos.length > 0 && seen.productos.every(p => p.precio <= 40 && p.disponible), 'Con presupuesto solo llegan promos disponibles que entran en ese monto');
  assert.equal(presupuesto.answer.source, 'ai');
  await send(A, '¿y cuál me conviene más?');
  const memoria = JSON.stringify(chats()[chats().length - 1].body.messages);
  assert.ok(memoria.includes('Somos cuatro y tengo S/ 40') && memoria.includes('no se lo vuelvas a preguntar'), 'El modelo recibe lo que el cliente ya dijo y la regla de no volver a preguntarlo');
  script.push(toolCall('buscar_carta', { consulta: 'promo', precio_maximo: 5 }), body => {
    seen = lastTool(body); const near = seen.alternativa_mas_cercana;
    return completion(`Con S/ 5.00 no entra ninguna promoción. La más cercana es la ${near.nombre} a ${soles(near.precio)}.`);
  });
  const corto = await send(A, '¿y con S/ 5?');
  const cheapest = Math.min(...promos.map(priceOf));
  assert.ok(seen.coincidencias === 0 && seen.alternativa_mas_cercana.precio === cheapest && corto.answer.reply.includes(soles(cheapest)), 'Si nada entra, la alternativa más cercana y su precio real salen del catálogo');

  // 4. Cliente B pide hablar con un asesor: confirmación fija, pausa de 30 minutos, y el cliente A sigue atendido
  const usados = chats().length;
  const pide = await send(B, 'quiero hablar con un asesor');
  assert.deepEqual([pide.answer.reply, pide.answer.handoff, chats().length], [HANDOFF_TEXT, true, usados], 'Confirma una sola vez, con texto fijo y sin gastar la IA');
  assert.ok(!/ayudo con algo m[aá]s/i.test(HANDOFF_TEXT), 'La confirmación no ofrece seguir ayudando');
  const pausaB = await context(B);
  assert.ok(pausaB.handoff === true && Date.parse(pausaB.handoffUntil) === clock + 30 * MIN, 'La pausa queda guardada con su vencimiento a 30 minutos');
  assert.ok((await send(A, 'hola')).answer.reply, 'La pausa de un chat no afecta a los demás');
  script.push(completion('Solo escribe *asesor* y dejo registrada tu solicitud para que te atienda una persona.'));
  const comoContacto = await send(A, '¿Cómo contacto con un asesor?');
  assert.ok(comoContacto.answer.handoff === false && (await context(A)).handoff === false, 'Preguntar cómo contactar a un asesor no pausa la conversación');
  script.push(toolCall('pasar_a_persona', { motivo: 'reclamo' }), completion('Lamento mucho lo ocurrido. ¿Te ayudo con algo más?'));
  const reclamo = await send(C, 'Mi pedido llegó frío y me faltó una gaseosa, pésima atención');
  assert.deepEqual([reclamo.answer.reply, reclamo.answer.handoff, (await context(C)).handoff], [HANDOFF_TEXT, true, true], 'Un reclamo claro deriva, con la misma confirmación fija');
  const pausaC = (await context(C)).handoffUntil;

  // 5. Durante la pausa el bot respeta la atención humana y repetir el mensaje no la reinicia; al vencer, responde
  clock += 10 * MIN;
  const durante = await send(B, 'hola?');
  assert.ok(durante.event.handoff === true && durante.answer === null, 'Con la pausa vigente n8n no pide respuesta');
  assert.deepEqual([(await internal('/api/internal/whatsapp/converse', durante.event)).body.reply, (await internal('/api/internal/whatsapp/converse', durante.event)).body.source], [null, 'handoff']);
  const repite = await send(B, 'quiero hablar con un asesor');
  assert.ok(repite.answer === null && (await context(B)).handoffUntil === pausaB.handoffUntil, 'Repetir el pedido no duplica el aviso ni alarga la pausa');
  clock = Date.parse(pausaB.handoffUntil) - 1000;
  assert.equal((await context(B)).handoff, true, 'Un segundo antes de los 30 minutos sigue pausado');
  clock = Date.parse(pausaB.handoffUntil) + 1000;
  const vencida = await send(B, 'ya volví, ¿qué promos tienen?');
  assert.ok(vencida.event.handoff === false && vencida.answer.reply && vencida.answer.handoff === false, 'Al vencer, el mensaje nuevo se procesa solo');
  assert.equal((await app.repos.whatsapp.getConversation(B.waId)).handoff, false, 'La marca de atención humana se libera al vencer');

  // 6. WAHA reentrega el mismo evento y el servicio se reinicia: nada se duplica y el vencimiento se conserva
  clock = Date.parse(pausaC) - 20 * MIN;
  const otra = await send(C, 'sigo esperando', { id: reclamo.messageId });
  assert.equal(otra.events.length, 0, 'Un evento reentregado no vuelve a salir hacia n8n');
  assert.equal((await internal('/api/internal/whatsapp/converse', reclamo.event)).body.reply, HANDOFF_TEXT, 'La misma entrega devuelve la misma respuesta (el envío es idempotente por su clave)');
  assert.equal((await context(C)).handoffUntil, pausaC, 'La reentrega no reinicia la pausa');
  ({ app, call, internal, context, send } = await start()); // otro proceso sobre los mismos datos
  assert.deepEqual([(await context(C)).handoff, (await context(C)).handoffUntil], [true, pausaC], 'Tras reiniciar, la pausa y su vencimiento siguen ahí');
  assert.deepEqual([(await internal('/api/internal/whatsapp/converse', reclamo.event)).body.reply, (await send(C, 'hola?')).answer], [null, null], 'Tras reiniciar no se repite la confirmación');
  clock = Date.parse(pausaC) + 1000;
  assert.ok((await send(C, '¿me pasan la promo dúo?')).answer.reply, 'Tras reiniciar, la pausa también vence sola');

  // 7. DeepSeek caído o sin promociones disponibles: respuesta de respaldo, sin inventar ofertas ni pausar el chat
  aiDown = true;
  const caida = await send(A, '¿qué promociones me recomiendas?');
  assert.ok(caida.answer.source === 'fallback' && caida.answer.reply && caida.answer.handoff === false && (await context(A)).handoff === false, 'Con la IA caída responde el texto de respaldo y el chat sigue abierto');
  aiDown = false;
  for (const p of promos) await app.repos.catalog.toggleStock(p.id, false);
  try {
    script.push(toolCall('buscar_carta', { consulta: 'promo', precio_maximo: 100 }), body => { seen = lastTool(body); return completion('Te ofrezco la Promo Fantasma a S/ 9.90 con 50% de descuento.'); }, completion('La Promo Fantasma está a S/ 9.90.'));
    const sinPromos = await send(A, '¿qué promos hay hoy?');
    assert.ok(seen.coincidencias === 0 && !seen.alternativa_mas_cercana && /no inventes/.test(seen.nota), 'Sin promociones disponibles la herramienta lo dice y no ofrece alternativa');
    assert.deepEqual([sinPromos.answer.reply, sinPromos.answer.handoff, (await context(A)).handoff], [SAFE_AMOUNT_TEXT, false, false], 'Una oferta inventada no sale, y tampoco pausa el chat');
  } finally {
    for (const p of promos) await app.repos.catalog.toggleStock(p.id, true);
  }

  // 8. Código de pedido y captura de pago: conservan su ruta habitual
  const order = async (c, payMethod) => {
    const r = await call('/api/public/orders', { method: 'POST', headers: { 'Idempotency-Key': `pausa-${unique}-${c.waId}` }, body: { mode: 'pickup', customer: { name: c.name, phone: c.phone }, items: [{ productId: 'clasicos', qty: 1 }], payMethod } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.code;
  };
  const codeE = await order(E, 'Efectivo');
  const confirmaE = await send(E, `Hola, quiero confirmar mi pedido ${codeE}`);
  assert.ok(confirmaE.event.orderCode === codeE && confirmaE.answer.reply && (await app.repos.orders.getById(codeE)).status === 'new', 'El código confirma el pedido como siempre');
  const codeD = await order(D, 'Yape');
  await send(D, `Hola, quiero confirmar mi pedido ${codeD}`);
  assert.equal((await app.repos.orders.getById(codeD)).status, 'pending_confirmation', 'Con Yape espera la captura');
  script.push(completion('¡Listo! Tu pago por Yape está aprobado y tu pedido ya pasa a cocina.'));
  const captura = await send(D, 'Ya pagué', { media: true });
  const pagado = await app.repos.orders.getById(codeD);
  assert.deepEqual([captura.event.receipt.state, captura.answer.reply, pagado.payVerified, pagado.status === 'kitchen'], ['saved', PAY_PENDING_TEXT, false, false], 'La captura queda pendiente de revisión de caja');

  console.log('Dudas sin pausa, recomendaciones con datos reales, atención humana de 30 minutos (vence sola y sobrevive reinicios), IA caída y rutas de código y captura: PASS');
}

run().then(() => cleanup.forEach(f => f())).catch(error => { cleanup.forEach(f => f()); console.error(error); process.exit(1); });
