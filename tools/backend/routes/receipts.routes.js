// RF-12 Verificar pago digital: el cliente sube la constancia y el personal la ve antes de pasar a cocina.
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

// Comprueba el token del pedido para permitir subir la constancia.
function validOrderToken(order, token) {
  if (!order || !order.accessTokenHash || !/^[a-f0-9]{32}$/.test(token || '')) return false;
  return crypto.timingSafeEqual(Buffer.from(sha256(token), 'hex'), Buffer.from(order.accessTokenHash, 'hex'));
}

// Rutas para subir (cliente) y ver (personal) la constancia de pago.
async function handleReceipts({ req, res, pathname, currentUser }, { repos, checkReceiptLimit }) {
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
