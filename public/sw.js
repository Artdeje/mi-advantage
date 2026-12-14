/* Mi Advantage adaptive Service Worker for Edge / 2G / 3G / 4G / LTE & Offline resilience.
 * - Cache-first for immutable content-hashed /assets/* JS & CSS bundles (validates non-HTML JS MIME).
 * - Network-first with cached app-shell fallback for page navigations so flaky cellular hops never dead-end.
 * - Network-first with short public read-only cache fallback ONLY for public branding, locations & partner list.
 * - Never caches authenticated / private / mutating API traffic.
 */
const CACHE_NAME = "mi-advantage-shell-v1";
const PUBLIC_CACHEABLE_APIS = new Set([
  "/api/db/customization",
  "/api/db/locations",
  "/api/db/partners",
]);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(["/", "/manifest.webmanifest"]).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event?.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
  if (event?.data?.type === "CLEAR_CACHES") {
    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))));
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;

  // 1. Immutable hashed assets (/assets/*): Cache-first, reject HTML fallback responses.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          const ct = (res.headers.get("Content-Type") || "").toLowerCase();
          const isValidAsset = res.ok && !ct.includes("text/html");
          if (isValidAsset) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      }),
    );
    return;
  }

  // 2. Public read-only endpoints only: network-first, fall back to last cached copy if offline/failing.
  if (PUBLIC_CACHEABLE_APIS.has(url.pathname) && (!url.search || url.search === "?lite=1")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req)),
    );
    return;
  }

  // Never intercept authenticated or other API traffic.
  if (url.pathname.startsWith("/api/")) return;

  // 3. Page navigations: Network-first with cached app shell fallback for offline/flaky mobile.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put("/", copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match("/") || caches.match("/index.html")),
    );
  }
});
