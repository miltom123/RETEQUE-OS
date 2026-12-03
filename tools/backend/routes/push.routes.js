/**
 * Notificaciones push a la app Android.
 * - POST /api/public/push/register   : la app registra su token de Firebase (sin sesión; limitado por IP).
 * - POST /api/public/push/unregister : la app avisa que ya no quiere recibir avisos.
 * - GET  /api/push/status            : (administrador) si Firebase está configurado, celulares y últimas campañas.
 * - POST /api/push/send              : (administrador) envía un aviso a todos los celulares.
 */
const { readJsonBody, sendJson } = require('../http');
const { sanitizeString, hasProfanity } = require('../sanitize');

const TOKEN_RE = /^[A-Za-z0-9_:.\-]{20,512}$/;
const VERSION_RE = /^[A-Za-z0-9._-]{0,20}$/;
const URL_RE = /^\/[A-Za-z0-9\-._~\/?=&%]{0,200}$/;

async function handlePush({ req, res, pathname, currentUser }, { repos, push, checkPushRegisterLimit, checkPushSendLimit, logger }) {
  const isPublic = pathname === '/api/public/push/register' || pathname === '/api/public/push/unregister';
  const isStatus = pathname === '/api/push/status';
  const isSend = pathname === '/api/push/send';
  if (!isPublic && !isStatus && !isSend) return false;
  if (!repos.push) return sendJson(res, 404, { error: 'No disponible.' });

  if (isPublic) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
    const limit = checkPushRegisterLimit(req.socket.remoteAddress || 'unknown');
    if (!limit.allowed) return sendJson(res, 429, { error: limit.error });
    let body;
    try { body = await readJsonBody(req, 4 * 1024); } catch { return sendJson(res, 400, { error: 'Datos inválidos.' }); }
    const token = String(body && body.token || '');
    if (!TOKEN_RE.test(token)) return sendJson(res, 400, { error: 'Token inválido.' });
    if (pathname.endsWith('/unregister')) return sendJson(res, 200, { ok: true, removed: Boolean(await repos.push.unregister(token)) });
    const appVersion = String(body.appVersion || '');
    if (!VERSION_RE.test(appVersion)) return sendJson(res, 400, { error: 'Versión inválida.' });
    await repos.push.register({ token, platform: 'android', appVersion });
    return sendJson(res, 200, { ok: true });
  }

  // De aquí en adelante solo el administrador (app.js ya devolvió 401/403, esto es una segunda barrera)
  if (!currentUser || currentUser.role !== 'admin') return sendJson(res, 403, { error: 'Esta acción es exclusiva del administrador.' });

  if (isStatus) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Método no permitido.' });
    return sendJson(res, 200, { configured: push.isConfigured(), devices: await repos.push.count(), campaigns: await repos.push.listCampaigns(20) });
  }

  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Método no permitido.' });
  let body;
  try { body = await readJsonBody(req, 8 * 1024); } catch { return sendJson(res, 400, { error: 'Datos inválidos.' }); }
  const title = sanitizeString(String(body && body.title || '')).slice(0, 80);
  const text = sanitizeString(String(body && body.body || '')).slice(0, 300);
  if (title.length < 3 || title.length > 65) return sendJson(res, 400, { error: 'El título debe tener entre 3 y 65 caracteres.' });
  if (text.length < 3 || text.length > 240) return sendJson(res, 400, { error: 'El mensaje debe tener entre 3 y 240 caracteres.' });
  if (hasProfanity(title) || hasProfanity(text)) return sendJson(res, 400, { error: 'El aviso no puede llevar groserías ni insultos.' });
  const url = body.url === undefined || body.url === '' ? '/app' : String(body.url);
  if (!URL_RE.test(url) || url.startsWith('//')) return sendJson(res, 400, { error: 'El enlace debe ser una página de la tienda, por ejemplo /app.' });
  if (!push.isConfigured()) return sendJson(res, 503, { error: 'Las notificaciones no están configuradas en el servidor: falta la cuenta de servicio de Firebase.' });
  const limit = checkPushSendLimit(String(currentUser.username || 'admin'));
  if (!limit.allowed) return sendJson(res, 429, { error: limit.error });

  const tokens = await repos.push.listTokens();
  if (!tokens.length) return sendJson(res, 409, { error: 'Todavía no hay celulares con la app instalada para avisar.' });
  let result;
  try { result = await push.send({ tokens, title, body: text, url }); }
  catch (error) { return sendJson(res, error.status || 502, { error: error.message || 'No se pudo enviar el aviso.' }); }
  if (result.invalid.length) await repos.push.removeTokens(result.invalid);
  await repos.push.logCampaign({ title, body: text, sent: result.sent, failed: result.failed, invalid: result.invalid.length, createdBy: String(currentUser.username || 'admin').slice(0, 60), createdAt: new Date().toISOString() });
  logger.log(`[PUSH] Campaña enviada por ${currentUser.username || 'admin'}.`);
  return sendJson(res, 200, { ok: true, sent: result.sent, failed: result.failed, removed: result.invalid.length, devices: tokens.length });
}

module.exports = { handlePush };
