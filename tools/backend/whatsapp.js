// RF-05 / RF-08: WhatsApp (Meta + n8n): recibe mensajes, confirma el pedido por su código y envía avisos de estado.
/**
 * WhatsApp Cloud API (Meta) + n8n. La API decide; n8n solo redacta y pide los envíos.
 *
 *  1. Meta llama a POST /webhooks/whatsapp. Se verifica la firma X-Hub-Signature-256 sobre los
 *     bytes originales, se guarda cada mensaje una sola vez (por wamid) y se avisa a n8n con el
 *     evento `whatsapp.message_received` (incluye el código RTQ-… si el texto lo trae).
 *  2. n8n llama a /api/internal/whatsapp/confirm con el código: el pedido pasa de
 *     "por confirmar" a "nuevo" y la conversación queda ligada a ese pedido.
 *  3. n8n pide los envíos a /api/internal/whatsapp/send. La API aplica la ventana de 24 horas:
 *     dentro, texto libre; fuera, solo una plantilla aprobada por Meta.
 *  4. Cada cambio de estado del pedido se avisa a n8n (`order.status_changed`).
 *
 * Variables: META_APP_SECRET, META_WEBHOOK_VERIFY_TOKEN, META_ACCESS_TOKEN, META_PHONE_NUMBER_ID,
 * META_GRAPH_VERSION (v23.0 si se omite), RTQ_N8N_WHATSAPP_URL y RTQ_N8N_TOKEN.
 */
const crypto = require('crypto');
const { normalizePeruMobile, sanitizeString } = require('./sanitize');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const CODE_RE = /\bRTQ-[0-9A-F]{12}\b/i;
const WA_ID_RE = /^\d{8,15}$/;

class WhatsAppError extends Error {
  constructor(message, status = 400, code = 'invalid') { super(message); this.status = status; this.code = code; }
}

/** Firma de Meta: HMAC-SHA256 del cuerpo original con el App Secret. */
// Verifica que el mensaje venga de Meta comprobando su firma.
function verifySignature(rawBody, header, appSecret) {
  if (!appSecret || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const given = header.slice(7);
  return given.length === expected.length && /^[a-f0-9]+$/.test(given) &&
    crypto.timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

/** Mensajes y estados de entrega de un aviso de Meta, solo con los campos que usa el sistema. */
// Extrae los mensajes y estados del aviso que manda Meta.
function parseWebhook(payload) {
  const messages = [];
  const statuses = [];
  for (const entry of Array.isArray(payload && payload.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry && entry.changes) ? entry.changes : []) {
      const value = change && change.value;
      if (!value || change.field !== 'messages') continue;
      const names = new Map((value.contacts || []).map(c => [String(c.wa_id || ''), c.profile && c.profile.name]));
      for (const m of Array.isArray(value.messages) ? value.messages : []) {
        const waId = String(m.from || '');
        if (!m.id || !WA_ID_RE.test(waId)) continue;
        const text = m.type === 'text' ? String(m.text && m.text.body || '')
          : m.type === 'button' ? String(m.button && m.button.text || '')
          : m.type === 'interactive' ? String((m.interactive && (m.interactive.button_reply || m.interactive.list_reply) || {}).title || '')
          : '';
        messages.push({
          wamid: String(m.id).slice(0, 200),
          waId,
          name: sanitizeString(String(names.get(waId) || '')).slice(0, 60),
          kind: ['text', 'image', 'document', 'audio', 'button', 'interactive', 'location', 'sticker', 'video'].includes(m.type) ? m.type : 'other',
          text: sanitizeString(text).slice(0, 1000),
          at: Number.isFinite(Number(m.timestamp)) ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString(),
        });
      }
      for (const s of Array.isArray(value.statuses) ? value.statuses : []) {
        if (s && s.id && ['sent', 'delivered', 'read', 'failed'].includes(s.status)) statuses.push({ wamid: String(s.id).slice(0, 200), status: s.status });
      }
    }
  }
  return { messages, statuses };
}

const findOrderCode = text => { const m = CODE_RE.exec(String(text || '')); return m ? m[0].toUpperCase() : null; };
// El wa_id de un celular peruano es 51 + 9 dígitos
const waIdOfPhone = phone => { const local = normalizePeruMobile(phone); return local ? '51' + local : null; };

// Crea el servicio de WhatsApp con la configuración tomada del entorno.
function createWhatsApp({ repos, logger = console, env = process.env, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 8000 }) {
  const graphBase = String(env.META_GRAPH_URL || `https://graph.facebook.com/${env.META_GRAPH_VERSION || 'v23.0'}`).replace(/\/$/, '');
  const phoneNumberId = env.META_PHONE_NUMBER_ID || '';
  const accessToken = env.META_ACCESS_TOKEN || '';
  const n8nUrl = env.RTQ_N8N_WHATSAPP_URL || '';
  const serviceToken = env.RTQ_N8N_TOKEN || '';
  const nowIso = () => new Date(now()).toISOString();

  const config = {
    appSecret: env.META_APP_SECRET || '',
    verifyToken: env.META_WEBHOOK_VERIFY_TOKEN || '',
    canSend: Boolean(phoneNumberId && accessToken),
    canNotify: Boolean(n8nUrl),
  };

  // Reconoce las llamadas internas de n8n por su token de servicio.
  function isServiceRequest(req) {
    const given = String(req.headers['x-rtq-token'] || '');
    return Boolean(serviceToken) && given.length === serviceToken.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(serviceToken));
  }

  // Avisa a n8n; si n8n no está o falla, el mensaje ya quedó guardado y el pedido no cambia
  // Avisa a n8n de un evento por webhook.
  async function notify(payload) {
    if (!n8nUrl) return false;
    try {
      const res = await fetchImpl(n8nUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rtq-token': serviceToken },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`n8n respondió ${res.status}`);
      return true;
    } catch (error) {
      logger.warn(`[WHATSAPP] No se pudo avisar a n8n (${payload.event}): ${error.message}`);
      return false;
    }
  }

  const insideWindow = conversation => Boolean(conversation && conversation.lastInboundAt && now() - Date.parse(conversation.lastInboundAt) < WINDOW_MS);

  /** Procesa un aviso de Meta ya verificado. Devuelve cuántos mensajes nuevos llegaron. */
  // Guarda cada mensaje recibido una sola vez y avisa a n8n.
  async function handleInbound(payload) {
    const { messages, statuses } = parseWebhook(payload);
    let fresh = 0;
    for (const message of messages) {
      const isNew = await repos.whatsapp.recordInbound(message);
      if (!isNew) continue; // Meta reenvía avisos: cada wamid se procesa una sola vez
      fresh += 1;
      const conversation = await repos.whatsapp.saveConversation(message.waId, { name: message.name || undefined, lastInboundAt: message.at });
      await notify({
        event: 'whatsapp.message_received',
        messageId: message.wamid,
        waId: message.waId,
        name: message.name,
        kind: message.kind,
        text: message.text,
        orderCode: findOrderCode(message.text),
        handoff: Boolean(conversation.handoff),
        activeOrderId: conversation.orderId || null,
      });
    }
    for (const status of statuses) await repos.whatsapp.updateMessageStatus(status.wamid, status.status);
    return fresh;
  }

  /** El cliente envió el código del pedido por WhatsApp: se confirma y se liga la conversación. */
  // Confirma el pedido "por confirmar" a partir del código RTQ y lo liga a la conversación.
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

  /** Lo que n8n necesita para responder: pedido ligado, ventana de 24 horas y atención humana. */
  // Datos de la conversación y del pedido ligado para que n8n redacte la respuesta.
  async function context(waId) {
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    const conversation = await repos.whatsapp.getConversation(String(waId));
    const order = conversation && conversation.orderId ? await repos.orders.getById(conversation.orderId) : null;
    return {
      waId: String(waId),
      known: Boolean(conversation),
      insideWindow: insideWindow(conversation),
      handoff: Boolean(conversation && conversation.handoff),
      order: order ? { id: order.id, status: order.status, total: order.total, payMethod: order.payMethod, payVerified: Boolean(order.payVerified), mode: order.mode } : null,
    };
  }

  // Activa o desactiva la atención manual de una conversación.
  async function setHandoff(waId, active) {
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    if (typeof active !== 'boolean') throw new WhatsAppError('Indica active: true o false.');
    const conversation = await repos.whatsapp.saveConversation(String(waId), { handoff: active });
    return { ok: true, handoff: Boolean(conversation.handoff) };
  }

  // Limpia la plantilla de mensaje que pide n8n.
  function cleanTemplate(template) {
    if (!template) return null;
    const name = String(template.name || '');
    if (!/^[a-z0-9_]{1,512}$/.test(name)) throw new WhatsAppError('Nombre de plantilla inválido.');
    const params = Array.isArray(template.params) ? template.params.slice(0, 10).map(p => sanitizeString(String(p)).slice(0, 200)) : [];
    return { name, language: /^[a-z]{2}(_[A-Z]{2})?$/.test(template.language || '') ? template.language : 'es', params };
  }

  /**
   * Envío pedido por n8n. Dentro de las 24 horas va el texto; fuera, la plantilla si n8n la incluyó.
   * La misma idempotencyKey nunca envía dos veces (n8n puede reintentar).
   */
  // Envía un mensaje: texto libre dentro de las 24 horas o plantilla fuera de la ventana.
  async function send({ waId, text, template, orderId, idempotencyKey }) {
    if (!WA_ID_RE.test(String(waId || ''))) throw new WhatsAppError('Número de WhatsApp inválido.');
    const key = String(idempotencyKey || '');
    if (!/^[A-Za-z0-9._:-]{8,120}$/.test(key)) throw new WhatsAppError('Falta idempotencyKey (8 a 120 caracteres).');
    const previous = await repos.whatsapp.findOutbound(key);
    if (previous) return { ok: true, duplicate: true, messageId: previous.id, kind: previous.kind };
    const body = text == null ? '' : sanitizeString(String(text)).slice(0, 4096);
    const tpl = cleanTemplate(template);
    if (!body && !tpl) throw new WhatsAppError('Envía text o template.');
    const conversation = await repos.whatsapp.getConversation(String(waId));
    const useText = Boolean(body) && insideWindow(conversation);
    if (!useText && !tpl) throw new WhatsAppError('Pasaron más de 24 horas desde el último mensaje del cliente: solo se puede enviar una plantilla aprobada.', 409, 'window_closed');
    if (!config.canSend) throw new WhatsAppError('WhatsApp no está configurado (META_PHONE_NUMBER_ID y META_ACCESS_TOKEN).', 503, 'not_configured');

    const message = useText
      ? { messaging_product: 'whatsapp', to: String(waId), type: 'text', text: { preview_url: false, body } }
      : { messaging_product: 'whatsapp', to: String(waId), type: 'template', template: { name: tpl.name, language: { code: tpl.language }, ...(tpl.params.length ? { components: [{ type: 'body', parameters: tpl.params.map(p => ({ type: 'text', text: p })) }] } : {}) } };
    let res, data = {};
    try {
      res = await fetchImpl(`${graphBase}/${encodeURIComponent(phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(timeoutMs),
      });
      try { data = await res.json(); } catch (e) {}
    } catch {
      throw new WhatsAppError('Meta no respondió. Se puede reintentar con la misma idempotencyKey.', 502, 'meta_unavailable');
    }
    if (!res.ok) {
      const metaError = data && data.error ? `${data.error.code || ''} ${data.error.message || ''}`.trim().slice(0, 200) : `HTTP ${res.status}`;
      logger.warn(`[WHATSAPP] Meta rechazó un envío: ${metaError}`);
      throw new WhatsAppError(`Meta rechazó el mensaje: ${metaError}`, 502, 'meta_rejected');
    }
    const wamid = data && data.messages && data.messages[0] && data.messages[0].id ? String(data.messages[0].id) : `out-${key}`;
    await repos.whatsapp.recordOutbound({
      wamid, waId: String(waId), orderId: orderId ? String(orderId).slice(0, 40) : null,
      kind: useText ? 'text' : 'template', text: useText ? body.slice(0, 1000) : `[plantilla ${tpl.name}]`,
      idempotencyKey: key, at: nowIso(),
    });
    return { ok: true, duplicate: false, messageId: wamid, kind: useText ? 'text' : 'template' };
  }

  /** Aviso a n8n de un cambio de estado; n8n decide si escribe al cliente. */
  // Avisa a n8n cada vez que el pedido cambia de estado (seguimiento, RF-08).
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
      insideWindow: insideWindow(conversation),
      handoff: Boolean(conversation && conversation.handoff),
    });
  }

  return { config, isServiceRequest, handleInbound, confirmOrder, context, setHandoff, send, statusChanged };
}

module.exports = { createWhatsApp, verifySignature, parseWebhook, findOrderCode, waIdOfPhone, WhatsAppError, WINDOW_MS };
