// urlstat is the shareable-state service; a few typed values live in the query string so a link reopens the same view
// owns the typed view of its keys and the coalesced history writes; params it does not own pass through untouched

// CONTRACT: createUrlState(options) -> { get, set, values, flush, onChange, stats, onReport, reports, dispose, disposed }

// INVARIANTS
// a listener that throws is isolated, so the others still run, and reported as callback
// defaults declare every owned key and its type: number, boolean, string, or an array of numbers written comma-joined
// a malformed or missing param reads as its default; a value equal to its default is left out of the url
// set(patch) updates now and writes the url once per microtask (replaceState, or pushState when asked to push)
// popstate re-reads the url and fires onChange with { values, source: "history" }; set fires it with source "set"
// unknown keys never enter values and are never removed from the url
// set validates every key before changing any; null or undefined resets a key to its default

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// parse one param against its default's type
function parse(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof fallback === "number") { const n = Number(raw); return raw !== "" && Number.isFinite(n) ? n : fallback; }
  if (typeof fallback === "boolean") return raw === "1" || raw === "true" ? true : raw === "0" || raw === "false" ? false : fallback;

  if (Array.isArray(fallback)) {
    const parts = raw.split(",").map(Number);
    return parts.length === fallback.length && parts.every(Number.isFinite) ? parts : fallback;
  }

  return raw;
}

// write one value as a param string
function format(value) {
  if (typeof value === "boolean") return value ? "1" : "0";
  if (Array.isArray(value)) return value.map((n) => +Number(n).toFixed(4)).join(",");
  if (typeof value === "number") return String(+value.toFixed(6));
  return String(value);
}

// whether a value equals its default
function same(a, b) {
  return Array.isArray(a) ? Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]) : a === b;
}

// create typed url state over a window
export function createUrlState(options) {

  options ??= {};

  const report = reporter("urlstat");
  const view = options.window ?? (typeof window !== "undefined" ? window : null);
  if (!view?.location || !view?.history) throw new TypeError("a window with location and history is required");

  const defaults = options.defaults ?? {};
  if (typeof defaults !== "object" || Object.keys(defaults).length === 0) throw new TypeError("defaults must declare at least one key");

  const listeners = new Set();

  let values = read();
  let pending = false;
  let pendingPush = false;
  let writes = 0;

  // typed values from the current url
  function read() {
    const params = new URLSearchParams(view.location.search);
    const out = {};
    for (const [key, fallback] of Object.entries(defaults)) out[key] = parse(params.get(key), Array.isArray(fallback) ? [...fallback] : fallback);
    return out;
  }

  // notify listeners
  function emit(source) {
    const event = { values: { ...values }, source };
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) { report.error("callback", error, { source }); }
    }
  }

  // a copy for arrays, so changing it never changes the state behind set()'s back
  const copyOf = (v) => (Array.isArray(v) ? [...v] : v);

  // read one typed value -> value
  function get(key) {
    if (!(key in defaults)) throw new RangeError("unknown url key: " + key);
    return copyOf(values[key]);
  }

  // update values and schedule one url write
  function set(patch, setOptions) {
    const push = setOptions?.push ?? false;
    const entries = Object.entries(patch ?? {});

    for (const [key] of entries) if (!(key in defaults)) throw new RangeError("unknown url key: " + key);

    for (const [key, value] of entries) {
      const fallback = Array.isArray(defaults[key]) ? [...defaults[key]] : defaults[key];
      values[key] = value == null ? fallback : parse(format(value), fallback);
    }

    pendingPush = pendingPush || push;

    if (!pending) {
      pending = true;
      queueMicrotask(flush);
    }

    emit("set");
  }

  // write the url now
  function flush() {
    if (!pending) return;

    pending = false;

    const params = new URLSearchParams(view.location.search);

    for (const [key, fallback] of Object.entries(defaults)) {
      if (same(values[key], fallback)) params.delete(key);
      else params.set(key, format(values[key]));
    }

    const query = params.toString();
    const url = view.location.pathname + (query ? "?" + query : "") + (view.location.hash ?? "");

    if (pendingPush) view.history.pushState(null, "", url);
    else view.history.replaceState(view.history.state ?? null, "", url);

    pendingPush = false;
    writes += 1;
  }

  // re-read after back and forward
  function onPopState() {
    // a queued write would overwrite the url history just restored
    pending = false;
    pendingPush = false;
    values = read();
    emit("history");
  }

  view.addEventListener?.("popstate", onPopState);

  // subscribe to changes; returns an unsubscribe -> () => void
  function onChange(callback) {
    if (typeof callback !== "function") throw new TypeError("onChange needs a function");
    listeners.add(callback);
    return () => listeners.delete(callback);
  }

  // report keys and writes
  function stats() {
    return { keys: Object.keys(defaults).length, writes, pending };
  }

  // stop following history
  function dispose() {
    flush();
    view.removeEventListener?.("popstate", onPopState);
    listeners.clear();
  }

  const api = {
    get,      // one typed value
    set,      // update values

    // every typed value, copied
    get values() { return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, copyOf(v)])); },
    flush,    // write the url now
    onChange, // subscribe to changes
    stats,    // keys and writes
    dispose,  // stop following history
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createUrlState, {
  name:    "urlstat",
  tier:    "service",
  summary: "typed values in the query string so a link reopens the same view",
  options: {
    window: {
      kind: "value",
      type: "Window",
      doc: "location, history and popstate; default globalThis.window"
    },
    defaults: {
      kind: "value",
      type: "object",
      doc: "owned keys and their typed defaults"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "onReport",
    "get",
    "set",
    "flush",
    "onChange",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "values",
    "disposed"
  ],
  events: [
    "change"
  ],
  reports: [
    "callback"
  ]
});