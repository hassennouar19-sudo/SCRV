// رفيقي / S.C.R.V service worker: lets the customer, intervenant and join apps be installed and open without network.
// Network first (always the latest version when online); /api/ and the admin panel are never cached.
const CACHE = 'rafiki-v42';
const SHELL = ['/', '/driver.html', '/driver-i18n.js', '/names-i18n.js', '/logo.png', '/banner.jpg', '/icon-192.png', '/driver-192.png', '/manifest.webmanifest', '/driver.webmanifest',
  '/join.html', '/jsqr.js', '/join-192.png', '/join.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin')) return;   // live data and admin: always from the server
  e.respondWith(
    fetch(req).then(res => {
      if (res.ok && res.type === 'basic' && !url.search) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(async () => {
      const hit = await caches.match(req, { ignoreSearch: req.mode === 'navigate' });
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match(url.pathname.startsWith('/driver') ? '/driver.html' : url.pathname.startsWith('/join') ? '/join.html' : '/');
      return Response.error();
    })
  );
});

// a tap on a "new mission" notification opens (or brings back) the intervenant app
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(c => new URL(c.url).pathname.startsWith('/driver'));
    return w ? w.focus() : self.clients.openWindow('/driver.html');
  }));
});
