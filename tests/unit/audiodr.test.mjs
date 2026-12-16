import test from "node:test";
import assert from "node:assert/strict";
import { createAudioDirector } from "../../services/audio/audiodr.js";

function makeContext() {
  const sources = [];
  const gains = [];
  const ctx = {
    destination: {},
    createGain: () => { const g = { gain: { value: 1 }, connect(to) { g.to = to; } }; gains.push(g); return g; },
    createBufferSource: () => {
      const src = {
        buffer: null,
        loop: false,
        connect() {},
        start() {},
        stop() { this.stopped = true; },
        stopped: false,
      };
      sources.push(src);

      return src;
    },
  };

  return { ctx, sources, gains };
}

function makeStorage(seed = {}) {
  const values = new Map(Object.entries(seed));
  return {
    get: async (k) => values.get(k),
    set: async (k, v) => { values.set(k, v); },
    values,
  };
}

test("without a context playTrack returns null", () => {
  const director = createAudioDirector({ audio: { context: null }, volume: 0.3 });
  assert.equal(director.playTrack({}), null);
  assert.equal(director.stats().volume, 0.3);
});

test("playTrack starts a looped source and reports playing", () => {
  const { ctx, sources } = makeContext();
  const director = createAudioDirector({ audio: { context: ctx } });
  const source = director.playTrack({ id: "track" });
  assert.equal(source, sources[0]);
  assert.equal(source.loop, true);
  assert.equal(director.stats().playing, true);
});

test("a new track crossfades the old one out", () => {
  const { ctx, sources } = makeContext();
  const director = createAudioDirector({ audio: { context: ctx }, crossfadeDuration: 1 });
  director.playTrack({ id: "a" });
  director.playTrack({ id: "b" });
  assert.equal(director.stats().crossfade, 1);
  director.update(0.5);
  assert.equal(sources[0].stopped, false);
  director.update(0.5);
  assert.equal(sources[0].stopped, true);
  assert.equal(director.stats().crossfade, 0);
});

test("setBpm and setVolume update state and persist volume", async () => {
  const { ctx } = makeContext();
  const storage = makeStorage();
  const director = createAudioDirector({ audio: { context: ctx }, storage, bpm: 90 });
  director.setBpm(140);
  director.setVolume(0.4);
  assert.equal(director.stats().bpm, 140);
  assert.equal(director.stats().volume, 0.4);
  await Promise.resolve();
  assert.equal(storage.values.get("musicVolume"), 0.4);
});

test("a stored volume is loaded on construction", async () => {
  const { ctx } = makeContext();
  const storage = makeStorage({ musicVolume: 0.25 });
  const director = createAudioDirector({ audio: { context: ctx }, storage });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(director.stats().volume, 0.25);
});

test("stopTrack and dispose stop sources", () => {
  const { ctx, sources } = makeContext();
  const director = createAudioDirector({ audio: { context: ctx } });
  director.playTrack({ id: "a" });
  director.stopTrack();
  assert.equal(sources[0].stopped, true);
  assert.equal(director.stats().playing, false);
  director.playTrack({ id: "b" });
  director.dispose();
  assert.equal(sources[1].stopped, true);
});

test("a crossfade ramps the old track's gain down and the new one's up", () => {
  const { ctx, gains } = makeContext();
  const director = createAudioDirector({ audio: { context: ctx }, crossfadeDuration: 2 });
  director.playTrack({ id: "a" });
  director.playTrack({ id: "b" });

  const [, fadeA, fadeB] = gains;
  assert.equal(fadeB.gain.value, 0);
  director.update(0.5);
  assert.equal(fadeA.gain.value, 0.75);
  assert.equal(fadeB.gain.value, 0.25);
  director.update(1.5);
  assert.equal(fadeB.gain.value, 1);
});

test("music goes through the audio service's music bus when there is one", () => {
  const { ctx, gains } = makeContext();
  const bus = { name: "music" };
  createAudioDirector({ audio: { context: ctx, createBus: (name) => (name === "music" ? bus : null) } });
  assert.equal(gains[0].to, bus);
});