// RF-05 / RF-08: rutas del webhook de WhatsApp y de las llamadas internas de n8n.
/**
 * WhatsApp Cloud API y n8n:
 *   GET  /webhooks/whatsapp                       verificación de Meta (hub.challenge)
 *   POST /webhooks/whatsapp                       mensajes y estados; firma X-Hub-Signature-256
 *   GET  /api/internal/whatsapp/context/:waId     (n8n) pedido ligado, ventana de 24 h, atención humana
 *   POST /api/internal/whatsapp/confirm           (n8n) { code, waId } confirma el pedido web
 *   POST /api/internal/whatsapp/send              (n8n) { waId, text?, template?, orderId?, idempotencyKey }
 *   POST /api/internal/whatsapp/handoff           (n8n) { waId, active } pausa o reactiva el bot
 * Las rutas internas exigen la cabecera x-rtq-token = RTQ_N8N_TOKEN, igual que el despacho.
 * El webhook va fuera de /api para que Vercel nunca lo reescriba: Meta llama directo a la API.
 */
const { readJsonBody, sendJson } = require('../http');
const { WhatsAppError } = require('../whatsapp');

const MAX_WEBHOOK_BYTES = 1024 * 1024;

// La firma de Meta se calcula sobre los bytes exactos: no se puede reconstruir desde el JSON
// Lee el cuerpo sin modificarlo, porque la firma se calcula sobre los bytes originales.
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { req.destroy(); reject(new Error('Payload Too Large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Atiende el webhook de Meta y las rutas internas (confirmar, enviar y atención manual).
async function handleWhatsapp({ req, res, pathname, parsedUrl }, { whatsapp, logger }) {
  if (pathname === '/webhooks/whatsapp') {
    if (req.method === 'GET') {
      const q = parsedUrl.searchParams;
      const ok = q.get('hub.mode') === 'subscribe' && whatsapp.config.verifyToken && q.get('hub.verify_token') === whatsapp.config.verifyToken;
      if (!ok) return sendJson(res, 403, { error: 'Token de verificación inválido.' });
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(String(q.get('hub.challenge') || '').slice(0, 200));
      return true;
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
    let raw;
    try { raw = await readRawBody(req, MAX_WEBHOOK_BYTES); } catch { return sendJson(res, 413, { error: 'Aviso demasiado grande.' }); }
    const { verifySignature } = require('../whatsapp');
    if (!verifySignature(raw, req.headers['x-hub-signature-256'], whatsapp.config.appSecret)) return sendJson(res, 401, { error: 'Firma inválida.' });
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON inválido.' }); }
    try {
      await whatsapp.handleInbound(payload);
    } catch (error) {
      // Se responde 500 para que Meta reintente: el mismo wamid no se duplica
      logger.warn('[WHATSAPP] No se pudo guardar un aviso de Meta.');
      return sendJson(res, 500, { error: 'No se pudo procesar el aviso.' });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (!pathname.startsWith('/api/internal/whatsapp/')) return false;
  if (!whatsapp.isServiceRequest(req)) return sendJson(res, 401, { error: 'Token de servicio inválido.' });
  try {
    const contextMatch = pathname.match(/^\/api\/internal\/whatsapp\/context\/([0-9]{8,15})$/);
    if (contextMatch && req.method === 'GET') return sendJson(res, 200, await whatsapp.context(contextMatch[1]));
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
    const body = await readJsonBody(req, 32 * 1024);
    if (pathname === '/api/internal/whatsapp/confirm') return sendJson(res, 200, await whatsapp.confirmOrder(body.code, body.waId));
    if (pathname === '/api/internal/whatsapp/send') return sendJson(res, 200, await whatsapp.send(body));
    if (pathname === '/api/internal/whatsapp/handoff') return sendJson(res, 200, await whatsapp.setHandoff(body.waId, body.active));
    return sendJson(res, 404, { error: 'Ruta no encontrada.' });
  } catch (error) {
    if (error instanceof WhatsAppError) return sendJson(res, error.status, { ok: false, error: error.message, code: error.code });
    if (/JSON|Payload/.test(error.message)) return sendJson(res, 400, { ok: false, error: 'Datos inválidos.' });
    logger.warn('[WHATSAPP] Error en una ruta interna.');
    return sendJson(res, 500, { ok: false, error: 'Error interno.' });
  }
}

module.exports = { handleWhatsapp };
