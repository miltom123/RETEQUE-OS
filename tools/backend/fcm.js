/**
 * Envío de notificaciones push a la app Android por Firebase Cloud Messaging (API HTTP v1).
 * Sin SDK ni dependencias: firma el JWT de la cuenta de servicio con `crypto` y llama a Google por HTTPS.
 *
 * La cuenta de servicio (JSON de Firebase) nunca va en el repositorio: se monta en el servidor y se indica con
 *   FCM_SERVICE_ACCOUNT_FILE=/ruta/al/archivo.json   (o FCM_SERVICE_ACCOUNT_JSON con el contenido)
 * Sin ella, isConfigured() es false y el panel avisa que falta configurar Firebase.
 */
const fs = require('fs');
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_HOSTS = ['fcm.googleapis.com'];
const CONCURRENCY = 10;
const b64url = value => Buffer.from(value).toString('base64url');

class PushError extends Error {
  constructor(message, status = 502, code = 'push_error') { super(message); this.status = status; this.code = code; }
}

function loadServiceAccount(env) {
  let raw = env.FCM_SERVICE_ACCOUNT_JSON || '';
  if (!raw && env.FCM_SERVICE_ACCOUNT_FILE) {
    try { raw = fs.readFileSync(env.FCM_SERVICE_ACCOUNT_FILE, 'utf8'); } catch { return null; }
  }
  if (!raw) return null;
  try {
    const account = JSON.parse(raw);
    if (!account.client_email || !account.private_key || !account.project_id) return null;
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(String(account.project_id))) return null;
    return { email: account.client_email, key: account.private_key, projectId: account.project_id, tokenUri: account.token_uri || DEFAULT_TOKEN_URI };
  } catch { return null; }
}

function createPush({ env = process.env, fetchImpl = globalThis.fetch, logger = console, now = Date.now } = {}) {
  let account; // se lee una vez, la primera vez que se necesita
  let loaded = false;
  let cached = null; // { value, expires }
  const getAccount = () => { if (!loaded) { account = loadServiceAccount(env); loaded = true; } return account; };

  const isConfigured = () => Boolean(getAccount());

  async function accessToken() {
    const acc = getAccount();
    if (!acc) throw new PushError('Falta configurar Firebase en el servidor.', 503, 'not_configured');
    if (cached && cached.expires - 300000 > now()) return cached.value;
    const iat = Math.floor(now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: acc.email, scope: SCOPE, aud: acc.tokenUri, iat, exp: iat + 3600 }));
    let signature;
    try { signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(acc.key).toString('base64url'); }
    catch { throw new PushError('La clave de la cuenta de servicio de Firebase no es válida.', 503, 'bad_key'); }
    let response;
    try {
      response = await fetchImpl(acc.tokenUri, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }).toString(),
        signal: AbortSignal.timeout(15000), redirect: 'error',
      });
    } catch { throw new PushError('No se pudo conectar con Google para autorizar el envío.', 502, 'oauth_unreachable'); }
    if (!response.ok) throw new PushError('Google rechazó la cuenta de servicio de Firebase.', 502, 'oauth_rejected');
    const data = await response.json().catch(() => ({}));
    if (!data.access_token) throw new PushError('Google no devolvió una autorización válida.', 502, 'oauth_invalid');
    cached = { value: data.access_token, expires: now() + (Number(data.expires_in) || 3600) * 1000 };
    return cached.value;
  }

  // Un mensaje a un celular. Devuelve 'sent' | 'invalid' (token que ya no existe) | 'failed'
  async function sendOne(token, message, auth, projectId) {
    let response;
    try {
      response = await fetchImpl(`https://${FCM_HOSTS[0]}/v1/projects/${projectId}/messages:send`, {
        method: 'POST', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { token, ...message } }), signal: AbortSignal.timeout(15000), redirect: 'error',
      });
    } catch { return 'failed'; }
    if (response.ok) return 'sent';
    let detail = null; try { detail = await response.json(); } catch { /* sin cuerpo */ }
    const code = JSON.stringify(detail || {});
    // El token ya no sirve (app desinstalada o dato inválido): se borra para no insistir
    if (response.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(code)) return 'invalid';
    return 'failed';
  }

  /**
   * Envía el mismo aviso a muchos celulares.
   * data.url: página de la tienda que se abre al tocar la notificación (ruta relativa).
   * Devuelve { sent, failed, invalid: [tokens] }.
   */
  async function send({ tokens, title, body, url = '/app' }) {
    const acc = getAccount();
    if (!acc) throw new PushError('Falta configurar Firebase en el servidor.', 503, 'not_configured');
    const auth = await accessToken();
    const message = {
      notification: { title, body },
      data: { url: String(url) },
      android: { priority: 'HIGH', notification: { channel_id: 'cupones' } },
    };
    const result = { sent: 0, failed: 0, invalid: [] };
    const queue = [...new Set(tokens)];
    async function worker() {
      while (queue.length) {
        const token = queue.shift();
        const outcome = await sendOne(token, message, auth, acc.projectId);
        if (outcome === 'sent') result.sent += 1;
        else if (outcome === 'invalid') result.invalid.push(token);
        else result.failed += 1;
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    // Nunca se registran tokens ni el contenido de la cuenta de servicio
    logger.log(`[PUSH] Enviado: ${result.sent} entregados, ${result.failed} con error, ${result.invalid.length} tokens vencidos.`);
    return result;
  }

  return { isConfigured, send, PushError };
}

module.exports = { createPush, PushError };
