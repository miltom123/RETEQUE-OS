// Sesiones del panel: reiniciar o volver a desplegar la API no cierra la sesión del personal, y cerrar sesión,
// cambiar la contraseña o desactivar al usuario la invalidan también después de un reinicio.
//   node tools/test-sesiones.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-sesiones-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(__dirname, '..', 'data', name), path.join(dataDir, name));
  const servers = [];
  // Cada start() es un proceso nuevo sobre los mismos datos: lo que haya en memoria se pierde
  const start = async () => {
    const app = createApp({ dataDir, logger: { log() {}, warn() {} }, storage: 'json', env: {} });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    servers.push(app.server);
    const base = `http://127.0.0.1:${app.server.address().port}`;
    return async (route, { method = 'GET', cookie, body } = {}) => {
      const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      let data = null; try { data = await res.json(); } catch (e) {}
      return { status: res.status, body: data, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
    };
  };
  const login = async (call, username, password = '1234') => {
    const r = await call('/api/auth/login', { method: 'POST', body: { username, password } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.cookie;
  };
  const session = async (call, cookie) => (await call('/api/auth/verify', { cookie })).body;
  const file = path.join(dataDir, 'staff-sessions.json');

  try {
    let call = await start();
    const admin = await login(call, 'administrador');
    const caja = await login(call, 'caja');
    assert.equal((await call('/api/drivers', { cookie: admin })).status, 200);
    const token = admin.split('=')[1];
    assert.ok(fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(token), 'El archivo guarda el sha256 del token, nunca el token');

    // 1. Reinicio: las dos sesiones siguen valiendo, con su usuario y su rol
    call = await start();
    assert.deepEqual([(await session(call, admin)).user.role, (await session(call, caja)).user.username], ['admin', 'caja'], 'Tras reiniciar, nadie tiene que volver a entrar');
    assert.equal((await call('/api/drivers', { cookie: admin })).status, 200, 'La sesión restaurada sirve para trabajar');
    assert.equal((await session(call, 'rtq_admin_token=' + 'a'.repeat(64))).authenticated, false, 'Un token inventado no entra');

    // 2. Cerrar sesión también es definitivo después de reiniciar
    assert.equal((await call('/api/auth/logout', { method: 'POST', cookie: caja })).status, 200);
    call = await start();
    assert.deepEqual([(await session(call, caja)).authenticated, (await session(call, admin)).authenticated], [false, true], 'La sesión cerrada no revive con el reinicio');

    // 3. Cambiar la contraseña de un usuario cierra sus sesiones, y sigue así tras reiniciar
    const caja2 = await login(call, 'caja');
    const users = (await call('/api/users', { cookie: admin })).body;
    const target = (users.users || users).find(u => u.username === 'caja');
    const changed = await call('/api/users/' + encodeURIComponent(target.username), { method: 'PATCH', cookie: admin, body: { password: 'otra-clave-123' } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    call = await start();
    assert.equal((await session(call, caja2)).authenticated, false, 'Con la contraseña cambiada, la sesión anterior no vale ni tras reiniciar');

    // 4. Una sesión vencida no se restaura
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of Object.keys(stored)) stored[key].expiresAt = Date.now() - 1000;
    fs.writeFileSync(file, JSON.stringify(stored));
    call = await start();
    assert.equal((await session(call, admin)).authenticated, false, 'Las sesiones vencidas se descartan al arrancar');

    // 5. Un archivo dañado no impide arrancar ni entrar
    fs.writeFileSync(file, '{dañado');
    call = await start();
    assert.equal((await session(call, await login(call, 'administrador'))).authenticated, true);

    console.log('Sesiones del panel: sobreviven al reinicio; cierre, cambio de contraseña y vencimiento también persisten: PASS');
  } finally {
    for (const server of servers) { server.closeAllConnections && server.closeAllConnections(); server.close(); }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
