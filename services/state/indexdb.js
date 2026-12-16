// indexdb is the IndexedDB backend for storage: one object store behind the async raw interface
// owns opening the database lazily, one transaction per request, and closing it

// CONTRACT: createIndexedDBBackend(options) -> { getItem, setItem, removeItem, keys, clear, close }

// INVARIANTS
// construction never blocks: the database opens on the first request
// a failed open is forgotten, so the next request retries
// it throws at creation when no indexedDB exists and none is given
// close waits for a pending open; a database that never opened has nothing to close

// open one IndexedDB database and return a key/value object store
function openDatabase(indexedDB, dbName, storeName) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexeddb open failed"));
  });
}

// wrap IndexedDB in the async raw backend interface
export function createIndexedDBBackend(options) {

  options ??= {};

  const idb = options.indexedDB ?? (typeof indexedDB !== "undefined" ? indexedDB : null);
  if (!idb) throw new TypeError("indexedDB backend unavailable");
  const dbName = options.dbName ?? "inercia";
  const storeName = options.storeName ?? "kv";

  let dbPromise = null;

  // open lazily so construction never blocks
  function open() {
    // a failed open is forgotten so the next call retries
    if (!dbPromise) dbPromise = openDatabase(idb, dbName, storeName).catch((e) => { dbPromise = null; throw e; });
    return dbPromise;
  }

  // run a request inside a transaction and resolve with its result
  async function request(mode, run) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = run(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("indexeddb request failed"));
      tx.onabort = () => reject(tx.error ?? new Error("indexeddb transaction aborted"));
    });
  }

  // the raw value of a key, or null
  async function getItem(k) {
    const value = await request("readonly", (store) => store.get(k));
    return value === undefined ? null : value;
  }

  // close the database once any pending open settles
  async function close() {
    if (!dbPromise) return;
    const pending = dbPromise;
    dbPromise = null;

    // a database that never opened has nothing to close
    let db = null;
    try { db = await pending; } catch { return; }
    db.close();
  }

  const api = {
    getItem,                                                                      // the raw value, or null
    setItem: async (k, v) => { await request("readwrite", (s) => s.put(v, k)); }, // store a raw value
    removeItem: async (k) => { await request("readwrite", (s) => s.delete(k)); }, // forget a key
    keys: () => request("readonly", (s) => s.getAllKeys()),                       // every key in the store
    clear: async () => { await request("readwrite", (s) => s.clear()); },         // empty the store
    close,                                                                        // close the database
  };

  return api;

}