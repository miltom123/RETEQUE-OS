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
 *
 * Variables: WAHA_URL (http://waha:3000), WAHA_API_KEY, WAHA_SESSION (default),
 * WAHA_HOOK_HMAC_KEY, RTQ_N8N_WHATSAPP_URL y RTQ_N8N_TOKEN.
 */
const crypto = require('crypto');
const { normalizePeruMobile, sanitizeString } = require('./sanitize');

const CODE_RE = /\bRTQ-[0-9A-F]{12}\b/i;
const WA_ID_RE = /^\d{8,15}$/;
const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'sticker'];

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
    text: sanitizeString(String(m.body || '')).slice(0, 1000),
    at: ts > 0 && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : new Date().toISOString(),
  });
  return out;
}

const findOrderCode = text => { const m = CODE_RE.exec(String(text || '')); return m ? m[0].toUpperCase() : null; };
// El id de un celular peruano es 51 + 9 dígitos
const waIdOfPhone = phone => { const local = normalizePeruMobile(phone); return local ? '51' + local : null; };

function createWhatsApp({ repos, logger = console, env = process.env, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000 }) {
  const wahaUrl = String(env.WAHA_URL || '').replace(/\/$/, '');
  const apiKey = env.WAHA_API_KEY || '';
  const session = /^[A-Za-z0-9_-]{1,40}$/.test(env.WAHA_SESSION || '') ? env.WAHA_SESSION : 'default';
  const n8nUrl = env.RTQ_N8N_WHATSAPP_URL || '';
  const serviceToken = env.RTQ_N8N_TOKEN || '';
  const nowIso = () => new Date(now()).toISOString();
  const inFlight = new Set();
  let lastSessionStatus = null;

  const config = {
    hmacKey: env.WAHA_HOOK_HMAC_KEY || '',
    canSend: Boolean(wahaUrl && apiKey),
    canNotify: Boolean(n8nUrl),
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
      if (!message.waId) { logger.warn('[WHATSAPP] Mensaje con @lid sin celular conocido; se ignora.'); continue; }
      const isNew = await repos.whatsapp.recordInbound(message);
      if (!isNew) continue; // WAHA reintenta: cada mensaje se procesa una sola vez
      const conversation = await repos.whatsapp.saveConversation(message.waId, { name: message.name || undefined, lastInboundAt: message.at });
      const delivered = await notify({
        event: 'whatsapp.message_received',
        messageId: message.messageId,
        waId: message.waId,
        name: message.name,
        kind: message.kind,
        text: message.text,
        orderCode: findOrderCode(message.text),
        handoff: Boolean(conversation.handoff),
        activeOrderId: conversation.orderId || null,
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
    const state = order.status === 'pending_confirmation' ? 'confirmed'
      : ['cancelled'].includes(order.status) ? 'cancelled'
      : 'already_confirmed';
    if (state === 'cancelled') throw new WhatsAppError('Ese pedido ya fue anulado o venció.', 409, 'cancelled');
    if (state === 'confirmed') order = await repos.orders.updateStatus(order.id, 'new');
    await repos.whatsapp.saveConversation(String(waId), { orderId: order.id });
    const storeConfig = (await repos.config.get()) || {};
    const digital = /yape|plin|transfer/i.test(order.payMethod || '');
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
      handoff: Boolean(conversation && conversation.handoff),
      order: order ? { id: order.id, status: order.status, total: order.total, payMethod: order.payMethod, payVerified: Boolean(order.payVerified), mode: order.mode } : null,
    };
  }

  async function setHandoff(waId, active) {
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    if (typeof active !== 'boolean') throw new WhatsAppError('Indica active: true o false.');
    const conversation = await repos.whatsapp.saveConversation(String(waId), { handoff: active });
    return { ok: true, handoff: Boolean(conversation.handoff) };
  }

  /** Estado de la sesión de WAHA (WORKING, SCAN_QR_CODE, STOPPED, FAILED…). No devuelve claves. */
  async function sessionState() {
    if (!config.canSend) throw new WhatsAppError('WAHA no está configurado (WAHA_URL y WAHA_API_KEY).', 503, 'not_configured');
    let res;
    try { res = await waha(`/api/sessions/${encodeURIComponent(session)}`); }
    catch { throw new WhatsAppError('WAHA no respondió.', 502, 'waha_unavailable'); }
    if (res.status === 404) return { session, status: 'NOT_CREATED', lastEvent: lastSessionStatus };
    if (!res.ok) throw new WhatsAppError(`WAHA respondió ${res.status}.`, 502, 'waha_rejected');
    const data = await res.json().catch(() => ({}));
    return { session, status: String(data.status || 'UNKNOWN').slice(0, 40), lastEvent: lastSessionStatus };
  }

  /**
   * Envío pedido por n8n. La misma idempotencyKey nunca envía dos veces: un reintento devuelve el
   * mensaje ya enviado y, si el primer intento sigue en curso, responde 409 para que n8n espere.
   */
  async function send({ waId, text, orderId, idempotencyKey }) {
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    const key = String(idempotencyKey || '');
    if (!/^[A-Za-z0-9._:-]{8,120}$/.test(key)) throw new WhatsAppError('Falta idempotencyKey (8 a 120 caracteres).');
    const previous = await repos.whatsapp.findOutbound(key);
    if (previous) return { ok: true, duplicate: true, messageId: previous.id, kind: previous.kind };
    const body = text == null ? '' : sanitizeString(String(text)).slice(0, 4096);
    if (!body) throw new WhatsAppError('Envía text.');
    if (!config.canSend) throw new WhatsAppError('WhatsApp no está configurado (WAHA_URL y WAHA_API_KEY).', 503, 'not_configured');
    if (inFlight.has(key)) throw new WhatsAppError('Ese envío ya está en curso.', 409, 'in_flight');
    inFlight.add(key);
    try {
      let res, data = {};
      try {
        res = await waha('/api/sendText', { method: 'POST', body: JSON.stringify({ session, chatId: `${waId}@c.us`, text: body }) });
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
      const messageId = rawId ? String(rawId).slice(0, 200) : `out-${key}`;
      await repos.whatsapp.recordOutbound({
        messageId, waId: String(waId), orderId: orderId ? String(orderId).slice(0, 40) : null,
        kind: 'text', text: body.slice(0, 1000), idempotencyKey: key, at: nowIso(),
      });
      return { ok: true, duplicate: false, messageId, kind: 'text' };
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
      handoff: Boolean(conversation && conversation.handoff),
    });
  }

  return { config, isServiceRequest, handleInbound, confirmOrder, context, setHandoff, send, sessionState, statusChanged };
}

module.exports = { createWhatsApp, verifySignature, parseWebhook, findOrderCode, waIdOfPhone, WhatsAppError };
