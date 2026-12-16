// events is the pub/sub event bus; decoupled cross-system signaling
// owns listener maps, re-entrancy safety, and disposal

// CONTRACT: createEvents(options) -> { on, once, emit, clear, onReport, reports, dispose, stats }

// INVARIANTS
// on and once return an unsubscribe function
// once removes its entry before invoking it
// emit snapshots listeners so add/remove during emit is safe
// a throwing listener never blocks the others: it is reported as callback with its event type, and onError still receives it
// an onError that throws is reported as hook and never escapes emit
// recursion beyond 64 nested emits throws an EVENT_RECURSION error; the depth counter is restored with try/finally
// clear(type) clears one type; clear() clears all
// dispose makes emit a no-op and clears listeners

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create the event bus
export function createEvents(options) {

  options ??= {};

  const report = reporter("events");
  const listeners = new Map();       // type -> Set of { fn, once }
  const MAX_DEPTH = 64;

  let disposed = false;
  let emitDepth = 0;

  // subscribe a persistent listener and return an unsubscribe -> () => void
  function on(type, fn) {
    if (typeof fn !== "function") throw new TypeError("on needs a listener function");
    if (disposed) return () => {};
    if (!listeners.has(type)) listeners.set(type, new Set());

    const entry = { fn, once: false };
    listeners.get(type).add(entry);

    return () => {
      const set = listeners.get(type);
      if (set) { set.delete(entry); if (set.size === 0) listeners.delete(type); }
    };
  }

  // subscribe a one-shot listener and return an unsubscribe -> () => void
  function once(type, fn) {
    if (typeof fn !== "function") throw new TypeError("once needs a listener function");
    if (disposed) return () => {};
    if (!listeners.has(type)) listeners.set(type, new Set());

    const entry = { fn, once: true };
    listeners.get(type).add(entry);

    return () => {
      const set = listeners.get(type);
      if (set) { set.delete(entry); if (set.size === 0) listeners.delete(type); }
    };
  }

  // deliver one payload to every listener registered for a type
  function emit(type, payload) {
    if (disposed) return;

    const set = listeners.get(type);
    if (!set || set.size === 0) return; // zero-alloc fast path

    // recursion past MAX_DEPTH throws
    if (emitDepth >= MAX_DEPTH) {
      const error = new Error("event recursion depth exceeded");
      error.code = "EVENT_RECURSION";
      throw error;
    }

    // each listener in turn; a throwing one is reported, recursion passes through
    emitDepth++;

    try {
      // snapshot to allow mutation during emit
      const snapshot = [...set];

      for (const entry of snapshot) {
        if (!set.has(entry)) continue;
        if (entry.once) set.delete(entry);

        try { entry.fn(payload); } catch (e) {
          if (e && e.code === "EVENT_RECURSION") throw e;
          report.error("callback", e, { type });

          if (typeof options.onError === "function") {
            try { options.onError(e, { type, payload }); } catch (hookError) { report.error("hook", hookError, { hook: "onError", type }); }
          }
        }
      }

      if (set.size === 0 && listeners.get(type) === set) listeners.delete(type);
    } finally {
      emitDepth--;
    }
  }

  // clear one type, or every type when omitted
  function clear(type) {
    if (type === undefined) listeners.clear();
    else listeners.delete(type);
  }

  // stop delivery and drop every listener
  function dispose() {
    disposed = true;
    listeners.clear();
  }

  // return listener and type counts
  function stats() {
    let total = 0;
    for (const s of listeners.values()) total += s.size;
    return { types: listeners.size, listeners: total };
  }

  const api = { on, once, emit, clear, dispose, stats };
  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createEvents, {
  name:    "events",
  tier:    "service",
  summary: "synchronous pub/sub bus with safe dispatch and recursion limits",
  options: {
    onError: {
      kind: "hook",
      doc: "receives errors thrown by listeners"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "onReport",
    "on",
    "once",
    "emit",
    "clear",
    "dispose",
    "stats"
  ],
  values: [
    "reports",
    "disposed"
  ],
  reports: [
    "callback",
    "hook"
  ]
});