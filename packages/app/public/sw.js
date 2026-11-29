// Offline shell cache: the app shell loads without a network so the phone
// client opens instantly; API traffic always goes to the network.
const CACHE = "inbox-shell-v1"

self.addEventListener("install", (event) => {
  // The bundle filenames are content-hashed per build, so parse them out of the
  // HTML and cache them up front — otherwise the first offline reopen after a
  // single online visit can serve HTML with no JavaScript behind it.
  event.waitUntil(
    caches
      .open(CACHE)
      .then(async (cache) => {
        await cache.addAll(["/", "/manifest.webmanifest"])
        const html = await (await fetch("/")).text()
        const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1])
        await cache.addAll(assets)
      })
      .then(() => self.skipWaiting())
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()))
})

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== "GET" || url.pathname.startsWith("/api/")) return
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone()
          caches.open(CACHE).then((cache) => cache.put(event.request, copy))
        }
        return response
      })
      .catch(() => caches.match(event.request).then((cached) => cached || caches.match("/")))
  )
})
