// Service worker for the gate-scanning app (client/src/pages/Scan.jsx).
//
// The venue wifi is shared by everyone arriving at once, so the app has to keep working when a request
// times out. This caches whatever it has already fetched, which is enough: a worker signs in at the gate
// while there is still a connection, and from then on the page itself loads from the phone even if the
// network has gone. The scans themselves are held in IndexedDB by client/src/scanQueue.js.
//
// Bump CACHE when the shape of what is cached changes; the old cache is then thrown away on activate.
const CACHE = "abrsm-scan-v1";

// Never cached: the API is the one thing that must always be answered by the server, and a stale
// check-in count or roster read out of a cache would be worse than an honest failure.
const isApi = (url) => url.pathname.startsWith("/api/");

const isFont = (url) => url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com";

self.addEventListener("install", (event) => {
  // The shell is fetched here so a phone that is put into flight mode straight after sign-in still has it.
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(["/", "/index.html"]).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Falls back to the cached shell for any page the app routes itself (/scan, /pass/<token>, …), because
// a reload with no network would otherwise show the browser's error page and lose the worker's session.
async function handleNavigation(request) {
  try {
    const fresh = await fetch(request);
    const cache = await caches.open(CACHE);
    cache.put("/index.html", fresh.clone());
    return fresh;
  } catch {
    return (await caches.match("/index.html")) || (await caches.match("/")) || Response.error();
  }
}

// Built assets carry a content hash in their name, so a cached copy is never the wrong version.
async function cacheFirst(request) {
  const hit = await caches.match(request);
  if (hit) return hit;
  const fresh = await fetch(request);
  if (fresh.ok) (await caches.open(CACHE)).put(request, fresh.clone());
  return fresh;
}

// Fonts load from Google's CDN, which is unreachable offline: serve the cached copy at once and refresh
// it in the background, so the app never waits on them and never loses its icons.
async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  const fetching = fetch(request)
    .then((fresh) => {
      if (fresh.ok || fresh.type === "opaque") cache.put(request, fresh.clone());
      return fresh;
    })
    .catch(() => null);
  return hit || (await fetching) || Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (isApi(url)) return; // straight to the network, never cached

  if (request.mode === "navigate") return event.respondWith(handleNavigation(request));
  if (isFont(url)) return event.respondWith(staleWhileRevalidate(request));
  if (url.origin === self.location.origin) return event.respondWith(cacheFirst(request));
});

// The page asks for a sync when it comes back online; this only wakes the clients, because the queue
// and the scanner's token live in the page, not here.
self.addEventListener("message", (event) => {
  if (event.data === "skip-waiting") self.skipWaiting();
});
