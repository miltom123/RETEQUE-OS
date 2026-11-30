// Datos del negocio. Todo lo que aparece en la web sale de aquí. El WhatsApp se toma además de la
// configuración de la API al cargar (lib/businessConfig.ts), que es la misma del panel y del bot.
// Los campos marcados "confirmar" deben validarse con Retequeños antes de publicar.
export const siteConfig = {
  name: 'Retequeños',
  city: 'Tacna, Perú',
  whatsappDisplay: '960 665 634',
  whatsappInternational: '51960665634',
  instagram: '@retequenos',
  instagramUrl: 'https://www.instagram.com/retequenos', // confirmar
  facebook: 'Retequeños',
  facebookUrl: 'https://www.facebook.com/retequenos', // confirmar
  address: 'Calle Alto Lima 1488, Tacna', // confirmar
  mapsUrl: 'https://www.google.com/maps/search/?api=1&query=Reteque%C3%B1os+Tacna',
  hours: 'Lun a Dom · 5:00 p. m. – 11:00 p. m.',
  slogan: '¡Expertos en tequeños!',
  tagline: 'Tacna sabe mejor con Retequeños ♡',
  heroHeadline: 'TEQUEÑOS QUE ALEGRAN EL DÍA',
  heroSubtitle: 'Con el sabor y la receta original de siempre ♡',
  deliveryNote: 'Delivery y forma de pago se coordinan por WhatsApp',
  paymentNote: 'Yape, Plin, transferencia o efectivo al recibir',
  yape: { number: '912 266 950', holder: 'Retequeños' }, // confirmar
};
