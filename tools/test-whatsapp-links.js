// Enlaces de WhatsApp del negocio en la web, el panel y la app: todos usan el número de la configuración
// (51960665634) y el mensaje prellenado conserva el código del pedido y los caracteres especiales.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('node:assert/strict');
const { createApp } = require('./backend/app');

const root = path.resolve(__dirname, '..');
const NUMBER = '51960665634';
const silent = { log() {}, warn() {} };
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

// Lee el destino y el texto de un enlace wa.me
function parseWaMe(url) {
  const u = new URL(url);
  assert.equal(u.hostname, 'wa.me', url);
  return { number: u.pathname.replace(/^\//, ''), text: u.searchParams.get('text') };
}

async function run() {
  // 1. La configuración del negocio (API) es la fuente del número
  const store = JSON.parse(read('data/store.config.json'));
  assert.equal(store.whatsappInternational, NUMBER);
  assert.equal(store.whatsappDisplay, '960 665 634');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-links-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  const app = createApp({ dataDir, logger: silent });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    assert.equal((await (await fetch(base + '/api/config')).json()).whatsappInternational, NUMBER, 'GET /api/config entrega el número');

    // 2. Web y app React: el pedido web devuelve el enlace armado por la API con el código RTQ-… y caracteres especiales
    const res = await fetch(base + '/api/public/orders', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'enlaces-' + Date.now() },
      body: JSON.stringify({ mode: 'pickup', customer: { name: 'Ñandú Peña', phone: '9' + String(Date.now()).slice(-8) }, items: [{ productId: 'clasicos', qty: 1 }], payMethod: 'Yape' }),
    });
    const order = await res.json();
    assert.equal(res.status, 201, JSON.stringify(order));
    const link = parseWaMe(order.whatsappUrl);
    assert.equal(link.number, NUMBER);
    assert.ok(link.text.includes(order.code), 'El mensaje lleva el código del pedido');
    assert.equal(link.text, order.whatsappText, 'El texto se decodifica idéntico (S/, paréntesis, acentos)');
    assert.match(link.text, /S\/ \d+\.\d{2}/);
  } finally {
    app.server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  // 3. Web: buildWhatsAppUrl y businessConfig (TypeScript compilado aquí mismo con esbuild)
  const esbuild = require(path.join(root, 'web/node_modules/esbuild'));
  const bundle = esbuild.buildSync({
    stdin: { contents: "export { buildWhatsAppUrl } from './src/lib/whatsapp';\nexport { applyBusinessConfig, displayOfInternational } from './src/lib/businessConfig';\nexport { siteConfig } from './src/config/site';", resolveDir: path.join(root, 'web'), loader: 'ts' },
    bundle: true, write: false, format: 'cjs', platform: 'node', define: { 'import.meta.env': '{}' }, logLevel: 'silent',
  });
  const mod = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module: mod, exports: mod.exports, require, URL, encodeURIComponent, console, fetch: async () => { throw new Error('sin red'); } });
  const web = mod.exports;
  assert.equal(web.siteConfig.whatsappInternational, NUMBER, 'site.ts trae el número de respaldo');
  const special = 'Hola Retequeños, ¿mi pedido RTQ-0A1B2C3D4E5F (2 × "clásicos" & 1 crema) está listo? 🙂 #50%';
  const webLink = parseWaMe(web.buildWhatsAppUrl(special));
  assert.equal(webLink.number, NUMBER);
  assert.equal(webLink.text, special.replace(' 🙂', ''), 'El mensaje conserva código y caracteres especiales; solo se quita el emoji que wa.me rompería');
  assert.equal(web.buildWhatsAppUrl(), `https://wa.me/${NUMBER}`, 'Sin texto abre el chat del negocio');
  assert.equal(web.displayOfInternational(NUMBER), '960 665 634');
  assert.equal(web.applyBusinessConfig({ whatsappInternational: 'no-es-numero' }), false, 'Un valor inválido de la API no reemplaza el número');
  assert.equal(web.applyBusinessConfig({ whatsappInternational: '51911122233' }), true);
  assert.equal(parseWaMe(web.buildWhatsAppUrl('x')).number, '51911122233', 'El número de la API manda sobre el de respaldo');

  // Ningún enlace de la web ni de la app React arma wa.me por su cuenta: todos pasan por buildWhatsAppUrl
  const webFiles = [];
  const walk = dir => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, f.name); if (f.isDirectory()) walk(p); else if (/\.(tsx?|jsx?)$/.test(f.name)) webFiles.push(p); } };
  walk(path.join(root, 'web/src'));
  for (const file of webFiles) {
    const code = fs.readFileSync(file, 'utf8');
    if (!file.endsWith(path.join('lib', 'whatsapp.ts'))) assert.ok(!/wa\.me\//.test(code), `${path.relative(root, file)} arma un wa.me propio`);
  }

  // 4. Panel: la comanda impresa usa el número de la configuración
  const kanban = read('app/js/admin/modules/kanban.module.js');
  assert.ok(kanban.includes('${escapeHtml(businessWhatsappLabel())}'));
  const labelFn = /function businessWhatsappLabel\(\) \{[\s\S]*?\n    \}/.exec(kanban)[0];
  const label = cfg => vm.runInNewContext(`${labelFn}; businessWhatsappLabel()`, { window: { BUSINESS_CONFIG: cfg } });
  assert.equal(label({ whatsappInternational: NUMBER }), '+51 960 665 634');
  assert.equal(label(undefined), '+51 960 665 634', 'Sin configuración cargada usa el número del negocio');
  assert.ok(read('app/js/admin/app.js').includes("fetch('/api/config'"), 'El panel carga la configuración del negocio');

  // 5. App (PWA): datos de la tienda y pedido por WhatsApp con el mismo número
  const opened = [];
  const sandbox = { window: { open: url => opened.push(url) }, fetch: () => Promise.reject(new Error('sin red')), console };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(read('app/js/mobile/data.js'), sandbox);
  assert.equal(sandbox.window.STORE.whatsapp, NUMBER);
  const service = read('app/js/mobile/services/order.service.js');
  assert.ok(service.includes(`'${NUMBER}'`) && !service.includes('51912266950'));

  console.log('Enlaces de WhatsApp: número del negocio en web, panel y app, código del pedido y caracteres especiales: PASS');
}

run().catch(error => { console.error(error); process.exit(1); });
