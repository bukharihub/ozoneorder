self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('ozone-shell-')).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  // App shell/navigation: network first, fallback to cache, then cached home.
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        const cache = await caches.open('ozone-shell-v1');
        cache.put(req, res.clone());
        return res;
      } catch (err) {
        const cached = await caches.match(req);
        if (cached) return cached;
        const home = await caches.match('/');
        if (home) return home;
        return new Response('<!doctype html><meta charset="utf-8"><title>Ozone ERP</title><body style="font-family:Arial;padding:24px;background:#020617;color:#e2e8f0"><h2>Ozone ERP is offline</h2><p>Your cached app shell is not available yet. Connect once to load it, then offline mode will work.</p></body>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  // Static assets: stale-while-revalidate.
  const isStatic = url.pathname.startsWith('/_next/') || url.pathname.startsWith('/assets/') || url.pathname === '/manifest.webmanifest';
  if (isStatic) {
    event.respondWith((async () => {
      const cache = await caches.open('ozone-shell-v1');
      const cached = await cache.match(req);
      const fetchPromise = fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      return cached || (await fetchPromise) || Response.error();
    })());
  }
});
