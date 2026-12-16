// local is the localStorage backend for storage: the browser's synchronous key/value store behind the async raw interface
// owns adapting localStorage (or options.storage) and listing its keys

// CONTRACT: createLocalStorageBackend(options) -> { getItem, setItem, removeItem, keys, clear, close }

// INVARIANTS
// every method is async, even though localStorage is not
// it throws at creation when no localStorage exists and none is given
// clear empties the whole store; storage keeps clear inside its namespace by removing keys one by one

// wrap the synchronous localStorage API in the async raw backend interface
export function createLocalStorageBackend(options) {

  options ??= {};

  const ls = options.storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!ls) throw new TypeError("localStorage backend unavailable");

  // every key the store holds
  async function keys() {
    const out = [];

    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k != null) out.push(k);
    }

    return out;
  }

  const api = {
    getItem: async (k) => ls.getItem(k),       // the raw value, or null
    setItem: async (k, v) => ls.setItem(k, v), // store a raw value
    removeItem: async (k) => ls.removeItem(k), // forget a key
    keys,                                      // every key the store holds
    clear: async () => ls.clear(),             // empty the whole store
    close: async () => {},                     // nothing to release
  };

  return api;

}