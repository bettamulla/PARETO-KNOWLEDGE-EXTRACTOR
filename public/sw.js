// Pareto Book Extractor service worker: offline app shell.
// API calls always go to the network; the shell, assets and fonts are
// cached stale-while-revalidate so the app opens instantly and keeps
// working offline (saved books live in IndexedDB, not here).
const CACHE = 'pareto-shell-v5';
const SHELL = ['/', '/index.html', '/logo.svg', '/robot.svg', '/icon-180.png', '/icon-512.png', '/manifest.json'];
const SHARE_CACHE = 'pareto-shared';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARE_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Web Share Target: files shared from other apps land here as a
  // multipart POST. Stash them in the cache, then bounce into the app,
  // which picks them up and queues them for extraction.
  if (req.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith((async () => {
      const formData = await req.formData();
      const files = formData.getAll('file');
      const cache = await caches.open(SHARE_CACHE);
      await cache.delete('/shared/manifest');
      let i = 0;
      for (const f of files) {
        if (f && typeof f === 'object' && typeof f.name === 'string') {
          await cache.put('/shared/' + i, new Response(f, {
            headers: {
              'x-filename': encodeURIComponent(f.name),
              'content-type': f.type || 'application/octet-stream',
            },
          }));
          i++;
        }
      }
      await cache.put('/shared/manifest', new Response(JSON.stringify({ count: i, at: Date.now() }), {
        headers: { 'content-type': 'application/json' },
      }));
      return Response.redirect('/?shared=' + i, 303);
    })());
    return;
  }

  if (req.method !== 'GET') return;
  if (url.pathname.startsWith('/api/')) return; // always live
  // Page navigations: network first, so a new deploy is picked up
  // immediately; the cached shell only serves when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return resp;
        })
        .catch(() => caches.match(req).then((c) => c || caches.match('/index.html')))
    );
    return;
  }
  const cacheable = url.origin === self.location.origin
    || /fonts\.(googleapis|gstatic)\.com$/.test(url.hostname);
  if (!cacheable) return;
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return resp;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    })
  );
});
