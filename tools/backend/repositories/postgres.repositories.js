const crypto = require('crypto');
const { SupabaseRpc } = require('./supabase-rpc');
const { normalizeOrder, normalizeReceipt, normalizeDispatch } = require('./orders.repository');
const { CustomerError, normalizeAddresses, validateProfile, publicCustomer, hashPassword, EMAIL_RE } = require('./customers.repository');
const { normalizeProduct } = require('./catalog.repository');
const { cleanId } = require('../sanitize');
const { ORDER_STATUSES } = require('../order-status');
const { publicUser } = require('../../users.repository');
const { staffChanges } = require('../staff-rules');

// PostgreSQL devuelve las fechas con la zona del servidor (2026-11-29T20:58:30-05:00);
// el resto del sistema y el JSON usan el formato estándar con Z
function isoDates(order) {
  if (!order || typeof order !== 'object') return order;
  for (const key of ['createdAt', 'scheduledFor']) {
    if (order[key] && Number.isFinite(Date.parse(order[key]))) order[key] = new Date(order[key]).toISOString();
  }
  return order;
}

// Mismos métodos públicos de los repositorios JSON; en PostgreSQL devuelven promesas.
class OrderRepository {
  constructor(db) { this.db = db; }
  async getAll() { return (await this.db.operation('orders.list')).map(isoDates); }
  async getById(id) { return isoDates(await this.db.operation('orders.find', { id })); }
  async insert(order) { return isoDates(await this.db.operation('orders.insert', { order: normalizeOrder(order) })); }
  updateStatus(id, status) {
    if (!ORDER_STATUSES.includes(status)) return Promise.resolve(null);
    // Hora de cada cambio, igual que en JSON: el KDS y el seguimiento del cliente la usan
    const patch = { status, statusAt: { [status]: new Date().toISOString() } };
    if (status === 'cancelled') patch.time = 'Cancelado';
    if (status === 'kitchen') Object.assign(patch, { time: 'En cocina hace 1 min', elapsedMinutes: 1 });
    if (status === 'delivery') Object.assign(patch, { time: 'Salió hace 1 min', elapsedMinutes: 1 });
    if (status === 'delivered') {
      const now = new Date();
      patch.time = `Entregado a las ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    }
    return this.db.operation('orders.patch', { id, patch }).then(isoDates);
  }
  verifyPayment(id) { return this.db.operation('orders.patch', { id, patch: { payVerified: true } }).then(isoDates); }
  // Cambios parciales que no son de estado: constancia de pago y despacho al motorizado
  patch(id, fields) {
    const patch = {};
    if ('receipt' in fields) patch.receipt = normalizeReceipt(fields.receipt);
    if ('dispatch' in fields) patch.dispatch = normalizeDispatch(fields.dispatch);
    return this.db.operation('orders.patch', { id, patch }).then(isoDates);
  }
}

// Cuentas de cliente con las mismas reglas que el archivo JSON (customers.repository.js)
class CustomersRepository {
  constructor(db) { this.db = db; }
  async find(id) {
    const c = await this.db.operation('customers.find', { id: String(id || '') });
    return c ? publicCustomer(c) : null;
  }
  async register({ email, password, name, phone }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(cleanEmail) || cleanEmail.length > 120) throw new CustomerError('Escribe un correo electrónico válido.');
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) throw new CustomerError('La contraseña debe tener entre 6 y 128 caracteres.');
    const profile = validateProfile({ name, phone });
    if (await this.db.operation('customers.byEmail', { email: cleanEmail })) throw new CustomerError('Ya existe una cuenta con ese correo. Inicia sesión.');
    const salt = crypto.randomBytes(16).toString('hex');
    const customer = {
      id: 'cli_' + crypto.randomBytes(8).toString('hex'),
      email: cleanEmail, ...profile, addresses: [],
      salt, passwordHash: hashPassword(password, salt), createdAt: new Date().toISOString(),
    };
    try {
      return publicCustomer(await this.db.operation('customers.insert', { customer }));
    } catch (error) {
      // Dos registros simultáneos con el mismo correo: la base rechaza el segundo
      if (error.code === '23505') throw new CustomerError('Ya existe una cuenta con ese correo. Inicia sesión.');
      throw error;
    }
  }
  async authenticate(email, password) {
    const c = await this.db.operation('customers.byEmail', { email: String(email || '').trim().toLowerCase() });
    // Se calcula el hash aunque no exista la cuenta para no revelar qué correos están registrados
    const salt = c ? c.salt : '00000000000000000000000000000000';
    const candidate = Buffer.from(hashPassword(typeof password === 'string' ? password : '', salt), 'hex');
    if (!c) return null;
    const stored = Buffer.from(c.passwordHash, 'hex');
    return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored) ? publicCustomer(c) : null;
  }
  async update(id, fields) {
    const current = await this.db.operation('customers.find', { id: String(id || '') });
    if (!current) throw new CustomerError('La cuenta ya no existe.');
    const patch = {};
    if ('name' in fields || 'phone' in fields) Object.assign(patch, validateProfile({ name: fields.name ?? current.name, phone: fields.phone ?? current.phone }));
    if ('addresses' in fields) patch.addresses = normalizeAddresses(fields.addresses);
    return publicCustomer(await this.db.operation('customers.update', { id: current.id, patch }));
  }
}

// Capturas por revisar (tabla receipt_reviews); la imagen va en base64 por la función rtq_repository
class ReceiptReviewsRepository {
  constructor(db) { this.db = db; }
  async save({ id, messageId, waId, reason, candidates, type, buffer, createdAt }) {
    return this.db.operation('reviews.save', { id, messageId, waId, reason, candidates: candidates || [], type, data: buffer.toString('base64'), createdAt });
  }
  async list({ status = 'pendiente' } = {}) { return (await this.db.operation('reviews.list', { status })) || []; }
  async get(id) {
    const row = await this.db.operation('reviews.get', { id });
    if (!row) return null;
    const { data, ...review } = row;
    return { review, type: row.type, buffer: Buffer.from(data, 'base64') };
  }
  resolve(id, { status, orderId = null, by = null, at }) { return this.db.operation('reviews.resolve', { id, status, orderId, by, at }); }
}

// Celulares con la app instalada y campañas push (tablas push_devices y push_campaigns, función rtq_push)
class PushRepository {
  constructor(db) { this.db = db; }
  register({ token, platform = 'android', appVersion = '' }) { return this.db.push('devices.register', { token, platform, appVersion }); }
  async unregister(token) { return Boolean(await this.db.push('devices.unregister', { token })); }
  async listTokens() { return (await this.db.push('devices.tokens')) || []; }
  async count() { return Number(await this.db.push('devices.count')) || 0; }
  async removeTokens(tokens) { return tokens && tokens.length ? Number(await this.db.push('devices.remove', { tokens })) || 0 : 0; }
  logCampaign(campaign) { return this.db.push('campaigns.log', campaign); }
  async listCampaigns(limit = 20) { return (await this.db.push('campaigns.list', { limit })) || []; }
}

// Fotos de constancias en la tabla order_receipts (en JSON siguen en data/receipts)
class ReceiptsRepository {
  constructor(db) { this.db = db; }
  async save(orderId, type, buffer) {
    await this.db.operation('receipts.save', { orderId, type, data: buffer.toString('base64'), uploadedAt: new Date().toISOString() });
  }
  async get(orderId) {
    const row = await this.db.operation('receipts.get', { orderId });
    return row ? { type: row.type, buffer: Buffer.from(row.data, 'base64') } : null;
  }
}

class CatalogRepository {
  constructor(db) { this.db = db; }
  getAll() { return this.db.operation('products.list'); }
  getById(id) { return this.db.operation('products.find', { id }); }
  async save(product) {
    // Igual que en JSON: sin `options` en el cuerpo se conservan las del producto guardado
    const existing = product.options === undefined && product.id ? await this.getById(cleanId(product.id)) : null;
    return this.db.operation('products.save', { product: normalizeProduct(product, existing && existing.options) });
  }
  toggleStock(id, stock) { return this.db.operation('products.stock', { id, stock: Boolean(stock) }); }
  delete(id) { return this.db.operation('products.delete', { id }); }
}

class ConfigRepository {
  constructor(db) { this.db = db; }
  get() { return this.db.operation('config.get'); }
  update(patch) { return this.db.operation('config.update', { patch }); }
}

class UsersRepository {
  constructor(db) { this.db = db; }
  find(username) { return this.db.operation('users.find', { username: String(username || '').trim().toLowerCase() }); }
  async list() { return (await this.db.operation('users.list')).map(publicUser); }
  async authenticate(username, password) {
    const user = await this.find(username);
    if (!user || !user.active || typeof password !== 'string') return null;
    const candidate = crypto.scryptSync(password, user.salt, 64);
    const stored = Buffer.from(user.passwordHash, 'hex');
    return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored) ? publicUser(user) : null;
  }
  async add(username, name, password, role = 'cashier') {
    username = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username) || ['atencion', 'atención'].includes(username)) throw new Error('Usa un usuario de 3 a 32 caracteres: letras, números, punto, guion o guion bajo.');
    if (await this.find(username)) throw new Error('Ese usuario ya existe.');
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) throw new Error('Ingresa un nombre de hasta 60 caracteres.');
    if (typeof password !== 'string' || password.length < 4 || password.length > 128) throw new Error('La contraseña debe tener entre 4 y 128 caracteres.');
    const salt = crypto.randomBytes(16).toString('hex');
    const user = { username, name: name.trim(), role, active: true, salt,
      passwordHash: crypto.scryptSync(password, salt, 64).toString('hex'), createdAt: new Date().toISOString() };
    return publicUser(await this.db.operation('users.add', { user }));
  }
  async update(username, changes) {
    username = String(username || '').trim().toLowerCase();
    if (!(await this.find(username))) throw new Error('Ese usuario no existe.');
    const { name, password } = staffChanges(changes);
    const patch = {};
    if (name !== undefined) patch.name = name;
    if (password !== undefined) {
      patch.salt = crypto.randomBytes(16).toString('hex');
      patch.passwordHash = crypto.scryptSync(password, patch.salt, 64).toString('hex');
    }
    return publicUser(await this.db.operation('users.update', { username, patch }));
  }
  async setActive(username, active) {
    if (typeof active !== 'boolean') throw new Error('Estado inválido.');
    const user = await this.db.operation('users.active', { username: String(username || '').trim().toLowerCase(), active });
    if (!user) throw new Error('Solo puedes activar o desactivar usuarios de caja.');
    return publicUser(user);
  }
}

// Conversaciones y mensajes de WhatsApp (tablas whatsapp_conversations y whatsapp_messages)
class WhatsappRepository {
  constructor(db) { this.db = db; }
  recordInbound({ messageId, waId, kind, text, at }) { return this.db.operation('wa.inbound', { messageId, waId, kind, text, at }); }
  forgetInbound(messageId) { return this.db.operation('wa.inbound.forget', { messageId }); }
  getConversation(waId) { return this.db.operation('wa.conversation.get', { waId }); }
  saveConversation(waId, patch) {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    return this.db.operation('wa.conversation.save', { waId, patch: clean });
  }
  findOutbound(idempotencyKey) { return this.db.operation('wa.outbound.find', { idempotencyKey }); }
  recordOutbound(message) { return this.db.operation('wa.outbound.insert', message); }
  updateMessageStatus(messageId, status) { return this.db.operation('wa.status', { messageId, status }); }
}

function createPostgresRepositories(options) {
  const db = new SupabaseRpc(options);
  return { orders: new OrderRepository(db), catalog: new CatalogRepository(db),
    config: new ConfigRepository(db), users: new UsersRepository(db),
    customers: new CustomersRepository(db), receipts: new ReceiptsRepository(db), receiptReviews: new ReceiptReviewsRepository(db), whatsapp: new WhatsappRepository(db), push: new PushRepository(db) };
}
module.exports = { PushRepository, OrderRepository, CatalogRepository, ConfigRepository, UsersRepository, CustomersRepository, ReceiptsRepository, ReceiptReviewsRepository, WhatsappRepository, createPostgresRepositories };
