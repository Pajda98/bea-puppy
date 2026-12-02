// Service worker: notifikace + offline kostra aplikace
const CACHE = 'bea-v16';
const SHELL = [
  '/', '/index.html', '/app.js', '/yard.js', '/style.css', '/manifest.webmanifest',
  '/icon-192.png', '/icon-512.png', '/bea-stand.png', '/bea-run.png', '/bea-sleep.png', '/room-day.png',
  '/room-night.png', '/fonts/nunito-latin.woff2', '/fonts/nunito-latin-ext.woff2', '/fonts/pixelify-latin.woff2', '/fonts/pixelify-latin-ext.woff2', '/icons/accident.png',
  '/icons/bell.png', '/icons/cry.png', '/icons/eat.png', '/icons/home.png', '/icons/leave.png', '/icons/nanny.png',
  '/icons/note.png', '/icons/pee.png', '/icons/play.png', '/icons/poop.png', '/icons/settings.png', '/icons/sleep.png',
  '/icons/stats.png', '/icons/train.png', '/icons/treat.png', '/icons/wake.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// síť má přednost, cache jen když není spojení; API se necachuje
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/') || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('/')))
  );
});

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { title: 'Bea', body: e.data && e.data.text() }; }
  e.waitUntil(
    self.registration.showNotification(data.title || 'Bea 🐾', {
      body: data.body || '',
      tag: data.tag || 'bea',
      renotify: true,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: data.tag === 'cry' ? [200, 100, 200, 100, 200] : [150],
      actions: Array.isArray(data.actions) ? data.actions.slice(0, 2) : [],
      data: { url: data.url || '/', actionToken: data.actionToken || null },
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  // tlačítko „Zapsat probuzení“ – zapíše rovnou, bez otevírání appky
  if (e.action === 'wake' && e.notification.data?.actionToken) {
    e.waitUntil(
      fetch('/api/push-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'wake', token: e.notification.data.actionToken }),
      }).then((r) => self.registration.showNotification(r.ok ? 'Probuzení zapsáno' : 'Nepodařilo se zapsat', {
        body: r.ok ? 'Bea je vzhůru – nezapomeň na podložku.' : 'Otevři appku a zapiš ho ručně.',
        tag: 'wake', icon: '/icon-192.png', badge: '/icon-192.png',
      })).catch(() => self.clients.openWindow('/'))
    );
    return;
  }
  const target = e.notification.data?.url || '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) if ('focus' in c) { c.navigate(target); return c.focus(); }
      return self.clients.openWindow(target);
    })
  );
});
