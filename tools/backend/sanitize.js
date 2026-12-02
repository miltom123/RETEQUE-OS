// Funciones de Sanitización compartidas por repositorios y rutas

// Deja solo letras, números, guion y guion bajo; devuelve '' si no queda nada válido
function cleanId(id) {
  if (typeof id !== 'string') return '';
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
}

function sanitizeId(id) {
  return cleanId(id) || `RTQ-${Math.floor(2000 + Math.random() * 8000)}`;
}

function sanitizeString(str) {
  if (typeof str !== 'string') return '';
  return str
    .trim()
    .replace(/[<>]/g, '') // Elimina etiquetas potencialmente maliciosas
    .slice(0, 500); // Límite de longitud preventiva
}

function sanitizeUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (trimmed.startsWith('https://maps.google.com/') || trimmed.startsWith('https://www.google.com/maps/')) {
    return trimmed;
  }
  return '';
}

// Nombre de persona: solo letras (con tildes y ñ), espacios, apóstrofo, guion y punto; de 3 a 60 caracteres
function isValidPersonName(value) {
  if (typeof value !== 'string') return false;
  const name = value.trim();
  if (name.length < 3 || name.length > 60) return false;
  if (!/^\p{L}[\p{L}\s'.-]*$/u.test(name)) return false;
  return (name.match(/\p{L}/gu) || []).length >= 3;
}

// Celular peruano: 9 dígitos que empiezan en 9, con o sin el 51 delante. Devuelve los 9 dígitos o null.
function normalizePeruMobile(value) {
  const digits = String(value || '').replace(/\D/g, '');
  const local = digits.length === 11 && digits.startsWith('51') ? digits.slice(2) : digits;
  if (!/^9\d{8}$/.test(local)) return null;
  // Números inventados: 911111111, 999999999, 900000000
  if (/^9(\d)\1{7}$/.test(local)) return null;
  return local;
}

// Insultos y groserías comunes en español. Se compara sin tildes, sin mayúsculas, con las cifras parecidas a letras
// (0=o, 1=i, 3=e, 4=a, 5=s, 7=t) y sin separadores, para que "m r d" o "p3ndejo" tampoco pasen.
const BAD_WORDS = ['mrd', 'mierda', 'puta', 'puto', 'putamadre', 'puton', 'pendejo', 'pendeja', 'cojudo', 'cojuda', 'huevon', 'huevona', 'webon', 'weon',
  'conchatumadre', 'conchadetumadre', 'ctm', 'ctmr', 'hdp', 'hijodeputa', 'hijueputa', 'malparido', 'gilipollas', 'carajo', 'verga', 'pinga',
  'chucha', 'chuchatumadre', 'concha', 'coño', 'cono', 'culo', 'pene', 'vagina', 'cagar', 'cagada', 'cagon', 'maricon', 'marica', 'joder',
  'follar', 'imbecil', 'idiota', 'estupido', 'estupida', 'basura', 'asco', 'perra', 'zorra', 'zorro', 'mamaguevo', 'mamahuevo', 'pajero', 'sexo',
  'fuck', 'shit', 'bitch', 'dick', 'pussy', 'asshole'];
const BAD_SHORT = new Set(['mrd', 'ctm', 'ctmr', 'hdp', 'pinga', 'pene', 'culo', 'asco', 'weon', 'cono', 'sexo', 'dick', 'shit', 'puta', 'puto', 'verga', 'perra', 'zorra', 'zorro']);

function foldText(value) {
  return String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/@/g, 'a').replace(/\$/g, 's');
}

// true si el texto lleva un insulto. Las palabras cortas solo cuentan como palabra completa (así "Pinganilla" no se bloquea
// pero "vete a la mrd" sí); las largas también se buscan pegadas ("conchatumadre") y con separadores ("m r d").
function hasProfanity(value) {
  const folded = foldText(value);
  if (!folded.trim()) return false;
  const words = folded.split(/[^a-zñ]+/).filter(Boolean);
  if (words.some(w => BAD_WORDS.includes(w))) return true;
  const letters = folded.replace(/[^a-zñ]/g, '');
  if (BAD_WORDS.some(w => w.length >= 5 && !BAD_SHORT.has(w) && letters.includes(w))) return true;
  // Letras sueltas separadas: "m r d", "p u t a"
  const spaced = folded.replace(/(?<=\b[a-z])[\s.\-_*]+(?=[a-z]\b)/g, '');
  return spaced !== folded && spaced.split(/[^a-zñ]+/).some(w => BAD_WORDS.includes(w));
}

module.exports = { cleanId, sanitizeId, sanitizeString, sanitizeUrl, isValidPersonName, normalizePeruMobile, hasProfanity };
