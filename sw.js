// DriveHUD Service Worker：提供離線／隧道／弱網重整時的靜態資源與內建快照快取。
const VERSION = '1.10.1';
const CACHE_NAME = `drivehud-${VERSION}`;

const PRECACHE_URLS = [
  './',
  './index.html',
  `./styles/app.css?v=${VERSION}`,
  `./src/ui/main.js?v=${VERSION}`,
  './vendor/three.module.js',
  './data/snapshots/cameras.json',
  './data/snapshots/freeway-stakes.json',
  './data/snapshots/META.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('drivehud-') && k !== CACHE_NAME).map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const res = await fetch(request);
  if (res && res.ok) {
    const cache = await caches.open(CACHE_NAME);
    cache.put(request, res.clone());
  }
  return res;
}

async function networkFirst(request) {
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, res.clone());
    }
    return res;
  } catch (err) {
    const cached = await caches.match(request);
    if (cached) return cached;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 版本化靜態資源（含按需載入的車款模組）、Three.js 與音訊資源：Cache-First
  if (url.searchParams.has('v') || url.pathname.includes('/vendor/') || url.pathname.includes('/assets/')) {
    event.respondWith(cacheFirst(request));
    return;
  }

  // HTML 頁面與內建快照：Network-First（離線時退回快取）
  if (request.mode === 'navigate' || url.pathname.includes('/data/snapshots/')) {
    event.respondWith(networkFirst(request));
  }
});
