// store is the reactive game-state store; holds flags/counters/values with change notifications
// owns the value map and per-key plus global subscriptions

// CONTRACT: createStore(options) -> { get, set, add, replace, has, keys, size, clear, subscribe, onChange, onTrace,
//   snapshot, restore, onReport, reports, dispose, data }

// INVARIANTS
// a listener that throws is isolated, so the others still run, and reported as callback with its key
// set notifies only when the value actually changes (Object.is)
// add writes only when the key is absent and returns whether it wrote
// replace writes only when the key exists and returns whether it wrote
// subscribe(key, fn) accepts "*" for every change; onChange(fn) is the same as subscribe("*", fn)
// listeners are copied before dispatch so subscribing or unsubscribing during a callback is safe
// a throwing listener never blocks other listeners
// snapshot() is a plain copy; restore(snap) replaces every key unless { merge: true }, emitting undefined for removals
// restore replaces all contents by default; { merge: true } keeps existing keys
// clear notifies removals with value === undefined
// dispose clears data and listeners and is idempotent
// reactive game-state store over a Map; initial may be a plain object or a Map
// subscribe(key, fn) receives (value, previous); subscribe("*", fn) and onChange(fn) receive (key, value, previous)
// onTrace(fn) hears { snapshot } at once, then { key, value, previous } per change, or { key, removed: true, previous }

// notify one key's listeners and then the wildcard listeners
import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// notify one key's listeners and the wildcard listeners
function emit(listeners, key, value, previous, report) {
  const scoped = listeners.get(key);
  if (scoped) for (const fn of [...scoped]) { try { fn(value, previous); } catch (error) { report.error("callback", error, { key }); } }
  const all = listeners.get("*");
  if (all) for (const fn of [...all]) { try { fn(key, value, previous); } catch (error) { report.error("callback", error, { key }); } }
}

// create the reactive game-state store
export function createStore(options) {

  options ??= {};

  const report = reporter("store");
  const initial = options.initial ?? {};
  const data = new Map(initial instanceof Map ? initial : Object.entries(initial));
  const listeners = new Map();                                                      // key -> Set of fn
  const tracers = new Set();                                                        // trace listeners

  // tell the listeners of one change, then the trace listeners
  function changed(key, value, previous, removed) {
    emit(listeners, key, value, previous, report);
    if (!tracers.size) return;

    const record = removed ? { key, removed: true, previous } : { key, value, previous };
    for (const fn of [...tracers]) { try { fn(record); } catch (error) { report.error("callback", error, { key, hook: "onTrace" }); } }
  }

  // read a value, or a fallback when the key is absent -> value
  function get(key, fallback) {
    return data.has(key) ? data.get(key) : fallback;
  }

  // write a value and notify when it changed -> boolean
  function set(key, value) {
    const previous = data.get(key);
    if (data.has(key) && Object.is(previous, value)) return false;
    data.set(key, value);
    changed(key, value, previous, false);
    return true;
  }

  // write only when the key is absent -> boolean
  function add(key, value) {
    if (data.has(key)) return false;
    return set(key, value);
  }

  // write only when the key already exists -> boolean
  function replace(key, value) {
    if (!data.has(key)) return false;
    return set(key, value);
  }

  // report whether a key exists -> boolean
  function has(key) {
    return data.has(key);
  }

  // return all keys -> string[]
  function keys() {
    return [...data.keys()];
  }

  // return the number of keys -> number
  function size() {
    return data.size;
  }

  // remove every key and notify removals
  function clear() {
    const removed = [...data.keys()];
    for (const key of removed) {
      const previous = data.get(key);
      data.delete(key);
      changed(key, undefined, previous, true);
    }
  }

  // subscribe to one key, or "*" for every change -> () => void
  function subscribe(key, fn) {
    if (typeof fn !== "function") throw new TypeError("listener must be a function");
    if (!listeners.has(key)) listeners.set(key, new Set());

    listeners.get(key).add(fn);

    return () => {
      const setOf = listeners.get(key);
      if (!setOf) return;
      setOf.delete(fn);
      if (setOf.size === 0) listeners.delete(key);
    };
  }

  // subscribe to every change -> () => void
  function onChange(fn) {
    return subscribe("*", fn);
  }

  // hear the whole store at once, then every change, for inspection tools -> () => void
  function onTrace(fn) {
    if (typeof fn !== "function") throw new TypeError("onTrace needs a listener function");

    tracers.add(fn);
    try { fn({ snapshot: snapshot() }); } catch (error) { report.error("callback", error, { hook: "onTrace" }); }

    return () => tracers.delete(fn);
  }

  // return a plain copy of all values -> { [key]: value }
  function snapshot() {
    return Object.fromEntries(data.entries());
  }

  // apply a snapshot; replaces all contents unless merge is requested
  function restore(snap, restoreOptions = {}) {
    restoreOptions ??= {};

    const next = snap instanceof Map ? Object.fromEntries(snap.entries()) : (snap ?? {});

    if (!restoreOptions.merge) {
      const keep = new Set(Object.keys(next));
      for (const key of [...data.keys()]) {
        if (!keep.has(key)) {
          const previous = data.get(key);
          data.delete(key);
          changed(key, undefined, previous, true);
        }
      }
    }

    for (const [key, value] of Object.entries(next)) set(key, value);
  }

  // clear data and listeners
  function dispose() {
    listeners.clear();
    tracers.clear();
    data.clear();
  }

  // return key and listener counts
  function stats() {
    let total = 0;
    for (const set of listeners.values()) total += set.size;
    return { keys: data.size, listeners: total };
  }

  const api = {
    get,       // read a value with an optional fallback
    set,       // write a value and notify
    add,       // write only if absent
    replace,   // write only if present
    has,       // report whether a key exists
    keys,      // return all keys
    size,      // return the key count
    clear,     // remove every key
    subscribe, // subscribe to one key or "*"
    onChange,  // subscribe to every change
    onTrace,   // hear the whole store, then every change
    snapshot,  // return a plain copy
    restore,   // apply a snapshot
    dispose,   // release data and listeners
    data,      // raw backing map (read-only by convention)
    stats,     // key and listener counts
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createStore, {
  name:    "store",
  tier:    "service",
  summary: "reactive key-value game state over a map",
  options: {
    initial: {
      kind: "value",
      type: "object|Map",
      doc: "starting keys"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "onReport",
    "get",
    "set",
    "add",
    "replace",
    "has",
    "keys",
    "size",
    "clear",
    "subscribe",
    "onChange",
    "onTrace",
    "snapshot",
    "restore",
    "dispose",
    "stats"
  ],
  values: [
    "reports",
    "data",
    "disposed"
  ],
  events: [
    "change"
  ],
  reports: [
    "callback"
  ]
});