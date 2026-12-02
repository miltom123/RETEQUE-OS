/**
 * WhatsApp con WAHA y n8n:
 *   POST /webhooks/waha                           mensajes y estado de la sesión; firma X-Webhook-Hmac (SHA-512)
 *   GET  /api/internal/whatsapp/status            (n8n/operador) estado de la sesión de WAHA
 *   GET  /api/internal/whatsapp/context/:waId     (n8n) pedido ligado y atención humana
 *   POST /api/internal/whatsapp/confirm           (n8n) { code, waId } confirma el pedido web
 *   POST /api/internal/whatsapp/send              (n8n) { waId, text, orderId?, idempotencyKey }
 *   POST /api/internal/whatsapp/alert             (n8n) { text, idempotencyKey } avisa al operador del negocio
 *   POST /api/internal/whatsapp/handoff           (n8n) { waId, active } pausa o reactiva el bot
 *   POST /api/internal/whatsapp/converse          (n8n) el evento del mensaje; devuelve { reply, handoff } redactado por la IA
 * Las rutas internas exigen la cabecera x-rtq-token = RTQ_N8N_TOKEN, igual que el despacho.
 * El webhook va fuera de /api para que Vercel nunca lo reescriba; WAHA lo llama por la red interna.
 */
const { readJsonBody, sendJson } = require('../http');
const { WhatsAppError, verifySignature } = require('../whatsapp');

const MAX_WEBHOOK_BYTES = 1024 * 1024;

// La firma se calcula sobre los bytes exactos: no se puede reconstruir desde el JSON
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

async function handleWhatsapp({ req, res, pathname }, { whatsapp, logger }) {
  if (pathname === '/webhooks/waha') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
    let raw;
    try { raw = await readRawBody(req, MAX_WEBHOOK_BYTES); } catch { return sendJson(res, 413, { error: 'Aviso demasiado grande.' }); }
    if (!verifySignature(raw, req.headers['x-webhook-hmac'], req.headers['x-webhook-hmac-algorithm'], whatsapp.config.hmacKey)) return sendJson(res, 401, { error: 'Firma inválida.' });
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON inválido.' }); }
    try {
      await whatsapp.handleInbound(payload);
    } catch (error) {
      // Se responde 500 para que WAHA reintente: el mismo mensaje no se duplica
      logger.warn('[WHATSAPP] No se pudo procesar un aviso de WAHA.');
      return sendJson(res, 500, { error: 'No se pudo procesar el aviso.' });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (!pathname.startsWith('/api/internal/whatsapp/')) return false;
  if (!whatsapp.isServiceRequest(req)) return sendJson(res, 401, { error: 'Token de servicio inválido.' });
  try {
    if (pathname === '/api/internal/whatsapp/status' && req.method === 'GET') return sendJson(res, 200, await whatsapp.sessionState());
    const contextMatch = pathname.match(/^\/api\/internal\/whatsapp\/context\/([0-9]{8,15})$/);
    if (contextMatch && req.method === 'GET') return sendJson(res, 200, await whatsapp.context(contextMatch[1]));
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
    const body = await readJsonBody(req, 32 * 1024);
    if (pathname === '/api/internal/whatsapp/confirm') return sendJson(res, 200, await whatsapp.confirmOrder(body.code, body.waId));
    // n8n solo escribe a clientes (waId); los grupos los usa el despacho desde la API
    if (pathname === '/api/internal/whatsapp/send') return sendJson(res, 200, await whatsapp.send({ waId: body.waId, chatId: /^\d{8,15}@lid$/.test(String(body.chatId || '')) ? body.chatId : undefined, text: body.text, orderId: body.orderId, idempotencyKey: body.idempotencyKey, attachment: body.attachment || undefined }));
    if (pathname === '/api/internal/whatsapp/alert') return sendJson(res, 200, await whatsapp.alertOperator({ text: body.text, idempotencyKey: body.idempotencyKey }));
    if (pathname === '/api/internal/whatsapp/handoff') return sendJson(res, 200, await whatsapp.setHandoff(body.waId, body.active));
    if (pathname === '/api/internal/whatsapp/converse') return sendJson(res, 200, await whatsapp.converse(body));
    return sendJson(res, 404, { error: 'Ruta no encontrada.' });
  } catch (error) {
    if (error instanceof WhatsAppError) return sendJson(res, error.status, { ok: false, error: error.message, code: error.code });
    if (/JSON|Payload/.test(error.message)) return sendJson(res, 400, { ok: false, error: 'Datos inválidos.' });
    logger.warn('[WHATSAPP] Error en una ruta interna.');
    return sendJson(res, 500, { ok: false, error: 'Error interno.' });
  }
}

module.exports = { handleWhatsapp };
