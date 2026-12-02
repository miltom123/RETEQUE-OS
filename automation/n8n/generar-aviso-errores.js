// Genera aviso-errores.workflow.json. Ejecutar: node automation/n8n/generar-aviso-errores.js
// Red de seguridad: n8n lo lanza cuando CUALQUIER otro flujo termina con error y avisa al operador por WhatsApp
// (a través de la API, con clave por ejecución para no repetir el aviso).
const fs = require('fs');
const path = require('path');
const { link, createBuilder, alertBody, finish } = require('./lib');

const b = createBuilder('rtq-err');
const { node, post } = b;
node('Un flujo falló', 'errorTrigger', 1, {}, [0, 300]);
node('Armar aviso', 'code', 2, { mode: 'runOnceForAllItems', jsCode: `const e = $input.first().json || {};
const exec = e.execution || {};
const flow = (e.workflow || {}).name || 'un flujo';
const step = exec.lastNodeExecuted ? ' en «' + exec.lastNodeExecuted + '»' : '';
const why = exec.error && exec.error.message ? ' ' + String(exec.error.message).slice(0, 160) : '';
const text = '⚠ Falló ' + flow + step + '.' + why + (exec.id ? ' (ejecución ' + exec.id + ')' : '');
return [{ json: { text, key: 'error-n8n-' + String(exec.id || Date.now()).replace(/[^A-Za-z0-9._:@-]/g, '_').slice(0, 100) } }];` }, [240, 300]);
post('Avisar al operador', '/api/internal/whatsapp/alert', alertBody, [480, 300], { retryOnFail: true, maxTries: 3, waitBetweenTries: 4000 }, {});
const connections = { 'Un flujo falló': { main: [link('Armar aviso')] }, 'Armar aviso': { main: [link('Avisar al operador')] } };
const workflow = finish(b, { id: 'rtqAvisoErrores', name: 'RETEQUE-OS · Aviso de errores', connections });
fs.writeFileSync(path.join(__dirname, 'aviso-errores.workflow.json'), JSON.stringify(workflow, null, 2) + '\n');
module.exports = { workflow };
if (require.main === module) console.log(`aviso-errores.workflow.json: ${b.nodes.length} nodos`);
