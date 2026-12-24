// Notifications only. The game itself is never cached here, so an update is always picked up.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const TEXT = {
  inv: m => [m.nm + ' invited you', 'Tap to join their party'],
  fr: m => [m.nm + ' wants to be friends', 'Tap to answer the request'],
  fa: m => [m.nm + ' accepted your request', 'You can invite each other now'],
};

self.addEventListener('push', e => {
  let m = {};
  try { m = e.data.json(); } catch {}
  const [title, body] = (TEXT[m.t] || (() => ['LimeLite', 'Something new is waiting for you']))({ ...m, nm: m.nm || 'A friend' });
  e.waitUntil(self.registration.showNotification(title, {
    body, icon: '/icons/192.png', badge: '/icons/badge.png', tag: (m.t || 'll') + '-' + (m.from || ''), renotify: true,
    timestamp: m.at || Date.now(), data: m, actions: m.t === 'inv' ? [{ action: 'join', title: 'Join' }] : [],
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const m = e.notification.data || {};
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = open.find(c => c.visibilityState === 'visible') || open[0];
    if (w) {
      w.postMessage({ ll: 'tap', m });
      try { return await w.focus(); } catch {}
    }
    const q = m.t === 'inv' && m.code ? '?join=' + encodeURIComponent(m.code) + '&from=' + encodeURIComponent(m.from || '') : '?friends=1';
    return self.clients.openWindow('/' + q);
  })());
});
