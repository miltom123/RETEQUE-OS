// Recorrido completo de WhatsApp: mensajes, carta, IA con respaldo, pausa, capturas de Yape y despacho.
// Ejecutar: node tools/test-integracion.js
const { spawnSync } = require('child_process');
const path = require('path');

const pruebas = ['whatsapp', 'whatsapp-links', 'whatsapp-carta', 'whatsapp-pausa', 'ai', 'ia-respaldo', 'capturas', 'despacho'];
let fallas = 0;
for (const nombre of pruebas) {
  const r = spawnSync(process.execPath, [path.join(__dirname, `test-${nombre}.js`)], { encoding: 'utf8', timeout: 180000 });
  const ok = r.status === 0;
  if (!ok) { fallas++; console.error(`FALLA test-${nombre}\n${(r.stdout || '') + (r.stderr || '')}`.split('\n').slice(-12).join('\n')); }
  console.log(`${ok ? 'OK   ' : 'FALLA'} test-${nombre}`);
}
if (fallas) { console.error(`${fallas} prueba(s) fallaron`); process.exit(1); }
console.log('Integración OK');
