// audiodr is the music/mood director; crossfades tracks, holds bpm, remembers volume
// owns music sources, the crossfade timer, bpm, and volume persistence

// CONTRACT: createAudioDirector(options) -> { playTrack, stopTrack, setBpm, setVolume, setOptions, getOptions, update,
//   onReport, reports, dispose, stats }

// INVARIANTS
// volume is a live setting from 0 to 1, persisted like setVolume; any other value is ignored and reported
// stopping an ended track or disconnecting a gone gain throws in Web Audio; expected cleanup, silent
// uses audio.context or constructs one; without a context playTrack returns null
// playTrack starts a looped source; over the crossfade the new gain rises 0 -> 1, the old falls 1 -> 0, then stops
// setVolume takes a finite number >= 0 and persists "musicVolume" when storage is given
// the stored volume loads once and never overrides one set before it arrived
// update(dt) ignores a non-positive dt; it advances the crossfade, sets both gains and stops the old source at zero
// music routes through the audio service's "music" bus when it has one, else straight to the destination
// stopTrack stops both current and fading sources
// dispose stops all sources and closes only a context it made; playTrack after dispose returns null
// music routes through the audio service's music bus, so master volume applies; without one it makes its own context

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create the music director
export function createAudioDirector(options) {

  options ??= {};

  const report = reporter("audiodr");
  const audio = options.audio;
  const storage = options.storage;

  // the audio context: the audio service's, or one of its own
  const ownsContext = !audio?.context && typeof AudioContext !== "undefined";
  const ctx = audio?.context ?? (ownsContext ? new AudioContext() : null);
  const musicGain = ctx ? ctx.createGain() : null;

  // tempo and volume
  let bpm = options.bpm ?? 120;
  let volume = options.volume ?? 1;
  let volumeSet = false;                                  // a volume set before the stored one loads wins over it
  let gone = false;

  // the playing track and the crossfade into the next
  let currentTrack = null;
  let currentSource = null;
  let targetSource = null;
  let currentFade = null;                                 // gain node of the incoming source
  let targetFade = null;                                  // gain node of the outgoing source
  let crossfade = 0;
  let crossfadeDuration = options.crossfadeDuration ?? 1;

  if (musicGain) {
    musicGain.gain.value = volume;
    const bus = typeof audio?.createBus === "function" ? audio.createBus("music") : null;
    musicGain.connect(bus ?? ctx.destination);
  }

  // load a remembered music volume from storage
  async function initVolume() {
    if (storage) {
      const v = await storage.get("musicVolume");
      if (gone || volumeSet) return;
      if (typeof v === "number") { volume = v; if (musicGain) musicGain.gain.value = v; }
    }
  }

  initVolume().catch(() => {});

  // start a track and crossfade the previous one out -> AudioBufferSourceNode | null
  function playTrack(buffer, playOpts = {}) {
    playOpts ??= {};

    if (!ctx || gone) return null;

    // a playing track becomes the one fading out
    if (currentSource) {
      // a track already fading out is cut, or it would loop on forever
      if (targetSource) { try { targetSource.stop(); } catch {} }
      targetSource = currentSource;
      targetFade = currentFade;
      crossfade = crossfadeDuration;
    }

    currentTrack = buffer;

    // the new track, looped unless told otherwise
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = playOpts.loop ?? true;

    // faded in when crossfading, else at full volume
    const fade = ctx.createGain();
    fade.gain.value = targetSource && crossfade > 0 ? 0 : 1;
    src.connect(fade);
    fade.connect(musicGain ?? ctx.destination);
    src.start();
    currentSource = src;
    currentFade = fade;

    return currentSource;
  }

  // stop the current and fading sources
  function stopTrack() {
    if (currentSource) { try { currentSource.stop(); } catch {} currentSource = null; }
    if (targetSource) { try { targetSource.stop(); } catch {} targetSource = null; }
    currentFade = null;
    targetFade = null;
    currentTrack = null;
    crossfade = 0;
  }

  // set the reported bpm
  function setBpm(v) { bpm = v; }

  // set and persist the music volume
  function setVolume(v) {
    if (!Number.isFinite(v) || v < 0) throw new TypeError("volume must be a finite number >= 0");
    volumeSet = true;
    volume = v;
    if (musicGain) musicGain.gain.value = v;
    if (storage) storage.set("musicVolume", v).catch(() => {});
  }

  // advance the crossfade timer and stop the old source
  function update(dt) {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    if (crossfade > 0) {
      crossfade = Math.max(0, crossfade - dt);

      const t = crossfadeDuration > 0 ? 1 - crossfade / crossfadeDuration : 1;

      if (currentFade) currentFade.gain.value = t;
      if (targetFade) targetFade.gain.value = 1 - t;

      if (crossfade === 0 && targetSource) {
        try { targetSource.stop(); } catch {}
        targetSource = null;
        targetFade = null;
      }
    }
  }

  // stop all sources, and close the context when this director made it
  function dispose() {
    gone = true;
    stopTrack();
    try { musicGain?.disconnect(); } catch {}
    if (ownsContext) ctx?.close?.().catch?.(() => {});
  }

  // return playback and mix state
  function stats() { return { bpm, volume, playing: !!currentSource, crossfade }; }

  // the live setting: the music volume -> { volume }
  function getOptions() {
    return { volume };
  }

  // change the music volume while running; returns the keys taken -> string[]
  function setOptions(partial) {
    const v = partial?.volume;
    if (v === undefined) return [];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0
      || v > 1) { report.warning("option", "volume ignored: not a number from 0 to 1", { key: "volume" }); return []; }
    setVolume(v);
    return ["volume"];
  }

  const api = { playTrack, stopTrack, setBpm, setVolume, setOptions, getOptions, update, dispose, stats };
  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createAudioDirector, {
  name:    "audiodr",
  tier:    "service",
  summary: "looped music with timed crossfades and a persisted volume",
  options: {
    audio: {
      kind: "capability",
      of: "audio",
      doc: "audio service to play through"
    },
    storage: {
      kind: "capability",
      of: "storage",
      doc: "persists musicVolume"
    },
    bpm: {
      kind: "value",
      type: "number",
      doc: "tempo"
    },
    volume: {
      kind: "value",
      live: true,
      setting: true,
      min: 0,
      max: 1,
      step: 0.05,
      group: "sound",
      type: "number",
      doc: "music volume 0..1"
    },
    crossfadeDuration: {
      kind: "value",
      type: "number",
      doc: "seconds a crossfade lasts"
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
    "playTrack",
    "stopTrack",
    "setBpm",
    "setVolume",
    "update",
    "dispose",
    "stats"
  ],
  values: [
    "reports",
    "disposed"
  ],
  reports: [
    "option"
  ]
});