// Офлайн-оболочка приложения: кэшируем интерфейс, чтобы плеер запускался без сети.
// Когда есть сеть, файлы берутся из сети (обновления приходят сразу), без сети — из кэша.
// Аудиофайлы лежат в IndexedDB, а не в кэше service worker.

const CACHE_NAME = 'music-player-v7';

const SHELL = [
  './',
  './index.html',
  './design-directions.html',
  './styles.css',
  './manifest.webmanifest',
  './favicon.png',
  './apple-touch-icon.png',
  './js/app.js',
  './js/audio.js',
  './js/db.js',
  './js/tags.js',
  './js/updates.js',
  './js/version.js',
  './icons/icon.svg',
  './icons/icon-maskable.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Номер версии всегда спрашиваем у сервера и не кэшируем
  if (url.pathname.endsWith('/version.json')) {
    event.respondWith(fetch(new Request(request, { cache: 'no-store' })));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches
            .match(request)
            .then((cached) => cached || caches.match('./index.html'))
            .then((cached) => cached || caches.match('./'))
            .then(
              (cached) =>
                cached ||
                new Response('Приложение не закэшировано', {
                  status: 503,
                  headers: { 'Content-Type': 'text/plain; charset=utf-8' },
                }),
            ),
        ),
    );
    return;
  }

  // Сначала сеть (без кэша браузера), при её отсутствии — кэш
  event.respondWith(
    fetch(new Request(request, { cache: 'no-cache' }))
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request)),
  );
});
