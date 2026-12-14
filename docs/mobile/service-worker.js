// Stover (phone app): caches the app, the model and the libraries so it works with no connection.
// Change CACHE_VERSION whenever a file below changes, so installed copies get the new files.

const CACHE_VERSION = 'stover-mobile-v1.0.0-r2';

const PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './model.onnx',
  './vendor/swiper-bundle.min.js',
  './vendor/swiper-bundle.min.css',
  '../app/vendor/ort.webgpu.min.js',
  '../app/vendor/ort-wasm-simd-threaded.jsep.mjs',
  '../app/vendor/ort-wasm-simd-threaded.jsep.wasm',
  '../app/vendor/jszip.min.js',
  '../app/vendor/FileSaver.js',
  '../app/icons/logo.svg',
  '../app/assets/kstate_logo.jpg',
  '../app/icons/icon-192.png',
  '../app/icons/icon-512.png',
  '../app/icons/favicon-32.png',
];

// The files are fetched fresh from the server, so a new version never mixes with old copies kept by the browser.
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.addAll(PRECACHE_URLS.map((url) => new Request(url, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('stover-mobile-') && k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Cache first, then network.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_VERSION);
    const cached = await cache.match(event.request);
    if (cached) return cached;
    try {
      const response = await fetch(event.request);
      if (response && response.status === 200 && response.type === 'basic') cache.put(event.request, response.clone());
      return response;
    } catch (_) {
      if (event.request.mode === 'navigate') return cache.match('./index.html');
      return Response.error();
    }
  })());
});
