// RF-09 Instalar la app como PWA: service worker que guarda archivos para abrir la app sin conexión.
// ===================================================
// RETEQUEÑOS - SERVICE WORKER PWA
// ===================================================

// Nombre de la caché; si cambia, se descartan las anteriores.
const CACHE_NAME = 'retequenos-pwa-v1';
// Archivos base que se guardan al instalar.
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/css/mobile.css',
  '/js/mobile/data.js',
  '/assets/logo-retequenos.png'
];

// Al instalar, guarda los archivos base en la caché.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    }).then(() => self.skipWaiting())
  );
});

// Al activar, borra las cachés de versiones anteriores.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

// Responde desde la caché y la actualiza en segundo plano (sin tocar la API).
self.addEventListener('fetch', (event) => {
  // Solo interceptar peticiones GET
  if (event.request.method !== 'GET') return;

  // No interceptar peticiones a la API
  if (event.request.url.includes('/api/')) return;

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        // Devolver caché pero refrescar en background (stale-while-revalidate)
        fetch(event.request).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, networkResponse));
          }
        }).catch(() => {});
        return cachedResponse;
      }
      return fetch(event.request);
    })
  );
});
