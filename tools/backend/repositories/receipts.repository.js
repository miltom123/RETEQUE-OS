// RF-12 Verificar pago digital: guarda la foto de la constancia de cada pedido.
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

module.exports = { ReceiptsRepository };
