/**
 * Autenticación y permisos: sesiones del personal, bloqueo por intentos fallidos,
 * PIN heredado opcional y regla de acceso de caja a pedidos del día.
 *
 * Las sesiones viven en memoria y, si se pasa `sessionsFile`, también en ese archivo del volumen de datos:
 * así reiniciar o volver a desplegar la API no cierra la sesión de caja ni del administrador. En el archivo
 * va el sha256 del token, nunca el token, de modo que quien lo lea no puede usarlo como cookie.
 * Sin `sessionsFile` cada createAuth tiene su propio estado (las pruebas no comparten sesiones).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { publicUser } = require('../users.repository');
const { peruDay } = require('./dates');

function timingSafeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function canAccessOrder(user, order) {
  return user.role === 'admin' || Boolean(order.createdAt && peruDay(order.createdAt) === peruDay());
}

function createAuth({ usersRepo, adminPin = '2026', legacyPinEnabled = false, sessionsFile = null }) {
  const keyOf = token => crypto.createHash('sha256').update(String(token)).digest('hex');
  const activeSessions = new Map(); // sha256(token) -> { createdAt, expiresAt, user }
  if (sessionsFile) {
    try {
      for (const [key, session] of Object.entries(JSON.parse(fs.readFileSync(sessionsFile, 'utf8')))) {
        if (session && session.expiresAt > Date.now() && session.user && session.user.username) activeSessions.set(key, session);
      }
    } catch (e) { /* sin archivo o ilegible: se empieza sin sesiones */ }
  }
  // Escritura atómica; si el disco falla, la sesión sigue valiendo en memoria hasta el próximo reinicio
  function persist() {
    if (!sessionsFile) return;
    for (const [key, session] of activeSessions) if (session.expiresAt <= Date.now()) activeSessions.delete(key);
    try {
      fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
      const tmp = `${sessionsFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(activeSessions)), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, sessionsFile);
    } catch (e) { /* ver comentario de arriba */ }
  }
  const loginAttempts = new Map(); // ip -> { count, lockedUntil }

  function checkLoginRateLimit(ip) {
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (!rec) return { allowed: true };
    if (rec.lockedUntil && now < rec.lockedUntil) {
      const remainingSecs = Math.ceil((rec.lockedUntil - now) / 1000);
      return { allowed: false, error: `Demasiados intentos fallidos. Bloqueado temporalmente (${remainingSecs}s restantes).` };
    }
    if (rec.lockedUntil && now >= rec.lockedUntil) {
      loginAttempts.delete(ip);
      return { allowed: true };
    }
    return { allowed: true };
  }

  function recordLoginAttempt(ip, success) {
    if (success) {
      loginAttempts.delete(ip);
      return;
    }
    const now = Date.now();
    const rec = loginAttempts.get(ip) || { count: 0, lockedUntil: null };
    rec.count++;
    if (rec.count >= 5) {
      rec.lockedUntil = now + 15 * 60 * 1000; // 15 minutos
    }
    loginAttempts.set(ip, rec);
  }

  function createSession(user = { username: 'administrador', role: 'admin', name: 'Administrador' }) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000; // 24 horas
    activeSessions.set(keyOf(token), { createdAt: now, expiresAt, user });
    persist();
    return { token, expiresAt };
  }

  // Valida el token y refresca los datos públicos del usuario desde el repositorio
  async function isValidSession(token) {
    if (!token) return false;
    const key = keyOf(token);
    const session = activeSessions.get(key);
    if (!session) return false;
    if (Date.now() > session.expiresAt) {
      activeSessions.delete(key); persist();
      return false;
    }
    const user = await usersRepo.find(session.user.username);
    if (!user || !user.active) { activeSessions.delete(key); persist(); return false; }
    session.user = publicUser(user);
    return true;
  }

  function sessionUser(token) {
    return activeSessions.get(keyOf(token)).user;
  }

  function revokeSession(token) {
    if (activeSessions.delete(keyOf(token))) persist();
  }

  function revokeUserSessions(username) {
    for (const [key, session] of activeSessions) {
      if (session.user.username === username) activeSessions.delete(key);
    }
    persist();
  }

  // Usuario y contraseña; el PIN solo se acepta si se habilitó expresamente y sin usuario
  async function verifyCredentials(body) {
    const inputPin = String(body.pin || '').trim();
    const user = await usersRepo.authenticate(body.username, body.password);
    if (user) return { ok: true, user };
    if (legacyPinEnabled && !body.username && timingSafeEqualStrings(inputPin, adminPin)) return { ok: true, user: null };
    return { ok: false, user: null };
  }

  return {
    checkLoginRateLimit,
    recordLoginAttempt,
    createSession,
    isValidSession,
    sessionUser,
    revokeSession,
    revokeUserSessions,
    verifyCredentials,
    legacyPinEnabled
  };
}

module.exports = { createAuth, canAccessOrder, timingSafeEqualStrings };
