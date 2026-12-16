import test from "node:test";
import assert from "node:assert/strict";
import { createAudio } from "../../services/audio/audio.js";
import { makeAudioContext as makeContext } from "./helpers.mjs";

test("throws when Web Audio is unavailable", () => {
  assert.throws(() => createAudio({ AudioContext: null }), TypeError);
});

test("emitters, buses, and stats", () => {
  const { ctx } = makeContext();
  const audio = createAudio({ context: ctx });
  const emitter = audio.createEmitter({ position: [1, 2, 3], volume: 0.5 });
  assert.equal(emitter.position[0], 1);
  assert.equal(emitter.panner.positionY.value, 2);
  assert.equal(audio.stats().emitters, 1);
  assert.equal(audio.createBus("music", 0.2), audio.createBus("music", 0.9));
  assert.equal(audio.stats().buses, 3);
  audio.removeEmitter(emitter);
  assert.equal(emitter.disposed, true);
  assert.equal(audio.stats().emitters, 0);
});

test("emitters follow their entity world plus offset", () => {
  const { ctx } = makeContext();
  const audio = createAudio({ context: ctx });
  const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1]);
  const emitter = audio.createEmitter({ entity: { world }, offset: [1, 0, 2] });
  audio.update(0, [0, 0, 0], [0, 0, -1], [0, 1, 0]);
  assert.equal(emitter.position[0], 11);
  assert.equal(emitter.position[1], 20);
  assert.equal(emitter.position[2], 32);
  assert.equal(ctx.listener.positionX.value, 0);
  assert.equal(ctx.listener.forwardZ.value, -1);
  assert.equal(ctx.listener.upY.value, 1);
});

test("play counts active sources until they end", () => {
  const { ctx, sources } = makeContext();
  const audio = createAudio({ context: ctx });
  const emitter = audio.createEmitter();
  const source = audio.play(emitter, {});
  assert.ok(source);
  assert.equal(audio.stats().activeSources, 1);
  sources[0].onended();
  assert.equal(audio.stats().activeSources, 0);
});

test("play rejects removed emitters and stop tolerates errors", () => {
  const { ctx } = makeContext();
  const audio = createAudio({ context: ctx });
  const emitter = audio.createEmitter();
  audio.removeEmitter(emitter);
  assert.equal(audio.play(emitter, {}), null);
  audio.stop({ stop() { throw new Error("already stopped"); } });
});

test("setMasterVolume and dispose", () => {
  const { ctx } = makeContext();
  const audio = createAudio({ context: ctx, masterVolume: 0.5 });
  assert.equal(audio.context, ctx);
  audio.setMasterVolume(0.25);

  const emitter = audio.createEmitter();

  audio.dispose();
  assert.equal(emitter.disposed, true);
  assert.equal(ctx.closed, true);
});