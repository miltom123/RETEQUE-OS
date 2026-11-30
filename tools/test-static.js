// Archivos estáticos: un mismo servidor entrega el panel (app/), la tienda compilada (web/dist) y sus páginas.
//   node tools/test-static.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-static-'));
  const [webDist, appDir, dataDir] = ['dist', 'app', 'data'].map(d => path.join(tmp, d));
  for (const dir of [path.join(webDist, 'assets'), path.join(appDir, 'carta'), path.join(appDir, 'assets'), dataDir]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(__dirname, '..', 'data', name), path.join(dataDir, name));
  const files = { [path.join(webDist, 'index.html')]: 'TIENDA', [path.join(webDist, 'assets', 'a.js')]: 'JS', [path.join(webDist, 'robots.txt')]: 'ROBOTS',
    [path.join(appDir, 'admin.html')]: 'PANEL', [path.join(appDir, 'assets', 'logo.png')]: 'LOGO', [path.join(appDir, 'carta', 'carta.pdf')]: 'PDF' };
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(file, text);

  const app = createApp({ dataDir, appDir, webDist, logger: { log() {}, warn() {} }, storage: 'json', env: {} });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const get = async route => { const res = await fetch(`http://127.0.0.1:${app.server.address().port}${route}`); return [res.status, await res.text()]; };
  try {
    for (const route of ['/', '/app', '/app/pedido', '/pastelitos', '/pizzas', '/producto/tequenos-de-queso']) {
      assert.deepEqual(await get(route), [200, 'TIENDA'], `${route} abre la tienda también con enlace directo`);
    }
    assert.deepEqual(await get('/assets/a.js'), [200, 'JS']);
    assert.deepEqual(await get('/assets/logo.png'), [200, 'LOGO'], 'El logo del panel (app/assets) se sigue sirviendo aunque /assets sea de la tienda');
    assert.deepEqual(await get('/robots.txt'), [200, 'ROBOTS'], 'Los archivos sueltos de la tienda se sirven');
    assert.deepEqual(await get('/admin'), [200, 'PANEL'], 'El panel sigue en /admin');
    assert.deepEqual(await get('/carta/carta.pdf'), [200, 'PDF'], 'La carta del panel no cambia');
    assert.equal((await get('/api/no-existe'))[0], 404, 'Una ruta inexistente de la API no devuelve la tienda');
    assert.equal((await get('/webhooks/otro'))[0], 404);
    assert.equal((await get('/no-existe.png'))[0], 404, 'Un archivo que falta sigue siendo 404');
    assert.ok(!(await get('/..%2F..%2Fdata%2Fstore.config.json'))[1].includes('{'), 'No se sale de las carpetas públicas');
    console.log('Archivos estáticos (panel, tienda y enlaces directos): PASS');
  } finally {
    app.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
