// Minimal service worker: network-first for the app shell, so the UI (with its cached last-known
// data from localStorage) still opens when the server is unreachable. API calls are never cached.
// Only active in secure contexts (https or localhost) with a certificate the browser trusts.
const CACHE = 'heliostat-shell-v2';

// Cache the shell (index.html and the assets it references) right away, so it works offline
// after the first visit, not only after the second one.
async function precache() {
  const cache = await caches.open(CACHE);
  const res = await fetch('./', { cache: 'no-cache' });
  if (!res.ok) return;
  const html = await res.clone().text();
  await cache.put('./', res);
  const urls = [...html.matchAll(/(?:src|href)="(\.\/[^"]+)"/g)].map((m) => m[1]);
  await Promise.all(urls.map((u) => cache.add(u).catch(() => undefined)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().catch(() => undefined).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

function fromCache(req) {
  return caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('./') : undefined));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.includes('/api/')) return;
  event.respondWith(
    fetch(req)
      .then(async (res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        }
        // The reverse proxy answers 502/503/504 while Heliostat is down: treat that as offline.
        if (res.status >= 500) return (await fromCache(req)) || res;
        return res;
      })
      .catch(async () => (await fromCache(req)) || Response.error()),
  );
});
