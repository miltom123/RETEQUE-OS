/**
 * Despacho al motorizado (RFI-14). La API manda los avisos por WAHA y solo da por enviado lo que WAHA aceptó.
 *
 * Flujo:
 *  1. El personal pulsa "Ofrecer al grupo" o mueve un pedido de delivery a reparto: la API escribe al destino
 *     configurado (WAHA_GROUP_CHAT_ID: el id …@g.us del grupo de motorizados) SIN datos del cliente
 *     (RNF-03) y con un enlace para tomar el pedido.
 *  2. Solo si WAHA acepta el mensaje el despacho queda "offered" y el pedido pasa a reparto. Si WAHA falla,
 *     tarda o no hay destino, el despacho queda "failed" con el error y el pedido conserva su estado: el panel
 *     muestra el error y permite reintentar con la MISMA clave de idempotencia (nunca se manda dos veces).
 *  3. El motorizado que lo toma (o el que elige el personal) recibe la comanda completa por mensaje privado.
 *  4. Tras el aviso aceptado, n8n recibe dispatch.offered (si está configurado) solo para alertar al operador
 *     si nadie toma el pedido en `alertAfterMinutes` (5 por defecto, RNF-06).
 *
 * Variables: WAHA_GROUP_CHAT_ID (único destino de los avisos; debe ser un grupo, …@g.us: un chat individual
 * como el del negocio se rechaza con un error visible), RTQ_N8N_WEBHOOK_URL (alerta en n8n),
 * RTQ_N8N_TOKEN y RTQ_PUBLIC_URL (dirección pública del backend para los enlaces).
 */
const crypto = require('crypto');
const { normalizePeruMobile, sanitizeString, cleanId } = require('./sanitize');

const DEFAULT_ALERT_MINUTES = 5;
const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function alertMinutes(config) {
  const n = Number(config && config.dispatchAlertMinutes);
  return Number.isFinite(n) && n >= 1 && n <= 60 ? Math.round(n) : DEFAULT_ALERT_MINUTES;
}

function activeDrivers(config) {
  return (Array.isArray(config && config.drivers) ? config.drivers : []).filter(d => d && d.active !== false);
}

// Lista de motorizados guardada en la configuración. Valida y limpia lo que envía el panel.
function normalizeDrivers(list) {
  if (!Array.isArray(list) || list.length > 30) throw new Error('Envía de 0 a 30 motorizados.');
  const seen = new Set();
  return list.map(raw => {
    const name = sanitizeString(String(raw && raw.name || '')).slice(0, 60);
    if (name.length < 3) throw new Error('Cada motorizado necesita un nombre de al menos 3 letras.');
    const phone = normalizePeruMobile(raw.phone);
    if (!phone) throw new Error(`El celular de ${name} debe tener 9 dígitos y empezar con 9.`);
    if (seen.has(phone)) throw new Error('Hay dos motorizados con el mismo celular.');
    seen.add(phone);
    return { id: cleanId(String(raw.id || '')) || 'mot_' + crypto.randomBytes(4).toString('hex'), name, phone, active: raw.active !== false };
  });
}

const money = n => `S/ ${(Number(n) || 0).toFixed(2)}`;
const isDigital = order => /yape|plin|transfer/i.test(order.payMethod || '');

// Lo que se cobra o no, sin datos del cliente: se puede publicar en el grupo
function paymentLine(order) {
  if (isDigital(order)) return order.payVerified ? `Pagado por ${order.payMethod}: no cobrar` : `${order.payMethod} pendiente de verificar`;
  return `Cobrar ${money(order.total)} (${order.payMethod || 'Efectivo'})`;
}

// Pedido de prueba: lleva «PRUEBA NO DESPACHAR» (con o sin raya) en el nombre o en la nota. El aviso al grupo no trae datos del
// cliente, así que sin esta marca un motorizado lo vería igual que uno real y podría tomarlo.
const TEST_MARK = 'PRUEBA — NO DESPACHAR';
const testPrefix = order => (/PRUEBA\s*[—–-]?\s*NO DESPACHAR/i.test(`${order.customer || ''} ${order.notes || ''}`) ? `🧪 ${TEST_MARK}. ` : '');

// Mensaje para el grupo: solo código, productos y cobro (RNF-03)
function offerPayload(order, { takeUrl, statusUrl, config }) {
  return {
    event: 'dispatch.offered',
    orderId: order.id,
    itemsCount: (order.items || []).reduce((sum, item) => sum + (Number(item.qty) || 1), 0),
    payment: paymentLine(order),
    scheduledFor: order.scheduledFor || null,
    takeUrl,
    statusUrl,
    alertAfterMinutes: alertMinutes(config),
    operatorPhone: String(config.operatorPhone || config.whatsappInternational || '').replace(/\D/g, ''),
    text: `${testPrefix(order)}🛵 Pedido ${order.id} listo para despacho (${paymentLine(order)}). ¿Quién lo toma? ${takeUrl}`,
  };
}

// Comanda completa: solo para el motorizado asignado (mensaje privado)
function assignedPayload(order, driver) {
  const lines = (order.items || []).map(i => `• ${i.qty}x ${i.name}${i.sauces ? ` (${i.sauces})` : ''}`).join('\n');
  return {
    event: 'dispatch.assigned',
    orderId: order.id,
    driver: { id: driver.id, name: driver.name, phone: '51' + driver.phone },
    customer: { name: order.customer, phone: order.phone },
    address: order.address,
    reference: order.reference || '',
    gps: order.gps || '',
    payment: paymentLine(order),
    total: order.total,
    text: [
      `${testPrefix(order)}🛵 RETEQUEÑOS — COMANDA ${order.id}`,
      lines,
      order.notes ? `Nota: ${order.notes}` : '',
      `Cliente: ${order.customer} · ${order.phone}`,
      `Dirección: ${order.address}${order.reference ? ` (${order.reference})` : ''}`,
      order.gps ? `Ubicación: ${order.gps}` : '',
      `Cobro: ${paymentLine(order)}`,
    ].filter(Boolean).join('\n'),
  };
}

const REOFFER_GAP_MS = 2 * 60 * 1000;
const ACCEPTED = ['offered', 'assigned', 'manual'];

function createDispatcher({ repos, logger = console, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 8000, whatsapp = null, now = Date.now }) {
  const webhook = env.RTQ_N8N_WEBHOOK_URL || '';
  const token = env.RTQ_N8N_TOKEN || '';
  const publicUrl = String(env.RTQ_PUBLIC_URL || '').replace(/\/$/, '');
  // Un solo lugar define el destino y tiene que ser un grupo: sin destino, o con un chat individual (por ejemplo el
  // del negocio), el despacho se detiene con un error visible en vez de avisar al chat equivocado
  const destination = String(env.WAHA_GROUP_CHAT_ID || '').trim();
  const destinationError = !destination ? 'Falta configurar el destino de los motorizados (WAHA_GROUP_CHAT_ID).'
    : !/^\d{8,40}(-\d{6,20})?@g\.us$/.test(destination) ? 'El destino de los motorizados no es un grupo de WhatsApp: WAHA_GROUP_CHAT_ID debe ser el id del grupo (termina en @g.us).' : null;
  const iso = () => new Date(now()).toISOString();

  // Alerta en n8n (opcional): si falla, el aviso ya se entregó y no cambia nada
  async function notifyN8n(payload) {
    if (!webhook) return false;
    try {
      const res = await fetchImpl(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-rtq-token': token }, body: JSON.stringify(payload), signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)) });
      return res.ok;
    } catch { return false; }
  }

  // Un mensaje por WAHA con su clave; devuelve { ok } o { ok: false, error, busy }
  async function deliver(target, text, key, orderId) {
    if (!whatsapp) return { ok: false, error: 'WhatsApp no está configurado en la API.' };
    try {
      const out = await whatsapp.send({ ...target, text, orderId, idempotencyKey: key });
      return { ok: true, duplicate: Boolean(out.duplicate), messageId: out.messageId };
    } catch (error) {
      if (error.code === 'in_flight') return { ok: false, busy: true, error: 'Ese aviso ya se está enviando.' };
      return { ok: false, error: String(error.message || 'WAHA no aceptó el mensaje.').slice(0, 200) };
    }
  }

  async function save(order, dispatch) {
    return (await repos.orders.patch(order.id, { dispatch })) || order;
  }

  // Asigna un motorizado y le manda la comanda completa. `manual`: el personal ya coordinó por su cuenta.
  async function assign(order, driver, { manual = false } = {}) {
    const current = order.dispatch || {};
    const base = { ...current, driverId: driver.id, driverName: driver.name, assignedAt: iso(), takeTokenHash: null };
    if (manual) return { order: await save(order, { ...base, status: 'manual', notify: 'manual', lastError: null }), accepted: true };
    const key = `despacho-${order.id}-comanda-${driver.id}`;
    const sent = await deliver({ waId: '51' + driver.phone }, assignedPayload(order, driver).text, key, order.id);
    if (sent.busy) return { order, accepted: false, busy: true, error: sent.error };
    if (!sent.ok) {
      logger.warn(`[DESPACHO] ${order.id}: comanda no enviada (${sent.error})`);
      return { order: await save(order, { ...base, status: 'failed', notify: 'failed', key, attempts: (current.attempts || 0) + 1, lastError: sent.error, failedAt: iso() }), accepted: false, error: sent.error };
    }
    return { order: await save(order, { ...base, status: 'assigned', notify: 'sent', key, attempts: (current.attempts || 0) + 1, lastError: null }), accepted: true, duplicate: sent.duplicate };
  }

  /**
   * Ofrece el pedido al destino configurado. Devuelve { order, accepted, duplicate, error }.
   * Un doble clic o un reintento tras un aviso aceptado no manda otro; `reoffer` lo vuelve a publicar (pasados 2 min).
   */
  async function offer(order, { reoffer = false } = {}) {
    const current = order.dispatch || {};
    if (current.status === 'offered' && (!reoffer || now() - Date.parse(current.offeredAt || 0) < REOFFER_GAP_MS)) {
      return { order, accepted: true, duplicate: true };
    }
    if (['assigned', 'manual'].includes(current.status) && !reoffer) return { order, accepted: true, duplicate: true };
    // La clave cambia solo al volver a ofrecer un aviso ya aceptado; un reintento tras un fallo usa la misma
    const generation = (current.generation || 1) + (ACCEPTED.includes(current.status) && reoffer ? 1 : 0);
    const key = `despacho-${order.id}-oferta-${generation}`;
    const config = (await repos.config.get()) || {};
    if (destinationError) {
      const error = destinationError;
      return { order: await save(order, { ...current, status: 'failed', notify: 'failed', generation, key, lastError: error, failedAt: iso() }), accepted: false, error };
    }
    // El token para tomar el pedido se guarda antes de enviar: el enlace del mensaje ya es válido cuando llega
    const takeToken = crypto.randomBytes(16).toString('hex');
    const takeUrl = `${publicUrl}/api/dispatch/take?o=${encodeURIComponent(order.id)}&t=${takeToken}`;
    const statusUrl = `${publicUrl}/api/internal/dispatch/${encodeURIComponent(order.id)}`;
    const payload = offerPayload(order, { takeUrl, statusUrl, config });
    const prepared = await save(order, { ...current, status: 'sending', takeTokenHash: sha256(takeToken), generation, key, driverId: null, driverName: null, assignedAt: null });
    const sent = await deliver({ chatId: destination }, payload.text, key, order.id);
    if (sent.busy) return { order: prepared, accepted: false, busy: true, error: sent.error };
    if (!sent.ok) {
      logger.warn(`[DESPACHO] ${order.id}: aviso no enviado (${sent.error})`);
      const failed = await save(prepared, { ...prepared.dispatch, status: 'failed', notify: 'failed', attempts: (current.attempts || 0) + 1, lastError: sent.error, failedAt: iso() });
      return { order: failed, accepted: false, error: sent.error };
    }
    // Un reintento cuyo primer intento sí llegó a WAHA devuelve el mensaje ya enviado: el enlace nuevo no sirve,
    // así que se conserva el token anterior si lo había
    const dispatch = { ...prepared.dispatch, status: 'offered', notify: 'sent', offeredAt: iso(), messageId: sent.messageId || null, attempts: (current.attempts || 0) + 1, lastError: null };
    if (sent.duplicate && current.takeTokenHash) dispatch.takeTokenHash = current.takeTokenHash;
    const offered = await save(prepared, dispatch);
    // La alerta de n8n se pide después de que WAHA aceptó; si n8n no responde, el aviso ya se entregó igual
    await notifyN8n({ ...payload, text: undefined });
    return { order: offered, accepted: true, duplicate: sent.duplicate };
  }

  // Un motorizado toma el pedido desde el enlace del grupo, identificándose con su celular
  async function take(orderId, rawToken, rawPhone) {
    const order = await repos.orders.getById(orderId);
    if (!order || !order.dispatch || !order.dispatch.takeTokenHash) return { ok: false, error: 'Este enlace ya no es válido.' };
    const given = Buffer.from(sha256(rawToken || ''), 'hex');
    const expected = Buffer.from(order.dispatch.takeTokenHash, 'hex');
    if (!crypto.timingSafeEqual(given, expected)) return { ok: false, error: 'Este enlace ya no es válido.' };
    if (order.status !== 'delivery') return { ok: false, error: 'Este pedido ya no está en despacho.' };
    const phone = normalizePeruMobile(rawPhone);
    const driver = activeDrivers(await repos.config.get()).find(d => d.phone === phone);
    if (!driver) return { ok: false, error: 'Ese celular no está registrado como motorizado activo.' };
    // Se invalida el enlace antes de enviar la comanda: si dos motorizados lo toman a la vez, solo uno gana
    const claimed = await save(order, { ...order.dispatch, takeTokenHash: null });
    const result = await assign(claimed, driver);
    return { ok: true, order: result.order, driver, sent: result.accepted };
  }

  function isServiceRequest(req) {
    const given = String(req.headers['x-rtq-token'] || '');
    return Boolean(token) && given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  }

  return { offer, assign, take, isServiceRequest, configured: Boolean(!destinationError && whatsapp), destination: destination ? destination.replace(/^\d+(?=\d{4})/, '…') : null };
}

module.exports = { createDispatcher, normalizeDrivers, activeDrivers, alertMinutes, offerPayload, assignedPayload, DEFAULT_ALERT_MINUTES };
