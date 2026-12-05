// Retire the former hosted account worker. Workspace offline enrollment owns /workspace/ separately.
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => /^ftown-v\d+$/.test(name)).map(name => caches.delete(name)));
    await self.registration.unregister();
  })());
});
