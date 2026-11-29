const CACHE_NAME = "visionpos-install-shell-v8";
const INSTALL_ASSETS = [
  "/manifest.webmanifest",
  "/icons/visionpos-180.png",
  "/icons/visionpos-ios-180.png",
  "/icons/visionpos-192.png",
  "/icons/visionpos-512.png",
  "/icons/visionpos-maskable-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(INSTALL_ASSETS.map((asset) => cache.add(asset).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE_NAME && /^visionpos-install-shell-v\d+$/.test(key)).map((key) => caches.delete(key)));
    await self.clients.claim();

    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    await Promise.all(windows.map(async (client) => {
      try {
        await client.navigate(client.url);
      } catch {
        client.postMessage({ type: "VISIONPOS_APP_UPDATED" });
      }
    }));
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // POS data, updates, navigation, and built assets always come from the server.
  if (
    request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/downloads/") ||
    request.mode === "navigate" ||
    !INSTALL_ASSETS.includes(url.pathname)
  ) {
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME).catch(() => null);
    const cached = await cache?.match(request).catch(() => null);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok) await cache?.put(request, response.clone()).catch(() => {});
    return response;
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});
