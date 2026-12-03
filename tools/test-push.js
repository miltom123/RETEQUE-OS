// Notificaciones push a la app Android: alta de celulares sin duplicados, permisos del administrador, Firebase sin configurar,
// firma del JWT de la cuenta de servicio, envío con tokens vencidos y fallidos, filtros del texto, límites y persistencia.
// Firebase y Google son simulados: no se envía ningún aviso real ni se usa una cuenta real.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');

const STORAGE = process.env.RTQ_STORAGE === 'postgres' ? 'postgres' : 'json';
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const cleanup = [];

// Cuenta de servicio de prueba con una clave RSA recién generada (no es una cuenta real)
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const TOKEN_URI = 'https://oauth.prueba.test/token';
const account = { type: 'service_account', project_id: 'retequenos-prueba', client_email: 'push@retequenos-prueba.iam.gserviceaccount.com', token_uri: TOKEN_URI,
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };

const tok = (kind, n) => `${kind}-${String(n).padStart(20, '0')}`; // 23+ caracteres, como un token real

async function run() {
  const calls = { oauth: [], send: [] };
  const fcm = async (url, init = {}) => {
    const json = status => new Response(JSON.stringify(arguments_ || {}), { status, headers: { 'Content-Type': 'application/json' } });
    let arguments_ = {};
    if (url === TOKEN_URI) {
      const params = new URLSearchParams(String(init.body));
      assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [h, c, s] = params.get('assertion').split('.');
      const header = JSON.parse(Buffer.from(h, 'base64url')); const claims = JSON.parse(Buffer.from(c, 'base64url'));
      assert.equal(header.alg, 'RS256');
      assert.equal(claims.iss, account.client_email); assert.equal(claims.aud, TOKEN_URI);
      assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
      assert.ok(claims.exp - claims.iat <= 3600);
      // La firma se comprueba con la clave pública: el servidor firmó con la clave privada de la cuenta
      assert.ok(crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url')), 'La firma del JWT no es válida');
      calls.oauth.push(claims);
      arguments_ = { access_token: 'acceso-de-prueba', expires_in: 3600 };
      return json(200);
    }
    if (url === 'https://fcm.googleapis.com/v1/projects/retequenos-prueba/messages:send') {
      assert.equal(init.headers.Authorization, 'Bearer acceso-de-prueba');
      const { message } = JSON.parse(init.body);
      calls.send.push(message);
      if (message.token.startsWith('gone')) { arguments_ = { error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }; return json(404); }
      if (message.token.startsWith('fail')) { arguments_ = { error: { code: 500, status: 'INTERNAL' } }; return json(500); }
      arguments_ = { name: 'projects/retequenos-prueba/messages/1' };
      return json(200);
    }
    throw new Error('Llamada inesperada: ' + url);
  };

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-push-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  cleanup.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const start = async (env) => {
    const app = createApp({ dataDir, logger: silent, storage: STORAGE, env, fetch: fcm });
    // En PostgreSQL la base puede llegar sin cuentas (otras suites las dejan al reiniciar): se crean las de prueba
    if (STORAGE === 'postgres' && !(await app.repos.users.list()).some(u => u.username === 'administrador')) {
      await app.repos.users.add('administrador', 'Administrador', '1234', 'admin');
      await app.repos.users.add('caja', 'Caja principal', '1234', 'cashier');
    }
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    cleanup.push(() => app.server.close());
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (route, { method = 'GET', headers = {}, body } = {}) => {
      const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      let data = await res.text(); try { data = JSON.parse(data); } catch { /* texto */ }
      return { status: res.status, body: data };
    };
    const login = async username => {
      const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: '1234' }) });
      return { Cookie: res.headers.get('set-cookie').split(';')[0] };
    };
    return { app, call, login };
  };

  // --- 1. Sin Firebase configurado ---
  let t = await start({});
  const admin = await t.login('administrador');
  const caja = await t.login('caja');
  const register = (token, extra = {}) => t.call('/api/public/push/register', { method: 'POST', body: { token, appVersion: '1.1', ...extra } });

  assert.equal((await register(tok('ok', 1))).status, 200, 'El celular se registra sin sesión');
  assert.equal((await register(tok('ok', 1))).status, 200, 'Registrar dos veces el mismo token no falla');
  assert.equal((await register('corto')).status, 400, 'Un token demasiado corto se rechaza');
  assert.equal((await register('con espacios y <html> ' + 'x'.repeat(30))).status, 400, 'Un token con caracteres raros se rechaza');
  assert.equal((await register(tok('ok', 2), { appVersion: '<script>' })).status, 400, 'La versión no admite caracteres raros');
  assert.equal((await t.call('/api/public/push/register', { method: 'POST', body: {} })).status, 400);
  assert.equal((await t.call('/api/public/push/register')).status, 405, 'Registrar por GET no se permite');

  assert.equal((await t.call('/api/push/status')).status, 401, 'El estado exige sesión');
  assert.equal((await t.call('/api/push/status', { headers: caja })).status, 403, 'Caja no ve el centro de push');
  let status = await t.call('/api/push/status', { headers: admin });
  assert.equal(status.status, 200);
  assert.equal(status.body.configured, false, 'Sin cuenta de servicio, Firebase aparece sin configurar');
  assert.equal(status.body.devices, 1, 'El mismo token no se duplica');

  const aviso = { title: 'Cupón DONGO', body: 'S/ 10 de descuento en tu pedido hasta el 31/12' };
  assert.equal((await t.call('/api/push/send', { method: 'POST', body: aviso })).status, 401, 'Enviar exige sesión');
  assert.equal((await t.call('/api/push/send', { method: 'POST', headers: caja, body: aviso })).status, 403, 'Caja no puede enviar');
  const unconfigured = await t.call('/api/push/send', { method: 'POST', headers: admin, body: aviso });
  assert.equal(unconfigured.status, 503, 'Sin Firebase configurado el envío responde 503');
  assert.match(unconfigured.body.error, /Firebase/);
  assert.equal(calls.send.length, 0, 'Sin configurar no se llama a Google');

  // --- 2. Con Firebase configurado ---
  t.app.server.close();
  t = await start({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) });
  const admin2 = await t.login('administrador');
  const caja2 = await t.login('caja');
  const send = (body, headers = admin2) => t.call('/api/push/send', { method: 'POST', headers, body });
  status = await t.call('/api/push/status', { headers: admin2 });
  assert.equal(status.body.configured, true, 'Con la cuenta de servicio, Firebase aparece configurado');
  assert.equal(status.body.devices, 1, 'Los celulares sobreviven al reinicio del servidor');
  assert.equal((await t.call('/api/push/send', { method: 'POST', headers: caja2, body: aviso })).status, 403);

  // Validaciones del aviso
  assert.equal((await send({ title: 'Hi', body: 'mensaje largo suficiente' })).status, 400, 'El título muy corto se rechaza');
  assert.equal((await send({ title: 'T'.repeat(70), body: 'mensaje largo suficiente' })).status, 400, 'El título muy largo se rechaza');
  assert.equal((await send({ title: 'Promo', body: 'x'.repeat(250) })).status, 400, 'El mensaje muy largo se rechaza');
  assert.equal((await send({ title: 'Promo', body: 'vete a la mrd con esto' })).status, 400, 'Una grosería en el mensaje se rechaza');
  assert.equal((await send({ ...aviso, url: 'https://sitio-malo.example/robo' })).status, 400, 'Solo se admiten páginas de la tienda');
  assert.equal((await send({ ...aviso, url: '//sitio-malo.example' })).status, 400, 'Un enlace sin esquema a otro sitio se rechaza');
  assert.equal(calls.send.length, 0, 'Los avisos inválidos no llegan a Google');

  // Registra celulares: 3 buenos, 1 vencido y 1 que falla
  for (const token of [tok('ok', 2), tok('ok', 3), tok('gone', 1), tok('fail', 1)]) assert.equal((await register(token)).status, 200);
  assert.equal((await t.call('/api/push/status', { headers: admin2 })).body.devices, 5);

  const sent = await send({ ...aviso, url: '/app/cupones?c=DONGO' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual({ sent: sent.body.sent, failed: sent.body.failed, removed: sent.body.removed, devices: sent.body.devices }, { sent: 3, failed: 1, removed: 1, devices: 5 }, 'Entregados, fallidos y tokens vencidos se cuentan por separado');
  assert.equal(calls.send.length, 5);
  assert.equal(calls.oauth.length, 1, 'La autorización de Google se pide una vez y se reutiliza');
  const first = calls.send.find(m => m.token === tok('ok', 1));
  assert.equal(first.notification.title, 'Cupón DONGO'); assert.equal(first.notification.body, aviso.body);
  assert.equal(first.data.url, '/app/cupones?c=DONGO', 'Al tocar el aviso se abre la página indicada');
  assert.equal(first.android.notification.channel_id, 'cupones');

  status = await t.call('/api/push/status', { headers: admin2 });
  assert.equal(status.body.devices, 4, 'El token vencido se borró; el que solo falló se conserva');
  assert.equal(status.body.campaigns.length, 1);
  assert.deepEqual({ title: status.body.campaigns[0].title, sent: status.body.campaigns[0].sent, failed: status.body.campaigns[0].failed, invalid: status.body.campaigns[0].invalid }, { title: 'Cupón DONGO', sent: 3, failed: 1, invalid: 1 });
  assert.ok(!JSON.stringify(status.body).includes(tok('ok', 1)), 'El estado no expone los tokens');

  // Sin enlace usa la app por defecto; baja del celular
  const defaultUrl = await send({ title: 'Hoy hay promo', body: 'Pide tus tequeños con descuento' });
  assert.equal(defaultUrl.status, 200);
  assert.equal(calls.send[calls.send.length - 1].data.url, '/app');
  assert.equal((await t.call('/api/public/push/unregister', { method: 'POST', body: { token: tok('ok', 3) } })).body.removed, true);
  assert.equal((await t.call('/api/public/push/unregister', { method: 'POST', body: { token: tok('ok', 3) } })).body.removed, false, 'Darse de baja dos veces no falla');
  assert.equal((await t.call('/api/push/status', { headers: admin2 })).body.devices, 3);

  // Sin celulares no se envía nada
  for (const token of [tok('ok', 1), tok('ok', 2), tok('fail', 1)]) await t.call('/api/public/push/unregister', { method: 'POST', body: { token } });
  const before = calls.send.length;
  const empty = await send(aviso);
  assert.equal(empty.status, 409, 'Sin celulares registrados se avisa y no se envía');
  assert.equal(calls.send.length, before);

  // Cuenta de servicio con una clave dañada: no se rompe el servidor, responde con un error claro
  t.app.server.close();
  t = await start({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...account, private_key: 'no-es-una-clave' }) });
  const admin3 = await t.login('administrador');
  await t.call('/api/public/push/register', { method: 'POST', body: { token: tok('ok', 9) } });
  const broken = await t.call('/api/push/send', { method: 'POST', headers: admin3, body: aviso });
  assert.equal(broken.status, 503); assert.match(broken.body.error, /clave/);
  assert.ok(!JSON.stringify(broken.body).includes('no-es-una-clave'), 'El error no filtra la clave');

  // Tope de avisos por hora
  t.app.server.close();
  t = await start({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) });
  const admin4 = await t.login('administrador');
  await t.call('/api/public/push/register', { method: 'POST', body: { token: tok('ok', 10) } });
  let limited = null;
  for (let i = 0; i < 25 && !limited; i++) { const r = await t.call('/api/push/send', { method: 'POST', headers: admin4, body: { title: `Aviso ${i}`, body: 'mensaje de prueba' } }); if (r.status === 429) limited = r; }
  assert.ok(limited, 'Enviar demasiados avisos seguidos se frena');
}

run().then(() => { cleanup.forEach(fn => { try { fn(); } catch { /* ya cerrado */ } }); console.log('Push a la app Android: altas sin duplicados, permisos, Firebase sin configurar, firma del JWT, envío con tokens vencidos y fallidos, filtros, límites y persistencia: PASS'); process.exit(0); })
  .catch(error => { cleanup.forEach(fn => { try { fn(); } catch { /* ya cerrado */ } }); console.error(error); process.exit(1); });
