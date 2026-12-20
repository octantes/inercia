// timeln is the timeline system: authored timelines of eased values and cued events, played in seconds
// owns timelines, their playheads, value sources by name, and the preconditions a timeline needs to play

// CONTRACT: createTimelines(options) -> { id, phase, order, tick, setTimeline, removeTimeline, check, timelines, play,
//   prepare, stop, seek, ready, playing, setSource, removeSource, sources, snapshot, restore, onReport, reports, stats,
//   dispose, disposed }

// RETURNS: playing(id) -> { id, time, length, loop } | null

// INVARIANTS
// a timeline is data: { version, kind: "timeline", length, loop?, needs?, tracks }; time is in seconds, never beats
// a value track is { id, target, clips: [{ at, length, keys: [{ t, value, ease? }] }] }; t counts from its clip's start
// an event track is { id, cues: [{ at, event, payload? }] }; a cue emits its event on the events bus as it is crossed
// a target is "<source>.<path>": the store source writes store keys, any other is a source the game named
// a plain object source is written by dotted path; one with set(path, value) is asked instead
// numbers and arrays of numbers ease between keys; any other value holds until the next key
// ease is linear, step, in, out or inout; a key's ease shapes the stretch leading to it
// a track writes where a clip covers the playhead; past a clip it holds that clip's last value, before every clip nothing
// a later clip wins where clips overlap
// needs are store conditions { key, op, to }; play refuses unless every one holds, and says so as timeline:refused
// prepare(id) writes the store so every need holds, then plays: what a tool's play button does
// time advances only by ctx.stepTime in tick, so a timeline plays the same on every run with the same steps
// cues fire in time order, those at the same time in track order; a loop fires the cues it wraps over
// seek writes the values at a time and fires no cue
// playing a timeline that plays restarts it; play(id, { from }) starts part way, and no cue before from fires
// it emits timeline:start and timeline:end; a looping timeline never ends on its own
// setTimeline never throws on authored data: a timeline with problems is reported as timeline and not taken
// a target whose source is missing, or whose write throws, is reported as target once per track until it writes
// a timeline taken again while playing keeps its playhead, clamped to its new length
// snapshot() is plain data when the store and payloads are, and restore(snapshot) resumes every playhead

import { defineFactory, finishApi, reporter } from "../control/factory.js";

const OPS = ["==", "!=", "<", "<=", ">", ">="];
const EASES = ["linear", "step", "in", "out", "inout"];

// whether a value is a finite number
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// whether a value is a non-empty array of finite numbers
const numbers = (v) => Array.isArray(v) && v.length > 0 && v.every(finite);

// compare two values with one of OPS
function holds(a, op, b) {
  if (op === "==") return a === b;
  if (op === "!=") return a !== b;
  if (op === "<") return a < b;
  if (op === "<=") return a <= b;
  if (op === ">") return a > b;

  return a >= b;
}

// a value that makes a need hold: the value itself, or one step past it for a strict comparison
function satisfying({ op, to }) {
  if (op === "==" || op === "<=" || op === ">=") return to;
  if (op === "<") return finite(to) ? to - 1 : to;
  if (op === ">") return finite(to) ? to + 1 : to;

  return typeof to === "boolean" ? !to : to === null ? 0 : null;
}

// shape a 0..1 stretch by an ease
function shape(u, ease) {
  if (ease === "in") return u * u;
  if (ease === "out") return 1 - (1 - u) * (1 - u);
  if (ease === "inout") return u * u * (3 - 2 * u);

  return u;
}

// the value between two keys at a local time
function between(a, b, t) {
  const ease = b.ease ?? "linear";
  if (ease === "step" || b.t === a.t) return t >= b.t ? b.value : a.value;

  const u = shape((t - a.t) / (b.t - a.t), ease);

  if (finite(a.value) && finite(b.value)) return a.value + (b.value - a.value) * u;
  if (numbers(a.value) && numbers(b.value) && a.value.length === b.value.length) return a.value.map((x, i) => x + (b.value[i] - x) * u);

  return a.value;
}

// a clip's value at a local time, clamped to its keys
function sampleClip(clip, t) {
  const keys = clip.keys;
  if (t <= keys[0].t) return keys[0].value;

  const last = keys[keys.length - 1];
  if (t >= last.t) return last.value;

  let i = 0;
  while (keys[i + 1].t < t) i++;

  return between(keys[i], keys[i + 1], t);
}

// a value track's value at a time: the covering clip, else the last clip passed, else nothing -> { value } | null
function sampleTrack(track, time) {
  let hit = null, passed = null;

  for (const clip of track.clips) {
    if (time >= clip.at && time <= clip.at + clip.length) hit = clip;
    else if (time > clip.at + clip.length && (!passed || clip.at + clip.length >= passed.at + passed.length)) passed = clip;
  }

  if (hit) return { value: sampleClip(hit, time - hit.at) };
  if (passed) return { value: sampleClip(passed, passed.length) };

  return null;
}

// write a value into a plain object at a dotted path
function writePath(obj, path, value) {
  const keys = path.split(".");

  let at = obj;

  for (const key of keys.slice(0, -1)) {
    if (at === null || typeof at !== "object") throw new TypeError(`no "${key}" on the way to "${path}"`);
    at = at[key];
  }

  if (at === null || typeof at !== "object") throw new TypeError(`"${path}" leads nowhere`);
  at[keys[keys.length - 1]] = Array.isArray(value) ? [...value] : value;
}

// the leaf paths of a plain object a timeline can write: numbers, booleans, strings and number arrays, three levels deep
function leaves(obj, prefix = "", depth = 0) {
  if (obj === null || typeof obj !== "object" || depth > 3) return [];

  return Object.entries(obj).flatMap(([key, v]) => {
    const path = prefix ? prefix + "." + key : key;
    if (finite(v) || typeof v === "boolean" || typeof v === "string" || numbers(v) || ArrayBuffer.isView(v)) return [path];

    return typeof v === "object" && !Array.isArray(v) ? leaves(v, path, depth + 1) : [];
  });
}

// the problems of a timeline's data -> [{ code, message }]
function problemsOf(data) {
  const problems = [];

  // one problem, in the timeline code
  const problem = (message) => problems.push({ code: "timeline", message });

  if (!data || typeof data !== "object" || !Array.isArray(data.tracks)) return [{ code: "shape", message: "a timeline needs a tracks array" }];

  if (data.kind !== undefined && data.kind !== "timeline") problem(`kind must be "timeline", not "${data.kind}"`);
  if (!(finite(data.length) && data.length > 0)) problem("length must be a number of seconds above 0");
  if (data.loop !== undefined && typeof data.loop !== "boolean") problem("loop must be a boolean");

  // the needs
  if (data.needs !== undefined && !Array.isArray(data.needs)) problem("needs must be an array");

  for (const [i, need] of (Array.isArray(data.needs) ? data.needs : []).entries()) {
    if (typeof need?.key !== "string" || need.key === "") problem(`need ${i} needs a store key`);
    if (!OPS.includes(need?.op ?? "==")) problem(`need ${i} op must be one of ${OPS.join(", ")}`);
  }

  // the tracks
  const ids = new Set();

  for (const [i, track] of data.tracks.entries()) {
    const name = `track ${typeof track?.id === "string" ? `"${track.id}"` : i}`;

    if (typeof track?.id !== "string" || track.id === "") { problem(`track ${i} needs a string id`); continue; }

    if (ids.has(track.id)) problem(`${name} is used twice`);
    ids.add(track.id);

    if (Array.isArray(track.cues)) {
      for (const [j, cue] of track.cues.entries()) {
        if (!finite(cue?.at) || cue.at < 0) problem(`${name} cue ${j} needs an at, in seconds from 0`);
        if (typeof cue?.event !== "string" || cue.event === "") problem(`${name} cue ${j} needs an event`);
      }

      continue;
    }

    if (typeof track.target !== "string" || !/^[^.]+\..+$/.test(track.target)) problem(`${name} needs a target "<source>.<path>"`);
    if (!Array.isArray(track.clips)) { problem(`${name} needs clips, or cues`); continue; }

    for (const [j, clip] of track.clips.entries()) {
      if (!finite(clip?.at) || clip.at < 0) problem(`${name} clip ${j} needs an at, in seconds from 0`);
      if (!finite(clip?.length) || clip.length < 0) problem(`${name} clip ${j} needs a length, in seconds`);
      if (!Array.isArray(clip?.keys) || clip.keys.length === 0) { problem(`${name} clip ${j} needs keys`); continue; }

      let t = -Infinity;

      for (const [k, key] of clip.keys.entries()) {
        if (!finite(key?.t) || key.t < t) problem(`${name} clip ${j} key ${k} needs a t, in order`);
        if (key?.value === undefined) problem(`${name} clip ${j} key ${k} needs a value`);
        if (key?.ease !== undefined && !EASES.includes(key.ease)) problem(`${name} clip ${j} key ${k} ease must be one of ${EASES.join(", ")}`);
        t = key?.t;
      }
    }
  }

  return problems;
}

// a timeline as kept: a deep copy of its data, with its cues in firing order
function take(data) {
  const copy = structuredClone(data);
  const cues = copy.tracks.flatMap((track, order) => (track.cues ?? []).map((cue) => ({ ...cue, track: track.id, order })));
  cues.sort((a, b) => a.at - b.at || a.order - b.order);

  return { data: copy, values: copy.tracks.filter((t) => Array.isArray(t.clips)), cues, needs: copy.needs ?? [] };
}

// create the timeline system
export function createTimelines(options) {

  options ??= {};

  const report = reporter("timeln");
  const store = options.store ?? null;
  const events = options.events ?? null;
  const known = new Map();               // timeline id -> { data, values, cues, needs }
  const heads = new Map();               // timeline id -> { time }
  const named = new Map();               // source name -> object or { set(path, value) }
  const failing = new Set();             // "<timeline>/<track>" reported as failing until it writes

  let fired = 0;
  let disposed = false;

  for (const [name, source] of Object.entries(options.sources ?? {})) setSource(name, source);

  // emit on the bus, reporting a listener that throws
  function emit(type, payload) {
    if (!events) return;

    try { events.emit(type, payload); } catch (error) { report.error("callback", error, { type }); }
  }

  // write one value to a target "<source>.<path>"
  function write(id, track, value) {
    const dot = track.target.indexOf(".");
    const name = track.target.slice(0, dot), path = track.target.slice(dot + 1);
    const where = id + "/" + track.id;

    try {
      if (name === "store") {
        if (!store) throw new Error("no store to write");
        store.set(path, Array.isArray(value) ? [...value] : value);
      } else {
        const source = named.get(name);
        if (!source) throw new Error(`no source "${name}"`);
        if (typeof source.set === "function") source.set(path, value);
        else writePath(source, path, value);
      }

      failing.delete(where);
    } catch (error) {
      if (failing.has(where)) return;

      failing.add(where);
      report.error("target", error, { timeline: id, track: track.id, target: track.target });
    }
  }

  // write every value track of a timeline at a time
  function apply(id, time) {
    const tl = known.get(id);

    for (const track of tl.values) {
      const sample = sampleTrack(track, time);
      if (sample) write(id, track, sample.value);
    }
  }

  // fire the cues of a timeline in (from, to], or [from, to] when the start counts
  function cue(id, from, to, inclusive) {
    for (const c of known.get(id).cues) {
      if (c.at > to) break;
      if (c.at > from || (inclusive && c.at === from)) { fired++; emit(c.event, c.payload ?? null); }
    }
  }

  // take a timeline, or report its problems and keep what was there -> [{ code, message }]
  function setTimeline(id, data) {
    if (disposed) return [];
    if (typeof id !== "string" || id === "") throw new TypeError("setTimeline needs a timeline id");

    const problems = problemsOf(data);

    if (problems.length) {
      report.warning("timeline", `timeline "${id}" has ${problems.length} problem(s); ${known.has(id) ? "the taken version stays" : "not taken"}`,
        { timeline: id, problems });

      return problems;
    }

    known.set(id, take(data));

    const head = heads.get(id);
    if (head) head.time = Math.min(head.time, data.length);

    return [];
  }

  // forget a timeline, stopping it -> boolean
  function removeTimeline(id) {
    heads.delete(id);

    return known.delete(id);
  }

  // the problems a timeline's data would be refused for, without taking it -> [{ code, message }]
  function check(data) {
    return problemsOf(data);
  }

  // the ids of every timeline taken -> [id]
  function timelines() {
    return [...known.keys()];
  }

  // whether every need of a timeline holds now -> boolean
  function ready(id) {
    const tl = known.get(id);
    if (!tl) return false;

    return tl.needs.every((n) => holds(store?.get(n.key), n.op ?? "==", n.to));
  }

  // start a timeline when its needs hold, from 0 or from a time -> boolean
  function play(id, opts) {
    opts ??= {};

    if (disposed) return false;

    const tl = known.get(id);
    if (!tl) throw new TypeError(`no timeline "${id}"`);

    const from = opts.from ?? 0;
    if (!finite(from) || from < 0) throw new TypeError("play from must be a number of seconds from 0");

    if (!ready(id)) {
      const unmet = tl.needs.filter((n) => !holds(store?.get(n.key), n.op ?? "==", n.to));
      emit("timeline:refused", { id, unmet: unmet.map((n) => ({ key: n.key, op: n.op ?? "==", to: n.to })) });

      return false;
    }

    const time = Math.min(from, tl.data.length);
    heads.set(id, { time });
    emit("timeline:start", { id });
    apply(id, time);
    cue(id, time, time, true);

    return true;
  }

  // make every need of a timeline hold by writing the store, then play it -> boolean
  function prepare(id, opts) {
    const tl = known.get(id);
    if (!tl) throw new TypeError(`no timeline "${id}"`);
    if (tl.needs.length && !store) throw new TypeError(`timeline "${id}" has needs and no store to meet them`);

    for (const need of tl.needs) {
      if (!holds(store.get(need.key), need.op ?? "==", need.to)) store.set(need.key, satisfying({ op: need.op ?? "==", to: need.to }));
    }

    return play(id, opts);
  }

  // stop a timeline where it is, its values left as written -> boolean
  function stop(id) {
    return heads.delete(id);
  }

  // write a timeline's values at a time without firing cues; a playing one moves its playhead there
  function seek(id, time) {
    const tl = known.get(id);
    if (!tl) throw new TypeError(`no timeline "${id}"`);
    if (!finite(time)) throw new TypeError("seek needs a time in seconds");

    const t = Math.max(0, Math.min(time, tl.data.length));
    const head = heads.get(id);
    if (head) head.time = t;

    apply(id, t);
  }

  // where a playing timeline is -> { id, time, length, loop } | null
  function playing(id) {
    const head = heads.get(id);
    if (!head) return null;

    const data = known.get(id).data;

    return { id, time: head.time, length: data.length, loop: data.loop === true };
  }

  // advance every playing timeline by one fixed step
  function tick(ctx) {
    if (disposed) return;

    const dt = ctx?.stepTime ?? 1 / 60;
    if (!finite(dt) || dt <= 0) return;

    for (const [id, head] of [...heads]) {
      const tl = known.get(id);
      if (!tl || heads.get(id) !== head) continue;

      const { length, loop } = tl.data;
      const from = head.time;

      let to = from + dt;

      // a loop wraps, firing the cues it passes on both sides of the seam
      if (to > length && loop) {
        cue(id, from, length, false);
        to = (to - length) % length;
        cue(id, 0, to, true);
        head.time = to;
        apply(id, to);
        continue;
      }

      // the end writes the last values and stops
      cue(id, from, Math.min(to, length), false);
      head.time = Math.min(to, length);
      apply(id, head.time);

      if (to >= length && !loop) {
        heads.delete(id);
        emit("timeline:end", { id });
      }
    }
  }

  // name a source the targets can write to: a plain object, or { set(path, value), paths?() }
  function setSource(name, source) {
    if (typeof name !== "string" || name === "" || name.includes(".")) throw new TypeError("a source needs a name without dots");
    if (name === "store") throw new TypeError(`"store" is the store option's source`);
    if (!source || typeof source !== "object") throw new TypeError(`source "${name}" must be an object`);

    named.set(name, source);
  }

  // forget a source by name -> boolean
  function removeSource(name) {
    return named.delete(name);
  }

  // every source a target can name, with the paths it offers -> [{ name, paths }]
  function sources() {
    const list = [...named].map(([name, s]) => {
      let paths = [];

      try { paths = typeof s.set === "function" ? (typeof s.paths === "function" ? [...s.paths()] : []) : leaves(s); } catch (error) {
        report.error("target", error, { source: name });
      }

      return { name, paths };
    });

    return store ? [{ name: "store", paths: [...(store.keys?.() ?? [])] }, ...list] : list;
  }

  // every playhead as plain data -> { heads: { [id]: time } }
  function snapshot() {
    return { heads: Object.fromEntries([...heads].map(([id, h]) => [id, h.time])) };
  }

  // put the playheads back, for timelines still taken
  function restore(snap) {
    if (!snap || typeof snap.heads !== "object") throw new TypeError("restore needs a timeline snapshot");

    heads.clear();

    for (const [id, time] of Object.entries(snap.heads)) {
      if (known.has(id) && finite(time)) heads.set(id, { time: Math.max(0, Math.min(time, known.get(id).data.length)) });
    }
  }

  // counts for inspection -> { timelines, playing, sources, fired }
  function stats() {
    return { timelines: known.size, playing: heads.size, sources: named.size, fired };
  }

  // drop every timeline, playhead and source
  function dispose() {
    disposed = true;
    known.clear();
    heads.clear();
    named.clear();
  }

  for (const [id, data] of Object.entries(options.timelines ?? {})) setTimeline(id, data);

  const api = {
    id: options.id ?? "timeln", // kernel system id
    phase: "update",            // update phase
    order: options.order ?? 28, // after behaviours, which start timelines
    tick,                       // advance the playing timelines
    setTimeline,                // take a timeline
    removeTimeline,             // forget a timeline
    check,                      // a timeline's problems
    timelines,                  // the ids taken
    ready,                      // whether its needs hold
    play,                       // start one when its needs hold
    prepare,                    // meet its needs, then start it
    stop,                       // stop one
    seek,                       // write the values at a time
    playing,                    // where one is
    setSource,                  // name a source
    removeSource,               // forget a source
    sources,                    // what targets can name
    snapshot,                   // the playheads as data
    restore,                    // put playheads back
    stats,                      // counts
    dispose,                    // drop everything
  };

  return finishApi(api, options.signal, () => disposed, report);

}

defineFactory(createTimelines, {
  name:    "timeln",
  tier:    "system",
  summary: "authored timelines of eased values and cued events, played in seconds when their needs hold",
  options: {
    store: {
      kind: "capability",
      of: "store",
      doc: "the source named store, and where needs are read"
    },
    events: {
      kind: "capability",
      of: "events",
      doc: "the bus cues emit on, with timeline:start, end and refused"
    },
    sources: {
      kind: "value",
      type: "object",
      doc: "sources by name at creation: plain objects, or { set(path, value), paths?() }"
    },
    timelines: {
      kind: "value",
      type: "object",
      doc: "timelines to take at creation, by id"
    },
    id: {
      kind: "value",
      type: "string",
      default: "timeln",
      doc: "the system id"
    },
    order: {
      kind: "value",
      type: "number",
      default: 28,
      doc: "order within the update phase"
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
    "setTimeline",
    "removeTimeline",
    "check",
    "timelines",
    "ready",
    "play",
    "prepare",
    "stop",
    "seek",
    "playing",
    "setSource",
    "removeSource",
    "sources",
    "snapshot",
    "restore",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "reports",
    "disposed"
  ],
  events: [
    "timeline:start",
    "timeline:end",
    "timeline:refused"
  ],
  reports: [
    "timeline",
    "target",
    "callback"
  ],
  system: {
    phase: "update",
    order: 28
  }
})