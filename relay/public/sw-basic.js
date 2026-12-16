// Fallback for browsers that can't run Urd's full notification worker:
// a plain notification that says to open the app. It never contains details.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("push", (event) => {
  event.waitUntil(
    self.registration.showNotification("That's odd. Urd needs your approval", { body: "An agent is waiting. Open Urd to review.", icon: "/icon-192.png", tag: "urd-approval", renotify: true, requireInteraction: true }),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) if ("focus" in c) return c.focus();
      return self.clients.openWindow("/");
    }),
  );
});
