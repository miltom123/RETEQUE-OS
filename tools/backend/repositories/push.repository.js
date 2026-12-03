// Celulares con la app instalada (token de Firebase) y registro de las campañas enviadas.
// En PostgreSQL viven en las tablas push_devices y push_campaigns (ver postgres.repositories.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_DEVICES = 50000;
const MAX_CAMPAIGNS = 50;

class PushRepository {
  constructor(dataDir) { this.file = path.join(dataDir, 'push.db.json'); }

  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { devices: Array.isArray(data.devices) ? data.devices : [], campaigns: Array.isArray(data.campaigns) ? data.campaigns : [] };
    } catch { return { devices: [], campaigns: [] }; }
  }

  write(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  /** Alta o actualización: un mismo token no se duplica. */
  register({ token, platform = 'android', appVersion = '' }) {
    const data = this.read();
    const now = new Date().toISOString();
    const existing = data.devices.find(d => d.token === token);
    if (existing) Object.assign(existing, { platform, appVersion, lastSeenAt: now });
    else {
      if (data.devices.length >= MAX_DEVICES) data.devices.shift();
      data.devices.push({ token, platform, appVersion, registeredAt: now, lastSeenAt: now });
    }
    this.write(data);
    return { ok: true, created: !existing };
  }

  unregister(token) {
    const data = this.read();
    const before = data.devices.length;
    data.devices = data.devices.filter(d => d.token !== token);
    if (data.devices.length !== before) this.write(data);
    return data.devices.length !== before;
  }

  listTokens() { return this.read().devices.map(d => d.token); }
  count() { return this.read().devices.length; }

  removeTokens(tokens) {
    if (!tokens || !tokens.length) return 0;
    const drop = new Set(tokens);
    const data = this.read();
    const before = data.devices.length;
    data.devices = data.devices.filter(d => !drop.has(d.token));
    this.write(data);
    return before - data.devices.length;
  }

  logCampaign({ title, body, sent, failed, invalid, createdBy, createdAt }) {
    const data = this.read();
    const row = { id: data.campaigns.length ? Math.max(...data.campaigns.map(c => c.id)) + 1 : 1, title, body, sent, failed, invalid, createdBy: createdBy || null, createdAt: createdAt || new Date().toISOString() };
    data.campaigns.push(row);
    data.campaigns = data.campaigns.slice(-MAX_CAMPAIGNS);
    this.write(data);
    return row;
  }

  listCampaigns(limit = 20) {
    return this.read().campaigns.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
  }
}

module.exports = { PushRepository, MAX_DEVICES };
