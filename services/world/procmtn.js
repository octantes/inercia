// procmtn is the deterministic idle/gait motion driver; layered sine channels per entity id
// owns per-instance phases and accumulated time; it never touches scene or renderer state

// CONTRACT: createProceduralMotion(options) -> { id, update, sample, value, blink, setPhase, reset, time, stats }

// INVARIANTS
// update(dt) adds only finite non-negative dt and never moves time backwards
// phases belong to the instance; two instances never share ids or phases
// the same id, index, pose, and history always produce the same channel values
// non-finite pose fields fall back to standing still; naN never reaches a channel
// default channels (sway, breathe, glance, lean, headTurn, hemLift, propSwing) follow a classic billboard rig
// a new id seeds its phase from index * phaseStep, so a known id keeps its phase; instances never share ids or phases
// pose.moving clamps to [-1, 1] and scales the stride; gait defaults to time * gaitFrequency; non-finite means standing
// blink cycles from time and phase; setPhase overrides a rhythm and reset() clears time and every phase

import { defineFactory, finishApi } from "../../control/factory.js";

// clamp a finite value to [-1, 1], else 0
const clampUnit = (value) => (typeof value === "number" && Number.isFinite(value))
  ? Math.max(-1, Math.min(1, value))
  : 0;

// classic billboard channels: small idle oscillations plus gait-scaled motion
const DEFAULT_CHANNELS = Object.freeze([
  { name: "sway", amplitude: 0.018, frequency: 1.1, gait: 0.010 },
  { name: "breathe", amplitude: 0.012, frequency: 2.3, lift: 0.004 },
  { name: "glance", amplitude: 0.080, frequency: 0.4, phaseScale: 2.0 },
  { name: "lean", amplitude: 0.012, frequency: 0.7, gait: 0.018 },
  { name: "headTurn", amplitude: 0.030, frequency: 0.55, phaseScale: 1.7, gait: 0.012 },
  { name: "hemLift", amplitude: 0.020, frequency: 1.4, phaseShift: 1.1, gait: 0.026 },
  { name: "propSwing", amplitude: 0.040, frequency: 1.6, phaseShift: 2.2, gait: 0.035 },
]);

// return a finite value or the fallback
const finiteOr = (value, fallback) => (typeof value === "number" && Number.isFinite(value)) ? value : fallback;

// validate and normalize channel descriptions
function normalizeChannels(channels) {
  if (!Array.isArray(channels) || channels.length === 0) throw new TypeError("channels must be a non-empty array");
  return channels.map((entry, index) => {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim()) {
      throw new TypeError(`channel ${index} needs a non-empty name`);
    }
    return {
      name: entry.name.trim(),
      amplitude: finiteOr(entry.amplitude, 0),
      frequency: finiteOr(entry.frequency, 0),
      phaseScale: finiteOr(entry.phaseScale, 1),
      phaseShift: finiteOr(entry.phaseShift, 0),
      gait: finiteOr(entry.gait, 0),
      lift: finiteOr(entry.lift, 0),
    };
  });
}

// create the per-instance procedural motion driver
export function createProceduralMotion(options) {

  options ??= {};

  const channels = normalizeChannels(options.channels ?? DEFAULT_CHANNELS);

  // rhythm
  const phaseStep = finiteOr(options.phaseStep, 1.7);
  const gaitFrequency = finiteOr(options.gaitFrequency, 3);
  const blinkPeriod = finiteOr(options.blinkPeriod, 4);
  const blinkDuration = finiteOr(options.blinkDuration, 0.12);
  const blinkSpeed = finiteOr(options.blinkSpeed, 0.5);

  // phases by id, and the shared clock
  const phases = new Map();

  let time = 0;

  // advance time by one finite, non-negative step -> number
  function update(dt) {
    if (typeof dt === "number" && Number.isFinite(dt)) time += Math.max(0, dt);
    return time;
  }

  // return a stable phase for an id, seeding it from the index on first use
  function phaseOf(id, index) {
    if (phases.has(id)) return phases.get(id);
    const phase = finiteOr(index, 0) * phaseStep;
    phases.set(id, phase);
    return phase;
  }

  // compute the shared stride and step-lift terms for one pose
  function motionTerms(pose) {
    const moving = clampUnit(pose?.moving);
    const gait = finiteOr(pose?.gait, time * gaitFrequency);
    return { stride: Math.sin(gait) * moving, stepLift: Math.abs(Math.cos(gait)) * moving };
  }

  // sample every channel for one id and pose -> { [channel]: number }
  function sample(id, index = 0, pose = {}) {
    const phase = phaseOf(id, index);
    const { stride, stepLift } = motionTerms(pose);
    const out = {};

    for (const channel of channels) {
      const wave = Math.sin(time * channel.frequency + phase * channel.phaseScale + channel.phaseShift);
      out[channel.name] = channel.amplitude * wave + channel.gait * stride + channel.lift * stepLift;
    }

    return out;
  }

  // sample one channel, returning zero for an unknown channel -> number
  function value(id, name, index = 0, pose = {}) {
    const channel = channels.find((entry) => entry.name === name);
    if (!channel) return 0;
    const phase = phaseOf(id, index);
    const { stride, stepLift } = motionTerms(pose);
    const wave = Math.sin(time * channel.frequency + phase * channel.phaseScale + channel.phaseShift);
    return channel.amplitude * wave + channel.gait * stride + channel.lift * stepLift;
  }

  // report whether an id is blinking, seeded from its index on first use -> boolean
  function blink(id, index = 0) {
    const phase = phaseOf(id, index);
    if (!(blinkPeriod > 0)) return false;

    // euclidean modulo so a negative phase still lands in [0, period)
    const cycle = (((time * blinkSpeed + phase) % blinkPeriod) + blinkPeriod) % blinkPeriod;
    return cycle < blinkDuration;
  }

  // override an id's phase, for authored rhythms or save/restore
  function setPhase(id, phase) {
    phases.set(id, finiteOr(phase, 0));
  }

  // forget time and every per-id phase
  function reset() {
    phases.clear();
    time = 0;
  }

  // return the accumulated time and channel names
  function stats() {
    return { time, phases: phases.size, channels: channels.map((entry) => entry.name) };
  }

  // forget time and phases
  function dispose() {
    reset();
  }

  const api = {
    id: options.id ?? "procedural", // optional kernel system id
    update,                         // advance time by dt seconds
    sample,                         // all channel values for one id
    value,                          // one channel value for one id
    blink,                          // blink state for one id
    setPhase,                       // override one id's phase
    reset,                          // clear time and phases
    time: () => time,               // current accumulated time -> number
    stats,                          // time, phase count, channel names
    dispose,                        // forget time and phases
  };

  return finishApi(api, options.signal);

}

defineFactory(createProceduralMotion, {
  name:    "procmtn",
  tier:    "service",
  summary: "deterministic idle and gait oscillators per entity id",
  options: {
    id: {
      kind: "value",
      type: "string",
      doc: "instance id"
    },
    channels: {
      kind: "value",
      type: "array",
      doc: "channel definitions"
    },
    phaseStep: {
      kind: "value",
      type: "number",
      doc: "phase offset per index"
    },
    gaitFrequency: {
      kind: "value",
      type: "number",
      doc: "gait cycles per second"
    },
    blinkPeriod: {
      kind: "value",
      type: "number",
      doc: "seconds between blinks"
    },
    blinkDuration: {
      kind: "value",
      type: "number",
      doc: "blink length"
    },
    blinkSpeed: {
      kind: "value",
      type: "number",
      doc: "blink rate"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "update",
    "sample",
    "value",
    "blink",
    "setPhase",
    "reset",
    "time",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "disposed"
  ]
});