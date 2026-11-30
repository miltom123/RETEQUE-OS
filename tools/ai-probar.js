// Prueba en vivo de la clave de DeepSeek con los modelos configurados. No imprime la clave ni datos de clientes.
//   En el servidor:  bash deploy/aws/ia-probar.sh      Local:  DEEPSEEK_API_KEY=... node tools/ai-probar.js
const zlib = require('zlib');
const { createAi } = require('./backend/ai');

// PNG sólido de 96x96 generado aquí mismo: sirve para comprobar que el modelo de visión acepta la imagen
function solidPng(size, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  const ai = createAi({ logger: { log() {}, warn() {} } });
  if (!ai.enabled) { console.log('SIN CLAVE: falta DEEPSEEK_API_KEY. Cárgala con: bash deploy/aws/configurar.sh DEEPSEEK_API_KEY'); process.exitCode = 1; return; }
  console.log(`Modelo de dudas: ${ai.chatModel}  |  modelo de comprobantes: ${ai.visionModel}`);
  let failed = false;
  try {
    const bal = await ai.balance();
    console.log(`Saldo de la cuenta: ${bal.disponible ? '' : 'SIN SALDO · '}${Number.isFinite(bal.saldo) ? bal.saldo.toFixed(2) : '?'} ${bal.moneda}`);
  } catch (error) { failed = true; console.log(`Saldo: no se pudo leer -> ${error.code} ${error.message}`); }
  try {
    const ids = await ai.listModels();
    const known = id => ids.includes(id);
    console.log(`Modelos de chat de la cuenta: ${ids.length}. Dudas ${known(ai.chatModel) ? 'está' : 'NO está'} en la lista; comprobantes ${known(ai.visionModel) ? 'está' : 'no aparece (puede ser de visión, se prueba abajo)'}.`);
    if (!known(ai.chatModel)) {
      const parecidos = ids.filter(id => /deepseek/i.test(id)).slice(0, 8);
      console.log(`  Modelos DeepSeek disponibles: ${parecidos.join(', ') || '(ninguno)'}`);
    }
  } catch (error) { console.log(`Lista de modelos: no se pudo leer -> ${error.code} ${error.message}`); }
  try {
    const t0 = Date.now();
    const tools = [{ type: 'function', function: { name: 'consultar_precio', description: 'Devuelve el precio de un producto.', parameters: { type: 'object', properties: { producto: { type: 'string' } }, required: ['producto'] } } }];
    const first = await ai.chat({ messages: [{ role: 'system', content: 'Eres un asistente. Para cualquier precio usa SIEMPRE la herramienta consultar_precio.' }, { role: 'user', content: '¿Cuánto cuesta el tequeño de queso?' }], tools });
    const used = first.toolCalls.length > 0;
    console.log(`Dudas (conversación con herramientas): ${used ? 'OK' : 'RESPONDE PERO NO USA HERRAMIENTAS'} (${Date.now() - t0} ms)${used ? ` -> pidió ${first.toolCalls[0].function.name}` : ` -> "${first.content.slice(0, 60)}"`}`);
    if (!used) { failed = true; console.log('  El modelo de dudas debe soportar llamadas a herramientas: prueba otro con DEEPSEEK_CHAT_MODEL (por ejemplo deepseek-v4-pro).'); }
  } catch (error) { failed = true; console.log(`Dudas: FALLÓ -> ${error.code} ${error.message}`); }
  try {
    // Una conversación larga (la memoria del bot guarda hasta 8 mensajes): comprueba que la API no limita la cantidad
    const largo = [{ role: 'system', content: 'Responde en una frase.' }];
    for (let i = 0; i < 6; i++) largo.push({ role: 'user', content: `mensaje ${i + 1}` }, { role: 'assistant', content: `respuesta ${i + 1}` });
    largo.push({ role: 'user', content: 'Di solo la palabra: listo' });
    const t0 = Date.now();
    const r = await ai.chat({ messages: largo, maxTokens: 30 });
    console.log(`Conversación larga (${largo.length} mensajes): OK (${Date.now() - t0} ms) -> "${r.content.slice(0, 40)}"`);
  } catch (error) { failed = true; console.log(`Conversación larga: FALLÓ -> ${error.code} ${error.message}`); }
  try {
    const t0 = Date.now();
    const r = await ai.readReceipt({ buffer: solidPng(96, [240, 240, 240]), mime: 'image/png' });
    console.log(`Comprobantes: OK (${Date.now() - t0} ms) -> es_comprobante=${r.isPayment} (esperado false: la imagen es un cuadro gris)`);
  } catch (error) { failed = true; console.log(`Comprobantes: FALLÓ -> ${error.code} ${error.message}`); }
  const info = ai.info();
  console.log(`Imagen en base64 sin prefijo: ${info.imageAsRawBase64 ? 'sí' : 'no'} | modelos sin thinking: ${info.withoutThinking.join(', ') || '-'} | modelos sin modo JSON: ${info.withoutJsonMode.join(', ') || '-'}`);
  console.log(failed ? 'RESULTADO: hay un fallo; revisa el modelo (DEEPSEEK_CHAT_MODEL / DEEPSEEK_VISION_MODEL) o el saldo de DeepSeek.' : 'RESULTADO: la IA está lista.');
  if (failed) process.exitCode = 1;
}
main();
