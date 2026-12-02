// Simula conversaciones de venta con la IA SIN llamar a ningún servicio (no gasta saldo) y estima cuántas caben en un saldo.
// Mide el tamaño real de lo que el agente le enviaría al modelo (instrucciones, herramientas, memoria y resultados de las
// herramientas) y lo convierte a tokens y a dólares con la tabla de precios de DeepSeek.
//   node tools/ai-estimar.js [saldo_en_dolares]        (por defecto 2)
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('./backend/app');

const SALDO = Number(process.argv[2]) || 2;
const CHARS_PER_TOKEN = 3; // español + JSON: 3 caracteres por token es una cifra prudente (sobrestima el gasto)
const IMAGE_TOKENS = 1024; // tope que documenta DeepSeek por imagen
const PRICE = {
  peak: { input: 0.30, cached: 0.006, output: 1.20 },     // por millón de tokens, horario pico
  offpeak: { input: 0.15, cached: 0.003, output: 0.60 },  // mitad de precio fuera del pico
};
const root = path.resolve(__dirname, '..');
const silent = { log() {}, warn() {} };
const tokens = chars => Math.ceil(chars / CHARS_PER_TOKEN);

// Respuestas de la "IA" guionizadas: primero pide la herramienta y, con su resultado, contesta con un texto de tamaño realista
const TURNS = [
  { say: 'Hola, ¿qué tequeños tienen y cuánto cuestan?', tool: ['buscar_carta', { consulta: 'tequeños' }], reply: 'Hola, tenemos tequeños clásicos, de queso y de jamón y queso, en cajas de distintos tamaños. Dime cuántas unidades quieres y te cuento el detalle. Armas tu pedido en la web y me envías el código por aquí.' },
  { say: '¿Hasta qué hora atienden y cómo es el delivery?', tool: ['info_negocio', {}], reply: 'Atendemos todos los días en el horario de la tienda y el costo del delivery se ve al armar tu pedido en la web, según tu zona. También puedes recoger en la tienda. ¿Te ayudo con algo más?' },
  { say: 'Quiero agregar 2 tequeños clásicos a mi pedido', tool: ['proponer_adicional', { items: [{ producto_id: 'clasicos', cantidad: 2 }] }], reply: 'Perfecto, puedo agregar 2 tequeños clásicos como adicional a tu pedido. Te muestro el detalle y el total en el mensaje siguiente. ¿Confirmas?' },
  { say: 'sí', tool: ['confirmar_adicional', {}], reply: 'Listo, tu adicional quedó registrado con su propio código. Si pagas por Yape, envíame aquí la captura del pago del adicional para que caja lo verifique.' },
  { say: '¿Cómo va mi pedido?', tool: ['ver_mi_pedido', {}], reply: 'Tu pedido está registrado y caja está revisando el pago. Apenas pase a cocina te aviso por aquí. Si necesitas algo más, escríbeme.' },
];

async function main() {
  const log = [];
  let turnIndex = -1;
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      const last = parsed.messages[parsed.messages.length - 1];
      const turn = TURNS[turnIndex];
      let message;
      if (last.role === 'tool') message = { role: 'assistant', content: turn.reply };
      else message = { role: 'assistant', content: '', tool_calls: [{ id: 'call_' + Math.random().toString(16).slice(2, 8), type: 'function', function: { name: turn.tool[0], arguments: JSON.stringify(turn.tool[1]) } }] };
      log.push({ turn: turnIndex, inChars: body.length, outChars: JSON.stringify(message).length, withTool: last.role === 'tool' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message }], usage: {} }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtq-estimar-'));
  for (const name of ['catalog.db.json', 'store.config.json']) fs.copyFileSync(path.join(root, 'data', name), path.join(dataDir, name));
  const SERVICE = 'token-servicio-estimar-0123456789';
  const app = createApp({ dataDir, logger: silent, storage: 'json', env: { RTQ_N8N_TOKEN: SERVICE, DEEPSEEK_API_KEY: 'x', DEEPSEEK_BASE_URL: `http://127.0.0.1:${fake.address().port}` } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (route, body, headers = {}) => (await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })).json();
  const suffix = String(Date.now()).slice(-8);
  const created = await fetch(base + '/api/public/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'estimar-' + suffix },
    body: JSON.stringify({ mode: 'pickup', customer: { name: 'Ana Prueba', phone: '9' + suffix }, items: [{ productId: 'clasicos', qty: 1 }], payMethod: 'Yape' }) });
  const order = await created.json();
  const waId = '519' + suffix;
  await post('/api/internal/whatsapp/confirm', { code: order.code, waId }, { 'x-rtq-token': SERVICE });

  for (let i = 0; i < TURNS.length; i++) {
    turnIndex = i;
    const r = await post('/api/internal/whatsapp/converse', { waId, messageId: `est-${suffix}-${i}`, kind: 'text', text: TURNS[i].say }, { 'x-rtq-token': SERVICE });
    if (!r || r.ok === false) console.log(`  (turno ${i + 1}: la API respondió`, JSON.stringify(r).slice(0, 120), ')');
  }

  // Una captura de pago: texto de la consigna + imagen (tope de 1024 tokens) + JSON de respuesta
  const { createAi } = require('./backend/ai');
  const capture = [];
  const fakeVision = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { const p = JSON.parse(b); capture.push(p.messages[0].content.find(c => c.type === 'text').text.length); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"es_comprobante":true,"app":"yape","monto":16,"moneda":"PEN","fecha_hora":"hoy 18:30","destinatario":"Retequeños","codigo_operacion":"123456","legible":true}' } }] })); }); });
  await new Promise(r => fakeVision.listen(0, '127.0.0.1', r));
  const ai = createAi({ env: { DEEPSEEK_API_KEY: 'x', DEEPSEEK_BASE_URL: `http://127.0.0.1:${fakeVision.address().port}` }, logger: silent });
  await ai.readReceipt({ buffer: Buffer.alloc(2000, 1), mime: 'image/png' });
  const visionIn = tokens(capture[0]) + IMAGE_TOKENS;
  const visionOut = 100;

  // ---- cuentas ----
  const perTurn = TURNS.map((t, i) => {
    const calls = log.filter(l => l.turn === i);
    // La imagen no cuenta aquí; el cuerpo JSON incluye el sistema, las herramientas, la memoria y los resultados
    return { say: t.say, calls: calls.length, inTok: calls.reduce((s, c) => s + tokens(c.inChars), 0), outTok: calls.reduce((s, c) => s + tokens(c.outChars), 0) };
  });
  const sum = k => perTurn.reduce((s, t) => s + t[k], 0);
  const convIn = sum('inTok') + visionIn, convOut = sum('outTok') + visionOut;
  const usd = (p, inTok, outTok, hit = 0) => ((inTok * (1 - hit)) * p.input + inTok * hit * p.cached + outTok * p.output) / 1e6;

  console.log('Simulación SIN gastar saldo: ninguna llamada salió a internet.\n');
  console.log('Turno  Llamadas  Tokens entrada  Tokens salida  Mensaje del cliente');
  perTurn.forEach((t, i) => console.log(`${String(i + 1).padStart(5)}  ${String(t.calls).padStart(8)}  ${String(t.inTok).padStart(14)}  ${String(t.outTok).padStart(13)}  ${t.say}`));
  console.log(`  +    ${String(1).padStart(8)}  ${String(visionIn).padStart(14)}  ${String(visionOut).padStart(13)}  (captura de pago leída con visión)`);
  console.log(`\nConversación completa de venta (5 turnos + 1 captura): ${convIn} tokens de entrada y ${convOut} de salida.`);
  for (const [label, p, hit] of [['hora pico, sin caché (peor caso)', PRICE.peak, 0], ['hora pico, con caché de las instrucciones (esperado)', PRICE.peak, 0.6], ['fuera de pico, con caché', PRICE.offpeak, 0.6]]) {
    const cost = usd(p, convIn, convOut, hit);
    console.log(`  ${label}: US$ ${cost.toFixed(4)} por conversación -> con US$ ${SALDO} alcanzan unas ${Math.floor(SALDO / cost)} conversaciones`);
  }
  const worst = usd(PRICE.peak, convIn, convOut, 0);
  console.log(`\nMás corta (solo pregunta la carta, 1 turno): US$ ${usd(PRICE.peak, perTurn[0].inTok, perTurn[0].outTok, 0).toFixed(4)} -> unas ${Math.floor(SALDO / usd(PRICE.peak, perTurn[0].inTok, perTurn[0].outTok, 0))} consultas en el peor caso.`);
  console.log(`Estimación con ${CHARS_PER_TOKEN} caracteres por token; el gasto real aparece en platform.deepseek.com/usage.`);
  void worst;
  fake.close(); fakeVision.close(); app.server.close(); fs.rmSync(dataDir, { recursive: true, force: true });
}
main().catch(e => { console.error(e); process.exit(1); });
