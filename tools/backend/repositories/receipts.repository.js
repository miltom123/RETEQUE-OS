/**
 * Fotos de constancias de pago en data/receipts/<pedido>.<ext>, fuera de las carpetas públicas.
 * Con RTQ_STORAGE=postgres se usan la tabla order_receipts (postgres.repositories.js).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

class ReceiptsRepository {
  constructor(dataDir) { this.dir = path.join(dataDir, 'receipts'); }

  save(orderId, type, buffer) {
    fs.mkdirSync(this.dir, { recursive: true });
    for (const ext of Object.values(EXT)) fs.rmSync(path.join(this.dir, `${orderId}.${ext}`), { force: true });
    const tmp = path.join(this.dir, `${orderId}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, path.join(this.dir, `${orderId}.${EXT[type]}`));
  }

  get(orderId) {
    for (const [type, ext] of Object.entries(EXT)) {
      const file = path.join(this.dir, `${orderId}.${ext}`);
      if (fs.existsSync(file)) return { type, buffer: fs.readFileSync(file) };
    }
    return null;
  }
}

/**
 * Capturas que llegaron por WhatsApp y no se pudieron asociar sin dudas a un pedido (sin código y sin pedido ligado,
 * o con varios pedidos posibles). Quedan pendientes para que el personal las revise y las asigne o descarte.
 * Con RTQ_STORAGE=postgres se usa la tabla receipt_reviews (postgres.repositories.js).
 */
class ReceiptReviewsRepository {
  constructor(dataDir) { this.dir = path.join(dataDir, 'receipt-reviews'); this.index = path.join(this.dir, 'index.json'); }

  readIndex() {
    try { return JSON.parse(fs.readFileSync(this.index, 'utf8')); } catch { return []; }
  }

  writeIndex(rows) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = path.join(this.dir, `index.${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2));
    fs.renameSync(tmp, this.index);
  }

  /** Guarda la captura una sola vez por id de mensaje; devuelve la fila (sin la imagen). */
  save({ id, messageId, waId, reason, candidates, type, buffer, createdAt }) {
    const rows = this.readIndex();
    const existing = rows.find(r => r.messageId === messageId);
    if (existing) return { ...existing, duplicate: true };
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(path.join(this.dir, `${id}.${EXT[type]}`), buffer);
    const row = { id, messageId, waId, reason, candidates: candidates || [], type, status: 'pendiente', orderId: null, createdAt, resolvedAt: null, resolvedBy: null };
    rows.push(row);
    this.writeIndex(rows);
    return { ...row };
  }

  list({ status = 'pendiente' } = {}) {
    return this.readIndex().filter(r => !status || r.status === status).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 100);
  }

  get(id) {
    const row = this.readIndex().find(r => r.id === id);
    if (!row) return null;
    const file = path.join(this.dir, `${id}.${EXT[row.type]}`);
    return fs.existsSync(file) ? { review: row, type: row.type, buffer: fs.readFileSync(file) } : null;
  }

  resolve(id, { status, orderId = null, by = null, at }) {
    const rows = this.readIndex();
    const row = rows.find(r => r.id === id);
    if (!row || row.status !== 'pendiente') return null;
    Object.assign(row, { status, orderId, resolvedBy: by, resolvedAt: at });
    this.writeIndex(rows);
    return { ...row };
  }
}

module.exports = { ReceiptsRepository, ReceiptReviewsRepository };
