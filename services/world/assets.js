// assets is the asset loader; caches fetched resources and decodes images off-main-thread
// owns caching, deduplication, abort handling, and disposal of loaded handles

// CONTRACT: createAssets(options) -> { load, loadTexture, loadJson, loadBinary, release, releaseTexture, dispose, stats }

// INVARIANTS
// cached entries are keyed by url + sampler options
// in-flight requests are deduplicated per key
// retainCount tracks references per cache key; release() decrements, disposes at 0
// caller aborts reject only that caller and abort the shared request when no waiters remain
// failed entries are evicted so retries work
// dispose aborts in-flight work and disposes cached handles
// loadTexture decodes with createImageBitmap (no flip); each backend flips on upload
// loadJson(url, { signal? }) fetches and parses JSON
// loadBinary(url, { signal? }) fetches and returns ArrayBuffer
// an aborted caller rejects at once; the shared request aborts only when every waiter is gone
// textures are keyed by url, filter and wrap; release(key) evicts and disposes; dispose() aborts and disposes all

// returns the public control surface for the asset loader
import { defineFactory, finishApi } from "../../control/factory.js";

// create the refcounted asset loader
export function createAssets(options) {

  options ??= {};

  // renderer capability
  const renderer = options.renderer;
  if (!renderer || typeof renderer.createTexture !== "function") throw new TypeError("renderer must provide createTexture");

  // inject fetch and image decoder for testing
  const fetchImpl = options.fetch ?? (typeof globalThis !== "undefined" ? globalThis.fetch : undefined);
  const createBitmapImpl = options.createImageBitmap ?? (typeof globalThis !== "undefined" ? globalThis.createImageBitmap : undefined);

  const cache = new Map(); // key -> entry (deduplication + caching)

  let disposed = false;    // whether assets have been disposed

  // load a resource by key, deduplicating in-flight requests -> Promise<value>
  function load(key, loader, loadOptions = {}) {
    loadOptions ??= {};

    if (disposed) return Promise.reject(new Error("assets are disposed"));
    if (typeof key !== "string" || key === "") throw new TypeError("key must be a non-empty string");
    if (typeof loader !== "function") throw new TypeError("loader must be a function");

    const signal = loadOptions.signal;

    // an already-aborted request starts nothing
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("aborted", "AbortError"));

    let entry = cache.get(key);

    if (!entry) {
      const controller = new AbortController();

      entry = {
        controller,
        waiters: 0,
        settled: false,
        status: "inflight",
        result: null,
        error: null,
        promise: null,
        retainCount: 0,     // reference count for shared handles
      };
      cache.set(key, entry);
      entry.promise = (async () => {
        try {
          const result = await loader({ signal: controller.signal });

          if (controller.signal.aborted) {
            if (result && typeof result.dispose === "function") result.dispose();
            throw new DOMException("Aborted", "AbortError");
          }

          if (disposed) {
            if (result && typeof result.dispose === "function") result.dispose();
            throw new Error("assets are disposed");
          }

          entry.result = result;
          entry.status = "resolved";
          entry.settled = true;

          return result;
        } catch (error) {
          entry.error = error;
          entry.status = "rejected";
          entry.settled = true;
          cache.delete(key);
          throw error;
        }
      })();
    }

    entry.retainCount += 1;  // track reference for this caller
    entry.waiters += 1;
    let finished = false;

    return new Promise((resolve, reject) => {
      // drop this waiter and abort the shared request when none remain
      const onAbort = () => {
        if (finished) return;

        finished = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        entry.retainCount = Math.max(0, entry.retainCount - 1);

        if (signal) signal.removeEventListener("abort", onAbort);

        if (entry.waiters === 0 && !entry.settled) {
          entry.controller.abort();
          cache.delete(key);
        } else if (entry.retainCount === 0 && entry.settled && entry.status === "resolved") {
          // last waiter aborted after resolution — dispose handle
          if (entry.result && typeof entry.result.dispose === "function") {
            entry.result.dispose();
          }
          cache.delete(key);
        }

        reject(new DOMException("Aborted", "AbortError"));
      };

      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      entry.promise.then(
        (result) => {
          if (finished) return;
          finished = true;
          if (signal) signal.removeEventListener("abort", onAbort);
          entry.waiters = Math.max(0, entry.waiters - 1);
          resolve(result);
        },
        (error) => {
          if (finished) return;
          finished = true;
          if (signal) signal.removeEventListener("abort", onAbort);
          entry.waiters = Math.max(0, entry.waiters - 1);
          entry.retainCount = Math.max(0, entry.retainCount - 1);
          reject(error);
        }
      );
    });
  }

  // load and decode an image into a texture -> Promise<texture>
  function loadTexture(url, loadOptions = {}) {
    loadOptions ??= {};

    if (typeof url !== "string" || url === "") throw new TypeError("url must be a non-empty string");

    const filter = loadOptions.filter;
    const wrap = loadOptions.wrap;
    const key = `${url}|${filter ?? "linear"}|${wrap ?? "repeat"}`;

    return load(key, async ({ signal }) => {
      // fetch and decode
      if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");

      const response = await fetchImpl(url, { signal });
      if (!response || !response.ok) throw new Error("fetch failed: " + (response ? response.status : "no response"));

      const blob = await response.blob();

      if (typeof createBitmapImpl !== "function") throw new Error("createImageBitmap is unavailable");

      const bitmap = await createBitmapImpl(blob);  // no flip; backend handles Y-flip per API

      // dropped if the assets or the request went away meanwhile
      if (disposed) {
        if (typeof bitmap.close === "function") bitmap.close();
        throw new Error("assets are disposed");
      }

      if (signal?.aborted) {
        if (typeof bitmap.close === "function") bitmap.close();
        throw new DOMException("Aborted", "AbortError");
      }

      // upload; the bitmap closes if that fails
      try {
        const texture = renderer.createTexture({
          data: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          filter,
          wrap,
        });
        return texture;
      } catch (e) {
        if (typeof bitmap.close === "function") bitmap.close();
        throw e;
      }
    }, { signal: loadOptions.signal });
  }

  // load and parse JSON -> Promise<json>
  function loadJson(url, loadOptions = {}) {
    loadOptions ??= {};

    if (typeof url !== "string" || url === "") throw new TypeError("url must be a non-empty string");

    return load(url, async ({ signal }) => {
      if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");
      const response = await fetchImpl(url, { signal });
      if (!response || !response.ok) throw new Error("fetch failed: " + (response ? response.status : "no response"));
      return response.json();
    }, { signal: loadOptions.signal });
  }

  // load binary data as ArrayBuffer -> Promise<ArrayBuffer>
  function loadBinary(url, loadOptions = {}) {
    loadOptions ??= {};

    if (typeof url !== "string" || url === "") throw new TypeError("url must be a non-empty string");

    return load(url, async ({ signal }) => {
      if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");
      const response = await fetchImpl(url, { signal });
      if (!response || !response.ok) throw new Error("fetch failed: " + (response ? response.status : "no response"));
      return response.arrayBuffer();
    }, { signal: loadOptions.signal });
  }

  // resolve a cache key from a string key or a returned handle
  function resolveKey(keyOrHandle) {
    if (typeof keyOrHandle === "string") return keyOrHandle;

    if (keyOrHandle && typeof keyOrHandle === "object") {
      for (const [k, entry] of cache.entries()) {
        if (entry.result === keyOrHandle) return k;
      }
    }

    return null;
  }

  // decrement refcount; dispose handle and evict when count reaches 0
  function release(keyOrHandle) {
    const key = resolveKey(keyOrHandle);

    if (!key) {
      if (typeof keyOrHandle === "string" || keyOrHandle == null) throw new TypeError("key must be a non-empty string or a loaded handle");
      return;
    }

    const entry = cache.get(key);
    if (!entry) return;

    entry.retainCount = Math.max(0, entry.retainCount - 1);

    if (entry.retainCount === 0) {
      if (entry.status === "inflight") entry.controller.abort();

      if (entry.status === "resolved" && entry.result && typeof entry.result.dispose === "function") {
        entry.result.dispose();
      }

      cache.delete(key);
    }
  }

  // release a texture by url + sampler options
  function releaseTexture(url, loadOptions = {}) {
    loadOptions ??= {};

    const filter = loadOptions.filter;
    const wrap = loadOptions.wrap;
    const key = `${url}|${filter ?? "linear"}|${wrap ?? "repeat"}`;
    release(key);
  }

  // abort in-flight work and dispose all cached handles
  function dispose() {
    if (disposed) return;

    disposed = true;

    for (const entry of cache.values()) {
      if (entry.status === "inflight") entry.controller.abort();
      if (entry.status === "resolved" && entry.result && typeof entry.result.dispose === "function") {
        entry.result.dispose();
      }
    }

    cache.clear();
  }

  // return cache metrics
  function stats() {
    let cached = 0;
    let inFlight = 0;

    for (const entry of cache.values()) {
      if (entry.status === "resolved") cached += 1;
      else if (entry.status === "inflight") inFlight += 1;
    }

    return { cached, inFlight };
  }

  const api = {     // public control surface
    load,           // deduplicated loader primitive
    loadTexture,    // fetch + decode + upload texture
    loadJson,       // fetch + parse JSON
    loadBinary,     // fetch + return ArrayBuffer
    release,        // evict and dispose a cached entry (key or handle)
    releaseTexture, // release a texture by url + sampler options
    dispose,        // abort in-flight and dispose all
    stats,          // return cache metrics
  };

  return finishApi(api, options.signal);

}

defineFactory(createAssets, {
  name:    "assets",
  tier:    "service",
  summary: "refcounted, deduplicated loading of textures, json and binaries",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "uploads decoded textures"
    },
    fetch: {
      kind: "hook",
      doc: "fetch implementation"
    },
    createImageBitmap: {
      kind: "hook",
      doc: "image decoder"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "load",
    "loadTexture",
    "loadJson",
    "loadBinary",
    "release",
    "releaseTexture",
    "dispose",
    "stats"
  ],
  values: [
    "disposed"
  ]
});