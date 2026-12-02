// Fechas en hora de Perú, usadas por el historial y los reportes (RF-08 / RF-17).
// Día calendario en la zona horaria del negocio (America/Lima), formato AAAA-MM-DD
function peruDay(value = Date.now()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
}

module.exports = { peruDay };
