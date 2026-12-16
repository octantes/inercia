// profilr is the time series of the engine: it samples metrics into a rolling history, and keeps the latest state beside it
// owns per-source registration, flattening, timing scopes, and summaries; it never mutates sources

// CONTRACT: createProfiler({ monitor?, sources?, history?, now?, id?, phase?, order?, autoSample? }) -> { id, phase,
//   order, tick, addSource, removeSource, sample, record, begin, end, latest, state, summary, format, reset, export,
//   stats, onReport, reports, dispose }

// INVARIANTS
// with a monitor it samples all the monitor measures (monitor.metrics()); addSource adds more
// a source's stats() that throws is left out of that sample, counted in sourceErrors and reported once
// stats are flattened to dot paths (renderer.drawCalls, kernel.phases.update.lastMs), four levels deep, arrays left out
// finite numbers are metrics kept in the history; booleans, strings and null are state, only the latest (state())
// it samples after the game's render (render phase, order 1000), so a HUD in that render reads the frame before
// it never samples itself: its own stats are counters, never a copy of a sample
// history keeps at most `history` samples, dropping the oldest first
// record() stages one finite value and sample() merges and clears staged values
// begin(label)/end(label) measure with the injectable now() and ignore unmatched ends
// summary(name) returns null when no sample contains the field
// reset() clears history and staged values; export() copies plain JSON-safe data

import { defineFactory, finishApi, reporter } from "../control/factory.js";

const DEFAULT_HISTORY = 120;

// return whether a value is a finite number
const finite = (value) => typeof value === "number" && Number.isFinite(value);

// create the developer profiler
export function createProfiler(options) {

  options ??= {};

  const report = reporter("profilr");
  const historySize = Math.max(1, Math.floor(finite(options.history) ? options.history : DEFAULT_HISTORY));
  const now = typeof options.now === "function" ? options.now : (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));

  // where samples come from
  const sources = new Map();
  const monitor = options.monitor && typeof options.monitor.metrics === "function" ? options.monitor : null;
  const failedSources = new Set(); // sources already reported for a throwing stats()

  let sourceErrors = 0;            // stats() calls that threw
  let counters = null;             // this profiler's own last stats, to recognise and skip itself

  // what was sampled and timed
  const history = [];
  const currentState = {};         // the latest non-numeric values, by path
  const staged = new Map();
  const timers = new Map();

  // register a stats source under a stable id -> string
  function addSource(id, source) {
    if (typeof id !== "string" || !id.trim()) throw new TypeError("source id must be a non-empty string");
    if (!source || typeof source.stats !== "function") throw new TypeError("source must expose stats()");
    sources.set(id.trim(), source);
    return id.trim();
  }

  // unregister a source and report whether it existed -> boolean
  function removeSource(id) {
    return sources.delete(id);
  }

  // stage one finite value for the next sample -> number
  function record(name, value) {
    if (typeof name !== "string" || !name.trim()) throw new TypeError("metric name must be a non-empty string");
    if (!finite(value)) throw new TypeError("metric value must be a finite number");
    staged.set(name.trim(), value);
    return value;
  }

  // start a timing scope -> string
  function begin(label) {
    if (typeof label !== "string" || !label.trim()) throw new TypeError("timer label must be a non-empty string");
    timers.set(label.trim(), now());
    return label.trim();
  }

  // end a timing scope and record its duration in milliseconds -> number | null
  function end(label) {
    const name = typeof label === "string" ? label.trim() : label;
    if (!timers.has(name)) return null;

    const started = timers.get(name);

    timers.delete(name);

    const duration = Math.max(0, now() - started);
    record(name, duration);

    return duration;
  }

  // flatten one stats object into dot paths: numbers into the sample, other plain values into the state
  function flattenStats(out, id, stats, depth = 0) {
    if (!stats || typeof stats !== "object" || Array.isArray(stats) || depth > 3) return;
    for (const [key, value] of Object.entries(stats)) {
      const path = id + "." + key;
      if (finite(value)) out[path] = value;
      else if (value === null || typeof value === "boolean" || typeof value === "string") currentState[path] = value;
      else if (value && typeof value === "object" && !Array.isArray(value)) flattenStats(out, path, value, depth + 1);
    }
  }

  // flatten one registered source, counting and reporting a stats() that throws
  function flatten(out, id, source) {
    let stats;

    try {
      stats = source.stats();
    } catch (error) {
      sourceErrors += 1;
      if (!failedSources.has(id)) { failedSources.add(id); report.error("stats", error, { source: id }); }
      return;
    }

    flattenStats(out, id, stats);
  }

  // take one snapshot, merging staged values and every source -> sample
  function sample(extra = null) {
    const out = { t: now() };

    for (const key of Object.keys(currentState)) delete currentState[key];

    if (monitor) {
      const all = monitor.metrics();
      for (const [id, stats] of Object.entries(all)) if (!ownStats(stats)) flattenStats(out, id, stats);
    }

    for (const [id, source] of sources) flatten(out, id, source);
    for (const [name, value] of staged) out[name] = value;

    staged.clear();

    if (extra && typeof extra === "object") {
      for (const [key, value] of Object.entries(extra)) if (finite(value)) out[key] = value;
    }

    history.push(out);
    while (history.length > historySize) history.shift();

    return { ...out };
  }

  // return the newest sample or null -> sample | null
  function latest() {
    return history.length ? { ...history[history.length - 1] } : null;
  }

  // summarize one metric across the rolling history -> { name, count, min, max, avg, last } | null
  function summary(name) {
    let count = 0, min = Infinity, max = -Infinity, sum = 0, last = null;

    for (const entry of history) {
      if (!finite(entry[name])) continue;

      const value = entry[name];

      count++;
      sum += value;

      if (value < min) min = value;
      if (value > max) max = value;

      last = value;
    }

    if (count === 0) return null;

    return { name, count, min, max, avg: sum / count, last };
  }

  // collect every metric name currently present in history
  function names() {
    const seen = new Set();

    for (const entry of history) {
      for (const key of Object.keys(entry)) if (key !== "t") seen.add(key);
    }

    return [...seen].sort();
  }

  // format summaries as one line per metric for logs or a HUD -> string
  function format() {
    const lines = [];

    for (const name of names()) {
      const s = summary(name);
      if (s) lines.push(`${name} last=${s.last} min=${s.min} max=${s.max} avg=${s.avg.toFixed(3)}`);
    }

    return lines.join("\n");
  }

  // clear history, staged values, and timers
  function reset() {
    history.length = 0;
    staged.clear();
    timers.clear();
  }

  // return a JSON-safe copy of the recorded history -> { version, samples }
  function exportData() {
    return { version: 1, samples: history.map((entry) => ({ ...entry })) };
  }

  // return profiler counters
  function stats() {
    counters = {
      profiler: true,
      samples: history.length,
      history: historySize,
      sources: sources.size,
      timers: timers.size,
      sourceErrors,
      monitored: !!monitor,
    };
    return counters;
  }

  // whether a stats snapshot is this profiler's own
  function ownStats(value) {
    return !!(value && value.profiler === true && counters && value.samples === counters.samples && value.history === counters.history);
  }

  // the latest state: every non-numeric value of the last sample, by path -> { [path]: value }
  function state() {
    return { ...currentState };
  }

  // sample once per presentation frame when registered as a system -> sample | null
  function tick() {
    if (options.autoSample === false) return null;
    return sample();
  }

  // drop every source and reset recorded data
  function dispose() {
    reset();
    sources.clear();
  }

  // register the initial sources from an object map or [id, source] pairs
  if (Array.isArray(options.sources)) {
    for (const pair of options.sources) if (Array.isArray(pair)) addSource(pair[0], pair[1]);
  } else if (options.sources && typeof options.sources === "object") {
    for (const [id, source] of Object.entries(options.sources)) addSource(id, source);
  }

  const api = {
    id: options.id ?? "profiler",     // kernel system id
    phase: options.phase ?? "render", // sample once the frame is drawn
    order: options.order ?? 1000,     // after the game's render
    tick,                             // sample once per frame
    addSource,                        // register a stats source
    removeSource,                     // unregister a stats source
    sample,                           // record one snapshot
    record,                           // stage one finite metric
    begin,                            // start a timing scope
    end,                              // end a timing scope
    latest,                           // newest snapshot
    state,                            // latest non-numeric values
    summary,                          // one metric's min/max/avg/last
    format,                           // text summary for logs or a HUD
    reset,                            // clear history and staged values
    export: exportData,               // JSON-safe history copy
    stats,                            // counters and newest sample
    dispose,                          // drop sources and data
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createProfiler, {
  name:    "profilr",
  tier:    "system",
  summary: "samples stats sources into a rolling history for developers",
  options: {
    monitor: {
      kind: "capability",
      of: "monitor",
      doc: "samples everything the monitor measures"
    },
    id: {
      kind: "value",
      type: "string",
      doc: "kernel system id"
    },
    order: {
      kind: "value",
      type: "number",
      doc: "order within its phase"
    },
    phase: {
      kind: "value",
      type: "string",
      doc: "kernel phase",
      default: "render"
    },
    sources: {
      kind: "value",
      type: "object|array",
      doc: "initial stats sources"
    },
    history: {
      kind: "value",
      type: "number",
      doc: "samples kept",
      default: 120
    },
    now: {
      kind: "hook",
      doc: "millisecond clock for samples and timers"
    },
    autoSample: {
      kind: "value",
      type: "boolean",
      doc: "sample on every tick",
      default: true
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "onReport",
    "tick",
    "addSource",
    "removeSource",
    "sample",
    "record",
    "begin",
    "end",
    "latest",
    "state",
    "summary",
    "format",
    "reset",
    "export",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "id",
    "phase",
    "order",
    "disposed"
  ],
  system: {
    phase: "render",
    order: 1000
  },
  reports: [
    "stats"
  ]
});