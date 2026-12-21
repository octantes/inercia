// monitor is where the engine is inspected: it measures every source's stats(), hears every report, lists toggles
// owns the source list, the diagnostic history and counts, the debug toggles, and the snapshots built from them
// it never keeps a counter of its own about a source

// CONTRACT: createMonitor({ ticks?, expose?, signal? }?) -> { add, source, remove, metrics, diagnostics, counts,
//   onDiagnostic, onTrace, report, addToggle, setTicks, setDebug, setOption, addOption, settings, exportOptions,
//   applyOptions, inspect, stats, dispose, disposed }

// RETURNS: inspect() -> { metrics, diagnostics, counts, debug: [{ name, doc, on }], options: [{ source, key, value, doc,
//   type, min, max, step, unit, group, values, setting }] }

// INVARIANTS
// a source that fails to unsubscribe, or whose earlier reports can't be read, is dropped; expected and silent
// the monitor's own failures (source, stats, option, debug) arrive in its diagnostics, from source monitor
// three views of one engine: metrics (pulled from stats() when asked), diagnostics (pushed by reports), debug toggles
// add(name, api) takes what the api offers: stats() makes a metric source, onReport a diagnostic one (with its backlog)
// metrics() is one namespaced snapshot { [name]: stats }, built on the spot
// a source whose stats() throws is left out, counted in sourceErrors and reported once
// a diagnostic is a report stamped with t, frame and step (options.ticks) and seq, its arrival order
// the last 200 diagnostics are kept, counted by source and by kind
// diagnostic deliveries go through the engine's relay: a listener that reports never re-enters the monitor
// a throwing diagnostic listener is isolated and counted; nothing a source or listener does throws out
// options lists every live option of every source whose factory declares them and whose api has getOptions
// setOption goes through the api's own setOptions
// source(name) hands out the api added under that name, so a tool in the page acts through the api itself, never around it
// onTrace hears { source, trace } from every source whose api offers onTrace, the ones added later included
// a source's traces are followed only while someone listens, since a source may build them only then
// debug toggles are registered by name with a get and a set; setDebug never throws, a failing toggle is reported as debug
// a game adds its own options (addOption) beside the factories'; settings() lists the ones a player changes
// setting: true marks an option a player would change (render scale, volume), not one a developer tunes (walk speed)
// addOption(source, key, { get, set, ... }) adds a game's own; settings() lists the player's
// exportOptions({ settings }) is { source: { key: value } }; applyOptions(stored) sets them back, reporting what was refused
// inspect() is plain json-safe data, enough to build a debug panel or a settings menu
// disposing unsubscribes from every source and keeps nothing
// every monitor is on the inspection hook, globalThis[Symbol.for("inercia.inspect")] = { monitors, listeners }
// a tool in the page finds monitors there; whoever comes first makes the hook, and nothing else is shared
// a hook listener hears each monitor as it appears, through the relay; expose: false keeps one off the hook

import { defineFactory, finishApi, reporter, manifestOf, relay, relayStats } from "./factory.js";

const KEEP = 200;                            // diagnostics kept
const REPORT = Symbol.for("inercia.report"); // where finishApi keeps an api's report
const HOOK = Symbol.for("inercia.inspect");  // where monitors meet the tools that inspect them

// monotonic milliseconds
const now = () => { try { return performance.now(); } catch { return Date.now(); } };

// create the monitor
export function createMonitor(options) {

  options ??= {};

  let ticks = typeof options.ticks === "function" ? options.ticks : null;

  const own = reporter("monitor");

  // sources and what they said
  const sources = new Map();     // name -> { api, off }
  const history = [];            // recent diagnostics
  const bySource = {};           // source -> { kind -> count }
  const statsFailed = new Set(); // sources already reported for a throwing stats()

  // what tools hook into
  const listeners = new Set();
  const tracers = new Set();     // onTrace listeners
  const toggles = new Map();     // name -> { get, set, doc }
  const added = new Map();       // source.key -> a game's own option

  // counters
  let sequence = 0;              // arrival order of diagnostics
  let sourceErrors = 0;          // stats() calls that threw
  let dropped = 0;               // listener failures
  let disposed = false;

  // take one report record into the history and deliver it
  function receive(record) {
    if (disposed) return;

    let at = null;

    try { at = ticks ? ticks() : null; } catch { at = null; }

    const entry = { ...record, t: Number.isFinite(record?.t) ? record.t : now(), frame: at?.frame ?? null, step: at?.step ?? null, seq: ++sequence };
    history.push(entry);

    if (history.length > KEEP) history.shift();

    const counts = (bySource[entry.source] ??= {});
    counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;

    const heard = [...listeners];

    relay(() => {
      for (const fn of heard) {
        try { fn(entry); } catch { dropped += 1; }
      }
    });
  }

  own.on(receive);

  // register what an api offers under a name; returns the name -> string
  function add(name, api) {
    if (typeof name !== "string" || name === "") throw new TypeError("a monitor source needs a name");
    if (!api || (typeof api !== "object" && typeof api !== "function")) throw new TypeError("a monitor source must be an api");
    remove(name);
    let off = null;

    // what the source reported before anyone listened is taken in first, so a boot-time fallback is not lost
    try { for (const record of api.reports ?? []) receive(record); } catch { /* a source without readable reports has none to take in */ }

    if (typeof api.onReport === "function") {
      try { off = api.onReport(receive); } catch (error) { own.error("source", error, { source: name }); }
    }

    sources.set(name, { api, off, offTrace: tracers.size ? follow(name, api) : null });
    return name;
  }

  // hear one source's traces for every trace listener -> unsubscribe | null
  function follow(name, api) {
    if (typeof api.onTrace !== "function") return null;

    try {
      return api.onTrace((trace) => {
        const heard = [...tracers];
        relay(() => {
          for (const fn of heard) {
            try { fn({ source: name, trace }); } catch { dropped += 1; }
          }
        });
      });
    } catch (error) {
      own.error("source", error, { source: name });
      return null;
    }
  }

  // a source's api by the name it was added under, for a tool in the page to act on -> api | null
  function source(name) {
    return sources.get(name)?.api ?? null;
  }

  // forget a source and stop hearing it -> boolean
  function remove(name) {
    const entry = sources.get(name);
    if (!entry) return false;
    try { entry.off?.(); } catch { /* a source that fails to unsubscribe is gone either way */ }
    try { entry.offTrace?.(); } catch { /* the same for its traces */ }

    sources.delete(name);
    statsFailed.delete(name);

    return true;
  }

  // one namespaced snapshot of every metric source, built now -> { [source]: stats }
  function metrics() {
    const out = {};

    for (const [name, { api }] of sources) {
      if (typeof api.stats !== "function") continue;
      try {
        out[name] = plain(api.stats());
      } catch (error) {
        sourceErrors += 1;
        if (!statsFailed.has(name)) { statsFailed.add(name); own.error("stats", error, { source: name }); }
      }
    }

    return out;
  }

  // the factory manifest behind a source, through its report
  function manifestFor(api) {
    const source = api[REPORT]?.source;
    return source ? manifestOf(source) : null;
  }

  // every live option of every source that can be tuned
  function liveOptions() {
    const out = [];

    // the live options each source's manifest declares, with their values
    for (const [name, { api }] of sources) {
      if (typeof api.getOptions !== "function" || typeof api.setOptions !== "function") continue;

      const manifest = manifestFor(api);
      if (!manifest) continue;

      let values = {};

      try { values = api.getOptions() ?? {}; } catch (error) { own.error("stats", error, { source: name, call: "getOptions" }); continue; }

      for (const [key, o] of Object.entries(manifest.options)) {
        if (!o.live) continue;
        out.push(plain({ source: name, key, value: values[key] ?? null, doc: o.doc, type: o.type, min: o.min,
          max: o.max, step: o.step, unit: o.unit, group: o.group, values: o.values, setting: o.setting === true }));
      }
    }

    // then the ones a game added
    for (const [id, o] of added) {
      let value = null;
      try { value = o.get(); } catch (error) { own.error("option", error, { option: id, call: "get" }); }
      out.push(plain({ source: o.source, key: o.key, value, doc: o.doc, type: o.type, min: o.min,
        max: o.max, step: o.step, unit: o.unit, group: o.group, values: o.values, setting: o.setting === true }));
    }

    return out;
  }

  // register a game's own option (look sensitivity, field of view) beside the factories' live ones -> () => void
  function addOption(source, key, option) {
    if (typeof source !== "string" || !source || typeof key !== "string" || !key) throw new TypeError("an option needs a source and a key");
    if (!option || typeof option.get !== "function" || typeof option.set !== "function") throw new TypeError("an option needs get and set");
    const id = source + "." + key;
    added.set(id, { ...option, source, key, doc: typeof option.doc === "string" ? option.doc : "" });
    return () => added.delete(id);
  }

  // every option a player would change, as inspect lists them -> option[]
  function settings() {
    return liveOptions().filter((o) => o.setting);
  }

  // the current option values, every option or only the settings, ready to store -> { [source]: { [key]: value } }
  function exportOptions(filter) {
    const out = {};
    for (const o of filter?.settings ? settings() : liveOptions()) (out[o.source] ??= {})[o.key] = o.value;
    return out;
  }

  // set stored option values back; returns how many were taken, and reports the rest as option -> number
  function applyOptions(saved) {
    let taken = 0;

    if (!saved || typeof saved !== "object") return 0;

    for (const [source, values] of Object.entries(saved)) {
      if (!values || typeof values !== "object") continue;
      for (const [key, value] of Object.entries(values)) {
        if (setOption(source, key, value)) taken += 1;
        else own.warning("option", "stored option " + source + "." + key + " was not taken", { source, key });
      }
    }

    return taken;
  }

  // tune one live option through its api; returns whether the api took it -> boolean
  function setOption(name, key, value) {
    const game = added.get(name + "." + key);

    if (game) {
      try { game.set(value); return true; } catch (error) { own.error("option", error, { option: name + "." + key }); return false; }
    }

    const api = sources.get(name)?.api;
    if (!api || typeof api.setOptions !== "function") return false;
    try { return (api.setOptions({ [key]: value }) ?? []).includes(key); } catch (error) { own.error("option", error, { source: name, key }); return false; }
  }

  // register a debug toggle a game can show or hide -> () => void
  function addToggle(name, toggle) {
    if (typeof name !== "string" || name === "") throw new TypeError("a debug toggle needs a name");
    if (!toggle || typeof toggle.get !== "function" || typeof toggle.set !== "function") throw new TypeError("a debug toggle needs get and set");
    toggles.set(name, { get: toggle.get, set: toggle.set, doc: typeof toggle.doc === "string" ? toggle.doc : "" });
    return () => toggles.delete(name);
  }

  // switch a debug toggle; a failing toggle is reported, never thrown -> boolean
  function setDebug(name, on) {
    const t = toggles.get(name);
    if (!t) return false;
    try { t.set(!!on); return true; } catch (error) { own.error("debug", error, { toggle: name }); return false; }
  }

  // the toggles with their current state
  function debugList() {
    return [...toggles].map(([name, t]) => {
      let on = null;
      try { on = !!t.get(); } catch (error) { own.error("debug", error, { toggle: name }); }
      return { name, doc: t.doc, on };
    });
  }

  // a copy of the diagnostic counts -> { [source]: { [kind]: number } }
  function counts() {
    return JSON.parse(JSON.stringify(bySource));
  }

  const api = {
    add,                                           // take a source's stats and reports
    source,                                        // a source's api by name
    remove,                                        // forget a source
    metrics,                                       // one namespaced metrics snapshot
    get diagnostics() { return history.slice(); }, // the recent diagnostics, oldest first
    counts,                                        // diagnostics by source and kind

    onDiagnostic(fn) { // hear every diagnostic as it arrives -> () => void
      if (typeof fn !== "function") throw new TypeError("a diagnostic listener must be a function");
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    onTrace(fn) { // hear every trace any source makes, as { source, trace } -> () => void
      if (typeof fn !== "function") throw new TypeError("a trace listener must be a function");
      tracers.add(fn);
      if (tracers.size === 1) for (const [name, entry] of sources) entry.offTrace = follow(name, entry.api);

      return () => {
        if (!tracers.delete(fn) || tracers.size) return;
        for (const entry of sources.values()) {
          try { entry.offTrace?.(); } catch { /* a source that fails to unsubscribe is gone either way */ }
          entry.offTrace = null;
        }
      };
    },

    report: (record) => receive(plain(record)), // push a record from outside a factory
    addToggle,                                  // register a debug toggle

    // where diagnostics read { frame, step } from
    setTicks(fn) { if (typeof fn !== "function") throw new TypeError("setTicks takes a function"); ticks = fn; },
    setDebug,      // switch a debug toggle
    setOption,     // tune a live option
    addOption,     // register a game's own option
    settings,      // the options a player would change
    exportOptions, // option values to store
    applyOptions,  // stored option values back

    inspect: () => ({ // everything a debug panel or settings menu needs -> { metrics, diagnostics, counts, debug, options }
      metrics: metrics(),
      diagnostics: history.slice(),
      counts: counts(),
      debug: debugList(),
      options: liveOptions(),
    }),

    stats: () => ({
      stamped: !!ticks,
      relay: relayStats(),
      sources: sources.size,
      diagnostics: history.length,
      received: sequence,
      sourceErrors,
      dropped,
      toggles: toggles.size,
    }),

    dispose() { // stop hearing every source
      hook?.monitors.delete(api);
      for (const name of [...sources.keys()]) remove(name);
      listeners.clear();
      tracers.clear();
      toggles.clear();
      disposed = true;
    },
  };

  // appear on the inspection hook, unless kept off it
  const hook = options.expose === false ? null : inspectHook();

  if (hook) {
    hook.monitors.add(api);
    for (const fn of [...hook.listeners]) relay(() => fn(api));
  }

  return finishApi(api, options.signal);

}

// the page's inspection hook, created when absent
function inspectHook() {
  try {
    const hook = (globalThis[HOOK] ??= { monitors: new Set(), listeners: new Set() });
    return hook.monitors instanceof Set && hook.listeners instanceof Set ? hook : null;
  } catch { return null; /* a page that refuses globals has no hook; expected, and stays silent */ }
}

// a value reduced to json-safe data
function plain(value) {
  try { return JSON.parse(JSON.stringify(value ?? null)); } catch { return { note: "not json-safe" }; }
}

defineFactory(createMonitor, {
  name:    "monitor",
  tier:    "control",
  summary: "the inspection hub: metrics from every source's stats, diagnostics from every report, debug toggles and live options",
  options: {
    ticks: {
      kind: "hook",
      doc: "returns { frame, step }, stamped on each diagnostic"
    },
    expose: {
      kind: "value",
      type: "boolean",
      default: true,
      doc: "appear on the inspection hook for tools in the page"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the monitor when aborted"
    },
  },
  methods: [
    "add",
    "source",
    "remove",
    "metrics",
    "counts",
    "onDiagnostic",
    "onTrace",
    "report",
    "addToggle",
    "setTicks",
    "setDebug",
    "setOption",
    "addOption",
    "settings",
    "exportOptions",
    "applyOptions",
    "inspect",
    "stats",
    "dispose"
  ],
  values: [
    "diagnostics",
    "disposed"
  ],
  events:  [],
});