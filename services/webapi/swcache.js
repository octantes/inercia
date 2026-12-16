// swcache is the service worker half of offline play; it caches every same-origin GET so the game opens offline
// owns the worker's install, activate and fetch handlers and its one versioned cache

// CONTRACT: installCache(scope, options?) -> { name, precache }

// INVARIANTS
// requests go network first; a good response refreshes the cache, a failed fetch answers from the cache, and a miss rethrows
// so a connected page always runs current code, and an offline page runs the last code it saw
// install precaches options.precache and skips waiting; activate drops other versions' caches and claims clients
// only same-origin GET requests are touched; everything else goes straight to the network
// the cache name is prefix + version, so a version bump is the whole upgrade story
// network first: every good same-origin GET refreshes the cache, which answers when the fetch fails
// a version bump deletes older caches; connected pages always run current code

// register the cache handlers on a worker global scope
export function installCache(scope, options = {}) {

  const prefix = options.prefix ?? "inercia-";
  const name = prefix + (options.version ?? "1");
  const precache = options.precache ?? ["./"];

  // fill the cache before taking over
  scope.addEventListener("install", (event) => {
    event.waitUntil(scope.caches.open(name).then((cache) => cache.addAll(precache)).then(() => scope.skipWaiting()));
  });

  // drop old versions and control open pages
  scope.addEventListener("activate", (event) => {
    event.waitUntil(scope.caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(prefix) && k !== name).map((k) => scope.caches.delete(k))))
      .then(() => scope.clients.claim()));
  });

  // network first, cache as the offline answer
  scope.addEventListener("fetch", (event) => {
    const request = event.request;
    if (request.method !== "GET" || new URL(request.url).origin !== scope.location.origin) return;

    event.respondWith(fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        event.waitUntil?.(scope.caches.open(name).then((cache) => cache.put(request, copy)));
      }
      return response;
    }).catch(async (error) => {
      const hit = await scope.caches.match(request, { ignoreSearch: request.mode === "navigate" });
      if (hit) return hit;
      throw error;
    }));
  });

  return { name, precache };

}