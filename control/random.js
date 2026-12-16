// random is the seeded source of chance; the same seed and the same calls give the same sequence on every machine
// owns one 32-bit stream state (mulberry32) and derived streams; it reads no clock and no Math.random

// CONTRACT: createRandom(seed? | { seed?, signal? }) -> { next, float, range, int, chance, pick, shuffle, fork, seed,
//   state, setState, stats, dispose, disposed }, seedFrom(value) -> uint32, freshSeed() -> uint32

// INVARIANTS
// next() returns a float in [0, 1); state is one uint32, so a stream saves and restores exactly
// fork(label) derives an independent stream from the seed and a label, without advancing the parent
// a string seed hashes to the same uint32 everywhere; a non-finite seed throws
// freshSeed() is the only nondeterministic entry; it is for opting out of determinism, never called by the engine itself

import { defineFactory, finishApi } from "./factory.js";

// hash any finite number or string into a uint32 seed (fnv-1a over the text form)
export function seedFrom(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("seed must be finite");
    if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) return value >>> 0;
  } else if (typeof value !== "string") {
    throw new TypeError("seed must be a number or string");
  }

  const text = String(value);

  let hash = 0x811c9dc5;

  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash >>> 0;
}

// a seed from the platform's entropy source, for deterministic: false
export function freshSeed() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") return cryptoApi.getRandomValues(new Uint32Array(1))[0];
  return (Date.now() ^ (performance.now() * 1000)) >>> 0;
}

// create a seeded stream
export function createRandom(input = 1) {

  const options = (input && typeof input === "object") ? input : { seed: input };
  const origin = seedFrom(options.seed ?? 1);                                     // the seed this stream was created from

  let state = origin;                                                             // mulberry32 state, one uint32
  let draws = 0;                                                                  // values drawn since creation or setState

  // advance and return a float in [0, 1) -> number
  function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    draws += 1;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  // float in [min, max) -> number
  function range(min, max) {
    if (!Number.isFinite(min) || !Number.isFinite(max)) throw new TypeError("range bounds must be finite");
    return min + (max - min) * next();
  }

  // integer in [min, max], both inclusive -> number
  function int(min, max) {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) throw new TypeError("int needs integer bounds with max >= min");
    return min + Math.floor(next() * (max - min + 1));
  }

  // true with probability p -> boolean
  function chance(p) {
    if (!Number.isFinite(p)) throw new TypeError("chance needs a finite probability");
    return next() < p;
  }

  // one element of a non-empty array -> item
  function pick(items) {
    if (!Array.isArray(items) || items.length === 0) throw new TypeError("pick needs a non-empty array");
    return items[Math.floor(next() * items.length)];
  }

  // shuffle an array in place (fisher-yates) and return it -> items
  function shuffle(items) {
    if (!Array.isArray(items)) throw new TypeError("shuffle needs an array");

    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(next() * (i + 1));
      const swap = items[i];
      items[i] = items[j];
      items[j] = swap;
    }

    return items;
  }

  // an independent stream from this seed and a label; the parent does not advance -> random
  function fork(label) {
    if (typeof label !== "string" || label === "") throw new TypeError("fork needs a non-empty label");
    return createRandom(seedFrom(origin + ":" + label));
  }

  // restore a saved state exactly
  function setState(value) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new TypeError("state must be a uint32");
    state = value >>> 0;
    draws = 0;
  }

  const api = {                                    // seeded stream
    next,                                          // float in [0, 1)
    float: next,                                   // alias of next
    range,                                         // float in [min, max)
    int,                                           // integer in [min, max]
    chance,                                        // boolean with probability p
    pick,                                          // element of an array
    shuffle,                                       // in-place shuffle
    fork,                                          // independent labelled stream
    get seed() { return origin; },                 // seed the stream started from
    get state() { return state; },                 // current uint32 state, for saves and replays
    setState,                                      // restore a saved state
    stats: () => ({ seed: origin, state, draws }),
    dispose: () => {},                             // holds nothing to release
  };

  return finishApi(api, options.signal);

}

defineFactory(createRandom, {
  name:    "random",
  tier:    "control",
  summary: "a seeded stream of chance; same seed and calls give the same sequence everywhere",
  options: {
    seed: {
      kind: "value",
      type: "number|string",
      default: 1,
      doc: "uint32 or any string, hashed"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the stream when aborted"
    },
  },
  methods: [
    "next",
    "float",
    "range",
    "int",
    "chance",
    "pick",
    "shuffle",
    "fork",
    "setState",
    "stats",
    "dispose"
  ],
  values: [
    "seed",
    "state",
    "disposed"
  ],
});