/**
 * WhatsApp con WAHA (WhatsApp HTTP API) + n8n. La API decide; n8n solo redacta y pide los envíos.
 *
 *  1. WAHA llama a POST /webhooks/waha (red interna de Docker). Se verifica la firma HMAC-SHA512
 *     (cabecera X-Webhook-Hmac) sobre los bytes originales, se guarda cada mensaje una sola vez
 *     (por su id) y se avisa a n8n con el evento `whatsapp.message_received` (incluye el código
 *     RTQ-… si el texto lo trae). Los mensajes propios (fromMe), grupos y estados se ignoran.
 *  2. n8n llama a /api/internal/whatsapp/confirm con el código: el pedido pasa de
 *     "por confirmar" a "nuevo" y la conversación queda ligada a ese pedido.
 *  3. n8n pide los envíos a /api/internal/whatsapp/send y la API los manda a WAHA (POST
 *     /api/sendText). La misma idempotencyKey nunca envía dos veces, aunque n8n reintente.
 *  4. Cada cambio de estado del pedido se avisa a n8n (`order.status_changed`).
 *  5. Si llega una imagen y el cliente tiene un pedido con pago digital, la API la descarga de WAHA, la guarda
 *     como constancia, la hace leer por la IA (ai.js) y recién entonces el pedido pasa a "nuevo" en el KDS.
 *     Caja sigue verificando el pago: la IA solo deja los datos leídos y las comparaciones al lado de la imagen.
 *  6. Todo mensaje del cliente lo contesta la IA a través de converse() (agent.js): dudas de la carta, el pedido,
 *     pagos y adicionales, con herramientas que leen datos reales y límites que impone el código. n8n solo
 *     entrega el texto que devuelve la API. Si la IA no está o falla, se responde con textos fijos.
 *
 * Variables: WAHA_URL (http://waha:3000), WAHA_API_KEY, WAHA_SESSION (default),
 * WAHA_HOOK_HMAC_KEY, RTQ_N8N_WHATSAPP_URL y RTQ_N8N_TOKEN.
 */
const crypto = require('crypto');
const { normalizePeruMobile, sanitizeString } = require('./sanitize');
const { createAi } = require('./ai');
const { createAgent } = require('./agent');
const { peruDay } = require('./dates');
const { decodeImage } = require('./routes/receipts.routes');

const CODE_RE = /\bRTQ-[0-9A-F]{12}\b/i;
const WA_ID_RE = /^\d{8,15}$/;
const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'sticker'];
const DIGITAL_RE = /yape|plin|transfer/i;
const HANDOFF_MS = 30 * 60 * 1000;
// Pedidos que aceptan una captura: pago digital, o "Por coordinar" (la tienda de escritorio no pregunta la forma de
// pago y el cliente decide pagar por Yape o Plin al confirmar por WhatsApp)
const acceptsReceipt = order => /yape|plin|transfer|por coordinar/i.test(order.payMethod || '');
const MAGIC = [['image/jpeg', [0xff, 0xd8, 0xff]], ['image/png', [0x89, 0x50, 0x4e, 0x47]], ['image/webp', [0x52, 0x49, 0x46, 0x46]]];
const sniffMime = buffer => (MAGIC.find(([, magic]) => magic.every((byte, i) => buffer[i] === byte)) || [])[0] || '';
const plain = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

class WhatsAppError extends Error {
  constructor(message, status = 400, code = 'invalid') { super(message); this.status = status; this.code = code; }
}

/** Firma de WAHA: HMAC-SHA512 (hex) del cuerpo original con WHATSAPP_HOOK_HMAC_KEY. */
function verifySignature(rawBody, header, algorithm, key) {
  if (!key || typeof header !== 'string') return false;
  if (algorithm && String(algorithm).toLowerCase() !== 'sha512') return false;
  const expected = crypto.createHmac('sha512', key).update(rawBody).digest('hex');
  const given = header.trim().toLowerCase();
  return given.length === expected.length && /^[a-f0-9]+$/.test(given) &&
    crypto.timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

const digitsOf = jid => { const m = /^(\d{6,20})(?::\d+)?@/.exec(String(jid || '')); return m ? m[1] : ''; };

/**
 * Lee un aviso de WAHA y deja solo lo que usa el sistema. Ignora mensajes propios, grupos, estados
 * y canales. Si el remitente viene como @lid, intenta sacar el celular de los campos del motor;
 * si no está, devuelve el lid para consultarlo a WAHA.
 */
function parseWebhook(payload) {
  const out = { messages: [], ignored: 0, sessionStatus: null };
  if (!payload || typeof payload !== 'object') return out;
  if (payload.event === 'session.status') {
    const status = payload.payload && payload.payload.status;
    out.sessionStatus = typeof status === 'string' ? status.slice(0, 40) : null;
    return out;
  }
  if (payload.event !== 'message' && payload.event !== 'message.any') return out;
  const m = payload.payload;
  if (!m || typeof m !== 'object' || !m.id) return out;
  const from = String(m.from || '');
  // El prefijo "true_" del id también marca los mensajes enviados por nosotros
  if (m.fromMe === true || String(m.id).startsWith('true_')) { out.ignored += 1; return out; }
  if (!/@(c\.us|lid)$/.test(from)) { out.ignored += 1; return out; } // grupos, estados y canales
  const data = m._data || {};
  const key = data.key || {};
  const alt = [key.remoteJidAlt, key.senderPn, data.senderPn].map(digitsOf).find(d => WA_ID_RE.test(d));
  const waId = from.endsWith('@c.us') ? digitsOf(from) : (alt || '');
  const lid = from.endsWith('@lid') ? digitsOf(from) : '';
  if (!WA_ID_RE.test(waId) && !lid) { out.ignored += 1; return out; }
  const mime = String(m.media && m.media.mimetype || '').split('/')[0];
  const ts = Number(m.timestamp);
  const timestamp = new Date(ts < 1e12 ? ts * 1000 : ts);
  out.messages.push({
    messageId: String(m.id).slice(0, 200),
    waId: WA_ID_RE.test(waId) ? waId : '',
    lid,
    name: sanitizeString(String(data.notifyName || '')).slice(0, 60),
    kind: m.hasMedia ? (MEDIA_KINDS.includes(mime) ? mime : 'document') : 'text',
    mediaUrl: m.hasMedia && m.media && typeof m.media.url === 'string' ? m.media.url.slice(0, 500) : '',
    text: sanitizeString(String(m.body || '')).slice(0, 1000),
    at: ts > 0 && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : new Date().toISOString(),
  });
  return out;
}

const findOrderCode = text => { const m = CODE_RE.exec(String(text || '')); return m ? m[0].toUpperCase() : null; };
// El id de un celular peruano es 51 + 9 dígitos
const waIdOfPhone = phone => { const local = normalizePeruMobile(phone); return local ? '51' + local : null; };

function createWhatsApp({ repos, logger = console, env = process.env, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs: givenTimeout, ai: injectedAi }) {
  // WAHA_TIMEOUT_MS: espera máxima por WAHA (1 a 60 s; 8 s por defecto). Al vencer, el envío queda para reintentar.
  const wahaTimeout = Number(env.WAHA_TIMEOUT_MS);
  const timeoutMs = givenTimeout || (wahaTimeout >= 1000 && wahaTimeout <= 60000 ? wahaTimeout : 8000);
  const ai = injectedAi || createAi({ env, fetchImpl, logger });
  const hits = new Map();
  // Límite por clave: la IA cuesta por uso, así que un número no puede gastar el saldo con mensajes en ráfaga
  function allow(key, max, windowMs) {
    const t = now();
    const recent = (hits.get(key) || []).filter(x => t - x < windowMs);
    if (recent.length >= max) { hits.set(key, recent); return false; }
    recent.push(t); hits.set(key, recent);
    if (hits.size > 5000) hits.clear();
    return true;
  }
  const wahaUrl = String(env.WAHA_URL || '').replace(/\/$/, '');
  const apiKey = env.WAHA_API_KEY || '';
  const session = /^[A-Za-z0-9_-]{1,40}$/.test(env.WAHA_SESSION || '') ? env.WAHA_SESSION : 'default';
  const n8nUrl = env.RTQ_N8N_WHATSAPP_URL || '';
  const serviceToken = env.RTQ_N8N_TOKEN || '';
  const nowIso = () => new Date(now()).toISOString();
  // Atención humana: la pausa dura 30 minutos y vence sola, también tras reiniciar el servicio.
  // shortcut: no hay columna propia para el vencimiento (pediría migrar Supabase); se cuenta desde lastInboundAt,
  // que se fija al pausar y no se toca mientras dura. Si hace falta otra duración por caso, agregar esa columna.
  const pausedUntil = conv => (conv && conv.handoff && conv.lastInboundAt ? Date.parse(conv.lastInboundAt) + HANDOFF_MS : 0);
  const isPaused = conv => pausedUntil(conv) > now();
  const inFlight = new Set();
  let lastSessionStatus = null;

  const config = {
    hmacKey: env.WAHA_HOOK_HMAC_KEY || '',
    canSend: Boolean(wahaUrl && apiKey),
    canNotify: Boolean(n8nUrl),
    ai: ai.enabled,
  };

  const expectedServiceToken = Buffer.from(serviceToken);

  function isServiceRequest(req) {
    const given = Buffer.from(String(req.headers['x-rtq-token'] || ''));
    return expectedServiceToken.length > 0 && given.length === expectedServiceToken.length &&
      crypto.timingSafeEqual(given, expectedServiceToken);
  }

  function waha(route, init = {}) {
    return fetchImpl(`${wahaUrl}${route}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey, ...(init.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  // Avisa a n8n; devuelve false si no está o falla
  async function notify(payload) {
    if (!n8nUrl) return false;
    try {
      const res = await fetchImpl(n8nUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rtq-token': serviceToken },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.max(timeoutMs, 35000)),
      });
      if (!res.ok) throw new Error(`n8n respondió ${res.status}`);
      return true;
    } catch (error) {
      logger.warn(`[WHATSAPP] No se pudo avisar a n8n (${payload.event}): ${error.message}`);
      return false;
    }
  }

  // Si WAHA entrega @lid, el celular real se pide a WAHA (en NOWEB requiere el store activo)
  async function phoneOfLid(lid) {
    if (!config.canSend) return '';
    try {
      const res = await waha(`/api/${encodeURIComponent(session)}/lids/${encodeURIComponent(lid)}`);
      if (!res.ok) return '';
      const data = await res.json();
      const d = digitsOf(data && (data.pn || data.phoneNumber));
      return WA_ID_RE.test(d) ? d : '';
    } catch { return ''; }
  }

  // WAHA entrega la URL del archivo con su propia dirección: se pide siempre a WAHA por la red interna, con su clave
  async function downloadMedia(url) {
    let route;
    try { const u = new URL(String(url), 'http://waha.local'); route = u.pathname + u.search; } catch { return null; }
    if (!route.startsWith('/api/') || route.includes('..') || !config.canSend) return null;
    try {
      const res = await waha(route);
      if (!res.ok) return null;
      if (Number(res.headers.get('content-length')) > 3 * 1024 * 1024) return null;
      const buffer = Buffer.from(await res.arrayBuffer());
      const mime = sniffMime(buffer);
      return mime ? decodeImage(`data:${mime};base64,${buffer.toString('base64')}`) : null;
    } catch { return null; }
  }

  function recipientMatches(reading, storeConfig) {
    if (!reading || !reading.recipient) return null;
    const yape = (storeConfig && storeConfig.yape) || {};
    const seen = plain(reading.recipient);
    const tokens = plain(yape.holder).split(' ').filter(t => t.length >= 4);
    const nameOk = tokens.length > 0 && tokens.some(t => seen.includes(t));
    const mine = String(yape.number || '').replace(/\D/g, '');
    const theirs = String(reading.recipient).replace(/\D/g, '');
    const numberOk = theirs.length >= 3 && mine.endsWith(theirs.slice(-3));
    return nameOk || numberOk;
  }

  // Las comparaciones las hace el código, no el modelo
  async function receiptChecks(order, reading) {
    if (!reading) return null;
    const storeConfig = (await repos.config.get()) || {};
    let operationUsed = null;
    if (reading.operation) {
      operationUsed = (await repos.orders.getAll()).some(o => o.id !== order.id && o.receipt && o.receipt.reading && o.receipt.reading.operation === reading.operation);
    }
    return {
      isPayment: reading.isPayment,
      amountMatches: reading.amount === null ? null : Math.abs(reading.amount - Number(order.total)) < 0.005,
      // El pago es del día del pedido o posterior (hora de Lima): un comprobante anterior es de otra compra
      dateMatches: !reading.day ? null : reading.day >= (peruDay(order.createdAt) || reading.day) && reading.day <= peruDay(now()),
      recipientMatches: recipientMatches(reading, storeConfig),
      operationUsed,
    };
  }

  const needsReview = (reading, checks) => !reading || !checks || checks.isPayment === false || checks.amountMatches !== true ||
    checks.recipientMatches === false || checks.operationUsed === true;

  /**
   * Imagen recibida por WhatsApp: se guarda como constancia del pedido del cliente y se lee con la IA.
   * Para pago digital, es lo que hace pasar el pedido de "por confirmar" a "nuevo". Nunca verifica el pago.
   */
  // Pedidos que podrían ser de esta captura: del mismo celular, con pago digital, sin verificar y sin cerrar
  async function candidateOrders(waId) {
    return (await repos.orders.getAll()).filter(o => waIdOfPhone(o.phone) === String(waId) && acceptsReceipt(o) &&
      !o.payVerified && !['cancelled', 'delivered'].includes(o.status));
  }

  // Sin un pedido identificable la captura se guarda igual, pendiente de que el personal la revise y la asigne
  async function holdForReview(message, reason, candidates) {
    if (!repos.receiptReviews) return { state: 'no_order' };
    const image = message.mediaUrl ? await downloadMedia(message.mediaUrl) : null;
    if (!image) return { state: 'invalid_image' };
    const id = 'REV-' + crypto.createHash('sha256').update(message.messageId).digest('hex').slice(0, 12).toUpperCase();
    const review = await repos.receiptReviews.save({ id, messageId: message.messageId, waId: message.waId, reason, candidates: candidates.map(o => o.id), type: image.type, buffer: image.buffer, createdAt: nowIso() });
    logger.log(`[WHATSAPP] Captura ${review.id} en revisión manual (${reason}).`);
    return { state: 'review', reviewId: review.id, reason, candidates: candidates.length, duplicate: Boolean(review.duplicate) };
  }

  async function processReceipt(message, conversation) {
    let order = null;
    const code = findOrderCode(message.text);
    const id = code || (conversation && conversation.orderId);
    if (id) order = await repos.orders.getById(id);
    if (!order && code) return { state: 'no_order' };
    if (!order) {
      // Asociación inequívoca: un solo pedido pendiente de pago con el celular de quien escribe
      const candidates = await candidateOrders(message.waId);
      if (candidates.length === 1) order = candidates[0];
      else return holdForReview(message, candidates.length > 1 ? 'varios_pedidos' : 'sin_pedido', candidates);
    }
    if (['cancelled', 'delivered'].includes(order.status)) return { state: 'closed', orderId: order.id };
    if (!acceptsReceipt(order)) return { state: 'not_digital', orderId: order.id, payMethod: order.payMethod };
    if (order.payVerified) return { state: 'already_verified', orderId: order.id };
    const summary = reading => ({ orderId: order.id, total: order.total, status: order.status, reading: reading ? { amount: reading.amount, app: reading.app } : null });
    if (order.receipt && order.receipt.messageId === message.messageId) {
      const old = order.receipt.reading || null;
      return { state: 'saved', duplicate: true, ...summary(old), checks: order.receipt.checks || null, needsReview: needsReview(old, order.receipt.checks) };
    }
    if (!allow(`receipt:${message.waId}`, 6, 10 * 60 * 1000)) return { state: 'rate_limited', orderId: order.id };
    const image = message.mediaUrl ? await downloadMedia(message.mediaUrl) : null;
    if (!image) return { state: 'invalid_image', orderId: order.id };

    let reading = null, aiError = null;
    if (ai.enabled) {
      try { reading = await ai.readReceipt({ buffer: image.buffer, mime: image.type }); }
      catch (error) { aiError = error.code || 'ai_error'; logger.warn(`[WHATSAPP] La IA no pudo leer el comprobante de ${order.id}: ${aiError}`); }
    }
    const checks = await receiptChecks(order, reading);
    // Lo que la IA sí leyó tiene que ser un comprobante de ESTE pedido: si no, no se guarda ni llega a caja, y el
    // cliente recibe el motivo. Si la IA no pudo leer (caída o apagada) se guarda igual para revisión manual.
    if (reading) {
      const reason = !reading.isPayment ? 'no_es_comprobante' : !reading.readable || reading.amount === null || !reading.day ? 'ilegible'
        : checks.amountMatches !== true ? 'monto' : checks.dateMatches !== true ? 'fecha' : checks.operationUsed === true ? 'repetido' : null;
      if (reason) return { state: 'rejected', reason, orderId: order.id, total: order.total, orderDay: peruDay(order.createdAt), reading: { amount: reading.amount, day: reading.day } };
    }
    await repos.receipts.save(order.id, image.type, image.buffer);
    await repos.orders.patch(order.id, { receipt: {
      type: image.type, uploadedAt: nowIso(), source: 'whatsapp', messageId: message.messageId,
      ...(reading ? { reading } : {}), ...(checks ? { checks } : {}), ...(aiError ? { aiError } : {}),
    } });
    await repos.whatsapp.saveConversation(message.waId, { orderId: order.id });
    let status = order.status;
    if (order.status === 'pending_confirmation') { await repos.orders.updateStatus(order.id, 'new'); status = 'new'; }
    return { state: 'saved', ...summary(reading), status, checks, needsReview: needsReview(reading, checks), aiError };
  }

  /**
   * Procesa un aviso de WAHA ya verificado.
   * Si n8n está configurado y no responde se lanza un error: WAHA reintenta y el mensaje se
   * procesa de nuevo (confirmar y enviar son idempotentes, no se duplica nada).
   */
  async function handleInbound(payload) {
    const { messages, ignored, sessionStatus } = parseWebhook(payload);
    if (sessionStatus) {
      if (sessionStatus !== lastSessionStatus) logger.log(`[WHATSAPP] Sesión de WAHA: ${sessionStatus}`);
      lastSessionStatus = sessionStatus;
    }
    let fresh = 0;
    for (const message of messages) {
      if (!message.waId) message.waId = await phoneOfLid(message.lid);
      // Cliente con el número oculto en WhatsApp: llega solo con su identificador interno (@lid). La conversación usa ese
      // identificador y la respuesta se manda a ese mismo chat, así que el bot lo atiende igual que a cualquiera.
      if (!message.waId && message.lid && WA_ID_RE.test(message.lid)) { message.waId = message.lid; message.chatId = `${message.lid}@lid`; }
      if (!message.waId) { logger.warn('[WHATSAPP] Mensaje con @lid de más de 15 dígitos y sin celular conocido; se ignora.'); continue; }
      const isNew = await repos.whatsapp.recordInbound(message);
      if (!isNew) continue; // WAHA reintenta: cada mensaje se procesa una sola vez
      // Con la pausa vigente no se mueve lastInboundAt (de ahí se cuenta el vencimiento): repetir el mensaje no la
      // alarga. Al vencer, el primer mensaje nuevo la libera y vuelve a procesarse como cualquier otro.
      const previous = await repos.whatsapp.getConversation(message.waId);
      const paused = isPaused(previous);
      const conversation = await repos.whatsapp.saveConversation(message.waId, paused ? { name: message.name || undefined }
        : { name: message.name || undefined, lastInboundAt: message.at, handoff: previous && previous.handoff ? false : undefined });
      let receipt = null;
      if (message.kind === 'image') {
        receipt = await processReceipt(message, conversation).catch(error => { logger.warn(`[WHATSAPP] No se pudo procesar una imagen: ${error.message}`); return { state: 'error' }; });
      }
      const delivered = await notify({
        event: 'whatsapp.message_received',
        messageId: message.messageId,
        waId: message.waId,
        name: message.name,
        kind: message.kind,
        text: message.text,
        orderCode: findOrderCode(message.text),
        handoff: paused,
        activeOrderId: (receipt && receipt.orderId) || conversation.orderId || null,
        ...(message.chatId ? { chatId: message.chatId } : {}),
        ...(receipt ? { receipt } : {}),
      });
      if (!delivered && config.canNotify) {
        await repos.whatsapp.forgetInbound(message.messageId);
        throw new Error('n8n no recibió el mensaje');
      }
      fresh += 1;
    }
    return { fresh, ignored };
  }

  /** El cliente envió el código del pedido por WhatsApp: se confirma y se liga la conversación. */
  async function confirmOrder(code, waId) {
    if (!findOrderCode(code)) throw new WhatsAppError('Código de pedido inválido.');
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    const id = findOrderCode(code);
    let order = await repos.orders.getById(id);
    if (!order) throw new WhatsAppError('No encontramos ese pedido.', 404, 'not_found');
    if (order.status === 'cancelled') throw new WhatsAppError('Ese pedido ya fue anulado o venció.', 409, 'cancelled');
    const digital = DIGITAL_RE.test(order.payMethod || '');
    let state = 'already_confirmed';
    if (order.status === 'pending_confirmation') {
      // Con Yape, Plin o transferencia el pedido espera la captura del pago antes de pasar al KDS
      if (digital && !order.receipt) state = 'awaiting_payment';
      else { order = await repos.orders.updateStatus(order.id, 'new'); state = 'confirmed'; }
    }
    await repos.whatsapp.saveConversation(String(waId), { orderId: order.id });
    const storeConfig = (await repos.config.get()) || {};
    return {
      ok: true,
      state,
      // Si el WhatsApp no coincide con el celular del pedido, caja lo revisa; no se rechaza
      phoneMatches: waIdOfPhone(order.phone) === String(waId),
      order: {
        id: order.id,
        status: order.status,
        total: order.total,
        mode: order.mode,
        payMethod: order.payMethod,
        payVerified: Boolean(order.payVerified),
        firstName: String(order.customer || '').split(/\s+/)[0] || '',
        items: (order.items || []).map(i => `${i.qty} x ${i.name}`),
        scheduledFor: order.scheduledFor || null,
      },
      payment: digital && !order.payVerified && storeConfig.yape ? { number: storeConfig.yape.number || '', holder: storeConfig.yape.holder || '' } : null,
    };
  }

  /** Lo que n8n necesita para responder: pedido ligado y atención humana. */
  async function context(waId) {
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    const conversation = await repos.whatsapp.getConversation(String(waId));
    const order = conversation && conversation.orderId ? await repos.orders.getById(conversation.orderId) : null;
    return {
      waId: String(waId),
      known: Boolean(conversation),
      handoff: isPaused(conversation),
      handoffUntil: isPaused(conversation) ? new Date(pausedUntil(conversation)).toISOString() : null,
      order: order ? { id: order.id, status: order.status, total: order.total, payMethod: order.payMethod, payVerified: Boolean(order.payVerified), mode: order.mode } : null,
    };
  }

  async function setHandoff(waId, active) {
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    if (typeof active !== 'boolean') throw new WhatsAppError('Indica active: true o false.');
    // Pausar fija desde cuándo se cuentan los 30 minutos; liberar solo quita la marca
    const conversation = await repos.whatsapp.saveConversation(String(waId), active ? { handoff: true, lastInboundAt: nowIso() } : { handoff: false });
    return { ok: true, handoff: isPaused(conversation), handoffUntil: isPaused(conversation) ? new Date(pausedUntil(conversation)).toISOString() : null };
  }

  /** Estado de la sesión de WAHA (WORKING, SCAN_QR_CODE, STOPPED, FAILED…). No devuelve claves. */
  async function sessionState() {
    if (!config.canSend) throw new WhatsAppError('WAHA no está configurado (WAHA_URL y WAHA_API_KEY).', 503, 'not_configured');
    let res;
    try { res = await waha(`/api/sessions/${encodeURIComponent(session)}`); }
    catch { throw new WhatsAppError('WAHA no respondió.', 502, 'waha_unavailable'); }
    if (res.status === 404) return { session, status: 'NOT_CREATED', lastEvent: lastSessionStatus, ai: { enabled: ai.enabled, chatModel: ai.chatModel, visionModel: ai.visionModel } };
    if (!res.ok) throw new WhatsAppError(`WAHA respondió ${res.status}.`, 502, 'waha_rejected');
    const data = await res.json().catch(() => ({}));
    return { session, status: String(data.status || 'UNKNOWN').slice(0, 40), lastEvent: lastSessionStatus, ai: { enabled: ai.enabled, chatModel: ai.chatModel, visionModel: ai.visionModel } };
  }

  /**
   * Envío pedido por n8n. La misma idempotencyKey nunca envía dos veces: un reintento devuelve el
   * mensaje ya enviado y, si el primer intento sigue en curso, responde 409 para que n8n espere.
   */
  // Un envío a WAHA: devuelve el id del mensaje o lanza WhatsAppError (502) si WAHA no responde o lo rechaza
  async function wahaSend(route, payload) {
    let res, data = {};
    try {
      res = await waha(route, { method: 'POST', body: JSON.stringify({ session, ...payload }) });
      try { data = await res.json(); } catch (e) {}
    } catch {
      throw new WhatsAppError('WAHA no respondió. Se puede reintentar con la misma idempotencyKey.', 502, 'waha_unavailable');
    }
    if (!res.ok) {
      const detail = String((data && (data.message || data.error)) || `HTTP ${res.status}`).slice(0, 200);
      logger.warn(`[WHATSAPP] WAHA rechazó un envío: ${detail}`);
      throw new WhatsAppError(`WAHA rechazó el mensaje: ${detail}`, 502, 'waha_rejected');
    }
    const rawId = (data && (typeof data.id === 'string' ? data.id : data.id && data.id._serialized)) || (data && data._data && data._data.id && data._data.id._serialized);
    return rawId ? String(rawId).slice(0, 200) : '';
  }

  // Carta oficial: WAHA la descarga de la API por la red interna; el cliente recibe el PDF y, si no se puede, el enlace
  const cartaFile = String(env.RTQ_CARTA_URL || 'http://api:3000/carta/carta-2026.pdf');
  const cartaPublic = `${String(env.RTQ_PUBLIC_URL || '').replace(/\/$/, '')}/carta/carta-2026.pdf`;
  const ATTACHMENTS = { carta: { url: cartaFile, filename: 'Carta Retequeños 2026.pdf', mimetype: 'application/pdf' } };

  /**
   * Envío pedido por n8n (o por el despacho). La misma idempotencyKey nunca envía dos veces: un reintento devuelve
   * el mensaje ya enviado y, si el primer intento sigue en curso, responde 409 para que n8n espere.
   * `chatId` permite escribir a un grupo (…@g.us); `attachment: 'carta'` manda el PDF de la carta con el texto al pie.
   */
  async function send({ waId, chatId, text, orderId, idempotencyKey, attachment }) {
    const target = chatId ? String(chatId) : `${waId}@c.us`;
    if (chatId ? !/^[0-9]{8,30}(-[0-9]{6,20})?@(g\.us|c\.us|lid)$/.test(target) : !WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    const key = String(idempotencyKey || '');
    // Acepta "@" porque las respuestas se identifican con el id del mensaje de WAHA (false_519...@c.us_3EB0...)
    if (!/^[A-Za-z0-9._:@-]{8,120}$/.test(key)) throw new WhatsAppError('Falta idempotencyKey (8 a 120 caracteres).');
    if (attachment != null && !ATTACHMENTS[attachment]) throw new WhatsAppError('Adjunto desconocido.');
    const previous = await repos.whatsapp.findOutbound(key);
    if (previous) return { ok: true, duplicate: true, messageId: previous.id, kind: previous.kind };
    const body = text == null ? '' : sanitizeString(String(text)).slice(0, 4096);
    if (!body) throw new WhatsAppError('Envía text.');
    if (!config.canSend) throw new WhatsAppError('WhatsApp no está configurado (WAHA_URL y WAHA_API_KEY).', 503, 'not_configured');
    if (inFlight.has(key)) throw new WhatsAppError('Ese envío ya está en curso.', 409, 'in_flight');
    inFlight.add(key);
    try {
      let kind = 'text', rawId;
      if (attachment) {
        try {
          rawId = await wahaSend('/api/sendFile', { chatId: target, file: ATTACHMENTS[attachment], caption: body });
          kind = 'document';
        } catch (error) {
          // Si WAHA no puede adjuntar el archivo, el cliente igual recibe la carta como enlace
          if (error.code !== 'waha_rejected') throw error;
          rawId = await wahaSend('/api/sendText', { chatId: target, text: cartaPublic.startsWith('http') ? `${body}\n${cartaPublic}` : body });
          kind = 'text';
        }
      } else {
        rawId = await wahaSend('/api/sendText', { chatId: target, text: body });
      }
      const messageId = rawId || `out-${key}`;
      // La tabla guarda celulares; un grupo (…@g.us) queda con 00000000 como destinatario y su clave de envío
      const recipient = chatId ? (WA_ID_RE.test(target.split('@')[0]) ? target.split('@')[0] : '0'.repeat(8)) : String(waId);
      await repos.whatsapp.recordOutbound({
        messageId, waId: recipient, orderId: orderId ? String(orderId).slice(0, 40) : null,
        kind, text: body.slice(0, 1000), idempotencyKey: key, at: nowIso(),
      });
      return { ok: true, duplicate: false, messageId, kind };
    } finally { inFlight.delete(key); }
  }

  /** Aviso a n8n de un cambio de estado; n8n decide si escribe al cliente. */
  async function statusChanged(order) {
    if (!order || !n8nUrl) return false;
    const waId = waIdOfPhone(order.phone);
    if (!waId) return false;
    const conversation = await repos.whatsapp.getConversation(waId);
    return notify({
      event: 'order.status_changed',
      orderId: order.id,
      status: order.status,
      mode: order.mode,
      waId,
      firstName: String(order.customer || '').split(/\s+/)[0] || '',
      handoff: isPaused(conversation),
    });
  }

  /** Aviso interno al operador (fallos de n8n, pedido sin motorizado): sale al celular del negocio, con clave para no repetirse. */
  async function alertOperator({ text, idempotencyKey }) {
    const cfg = (await repos.config.get()) || {};
    const digits = String(cfg.operatorPhone || cfg.whatsappInternational || '').replace(/D/g, '');
    const waId = waIdOfPhone(digits) || (WA_ID_RE.test(digits) ? digits : null);
    if (!waId) throw new WhatsAppError('Falta el celular del operador en la configuración.', 409, 'no_operator');
    return send({ waId, text, idempotencyKey });
  }

  const orderPaymentInfo = async () => {
    const storeConfig = (await repos.config.get()) || {};
    return storeConfig.yape ? { numero: storeConfig.yape.number, titular: storeConfig.yape.holder } : null;
  };
  const agent = createAgent({ ai, repos, logger, now, allow, confirmOrder, setHandoff, orderPaymentInfo, isPaused, storeUrl: String(env.RTQ_PUBLIC_URL || '').replace(/\/$/, '') });

  /** Un mensaje del cliente: devuelve { reply, handoff } ya redactado por la IA (o texto fijo si no puede). */
  async function converse(event) {
    try { return await agent.converse(event); }
    catch (error) { if (error.status === 400) throw new WhatsAppError('Evento inválido.', 400, 'invalid'); throw error; }
  }

  return { config, isServiceRequest, handleInbound, confirmOrder, context, setHandoff, send, alertOperator, sessionState, statusChanged, converse, cartaPublic };
}

module.exports = { createWhatsApp, verifySignature, parseWebhook, findOrderCode, waIdOfPhone, WhatsAppError };
