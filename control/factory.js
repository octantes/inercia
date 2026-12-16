// factory is the convention every engine module follows: create*(options) -> api, manifest, reports; no engine state
// owns the manifest schema, its validation, signal-bound disposal, and the report channel every factory speaks through

// CONTRACT: defineFactory(factory, manifest) -> factory, vec3Arg(value, label) -> value, reporter(source) -> report,
//   relay(task), relayStats() -> { waiting, peak, overflow }, manifestOf(name) -> manifest | null, finishApi(api, signal?,
//   isDisposed?, report?) -> api, bindSignal(signal, dispose) -> unbind, validateManifest(manifest) -> manifest

// RETURNS: report -> { source, error(code, error, detail?), warning(code, message, detail?), fallback(code, message,
//   detail?), records, on(fn) -> off }

// INVARIANTS
// a factory is create*(options) -> api; its manifest is static, frozen, and attached as factory.manifest
// every api has stats() (plain json-safe data), an idempotent dispose(), and a live disposed flag
// options.signal is accepted everywhere: an abort disposes the api once; an already-aborted signal disposes at creation
// options are data, capabilities (other factories' apis) or hooks (functions); hooks are allowed and declared, never banned
// a hook marks an option the authoring layer must map to a named reference before a patch can be saved
// live: true marks a value option the running api takes through setOptions; anything else is read at creation only
// a value option may carry metadata for tools: min, max, step (finite, min <= max, step > 0), unit, group, values
// setting: true marks a live option a player would change (quality, volume), not one a developer tunes; live only
// events lists what a factory announces: the types it emits on an events capability, and change if it has onChange
// finishApi(api, signal, isDisposed, report) adds onReport(fn) -> off and reports (the last 32 records)
// every report.*("code") in a file is declared in its manifest's reports (tests/unit/factory.test.mjs)
// a report record is plain json-safe data: { kind, code, source, message, t, error?: { name, message, stack }, detail? }
// reporting never throws: a throwing listener is isolated and counted; unheard, each distinct message warns once
// reporting never recurses: all deliveries run through one relay, and a report raised during one is queued after it
// so no listener ever re-enters the chain
// the relay is bounded: at most 256 deliveries wait and a drain runs at most 1024; overflow counts in relayStats()
// every record carries t, monotonic ms (performance.now), so diagnostics line up with frames on one timeline
// a report keeps its last 32 records; nothing grows without bound
// manifests describe; nothing at runtime reads them to decide behavior
// finishApi makes dispose idempotent, adds disposed and binds the signal; isDisposed reports internal disposal too
// what reports: a throwing callback, an engine failure with its reason, a value setOptions ignored, an overrun
// engine failures include a renderer loss, a resource a rebuild could not recreate, a backend failed at boot, compute on cpu
// an error swallowed on purpose stays silent only where the file's invariants say so; an empty catch needs that line

const TIERS = ["control", "system", "service"];               // where a factory sits in the layout
const KINDS = ["value", "capability", "hook"];                // what an option carries
const PHASES = ["input", "update", "presentation", "render"]; // kernel phases a system may declare

// throw a manifest error naming the factory
function fail(name, message) {
  throw new TypeError("manifest " + (name ?? "?") + ": " + message);
}

// check one manifest and return it frozen; throws on any malformed field
export function validateManifest(manifest) {

  // the manifest itself: name, tier and summary
  if (!manifest || typeof manifest !== "object") throw new TypeError("manifest must be an object");
  const name = manifest.name;

  if (typeof name !== "string" || name === "") fail(name, "name must be a non-empty string");
  if (!TIERS.includes(manifest.tier)) fail(name, "tier must be one of " + TIERS.join(", "));
  if (typeof manifest.summary !== "string" || manifest.summary === "") fail(name, "summary must be a non-empty string");

  // options: each has a kind and a doc, and range fields only on values
  const options = manifest.options ?? {};
  if (typeof options !== "object" || Array.isArray(options)) fail(name, "options must be an object");

  for (const [key, option] of Object.entries(options)) {
    if (!option || !KINDS.includes(option.kind)) fail(name, "option " + key + " needs a kind of " + KINDS.join(", "));
    if (typeof option.doc !== "string" || option.doc === "") fail(name, "option " + key + " needs a doc line");
    if (option.kind === "capability" && typeof option.of !== "string") fail(name, "capability option " + key + " needs `of`");
    if (option.live !== undefined && (option.live !== true || option.kind !== "value")) fail(name, "option " + key + ": live is true, on a value option, or absent");
    if (option.setting !== undefined && (option.setting !== true || option.live !== true)) fail(name,
      "option " + key + ": setting is true, on a live option, or absent");

    const meta = ["min", "max", "step", "unit", "values", "group"].filter((m) => option[m] !== undefined);

    if (meta.length && option.kind !== "value") fail(name, "option " + key + ": " + meta.join(", ") + " belong on value options");
    for (const m of ["min", "max", "step"]) if (option[m] !== undefined && !Number.isFinite(option[m])) fail(name,
      "option " + key + ": " + m + " must be a finite number");
    if (option.min !== undefined && option.max !== undefined && option.min > option.max) fail(name, "option " + key + ": min is above max");
    if (option.step !== undefined && !(option.step > 0)) fail(name, "option " + key + ": step must be above 0");
    for (const m of ["unit", "group"]) if (option[m] !== undefined && (typeof option[m] !== "string" || option[m] === "")) fail(name,
      "option " + key + ": " + m + " must be a non-empty string");
    if (option.values !== undefined && (!Array.isArray(option.values) || option.values.length === 0)) fail(name,
      "option " + key + ": values must list what it takes");
  }

  // the listed names: arrays of unique strings, none both a method and a value
  for (const list of ["methods", "values", "events", "reports"]) {
    const entries = manifest[list] ?? [];
    if (!Array.isArray(entries) || entries.some((e) => typeof e !== "string" || e === "")) fail(name, list + " must be an array of names");
    if (new Set(entries).size !== entries.length) fail(name, list + " has duplicates");
  }

  const overlap = (manifest.methods ?? []).filter((m) => (manifest.values ?? []).includes(m));
  if (overlap.length) fail(name, "names listed as both method and value: " + overlap.join(", "));

  // a system names a kernel phase and a finite order
  if (manifest.system != null) {
    if (!PHASES.includes(manifest.system.phase)) fail(name, "system.phase must be a kernel phase");
    if (!Number.isFinite(manifest.system.order)) fail(name, "system.order must be finite");
  }

  // a factory that reports exposes onReport and its reports
  const reports = manifest.reports ?? [];
  if (reports.length && !((manifest.methods ?? []).includes("onReport") && (manifest.values ?? []).includes("reports"))) fail(name,
    "a factory that reports lists onReport among its methods and reports among its values");

  // the manifest with every field present, frozen
  return deepFreeze({ options: {}, methods: [], values: [], events: [], reports: [], system: null, ...manifest });

}

// freeze an object graph so a manifest can never drift at runtime
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// attach a validated manifest to a factory and return the factory
export function defineFactory(factory, manifest) {
  if (typeof factory !== "function") throw new TypeError("factory must be a function");
  Object.defineProperty(factory, "manifest", { value: validateManifest(manifest), enumerable: true });
  manifests.set(factory.manifest.name, factory.manifest);
  return factory;
}

// the manifest of a defined factory by its name, so a report's source leads back to what its factory declares
export function manifestOf(name) {
  return manifests.get(name) ?? null;
}

// tie disposal to an AbortSignal; returns an unbind function
export function bindSignal(signal, dispose) {

  if (signal === undefined || signal === null) return () => {};
  if (typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function") {
    throw new TypeError("signal must be an AbortSignal");
  }
  if (typeof dispose !== "function") throw new TypeError("dispose must be a function");

  if (signal.aborted) {
    dispose();       // factories bind after building their api
    return () => {};
  }

  // dispose on abort
  const onAbort = () => dispose();

  signal.addEventListener("abort", onAbort, { once: true });

  return () => signal.removeEventListener("abort", onAbort);

}

// throw a TypeError naming the argument unless value is array-like with three entries; returns it
export function vec3Arg(value, label) {
  if (value == null || typeof value !== "object" || !(value.length >= 3)) throw new TypeError(label + " must be a vec3 (an array of three numbers)");
  return value;
}

const manifests = new Map();                 // factory name -> manifest, filled by defineFactory
const REPORT = Symbol.for("inercia.report"); // where finishApi keeps an api's report, for the monitor
const KEEP = 32;                             // records a report keeps
const warned = new Set();                    // messages already warned about with no listener

// an error as plain data
function plainError(error) {
  if (error instanceof Error || (error && typeof error === "object" && "message" in error)) {
    return { name: String(error.name ?? "Error"), message: String(error.message ?? ""), stack: typeof error.stack === "string" ? error.stack : undefined };
  }
  return { name: "Error", message: String(error) };
}

// a detail object reduced to json-safe data, or undefined
function plainDetail(detail) {
  if (detail == null) return undefined;
  try { return JSON.parse(JSON.stringify(detail)); } catch { return { note: "detail was not json-safe" }; }
}

const relayQueue = [];     // deliveries waiting for the current one to finish
const RELAY_WAITING = 256; // deliveries allowed to wait
const RELAY_DRAIN = 1024;  // deliveries one drain may run

let relaying = false;      // whether a delivery is running
let relayOverflow = 0;     // deliveries dropped for want of room
let relayPeak = 0;         // the most deliveries ever waiting at once

// run a delivery now, or after the one running; never re-entrant, never throwing
export function relay(task) {

  if (relaying) {
    if (relayQueue.length >= RELAY_WAITING) { relayOverflow += 1; return; }
    relayQueue.push(task);
    if (relayQueue.length > relayPeak) relayPeak = relayQueue.length;
    return;
  }

  relaying = true;
  let ran = 0;

  try {
    for (let next = task; next; next = relayQueue.shift()) {
      if (ran >= RELAY_DRAIN) { relayOverflow += 1 + relayQueue.length; relayQueue.length = 0; break; }
      ran += 1;
      try { next(); } catch { /* a delivery isolates its own listeners; anything left over is expected to be gone, and stays silent */ }
    }
  } finally {
    relaying = false;
  }

}

// how the relay is doing: deliveries waiting, the most ever waiting, deliveries dropped
export function relayStats() {
  return { waiting: relayQueue.length, peak: relayPeak, overflow: relayOverflow };
}

// monotonic milliseconds, or 0 where no clock exists
function stamp() {
  try { return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now(); } catch { return 0; }
}

// the report channel of one factory: records what goes wrong, delivers it to listeners, never throws
export function reporter(source) {

  if (typeof source !== "string" || source === "") throw new TypeError("reporter needs a source name");

  const listeners = new Set();
  const records = [];

  let dropped = 0;             // listener failures, counted not rethrown

  // deliver one record, isolated from every listener
  function emit(record) {
    record.t = stamp();
    records.push(record);
    if (records.length > KEEP) records.shift();
    const heard = [...listeners];

    relay(() => {
      if (heard.length === 0) {
        const key = source + ":" + record.code + ":" + record.message;

        if (!warned.has(key) && warned.size < 1000) {
          warned.add(key);
          try { console.warn("[inercia] " + source + " " + record.kind + " (" + record.code
            + "): " + record.message); } catch { /* a console that throws has nowhere left to report */ }
        }

        return;
      }

      for (const fn of heard) {
        try { fn(record); } catch { dropped += 1; }
      }
    });

    return record;
  }

  const report = {
    source,
    error: (code, error, detail) => emit({ kind: "error", code, source, message: plainError(error).message, error: plainError(error), detail: plainDetail(detail) }),
    warning: (code, message, detail) => emit({ kind: "warning", code, source, message: String(message), detail: plainDetail(detail) }),
    fallback: (code, message, detail) => emit({ kind: "fallback", code, source, message: String(message), detail: plainDetail(detail) }),
    get records() { return records.slice(); },
    get dropped() { return dropped; },

    on(fn) {
      if (typeof fn !== "function") throw new TypeError("a report listener must be a function");
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  return report;

}

// finish a factory api: idempotent dispose, live disposed flag, signal-bound disposal, its report channel
export function finishApi(api, signal, isDisposed, report) {

  if (!api || typeof api !== "object") throw new TypeError("api must be an object");
  const inner = typeof api.dispose === "function" ? api.dispose : null;

  let disposed = false;

  api.dispose = function dispose() {
    if (disposed) return;
    disposed = true;
    unbind();
    if (inner) inner.call(api);
  };

  const read = typeof isDisposed === "function" ? () => disposed || !!isDisposed() : () => disposed;
  Object.defineProperty(api, "disposed", { get: read, enumerable: true, configurable: true });

  if (report) {
    Object.defineProperty(api, REPORT, { value: report });
    api.onReport = (fn) => report.on(fn);
    Object.defineProperty(api, "reports", { get: () => report.records, enumerable: true, configurable: true });
  }

  // a manual dispose drops the abort listener, so a long-lived shared signal keeps no disposed apis alive
  let unbind = () => {};

  unbind = bindSignal(signal, api.dispose);

  return api;

}