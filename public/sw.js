// Minimal service worker: handles Web Push + notification clicks only.
// Deliberately has NO 'fetch' handler, so it never caches or serves stale assets.

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* ignore */ }
  const title = data.title || 'New message';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      tag: data.chatId || 'message',
      data: { chatId: data.chatId },
      renotify: true,
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const chatId = event.notification.data && event.notification.data.chatId;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          client.postMessage({ type: 'open-chat', chatId });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow('/');
    }),
  );
});
