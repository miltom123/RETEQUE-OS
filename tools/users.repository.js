// RF-18 Gestionar usuarios del sistema: cuentas del personal guardadas en archivo (contraseñas cifradas).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { staffChanges } = require('./backend/staff-rules');
const { isValidPersonName } = require('./backend/sanitize');

const normalizeUsername = value => String(value || '').trim().toLowerCase();
// Datos del usuario que se pueden mostrar (sin contraseña).
function publicUser(user) {
  return { username: user.username, name: user.name, role: user.role, active: user.active, createdAt: user.createdAt };
}
// Cifra la contraseña con una sal propia.
function passwordHash(password, salt) { return crypto.scryptSync(password, salt, 64).toString('hex'); }
class UsersRepository {
  constructor(directory) {
    this.file = path.join(directory, 'users.db.json');
    fs.mkdirSync(directory, { recursive: true });
    if (fs.existsSync(this.file)) this.users = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    else {
      this.users = [];
      this.add('administrador', 'Administrador', process.env.RTQ_ADMIN_PASSWORD || '1234', 'admin');
      this.add('caja', 'Caja principal', process.env.RTQ_CAJA_PASSWORD || '1234', 'cashier');
    }
  }
  save() {
    const temporary = `${this.file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.users, null, 2));
    fs.renameSync(temporary, this.file);
  }
  find(username) { return this.users.find(user => user.username === normalizeUsername(username)); }
  list() { return this.users.map(publicUser); }
  authenticate(username, password) {
    const user = this.find(username);
    if (!user || !user.active || typeof password !== 'string') return null;
    const candidate = Buffer.from(passwordHash(password, user.salt), 'hex');
    const stored = Buffer.from(user.passwordHash, 'hex');
    return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored) ? publicUser(user) : null;
  }
  add(username, name, password, role = 'cashier') {
    username = normalizeUsername(username);
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username) || ['atencion', 'atención'].includes(username)) throw new Error('Usa un usuario de 3 a 32 caracteres: letras, números, punto, guion o guion bajo.');
    if (this.find(username)) throw new Error('Ese usuario ya existe.');
    if (!isValidPersonName(name)) throw new Error('Ingresa un nombre de 3 a 60 caracteres, solo con letras.');
    if (typeof password !== 'string' || password.length < 4 || password.length > 128) throw new Error('La contraseña debe tener entre 4 y 128 caracteres.');
    const salt = crypto.randomBytes(16).toString('hex');
    const user = { username, name: name.trim(), role, active: true, salt, passwordHash: passwordHash(password, salt), createdAt: new Date().toISOString() };
    this.users.push(user);
    try { this.save(); } catch (e) { this.users.pop(); throw e; }
    return publicUser(user);
  }
  /** Cambia nombre y/o contraseña. Sirve para cualquier cuenta, también la del administrador. */
  update(username, changes) {
    const user = this.find(username);
    if (!user) throw new Error('Ese usuario no existe.');
    const { name, password } = staffChanges(changes);
    const previous = { name: user.name, salt: user.salt, passwordHash: user.passwordHash };
    if (name !== undefined) user.name = name;
    if (password !== undefined) { user.salt = crypto.randomBytes(16).toString('hex'); user.passwordHash = passwordHash(password, user.salt); }
    try { this.save(); } catch (e) { Object.assign(user, previous); throw e; }
    return publicUser(user);
  }
  setActive(username, active) {
    const user = this.find(username);
    if (!user || user.role !== 'cashier') throw new Error('Solo puedes activar o desactivar usuarios de caja.');
    if (typeof active !== 'boolean') throw new Error('Estado inválido.');
    const previous = user.active; user.active = active;
    try { this.save(); } catch (e) { user.active = previous; throw e; }
    return publicUser(user);
  }
}
module.exports = { UsersRepository, publicUser };
