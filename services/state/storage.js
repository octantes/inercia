// storage is the persistence service; namespaced async key/value over localStorage, IndexedDB, or memory
// owns serialization, namespacing, and backend choice

// CONTRACT: createStorage(options) -> { get, set, remove, has, clear, keys, size, dispose }

// INVARIANTS
// closing a backend at dispose may fail; that is expected cleanup and stays silent
// all public storage methods are async
// get returns undefined for a missing key; a corrupt value is returned as the raw string
// set JSON-encodes values and throws for values JSON cannot represent
// keys returns unprefixed keys in the storage namespace only
// clear removes only keys in the namespace
// the local, indexeddb and memory backends share one async interface: getItem, setItem, removeItem, keys, clear, close
// dispose closes the backend when it exposes close()
// backend selection defaults to localStorage when present, then IndexedDB, otherwise throws

import { defineFactory, finishApi } from "../../control/factory.js";
import { createLocalStorageBackend } from "./local.js";
import { createIndexedDBBackend } from "./indexdb.js";
import { createMemoryBackend } from "./memory.js";

// resolve the namespace prefix from options
function prefixOf(options) {
  return options.prefix ?? "inercia:";
}

// resolve a backend name or object into the raw backend interface
function resolveBackend(options) {
  const backend = options.backend;
  if (backend && typeof backend === "object") return backend;
  if (backend === "local" || backend === "localStorage") return createLocalStorageBackend(options);
  if (backend === "idb" || backend === "indexedDB" || backend === "indexeddb") return createIndexedDBBackend(options);
  if (backend === "memory") return createMemoryBackend(options);
  if (typeof localStorage !== "undefined") return createLocalStorageBackend(options);
  if (typeof indexedDB !== "undefined") return createIndexedDBBackend(options);

  throw new TypeError("storage backend unavailable");
}

// collect raw backend keys from either async keys() or the localStorage shape
async function rawKeys(backend) {
  if (typeof backend.keys === "function") return await backend.keys();

  if (typeof backend.length === "number" && typeof backend.key === "function") {
    const out = [];

    for (let i = 0; i < backend.length; i++) {
      const k = backend.key(i);
      if (k != null) out.push(k);
    }

    return out;
  }

  return [];
}

// create the namespaced key/value storage service
export function createStorage(options) {

  options ??= {};

  const prefix = prefixOf(options);
  const backend = resolveBackend(options);

  // apply the namespace to a key
  function key(k) {
    return prefix + k;
  }

  // read and decode a value -> Promise<value>
  async function get(k) {
    const raw = await backend.getItem(key(k));
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw !== "string") return raw;
    try { return JSON.parse(raw); } catch { return raw; }
  }

  // encode and write a value
  async function set(k, v) {
    const encoded = JSON.stringify(v);
    if (encoded === undefined) throw new TypeError("storage value is not JSON-serializable");
    await backend.setItem(key(k), encoded);
  }

  // remove one key
  async function remove(k) {
    await backend.removeItem(key(k));
  }

  // report whether a key exists -> Promise<boolean>
  async function has(k) {
    const raw = await backend.getItem(key(k));
    return raw !== null && raw !== undefined;
  }

  // remove every key in the namespace
  async function clear() {
    const keys = await rawKeys(backend);
    for (const raw of keys) {
      if (raw.startsWith(prefix)) await backend.removeItem(raw);
    }
  }

  // return every unprefixed key in the namespace -> Promise<string[]>
  async function keys() {
    const raw = await rawKeys(backend);
    return raw.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }

  // return the number of keys in the namespace -> Promise<number>
  async function size() {
    return (await keys()).length;
  }

  // close the backend if it supports it
  function dispose() {
    if (typeof backend.close === "function") {
      // close may be async; its failure is not the caller's problem at dispose time
      try { backend.close()?.catch?.(() => {}); } catch {}
    }
  }

  // return the namespace prefix
  function stats() {
    return { prefix };
  }

  const api = {
    get,     // read and decode a value
    set,     // encode and write a value
    remove,  // remove one key
    has,     // report whether a key exists
    clear,   // remove every namespaced key
    keys,    // return namespaced keys
    size,    // return the namespaced key count
    dispose, // close the backend
    stats,   // namespace prefix
  };

  return finishApi(api, options.signal);

}

defineFactory(createStorage, {
  name:    "storage",
  tier:    "service",
  summary: "async namespaced json storage over localstorage, indexeddb or memory",
  options: {
    backend: {
      kind: "value",
      type: "string|object",
      doc: "local, idb, memory or a backend object"
    },
    prefix: {
      kind: "value",
      type: "string",
      doc: "namespace prefix"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "get",
    "set",
    "remove",
    "has",
    "clear",
    "keys",
    "size",
    "dispose",
    "stats"
  ],
  values: [
    "disposed"
  ]
});