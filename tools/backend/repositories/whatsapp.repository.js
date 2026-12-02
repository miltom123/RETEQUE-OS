// RF-08: guarda las conversaciones y mensajes de WhatsApp ligados a cada pedido.
/**
 * Conversaciones y mensajes de WhatsApp en data/whatsapp.db.json (escritura atómica).
 * Con RTQ_STORAGE=postgres se usan las tablas whatsapp_conversations y whatsapp_messages.
 * Solo se guarda lo necesario: número, nombre de perfil, último mensaje, pedido ligado y un
 * extracto del texto (hasta 1000 caracteres) para revisar qué se respondió.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJsonFile } = require('./json-file');

const MAX_MESSAGES = 5000;

class WhatsappRepository {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'whatsapp.db.json');
    fs.mkdirSync(dataDir, { recursive: true });
    const data = fs.existsSync(this.file)
      ? readJsonFile(this.file, { isValid: v => v && typeof v === 'object' && !Array.isArray(v), expected: 'conversaciones y mensajes de WhatsApp' })
      : {};
    this.conversations = data.conversations && typeof data.conversations === 'object' ? data.conversations : {};
    this.messages = Array.isArray(data.messages) ? data.messages : [];
  }

  save() {
    if (this.messages.length > MAX_MESSAGES) this.messages = this.messages.slice(-MAX_MESSAGES);
    const tmp = `${this.file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ conversations: this.conversations, messages: this.messages }, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  /** Guarda un mensaje recibido; devuelve false si ese wamid ya llegó antes. */
  // Guarda un mensaje recibido.
  recordInbound({ wamid, waId, kind, text, at }) {
    if (this.messages.some(m => m.id === wamid)) return false;
    this.messages.push({ id: wamid, direction: 'in', waId, orderId: null, kind, text, status: 'received', idempotencyKey: null, createdAt: at });
    this.save();
    return true;
  }

  getConversation(waId) {
    return this.conversations[waId] ? { ...this.conversations[waId] } : null;
  }

  /** Crea o completa la conversación; los campos undefined no cambian. */
  // Actualiza los datos de una conversación.
  saveConversation(waId, patch) {
    const current = this.conversations[waId] || { waId, name: '', lastInboundAt: null, handoff: false, orderId: null };
    const next = { ...current };
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = value;
    next.updatedAt = new Date().toISOString();
    this.conversations[waId] = next;
    this.save();
    return { ...next };
  }

  findOutbound(idempotencyKey) {
    const m = this.messages.find(x => x.direction === 'out' && x.idempotencyKey === idempotencyKey);
    return m ? { ...m } : null;
  }

  // Guarda un mensaje enviado con su clave de idempotencia.
  recordOutbound({ wamid, waId, orderId, kind, text, idempotencyKey, at }) {
    this.messages.push({ id: wamid, direction: 'out', waId, orderId, kind, text, status: 'sent', idempotencyKey, createdAt: at });
    this.save();
  }

  // Actualiza el estado de entrega de un mensaje.
  updateMessageStatus(wamid, status) {
    const m = this.messages.find(x => x.id === wamid);
    if (!m) return false;
    m.status = status;
    this.save();
    return true;
  }
}

module.exports = { WhatsappRepository };
