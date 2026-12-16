// audio is the spatial audio service; wraps Web Audio with 3D emitters attachable to entities
// owns audio context, buses, emitter nodes, and playback handles

// CONTRACT: createAudio(options) -> { createEmitter, removeEmitter, createBus, setMasterVolume, setOptions, getOptions,
//   play, stop, update, onReport, reports, dispose, stats, context }

// INVARIANTS
// masterVolume is a live setting from 0 to 1; any other value is ignored and reported as option
// stopping a source twice or disconnecting a removed node throws in Web Audio; expected cleanup, silent
// requires a Web Audio context, either supplied as options.context or constructible
// createBus is idempotent by name; "master" and "default" exist at boot
// createEmitter returns a stable handle; removeEmitter disconnects and marks it disposed
// emitters follow entity.renderWorld ?? entity.world plus the local offset
// play starts at ctx.currentTime unless options.when is given and counts active sources
// update writes listener position/forward/up only when supplied
// dispose removes every emitter and closes the context
// web audio spatial service: HRTF panners, inverse distance, named gain buses (master and default), one-shot sources
// play(emitter, buffer, { loop?, when?, offset? }) returns the source; onended decrements the active-source count

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create the spatial audio service
export function createAudio(options) {

  options ??= {};

  const report = reporter("audio");
  const AudioContextImpl = options.AudioContext || (typeof globalThis !== "undefined" ? (globalThis.AudioContext || globalThis.webkitAudioContext) : null);
  const ctx = options.context || (AudioContextImpl ? new AudioContextImpl() : null);
  if (!ctx) throw new TypeError("Web Audio is unavailable");

  const master = ctx.createGain();
  master.gain.value = options.masterVolume ?? 1;
  master.connect(ctx.destination);

  const buses = new Map();
  const defaultBus = ctx.createGain();
  defaultBus.gain.value = 1;
  defaultBus.connect(master);
  buses.set("master", master);
  buses.set("default", defaultBus);

  const emitters = new Map();

  let nextEmitterId = 1;
  let activeSources = 0;

  // create or return a named gain bus -> GainNode
  function createBus(name, volume = 1) {
    if (buses.has(name)) return buses.get(name);
    const g = ctx.createGain();
    g.gain.value = volume;
    g.connect(master);
    buses.set(name, g);
    return g;
  }

  // set the master gain
  function setMasterVolume(v) {
    master.gain.value = v;
  }

  // create a panner/gain emitter and return its handle -> emitter
  function createEmitter(desc = {}) {
    desc ??= {};

    // a panner in 3d, with its distance falloff
    const id = nextEmitterId++;
    const panner = ctx.createPanner();
    panner.panningModel = "HRTF";
    panner.distanceModel = "inverse";
    panner.refDistance = desc.refDistance ?? 1;
    panner.maxDistance = desc.maxDistance ?? 10000;
    panner.rolloffFactor = desc.rolloff ?? 1;

    // its volume, after the panner
    const gain = ctx.createGain();
    gain.gain.value = desc.volume ?? 1;
    panner.connect(gain);

    // routed into its bus
    const busName = desc.bus ?? "default";
    const bus = buses.get(busName) || defaultBus;
    gain.connect(bus);

    // where it starts
    const position = desc.position ? [...desc.position] : [0, 0, 0];
    panner.positionX.value = position[0];
    panner.positionY.value = position[1];
    panner.positionZ.value = position[2];

    // the handle, kept by id
    const emitter = {
      id,
      panner,
      gain,
      bus: busName,
      position,
      entity: desc.entity ?? null,
      offset: desc.offset ? [...desc.offset] : [0, 0, 0],
      disposed: false,
    };
    emitters.set(id, emitter);

    return emitter;
  }

  // disconnect and dispose one emitter
  function removeEmitter(idOrHandle) {
    const id = idOrHandle && typeof idOrHandle === "object" ? idOrHandle.id : idOrHandle;
    const em = emitters.get(id);
    if (!em) return;
    try { em.panner.disconnect(); } catch {}
    try { em.gain.disconnect(); } catch {}

    em.disposed = true;

    emitters.delete(id);
  }

  // copy an attached entity's world position into the panner
  function updateEmitterPosition(em) {
    if (em.entity) {
      const m = em.entity.renderWorld ?? em.entity.world;
      if (m) {
        const off = em.offset;
        em.position[0] = m[12] + m[0]*off[0] + m[4]*off[1] + m[8]*off[2];
        em.position[1] = m[13] + m[1]*off[0] + m[5]*off[1] + m[9]*off[2];
        em.position[2] = m[14] + m[2]*off[0] + m[6]*off[1] + m[10]*off[2];
      }
    }

    em.panner.positionX.value = em.position[0];
    em.panner.positionY.value = em.position[1];
    em.panner.positionZ.value = em.position[2];
  }

  // start one buffer on an emitter and return the source -> AudioBufferSourceNode | null
  function play(emitterOrId, buffer, options = {}) {
    options ??= {};

    const em = typeof emitterOrId === "object" ? emitterOrId : emitters.get(emitterOrId);
    if (!em || em.disposed) return null;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") ctx.resume().catch(() => {});

    const src = ctx.createBufferSource();
    src.buffer = buffer;

    if (options.loop) src.loop = true;

    src.connect(em.panner);
    src.start(options.when ?? ctx.currentTime, options.offset ?? 0);

    activeSources++;
    src.onended = () => { activeSources = Math.max(0, activeSources - 1); };

    return src;
  }

  // stop a source and tolerate repeat stops
  function stop(source) {
    try { source.stop(); } catch {}
  }

  // sync emitter and listener positions for one step
  function update(dt, listenerPosition, listenerForward, listenerUp) {
    // update emitter positions
    for (const em of emitters.values()) {
      if (em.disposed) continue;
      updateEmitterPosition(em);
    }

    // update listener
    if (listenerPosition) {
      ctx.listener.positionX.value = listenerPosition[0];
      ctx.listener.positionY.value = listenerPosition[1];
      ctx.listener.positionZ.value = listenerPosition[2];
    }

    if (listenerForward) {
      ctx.listener.forwardX.value = listenerForward[0];
      ctx.listener.forwardY.value = listenerForward[1];
      ctx.listener.forwardZ.value = listenerForward[2];
    }

    if (listenerUp) {
      ctx.listener.upX.value = listenerUp[0];
      ctx.listener.upY.value = listenerUp[1];
      ctx.listener.upZ.value = listenerUp[2];
    }
  }

  // remove every emitter and close the context
  function dispose() {
    for (const em of [...emitters.values()]) removeEmitter(em);
    try { ctx.close(); } catch {}
  }

  // return emitter, source, and bus counts
  function stats() {
    return { emitters: emitters.size, activeSources, buses: buses.size };
  }

  // the live setting: the master volume -> { masterVolume }
  function getOptions() {
    return { masterVolume: master.gain.value };
  }

  // change the master volume while running; returns the keys taken -> string[]
  function setOptions(partial) {
    const v = partial?.masterVolume;
    if (v === undefined) return [];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0
      || v > 1) { report.warning("option", "masterVolume ignored: not a number from 0 to 1", { key: "masterVolume" }); return []; }
    setMasterVolume(v);
    return ["masterVolume"];
  }

  const api = {
    setOptions,      // change the master volume while running
    getOptions,      // read the master volume
    createEmitter,
    removeEmitter,
    createBus,
    setMasterVolume,
    play,
    stop,
    update,
    dispose,
    stats,
    context: ctx,
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createAudio, {
  name:    "audio",
  tier:    "service",
  summary: "spatial web audio: hrtf emitters following entities, gain buses, one-shot sources",
  options: {
    context: {
      kind: "value",
      type: "AudioContext",
      doc: "an existing context to use"
    },
    AudioContext: {
      kind: "hook",
      doc: "context constructor when none is given"
    },
    masterVolume: {
      kind: "value",
      live: true,
      setting: true,
      min: 0,
      max: 1,
      step: 0.05,
      group: "sound",
      type: "number",
      doc: "master gain"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "setOptions",
    "getOptions",
    "onReport",
    "createEmitter",
    "removeEmitter",
    "createBus",
    "setMasterVolume",
    "play",
    "stop",
    "update",
    "dispose",
    "stats"
  ],
  values: [
    "reports",
    "context",
    "disposed"
  ],
  reports: [
    "option"
  ]
});