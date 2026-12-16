// lifecyc is the page lifecycle service; visibility, focus, bfcache, freeze and network as one state
// owns the page listeners and the derived state; pausing is delegated to the orchestrator it is given

// CONTRACT: createLifecycle(options) -> { state, online, focused, onChange, stats, onReport, reports, dispose, disposed }

// INVARIANTS
// a listener that throws is isolated, so the others still run, and reported as callback; onTerminate too
// state is "active" (visible and focused), "passive" (visible, unfocused), "hidden", "frozen" or "terminated"
// hidden or frozen pauses the given orchestrator; returning to active or passive resumes it, but only if lifecycle paused it
// pagehide with persisted false is terminated: onTerminate runs once, and disposeOnTerminate disposes the loop
// pagehide with persisted true is frozen (the page enters the bfcache); pageshow with persisted true returns from it
// online follows navigator.onLine and the online/offline events; it never changes state
// onChange(callback) fires with { state, previous, online, focused } on each change; a throwing callback is isolated
// background tabs are hidden, so a tab behind another stops simulating

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create a lifecycle tracker over a window and document
export function createLifecycle(options) {

  options ??= {};

  const report = reporter("lifecyc");
  const view = options.window ?? (typeof window !== "undefined" ? window : null);
  const doc = options.document ?? view?.document ?? (typeof document !== "undefined" ? document : null);
  if (!view || !doc) throw new TypeError("a window and document are required");

  const orchestrator = options.orchestrator ?? null;
  const disposeOnTerminate = options.disposeOnTerminate ?? true;
  const listeners = new Set();
  const nav = options.navigator ?? view.navigator ?? null;

  // the page flags, and the state they imply
  let online = nav?.onLine ?? true;
  let focused = typeof doc.hasFocus === "function" ? doc.hasFocus() : true;
  let frozen = false;
  let terminated = false;
  let state = derive();
  let pausedByUs = false;
  let changes = 0;

  // the state the current flags imply
  function derive() {
    if (terminated) return "terminated";
    if (frozen) return "frozen";
    if (doc.visibilityState === "hidden" || doc.hidden === true) return "hidden";
    return focused ? "active" : "passive";
  }

  // recompute state, drive the orchestrator, and notify
  function refresh() {
    const previous = state;

    state = derive();

    if (state === previous) return;

    changes += 1;

    if (orchestrator) {
      if ((state === "hidden" || state === "frozen") && !pausedByUs) {
        orchestrator.pause();
        pausedByUs = true;
      } else if ((state === "active" || state === "passive") && pausedByUs) {
        orchestrator.resume();
        pausedByUs = false;
      }
    }

    if (state === "terminated") {
      try { options.onTerminate?.(); } catch (error) { report.error("callback", error, { hook: "onTerminate" }); }
      if (orchestrator && disposeOnTerminate) orchestrator.dispose();
    }

    notify(previous);
  }

  // tell every listener about a change
  function notify(previous) {
    const event = { state, previous, online, focused };
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) { report.error("callback", error, { state }); }
    }
  }

  // page events, each one flag change then a refresh
  const handlers = {
    visibilitychange: [doc, () => refresh()],                                      // shown or hidden
    focus: [view, () => { focused = true; refresh(); }],                           // window focused
    blur: [view, () => { focused = false; refresh(); }],                           // window lost focus
    freeze: [doc, () => { frozen = true; refresh(); }],                            // tab frozen
    resume: [doc, () => { frozen = false; refresh(); }],                           // tab thawed
    pagehide: [view, (e) => { if (e?.persisted) frozen = true; else terminated = true; refresh(); }], // bfcache or discard
    pageshow: [view, (e) => { if (e?.persisted) { frozen = false; refresh(); } }], // back from bfcache
    online: [view, () => { online = true; notify(state); }],                       // network back
    offline: [view, () => { online = false; notify(state); }],                     // network gone
  };

  for (const [type, [target, handler]] of Object.entries(handlers)) target.addEventListener?.(type, handler);

  // subscribe to changes; returns an unsubscribe -> () => void
  function onChange(callback) {
    if (typeof callback !== "function") throw new TypeError("onChange needs a function");
    listeners.add(callback);
    return () => listeners.delete(callback);
  }

  // report state and change count
  function stats() {
    return { state, online, focused, changes, pausedByUs };
  }

  // remove every listener
  function dispose() {
    for (const [type, [target, handler]] of Object.entries(handlers)) target.removeEventListener?.(type, handler);
    listeners.clear();
  }

  const api = {
    get state() { return state; },     // active, passive, hidden, frozen or terminated
    get online() { return online; },   // network reachability as the browser reports it
    get focused() { return focused; }, // window focus
    onChange,                          // subscribe to changes
    stats,                             // state report
    dispose,                           // remove listeners
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createLifecycle, {
  name:    "lifecyc",
  tier:    "service",
  summary: "one page state from visibility, focus, bfcache, freeze and network events, pausing the loop while hidden",
  options: {
    window: {
      kind: "value",
      type: "Window",
      doc: "event source for focus, pagehide and network; default globalThis.window"
    },
    document: {
      kind: "value",
      type: "Document",
      doc: "event source for visibility and freeze; default window.document"
    },
    navigator: {
      kind: "value",
      type: "Navigator",
      doc: "initial online flag; default window.navigator"
    },
    orchestrator: {
      kind: "capability",
      of: "orchstr",
      doc: "paused while hidden or frozen, disposed on terminate"
    },
    onTerminate: {
      kind: "hook",
      doc: "() runs once when the page is discarded"
    },
    disposeOnTerminate: {
      kind: "value",
      type: "boolean",
      default: true,
      doc: "dispose the orchestrator on terminate"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "onReport",
    "onChange",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "state",
    "online",
    "focused",
    "disposed"
  ],
  events: [
    "change"
  ],
  reports: [
    "callback"
  ]
});