// verbs is the verb grammar service; verbs register with a region, a condition and a handler, the player composes them
// owns the verb registry only; targets, state and effects belong to the caller's context object

// CONTRACT: createVerbs(options?) -> { register, available, attempt, verbs, stats, dispose, disposed }

// INVARIANTS
// register({ verb, run, label?, key?, regions?, when?, priority? }) returns an unregister function
// a registration matches when its regions include context.region and when(context) is true; a throwing when misses
// available(context) lists each matching verb once, by priority then registration order, as { verb, label, key }
// attempt(verb, context) runs every matching handler in order and returns how many ran; zero means nothing happened
// events, when given, receive "verb" with { verb, context, ran } after each attempt that ran something

import { defineFactory, finishApi } from "../../control/factory.js";

// create an empty verb registry
export function createVerbs(options) {

  options ??= {};

  const events = options.events ?? null;
  const registry = [];

  let serial = 0;

  // add a verb registration and return its unregister -> () => void
  function register(entry = {}) {
    entry ??= {};

    if (typeof entry.verb !== "string" || entry.verb === "") throw new TypeError("verb must be a non-empty string");
    if (typeof entry.run !== "function") throw new TypeError("verb " + entry.verb + " needs a run function");
    if (entry.regions != null && !Array.isArray(entry.regions)) throw new TypeError("regions must be an array of region names");

    const record = {
      verb: entry.verb,
      label: entry.label ?? entry.verb.toUpperCase(),
      key: entry.key ?? null,
      regions: entry.regions ?? null,
      when: entry.when ?? null,
      run: entry.run,
      priority: entry.priority ?? 0,
      order: ++serial,
    };
    registry.push(record);
    registry.sort((a, b) => (b.priority - a.priority) || (a.order - b.order));

    return () => {
      const at = registry.indexOf(record);
      if (at >= 0) registry.splice(at, 1);
    };
  }

  // whether a registration applies to a context
  function matches(record, context) {
    if (record.regions && !record.regions.includes(context?.region)) return false;
    if (!record.when) return true;
    try { return !!record.when(context); } catch { return false; }
  }

  // each verb that applies to a context, once -> { verb, label, key }[]
  function available(context = {}) {
    const seen = new Set();
    const out = [];

    for (const record of registry) {
      if (seen.has(record.verb) || !matches(record, context)) continue;
      seen.add(record.verb);
      out.push({ verb: record.verb, label: record.label, key: record.key });
    }

    return out;
  }

  // run every matching handler of a verb; returns how many ran -> number
  function attempt(verb, context = {}) {
    let ran = 0;

    for (const record of [...registry]) {
      if (record.verb !== verb || !matches(record, context)) continue;
      record.run(context);
      ran += 1;
    }

    if (ran > 0 && events && typeof events.emit === "function") events.emit("verb", { verb, context, ran });

    return ran;
  }

  // report the registry size
  function stats() {
    return { registrations: registry.length, verbs: new Set(registry.map((r) => r.verb)).size };
  }

  // drop every registration
  function dispose() {
    registry.length = 0;
  }

  const api = {
    register,                                                          // add a verb registration
    available,                                                         // verbs that apply to a context
    attempt,                                                           // run a verb's matching handlers
    get verbs() { return [...new Set(registry.map((r) => r.verb))]; }, // registered verb names
    stats,                                                             // registry size
    dispose,                                                           // drop every registration
  };

  return finishApi(api, options.signal);

}

defineFactory(createVerbs, {
  name:    "verbs",
  tier:    "service",
  summary: "a registry of verbs with regions, conditions and handlers that the player composes",
  options: {
    events: {
      kind: "capability",
      of: "events",
      doc: "receives a verb event after each attempt that ran"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "register",
    "available",
    "attempt",
    "stats",
    "dispose"
  ],
  values: [
    "verbs",
    "disposed"
  ],
  events: [
    "verb"
  ]
});