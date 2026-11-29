// Cache only the offline page and its brand icon; room data and transfers stay uncached.
const CACHE_NAME = "window-offline-v2"
const OFFLINE_URL = "/offline.html"

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll([OFFLINE_URL, "/icon.svg"])),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key.startsWith("window-offline-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      ),
    ),
  )
})

self.addEventListener("fetch", (event) => {
  if (event.request.url === new URL("/icon.svg", self.location.origin).href) {
    event.respondWith(caches.match(event.request).then((response) => response || fetch(event.request)))
    return
  }
  if (event.request.mode !== "navigate" || new URL(event.request.url).origin !== self.location.origin) return

  event.respondWith(
    fetch(event.request).catch(async () =>
      (await caches.match(OFFLINE_URL)) || Response.error(),
    ),
  )
})
