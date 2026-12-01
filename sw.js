// Shows notifications, also when the site is closed.
"use strict";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data.json(); } catch (e) { /* show the standard text */ }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // Someone looking at the site right now does not need a notification.
    if (!data.test && windows.some((w) => w.visibilityState === "visible" && w.focused)) return;
    await self.registration.showNotification(data.title || "TelteMedia", {
      body: data.body || "New message", icon: "icon-192.png", badge: "icon-64.png",
      tag: data.chat || (data.test ? "test" : "telte"), renotify: true, data: { chat: data.chat || null },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const chat = event.notification.data && event.notification.data.chat;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (windows.length) {
      await windows[0].focus();
      windows[0].postMessage({ openChat: chat });
    } else await self.clients.openWindow(chat ? "./#chat=" + chat : "./");
  })());
});
