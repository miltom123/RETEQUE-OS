/**
 * Constancia de pago Yape / Plin / transferencia (RFI-08, RFI-13).
 *   POST /api/public/orders/:id/receipt  cliente, cabecera x-order-token (la entregada al crear el pedido)
 *                                        { image: "data:image/jpeg;base64,..." } hasta 2 MB
 *   GET  /api/pedidos/:id/receipt        personal con sesión: muestra la imagen para verificar el pago
 * Las imágenes las guarda repos.receipts: en data/receipts con JSON, en la tabla order_receipts con PostgreSQL.
 */
const crypto = require('crypto');
const { readJsonBody, sendJson } = require('../http');
const { cleanId } = require('../sanitize');
const { canAccessOrder } = require('../auth');

const MAX_BYTES = 2 * 1024 * 1024;
const TYPES = {
  'image/jpeg': { ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
  'image/png': { ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
  'image/webp': { ext: 'webp', magic: [0x52, 0x49, 0x46, 0x46] },
};

const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');

// El contenido debe empezar con la firma real del formato declarado: no basta con la extensión
function decodeImage(dataUrl) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  const buffer = Buffer.from(match[2], 'base64');
  const type = TYPES[match[1]];
  if (!buffer.length || buffer.length > MAX_BYTES || !type.magic.every((byte, i) => buffer[i] === byte)) return null;
  return { buffer, type: match[1], ext: type.ext };
}

function validOrderToken(order, token) {
  if (!order || !order.accessTokenHash || !/^[a-f0-9]{32}$/.test(token || '')) return false;
  return crypto.timingSafeEqual(Buffer.from(sha256(token), 'hex'), Buffer.from(order.accessTokenHash, 'hex'));
}

const IMAGE_HEADERS = type => ({ 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });

/**
 * Capturas por revisar (llegaron por WhatsApp sin un pedido identificable o con varios posibles). Solo personal con sesión.
 *   GET  /api/receipt-reviews                lista las pendientes (sin la imagen)
 *   GET  /api/receipt-reviews/:id/image      la imagen
 *   POST /api/receipt-reviews/:id            { action: "assign", orderId } la asigna a un pedido · { action: "discard" }
 */
async function handleReviews({ req, res, pathname, currentUser }, { repos, logger = console }) {
  const list = pathname === '/api/receipt-reviews';
  const image = pathname.match(/^\/api\/receipt-reviews\/(REV-[0-9A-F]{12})\/image$/);
  const item = pathname.match(/^\/api\/receipt-reviews\/(REV-[0-9A-F]{12})$/);
  if (!currentUser) return sendJson(res, 401, { error: 'Inicia sesión.' });
  if (!repos.receiptReviews) return sendJson(res, 404, { error: 'No disponible.' });
  if (list && req.method === 'GET') return sendJson(res, 200, { reviews: await repos.receiptReviews.list({ status: 'pendiente' }) });
  if (image && req.method === 'GET') {
    const stored = await repos.receiptReviews.get(image[1]);
    if (!stored) return sendJson(res, 404, { error: 'No se encontró la captura.' });
    res.writeHead(200, { ...IMAGE_HEADERS(stored.type), 'Content-Length': stored.buffer.length });
    res.end(stored.buffer);
    return true;
  }
  if (item && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req, 2 * 1024); } catch { return sendJson(res, 400, { error: 'Datos inválidos.' }); }
    const stored = await repos.receiptReviews.get(item[1]);
    if (!stored) return sendJson(res, 404, { error: 'No se encontró la captura.' });
    if (stored.review.status !== 'pendiente') return sendJson(res, 409, { error: 'Esa captura ya fue revisada.' });
    const by = String(currentUser.username || currentUser.role || 'personal').slice(0, 60);
    const at = new Date().toISOString();
    if (body.action === 'discard') return sendJson(res, 200, { ok: true, review: await repos.receiptReviews.resolve(item[1], { status: 'descartada', by, at }) });
    if (body.action !== 'assign') return sendJson(res, 400, { error: 'Acción no reconocida.' });
    const order = await repos.orders.getById(cleanId(String(body.orderId || '')));
    if (!order) return sendJson(res, 404, { error: 'Pedido no encontrado.' });
    if (!canAccessOrder(currentUser, order)) return sendJson(res, 403, { error: 'Caja solo puede gestionar pedidos del día.' });
    if (!/yape|plin|transfer/i.test(order.payMethod || '') || order.payVerified || ['cancelled', 'delivered'].includes(order.status)) {
      return sendJson(res, 400, { error: 'Ese pedido no espera una captura de pago.' });
    }
    // La captura pasa a ser la constancia del pedido; caja la verifica después como cualquier otra
    await repos.receipts.save(order.id, stored.type, stored.buffer);
    await repos.orders.patch(order.id, { receipt: { type: stored.type, uploadedAt: at, source: 'whatsapp', messageId: stored.review.messageId } });
    if (order.status === 'pending_confirmation') await repos.orders.updateStatus(order.id, 'new');
    if (repos.whatsapp && stored.review.waId) await Promise.resolve(repos.whatsapp.saveConversation(stored.review.waId, { orderId: order.id })).catch(() => {});
    const review = await repos.receiptReviews.resolve(item[1], { status: 'asignada', orderId: order.id, by, at });
    logger.log(`[CONSTANCIA] ${item[1]} asignada a ${order.id} por ${by}.`);
    return sendJson(res, 200, { ok: true, review, orderId: order.id });
  }
  return sendJson(res, list || image || item ? 405 : 404, { error: list || image || item ? 'Método no permitido.' : 'Ruta no encontrada.' });
}

async function handleReceipts(ctx, deps) {
  const { req, res, pathname, currentUser } = ctx;
  const { repos, checkReceiptLimit } = deps;
  if (pathname.startsWith('/api/receipt-reviews')) return handleReviews(ctx, deps);
  const upload = pathname.match(/^\/api\/public\/orders\/([^/]+)\/receipt$/);
  const view = pathname.match(/^\/api\/pedidos\/([^/]+)\/receipt$/);
  if (!upload && !view) return false;

  if (upload) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
    const limit = checkReceiptLimit(req.socket.remoteAddress || 'unknown');
    if (!limit.allowed) return sendJson(res, 429, { error: limit.error });
    const order = await repos.orders.getById(cleanId(upload[1]));
    if (!validOrderToken(order, String(req.headers['x-order-token'] || ''))) return sendJson(res, 403, { error: 'No pudimos validar tu pedido. Escríbenos por WhatsApp.' });
    if (!/yape|plin|transfer/i.test(order.payMethod || '')) return sendJson(res, 400, { error: 'Este pedido no se paga por Yape, Plin ni transferencia.' });
    if (order.payVerified) return sendJson(res, 400, { error: 'Tu pago ya fue verificado.' });
    if (['cancelled', 'delivered'].includes(order.status)) return sendJson(res, 400, { error: 'Este pedido ya está cerrado.' });
    let body;
    try { body = await readJsonBody(req, Math.ceil(MAX_BYTES * 1.4) + 1024); } catch { return sendJson(res, 413, { error: 'La imagen es muy pesada. Usa una de hasta 2 MB.' }); }
    const image = decodeImage(body.image);
    if (!image) return sendJson(res, 400, { error: 'Adjunta una foto JPG, PNG o WEBP de hasta 2 MB.' });
    await repos.receipts.save(order.id, image.type, image.buffer);
    await repos.orders.patch(order.id, { receipt: { type: image.type, uploadedAt: new Date().toISOString() } });
    return sendJson(res, 200, { ok: true, message: 'Recibimos tu constancia. Caja la revisará y confirmará tu pago.' });
  }

  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Método no permitido.' });
  if (!currentUser) return sendJson(res, 401, { error: 'Inicia sesión.' });
  const order = await repos.orders.getById(cleanId(view[1]));
  if (!order || !order.receipt) return sendJson(res, 404, { error: 'Este pedido no tiene constancia.' });
  if (!canAccessOrder(currentUser, order)) return sendJson(res, 403, { error: 'Caja solo puede consultar pedidos del día.' });
  const stored = await repos.receipts.get(order.id);
  if (!stored) return sendJson(res, 404, { error: 'No se encontró la imagen de la constancia.' });
  const content = stored.buffer;
  res.writeHead(200, { 'Content-Type': stored.type, 'Content-Length': content.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
  res.end(content);
  return true;
}

module.exports = { handleReceipts, decodeImage, validOrderToken };
