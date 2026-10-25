// The phone page's service worker: kaptn's notifications (push.rs), shown when they come, and a tap
// opens the page on what it's about (`#pane=3`, `#thread=5`).
/* global self */
self.addEventListener("push", (e) => {
  let m = { title: "kaptn", body: "", open: "" };
  try {
    m = { ...m, ...e.data.json() };
  } catch {
    // Not kaptn's shape: shown as kaptn, with nothing to open (a push must always show something).
  }
  // One per pane or chat: a newer one replaces it rather than piling up (alerts, each its own).
  e.waitUntil(self.registration.showNotification(m.title, { body: m.body, tag: m.open || m.body, renotify: true, icon: "icon-256.png", data: { open: m.open } }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const open = e.notification.data?.open ?? "";
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((pages) => {
      if (!pages[0]) return self.clients.openWindow(self.registration.scope + (open ? "#" + open : ""));
      pages[0].postMessage({ open });
      return pages[0].focus();
    }),
  );
});
