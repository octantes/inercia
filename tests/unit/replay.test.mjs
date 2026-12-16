import test from "node:test";
import assert from "node:assert/strict";
import { createReplay } from "../../services/devtls/replay.js";

function recordSamples(replay, samples) {
  replay.startRecording();
  for (const [time, state] of samples) replay.recordFrame(state, time);
  replay.stopRecording();
}

test("recordFrame only records while recording", () => {
  const replay = createReplay();
  assert.equal(replay.recordFrame({ a: 1 }), false);
  replay.startRecording();
  assert.equal(replay.recordFrame({ a: 1 }), true);
  assert.equal(replay.stats().frames, 1);
});

test("recordFrame clones state", () => {
  const replay = createReplay();
  const state = { hp: 5 };
  replay.startRecording();
  replay.recordFrame(state, 0);
  state.hp = 99;
  assert.deepEqual(replay.sample(0), { hp: 5 });
});

test("default time is evenly spaced and nondecreasing", () => {
  const replay = createReplay({ fps: 10 });
  replay.startRecording();
  replay.recordFrame({ n: 0 });
  replay.recordFrame({ n: 1 });
  replay.recordFrame({ n: 2 }, 0.05);
  assert.deepEqual(replay.frames.map((f) => f.time), [0, 0.1, 0.1]);
});

test("sample blends numbers between frames", () => {
  const replay = createReplay();
  recordSamples(replay, [
    [0, { x: 0, nested: { y: 10 } }],
    [1, { x: 10, nested: { y: 20 } }],
  ]);
  assert.deepEqual(replay.sample(0.5), { x: 5, nested: { y: 15 } });
});

test("sample clamps outside the timeline", () => {
  const replay = createReplay();
  recordSamples(replay, [[1, { x: 1 }], [2, { x: 2 }]]);
  assert.deepEqual(replay.sample(0), { x: 1 });
  assert.deepEqual(replay.sample(99), { x: 2 });
});

test("custom interpolate replaces the default", () => {
  const replay = createReplay({ interpolate: (a, b, t) => ({ label: `${a.label}->${b.label}@${t}` }) });
  recordSamples(replay, [[0, { label: "a" }], [2, { label: "b" }]]);
  assert.deepEqual(replay.sample(1), { label: "a->b@0.5" });
});

test("sample is pure and returns a copy", () => {
  const replay = createReplay();
  recordSamples(replay, [[0, { x: 1 }], [1, { x: 2 }]]);
  const state = replay.sample(0.5);
  state.x = 100;
  assert.deepEqual(replay.sample(0.5), { x: 1.5 });
});

test("maxFrames bounds the recording and drops the oldest", () => {
  const replay = createReplay({ maxFrames: 2 });
  replay.startRecording();
  for (let i = 0; i < 5; i++) replay.recordFrame({ i }, i);
  assert.deepEqual(replay.frames.map((f) => f.state.i), [3, 4]);
});

test("update advances the cursor and samples", () => {
  const replay = createReplay();
  recordSamples(replay, [[0, { x: 0 }], [1, { x: 10 }]]);
  replay.play();
  const state = replay.update(0.5);
  assert.deepEqual(state, { x: 5 });
  assert.ok(Math.abs(replay.stats().cursor - 0.5) < 1e-9);
});

test("non-looping playback stops at the end", () => {
  const replay = createReplay();
  recordSamples(replay, [[0, { x: 0 }], [1, { x: 10 }]]);
  replay.play();
  const state = replay.update(5);
  assert.deepEqual(state, { x: 10 });
  assert.equal(replay.stats().playing, false);
});

test("looping playback wraps", () => {
  const replay = createReplay({ loop: true });
  recordSamples(replay, [[0, { x: 0 }], [1, { x: 10 }]]);
  replay.play({ loop: true });
  replay.update(1.5);
  assert.equal(replay.stats().playing, true);
  assert.ok(Math.abs(replay.stats().cursor - 0.5) < 1e-9);
});

test("speed scales playback", () => {
  const replay = createReplay({ speed: 2 });
  recordSamples(replay, [[0, { x: 0 }], [2, { x: 20 }]]);
  replay.play();
  replay.update(0.5);
  assert.ok(Math.abs(replay.stats().cursor - 1) < 1e-9);
});

test("seek moves the cursor and samples", () => {
  const replay = createReplay();
  recordSamples(replay, [[0, { x: 0 }], [2, { x: 20 }]]);
  assert.deepEqual(replay.seek(1), { x: 10 });
  assert.equal(replay.stats().cursor, 1);
});

test("dt <= 0 during playback is a no-op", () => {
  const replay = createReplay();
  recordSamples(replay, [[0, { x: 0 }], [1, { x: 10 }]]);
  replay.play();
  replay.update(0.5);
  replay.update(0);
  assert.ok(Math.abs(replay.stats().cursor - 0.5) < 1e-9);
});

test("serialize and deserialize round-trip a timeline", () => {
  const replay = createReplay({ loop: true, speed: 2 });
  recordSamples(replay, [[0, { x: 0 }], [1, { x: 10 }]]);

  const payload = replay.serialize();
  const next = createReplay();
  const result = next.deserialize(payload);
  assert.equal(result.ok, true);
  assert.deepEqual(next.frames.map((f) => f.state), [{ x: 0 }, { x: 10 }]);
  assert.equal(next.stats().loop, true);
  assert.equal(next.stats().speed, 2);
});

test("deserialize sorts frames and rejects malformed input atomically", () => {
  const replay = createReplay();
  replay.deserialize([{ time: 2, state: { x: 2 } }, { time: 0, state: { x: 0 } }]);
  assert.deepEqual(replay.frames.map((f) => f.time), [0, 2]);

  const before = replay.frames.length;
  const result = replay.deserialize([{ time: "bad", state: {} }]);
  assert.equal(result.ok, false);
  assert.equal(replay.frames.length, before);
});

test("duration reports the recorded span", () => {
  const replay = createReplay();
  assert.equal(replay.duration(), 0);
  recordSamples(replay, [[1, {}], [3, {}]]);
  assert.equal(replay.duration(), 2);
});

test("clear and dispose reset the replay", () => {
  const replay = createReplay();
  recordSamples(replay, [[0, {}], [1, {}]]);
  replay.clear();
  assert.equal(replay.stats().frames, 0);
  assert.equal(replay.stats().recording, false);
  replay.dispose();
  assert.equal(replay.frames.length, 0);
});