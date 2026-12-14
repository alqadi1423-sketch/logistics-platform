"use strict";
/* Driver PWA service worker (Wave 10 preparation — installable
 * web app, NOT a native app). Caches only the static shell so the
 * driver page opens offline; the offline action queue already
 * lives in driver.js (localStorage + idempotency keys).
 *
 * Hard rules:
 * - API/auth/data requests are NEVER cached: anything outside the
 *   static allowlist below goes straight to the network, so no
 *   order, cash, session, or tracking data can leak from cache.
 * - Only same-origin GET requests are handled.
 * - Navigations are network-first (fresh shell when online) with
 *   the cached driver page as the offline fallback.
 * - Static assets are stale-while-revalidate.
 * Bump CACHE_VERSION on every shell change; old caches are
 * deleted on activate. */
const CACHE_VERSION = "driver-shell-v1";
const SHELL = [
  "/driver",
  "/driver.html",
  "/driver.js",
  "/ui.js",
  "/i18n.js",
  "/style.css",
  "/manifest.webmanifest",
  "/driver-icon-192.png",
  "/driver-icon-512.png",
];
const SHELL_SET = new Set(SHELL);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_VERSION)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    // Only the driver page is an offline navigation target; other
    // navigations (merchant/admin/tracking) stay network-only.
    if (url.pathname !== "/driver" && url.pathname !== "/driver.html") return;
    event.respondWith(
      fetch(request).catch(() =>
        caches.match("/driver.html").then((cached) =>
          cached || caches.match("/driver"))),
    );
    return;
  }

  if (!SHELL_SET.has(url.pathname)) return; // API/data: network only

  event.respondWith(
    caches.open(CACHE_VERSION).then(async (cache) => {
      const cached = await cache.match(url.pathname);
      const network = fetch(request)
        .then((response) => {
          if (response.ok) cache.put(url.pathname, response.clone());
          return response;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});
