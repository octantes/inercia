// memory is the in-memory backend for storage: a Map behind the async raw interface, for tests and headless use
// owns its map (or options.map, shared with the caller)

// CONTRACT: createMemoryBackend(options) -> { getItem, setItem, removeItem, keys, clear, close }

// INVARIANTS
// a missing key reads null, like localStorage
// nothing outlives the map

// in-memory backend for tests and headless use
export function createMemoryBackend(options) {

  options ??= {};

  const mem = options.map ?? new Map();
  const api = {
    getItem: async (k) => (mem.has(k) ? mem.get(k) : null), // the raw value, or null
    setItem: async (k, v) => { mem.set(k, v); },            // store a raw value
    removeItem: async (k) => { mem.delete(k); },            // forget a key
    keys: async () => [...mem.keys()],                      // every key the map holds
    clear: async () => { mem.clear(); },                    // empty the map
    close: async () => {},                                  // nothing to release
  };

  return api;

}