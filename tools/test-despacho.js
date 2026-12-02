// Despacho a motorizados con un destino simulado: envío aceptado, rechazo de WAHA, timeout, destino sin configurar,
// doble clic y reintento después de un fallo. En cada caso se revisa el pedido en la API y lo que muestra el panel.
// El pedido solo pasa a reparto cuando WAHA acepta el aviso; un reintento usa la misma clave y nunca duplica.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');

const STORAGE = process.env.RTQ_STORAGE === 'postgres' ? 'postgres' : 'json';
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const GROUP = '120363999000000001@g.us'; // destino simulado: nunca sale a WhatsApp, lo recibe el WAHA de prueba
const cleanup = [];

// Funciones del panel que pintan el despacho, ejecutadas con el pedido que devuelve la API
function panelView() {
  const code = fs.readFileSync(path.join(root, 'app/js/admin/modules/kanban.module.js'), 'utf8');
  const fn = name => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n    \\}`).exec(code)[0];
  const sandbox = { DRIVERS: [] };
  vm.runInNewContext(`${fn('escapeHtml')}\n${fn('dispatchBadgeHtml')}\n${fn('dispatchSectionHtml')}\nthis.badge = dispatchBadgeHtml; this.section = dispatchSectionHtml;`, sandbox);
  const strip = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return ord => ({ badge: strip(sandbox.badge(ord)), section: strip(sandbox.section(ord)) });
}

async function startWaha() {
  const state = { mode: 'ok', group: [], attempts: 0, sends: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (!req.url.startsWith('/api/send')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"status":"WORKING"}'); return; }
      state.sends += 1; // cualquier destino
      if (body.chatId === GROUP) state.attempts += 1;
      if (state.mode === 'hang') return; // no responde: la API corta por timeout
      if (state.mode === 'reject') { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"message":"Session default is not WORKING"}'); return; }
      const reply = () => {
        if (body.chatId === GROUP) state.group.push(body.text);
        res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: 'true_' + GROUP + '_' + state.attempts }));
      };
      state.mode === 'slow' ? setTimeout(reply, 400) : reply();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { server.closeAllConnections && server.closeAllConnections(); server.close(); });
  return { state, url: `http://127.0.0.1:${server.address().port}` };
}

async function startApp(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-despacho-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  const app = createApp({ dataDir, logger: silent, storage: STORAGE, env: { RTQ_PUBLIC_URL: 'https://api.ejemplo.pe', RTQ_N8N_TOKEN: 'token-despacho', WAHA_API_KEY: 'clave-waha', WAHA_TIMEOUT_MS: '1000', ...env } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  cleanup.push(() => app.server.close(), () => fs.rmSync(dataDir, { recursive: true, force: true }));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (route, { method = 'GET', headers = {}, body } = {}) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (e) {}
    return { status: res.status, body: data };
  };
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'administrador', password: '1234' }) });
  const admin = { Cookie: res.headers.get('set-cookie').split(';')[0] };
  let n = 0;
  // Pedido de delivery en efectivo ya en cocina, listo para despachar
  const kitchenOrder = async (customer = 'Lucía Despacho') => {
    n += 1;
    const created = await call('/api/caja/pedidos', { method: 'POST', headers: admin, body: { customer, phone: '9' + String(Date.now()).slice(-6) + String(n).padStart(2, '0'), mode: 'delivery', payMethod: 'Efectivo', address: 'Av. Bolognesi 450', deliveryFee: 5, items: [{ productId: 'clasicos', qty: 1 }] } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.order.id;
    assert.equal((await call('/api/pedidos/' + id, { method: 'PATCH', headers: admin, body: { status: 'kitchen' } })).status, 200);
    return id;
  };
  const dispatch = (id, body = {}) => call(`/api/pedidos/${id}/dispatch`, { method: 'POST', headers: admin, body });
  const order = async id => (await call('/api/pedidos/' + id, { headers: admin })).body;
  return { app, call, admin, kitchenOrder, dispatch, order };
}

async function run() {
  const view = panelView();
  const waha = await startWaha();
  const t = await startApp({ WAHA_URL: waha.url, WAHA_GROUP_CHAT_ID: GROUP });

  // 1. Envío aceptado: WAHA acepta el aviso al destino y recién entonces el pedido pasa a reparto
  const a = await t.kitchenOrder();
  const ok = await t.dispatch(a);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  let o = await t.order(a);
  assert.equal(o.status, 'delivery');
  assert.equal(o.dispatch.status, 'offered'); assert.equal(o.dispatch.notify, 'sent');
  assert.equal(waha.state.group.length, 1);
  assert.ok(!waha.state.group[0].includes('Lucía') && !waha.state.group[0].includes('Bolognesi'), 'El aviso al grupo no lleva datos del cliente');
  assert.match(view(o).badge, /Ofrecido al grupo/);
  assert.ok(!waha.state.group[0].includes('PRUEBA'), 'Un pedido real no lleva la marca de prueba');
  // Un pedido de prueba sale marcado en el grupo: nadie debe tomarlo ni despacharlo
  const prueba = await t.kitchenOrder('PRUEBA NO DESPACHAR');
  assert.equal((await t.dispatch(prueba)).status, 200);
  assert.ok(waha.state.group[1].startsWith('🧪 PRUEBA — NO DESPACHAR. 🛵 Pedido ' + prueba), 'El aviso de un pedido de prueba lo dice al inicio');
  waha.state.group.pop(); waha.state.attempts -= 1; // el resto de la suite cuenta los avisos desde el primero

  // 2. Rechazo de WAHA: error de notificación, el pedido sigue en cocina
  waha.state.mode = 'reject';
  const b = await t.kitchenOrder();
  const rejected = await t.dispatch(b);
  assert.equal(rejected.status, 502);
  o = await t.order(b);
  assert.equal(o.status, 'kitchen', 'Conserva el estado anterior');
  assert.equal(o.dispatch.status, 'failed'); assert.equal(o.dispatch.notify, 'failed');
  assert.match(o.dispatch.lastError, /WAHA rechazó/);
  assert.match(view(o).badge, /Aviso a motorizados no enviado/);
  assert.match(view(o).section, /El aviso no se envió .*sigue en cocina/);
  assert.match(view(o).section, /Reintentar envío/);
  // Mover el pedido a reparto también exige el aviso aceptado
  const moved = await t.call('/api/pedidos/' + b, { method: 'PATCH', headers: t.admin, body: { status: 'delivery' } });
  assert.equal(moved.status, 502); assert.equal(moved.body.order.status, 'kitchen');
  const failedKey = (await t.order(b)).dispatch.key;

  // 3. Reintento después del fallo: misma clave de idempotencia, se envía una vez y el pedido pasa a reparto
  waha.state.mode = 'ok';
  const before = waha.state.group.length;
  const retried = await t.dispatch(b);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  o = await t.order(b);
  assert.equal(o.status, 'delivery'); assert.equal(o.dispatch.status, 'offered');
  assert.equal(o.dispatch.key, failedKey, 'El reintento usa la misma clave');
  assert.equal(waha.state.group.length, before + 1);
  // Otro reintento con el aviso ya aceptado no manda nada
  const again = await t.dispatch(b);
  assert.equal(again.status, 200); assert.equal(again.body.duplicate, true);
  assert.equal(waha.state.group.length, before + 1, 'No se genera otro aviso');

  // 4. Timeout de WAHA: error de notificación y el pedido sigue en cocina
  waha.state.mode = 'hang';
  const c = await t.kitchenOrder();
  const started = Date.now();
  const timedOut = await t.dispatch(c);
  assert.equal(timedOut.status, 502);
  assert.ok(Date.now() - started < 5000, 'El panel no queda esperando');
  o = await t.order(c);
  assert.equal(o.status, 'kitchen'); assert.equal(o.dispatch.status, 'failed');
  assert.match(o.dispatch.lastError, /WAHA no respondió/);
  waha.state.mode = 'ok';

  // 5. Doble clic: dos pedidos a la vez generan un solo aviso
  waha.state.mode = 'slow';
  const d = await t.kitchenOrder();
  const sentBefore = waha.state.group.length;
  const [first, second] = await Promise.all([t.dispatch(d), t.dispatch(d)]);
  const statuses = [first.status, second.status].sort();
  assert.ok(statuses[0] === 200 && [200, 409].includes(statuses[1]), `Uno se acepta y el otro espera o es duplicado: ${statuses}`);
  waha.state.mode = 'ok';
  const third = await t.dispatch(d);
  assert.equal(third.status, 200);
  assert.equal(waha.state.group.length, sentBefore + 1, 'El doble clic no genera otro aviso');
  o = await t.order(d);
  assert.equal(o.status, 'delivery'); assert.equal(o.dispatch.status, 'offered');

  // 6. Destino sin configurar: error claro y el pedido sigue en cocina
  const sinDestino = await startApp({ WAHA_URL: waha.url, WAHA_GROUP_CHAT_ID: '' });
  const e = await sinDestino.kitchenOrder();
  const noTarget = await sinDestino.dispatch(e);
  assert.equal(noTarget.status, 502);
  assert.match(noTarget.body.error, /WAHA_GROUP_CHAT_ID/);
  o = await sinDestino.order(e);
  assert.equal(o.status, 'kitchen'); assert.equal(o.dispatch.status, 'failed');
  assert.match(view(o).section, /Falta configurar el destino/);
  // 6b. El destino es el chat del negocio (o cualquier chat individual): se rechaza sin llamar a WAHA
  const antes = waha.state.sends;
  const chatNegocio = await startApp({ WAHA_URL: waha.url, WAHA_GROUP_CHAT_ID: '51960665634@c.us' });
  const f = await chatNegocio.kitchenOrder();
  const wrongTarget = await chatNegocio.dispatch(f);
  assert.equal(wrongTarget.status, 502);
  assert.match(wrongTarget.body.error, /no es un grupo de WhatsApp/);
  o = await chatNegocio.order(f);
  assert.ok(o.status === 'kitchen' && o.dispatch.status === 'failed', 'Con un destino que no es un grupo el pedido conserva su estado');
  assert.equal(waha.state.sends, antes, 'No sale ningún mensaje hacia el chat equivocado');
  assert.equal((await chatNegocio.call('/api/drivers', { headers: chatNegocio.admin })).body.dispatchConfigured, false, 'El panel sabe que el despacho no está configurado');
  const drivers = await sinDestino.call('/api/drivers', { headers: sinDestino.admin });
  assert.equal(drivers.body.dispatchConfigured, false, 'El panel sabe que falta el destino');

  // 7. Persistencia: el estado del despacho sigue igual al recargar el pedido desde el almacenamiento
  const stored = await t.app.repos.orders.getById(b);
  assert.equal(stored.dispatch.status, 'offered'); assert.equal(stored.dispatch.key, failedKey);

  console.log('Despacho a motorizados: aceptado, rechazo de WAHA, timeout, destino sin configurar, doble clic y reintento con la misma clave, en la API y en el panel: PASS');
}

run().then(() => cleanup.forEach(f => f())).catch(error => { cleanup.forEach(f => f()); console.error(error); process.exit(1); });
