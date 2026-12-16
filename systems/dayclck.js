// dayclck is the generic day/phase driver; advances a game clock and reports named phases
// owns elapsed time, phase boundaries, and optional store/event persistence

// CONTRACT: createTimePhase(options) -> { id, phase, order, tick, update, setTime, getTime, getPhase, phaseAt, snapshot,
//   restore, label, phases, dispose, stats }

// INVARIANTS
// update(dt) ignores non-finite and non-positive dt and never moves time backwards
// hour is an integer in [0, 24); minute is a finite value in [0, 60)
// phaseAt returns the last matching phase, so adjacent boundaries cannot leave a gap
// a phase change writes phase/hour/minute to the store and emits one change event
// restore prefers a stored hour, then a stored phase, then the constructor defaults
// the system reports phase "update" at order -10 so time advances before physics
// advances by dt and reports a named phase; it can persist to a store and emit "time:change" through events

import { defineFactory, finishApi } from "../control/factory.js";

const MINUTES_PER_DAY = 24 * 60;

// default phase bands cover the full day, including a band that wraps midnight
const DEFAULT_PHASES = Object.freeze([
  { name: "night", from: 22, to: 5 },
  { name: "dawn", from: 5, to: 7 },
  { name: "morning", from: 7, to: 12 },
  { name: "afternoon", from: 12, to: 17 },
  { name: "evening", from: 17, to: 22 },
]);

// report whether a value is a finite number
const finite = (value) => typeof value === "number" && Number.isFinite(value);

// wrap an hour value into [0, 24)
const wrapHour = (hour) => ((hour % 24) + 24) % 24;

// clamp a minute value into [0, 60)
const clampMinute = (minute) => Math.max(0, Math.min(59.999, minute));

// validate a phase definition and fail early on bad bands
function normalizePhases(phases) {
  if (!Array.isArray(phases) || phases.length === 0) throw new TypeError("phases must be a non-empty array");
  return phases.map((entry, index) => {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim()) {
      throw new TypeError(`phase ${index} needs a non-empty name`);
    }
    if (!finite(entry.from) || !finite(entry.to) || entry.from < 0 || entry.from >= 24 || entry.to < 0 || entry.to >= 24) {
      throw new TypeError(`phase ${index} needs from/to hours in [0, 24)`);
    }

    return { name: entry.name.trim(), from: entry.from, to: entry.to };
  });
}

// create the generic time-of-day phase driver
export function createTimePhase(options) {

  options ??= {};

  const phases = normalizePhases(options.phases ?? DEFAULT_PHASES);
  const hoursPerSecond = finite(options.hoursPerSecond) && options.hoursPerSecond >= 0
    ? options.hoursPerSecond
    : 1 / 90;
  const store = options.store ?? null;
  const events = options.events ?? null;
  const keyPrefix = options.keyPrefix ?? "time";
  const eventPrefix = options.eventPrefix ?? "time";
  const onChange = typeof options.onChange === "function" ? options.onChange : null;

  let totalMinutes = wrapHour(finite(options.startHour) ? options.startHour : 0) * 60
    + clampMinute(finite(options.startMinute) ? options.startMinute : 0);
  totalMinutes %= MINUTES_PER_DAY;
  let lastPhase = phaseAt(totalMinutes / 60);

  // return the phase name for an hour, preferring the last matching band -> string
  function phaseAt(hour) {
    const h = wrapHour(hour);

    let match = phases[phases.length - 1].name;

    for (const entry of phases) {
      const wraps = entry.to <= entry.from;
      const inside = wraps ? (h >= entry.from || h < entry.to) : (h >= entry.from && h < entry.to);
      if (inside) match = entry.name;
    }

    return match;
  }

  // return the canonical hour at the middle of a named phase, or null
  function canonicalHour(name) {
    const entry = phases.find((p) => p.name === name);
    if (!entry) return null;
    const span = entry.to <= entry.from ? (24 - entry.from + entry.to) : (entry.to - entry.from);
    return wrapHour(entry.from + span / 2);
  }

  // write the current time and phase into the optional store
  function writeStore() {
    if (!store || typeof store.set !== "function") return;
    const time = getTime();
    store.set(`${keyPrefix}:phase`, time.phase);
    store.set(`${keyPrefix}:hour`, time.hour);
    store.set(`${keyPrefix}:minute`, time.minute);
  }

  // emit one phase-change event and invoke the optional callback
  function announce(time, previous) {
    const payload = { ...time, previous };
    if (events && typeof events.emit === "function") events.emit(`${eventPrefix}:change`, payload);
    if (onChange) onChange(payload);
  }

  // advance the clock by dt seconds and return whether the phase changed -> boolean
  function update(dt) {
    if (!finite(dt) || dt <= 0 || hoursPerSecond === 0) return false;

    totalMinutes = (totalMinutes + dt * hoursPerSecond * 60) % MINUTES_PER_DAY;

    const time = getTime();

    writeStore();

    if (time.phase === lastPhase) return false;

    const previous = lastPhase;

    lastPhase = time.phase;

    announce(time, previous);

    return true;
  }

  // set the clock from an hour and optional minute, returning the new phase -> string
  function setTime(hour, minute = 0) {
    const h = wrapHour(finite(hour) ? hour : 0);
    const m = clampMinute(finite(minute) ? minute : 0);
    totalMinutes = (h * 60 + m) % MINUTES_PER_DAY;

    const time = getTime();
    const previous = lastPhase;
    lastPhase = time.phase;

    writeStore();

    if (time.phase !== previous) announce(time, previous);

    return time.phase;
  }

  // return the current hour, minute, and phase -> { hour, minute, phase }
  function getTime() {
    const hour = Math.floor(totalMinutes / 60) % 24;
    const minute = totalMinutes - hour * 60;
    return { hour, minute, phase: phaseAt(totalMinutes / 60) };
  }

  // return just the current phase name -> string
  function getPhase() {
    return getTime().phase;
  }

  // return a plain copy of the current clock -> { hour, minute, phase, totalMinutes }
  function snapshot() {
    return { ...getTime(), totalMinutes };
  }

  // restore from the store, else a stored phase, else the defaults -> { hour, minute, phase, totalMinutes }
  function restore() {
    if (!store || typeof store.get !== "function") return snapshot();

    const savedHour = store.get(`${keyPrefix}:hour`);

    if (finite(savedHour)) {
      totalMinutes = (wrapHour(Math.floor(savedHour)) * 60 + clampMinute(
        finite(store.get(`${keyPrefix}:minute`)) ? store.get(`${keyPrefix}:minute`) : 0
      )) % MINUTES_PER_DAY;
    } else {
      const savedPhase = store.get(`${keyPrefix}:phase`);
      const hour = typeof savedPhase === "string" ? canonicalHour(savedPhase) : null;
      if (hour !== null) totalMinutes = hour * 60;
    }

    lastPhase = getTime().phase;

    writeStore();

    return snapshot();
  }

  // format the clock as HH:MM PHASE -> string
  function label() {
    const time = getTime();
    const hh = String(time.hour).padStart(2, "0");
    const mm = String(Math.floor(time.minute)).padStart(2, "0");
    return `${hh}:${mm} ${time.phase.toUpperCase()}`;
  }

  // the system owns no external resources
  function dispose() {}

  // return the current clock and rate
  function stats() {
    return { ...getTime(), totalMinutes, hoursPerSecond };
  }

  const api = {
    id: options.id ?? "timephase",                    // kernel system id
    phase: "update",                                  // update phase
    order: options.order ?? -10,                      // before physics and character
    tick: (ctx) => update(ctx?.stepTime ?? (1 / 60)), // kernel tick entry
    update,                                           // advance the clock by dt seconds
    setTime,                                          // set the clock from hour and minute
    getTime,                                          // current hour, minute, and phase
    getPhase,                                         // current phase name
    phaseAt,                                          // phase name for any hour
    snapshot,                                         // plain copy of the clock
    restore,                                          // reload from the store
    label,                                            // formatted clock string
    phases,                                           // normalized phase bands
    dispose,                                          // release nothing
    stats,                                            // clock and rate readout
  };

  return finishApi(api, options.signal);

}

defineFactory(createTimePhase, {
  name:    "dayclck",
  tier:    "system",
  summary: "generic day clock with named phase bands",
  options: {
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
    startHour: {
      kind: "value",
      type: "number",
      doc: "hour at creation"
    },
    startMinute: {
      kind: "value",
      type: "number",
      doc: "minute at creation"
    },
    hoursPerSecond: {
      kind: "value",
      type: "number",
      doc: "game hours per real second"
    },
    phases: {
      kind: "value",
      type: "array",
      doc: "{ name, from, to } hour bands"
    },
    store: {
      kind: "capability",
      of: "store",
      doc: "persists the clock"
    },
    events: {
      kind: "capability",
      of: "events",
      doc: "receives time:change"
    },
    keyPrefix: {
      kind: "value",
      type: "string",
      doc: "store key prefix"
    },
    eventPrefix: {
      kind: "value",
      type: "string",
      doc: "event name prefix"
    },
    onChange: {
      kind: "hook",
      doc: "(phase, previous) on a phase change"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "tick",
    "update",
    "setTime",
    "getTime",
    "getPhase",
    "phaseAt",
    "snapshot",
    "restore",
    "label",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "phases",
    "disposed"
  ],
  system: {
    phase: "update",
    order: -10
  },
  events: [
    "time:change"
  ]
});