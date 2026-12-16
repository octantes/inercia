import test from "node:test";
import assert from "node:assert/strict";
import { createProceduralMotion } from "../../services/world/procmtn.js";

test("default channels expose every classic billboard motion", () => {
  const motion = createProceduralMotion();
  const sample = motion.sample("a", 0, {});
  assert.deepEqual(Object.keys(sample).sort(), [
    "breathe", "glance", "headTurn", "hemLift", "lean", "propSwing", "sway",
  ]);
  for (const value of Object.values(sample)) assert.ok(Number.isFinite(value));
});

test("custom channels validate their shape", () => {
  assert.throws(() => createProceduralMotion({ channels: [] }), /non-empty/);
  assert.throws(() => createProceduralMotion({ channels: [{ amplitude: 1 }] }), /name/);
  assert.throws(() => createProceduralMotion({ channels: [{ name: "  " }] }), /name/);
});

test("custom channels report only their names", () => {
  const motion = createProceduralMotion({ channels: [{ name: "bob", amplitude: 2, frequency: 0 }] });
  assert.deepEqual(motion.stats().channels, ["bob"]);
  assert.deepEqual(motion.sample("a"), { bob: 0 });
});

test("update accumulates only finite non-negative dt", () => {
  const motion = createProceduralMotion();
  assert.equal(motion.update(0.5), 0.5);
  assert.equal(motion.update(-1), 0.5);
  assert.equal(motion.update(NaN), 0.5);
  assert.equal(motion.update(Infinity), 0.5);
  assert.equal(motion.update(0), 0.5);
  assert.equal(motion.update("2"), 0.5);
  assert.equal(motion.update(0.25), 0.75);
  assert.equal(motion.time(), 0.75);
});

test("the same id, index, pose, and history produce the same values", () => {
  const a = createProceduralMotion();
  const b = createProceduralMotion();
  const pose = { moving: 1, gait: 2 };
  a.update(1.7);
  b.update(1.7);
  assert.deepEqual(a.sample("hero", 0, pose), b.sample("hero", 0, pose));
});

test("two instances never share phases", () => {
  const motion = createProceduralMotion();
  motion.setPhase("a", 0);
  motion.setPhase("b", Math.PI / 2);
  const first = motion.sample("a", 0, {});
  const second = motion.sample("b", 0, {});
  assert.notDeepEqual(first, second);
});

test("a new id is seeded from its index", () => {
  const first = createProceduralMotion();
  const second = createProceduralMotion();
  const shared = createProceduralMotion();
  assert.deepEqual(first.sample("x", 0), first.sample("y", 0));
  assert.notDeepEqual(first.sample("x", 0), second.sample("x", 1));

  // the index only seeds the first lookup; a known id keeps its phase
  assert.deepEqual(shared.sample("x", 0), shared.sample("x", 3));
});

test("value returns one channel and zero for unknown names", () => {
  const motion = createProceduralMotion();
  const sample = motion.sample("a", 0, {});
  assert.equal(motion.value("a", "sway", 0, {}), sample.sway);
  assert.equal(motion.value("a", "missing", 0, {}), 0);
});

test("non-finite pose fields fall back to standing still", () => {
  const motion = createProceduralMotion({ channels: [{ name: "gait", amplitude: 0, gait: 1 }] });
  assert.equal(motion.value("a", "gait", 0, { moving: NaN, gait: NaN }), 0);
  assert.equal(motion.value("a", "gait", 0, { moving: 5 }), Math.sin(0));
});

test("gait motion is scaled by the moving clamp", () => {
  const motion = createProceduralMotion({ channels: [{ name: "step", amplitude: 0, gait: 1 }] });
  assert.equal(motion.value("a", "step", 0, { moving: 0, gait: 0 }), 0);
  assert.equal(motion.value("a", "step", 0, { moving: 1, gait: Math.PI / 2 }), 1);
  assert.equal(motion.value("a", "step", 0, { moving: 1, gait: 0 }), 0);
});

test("blink cycles deterministically", () => {
  const motion = createProceduralMotion({ blinkPeriod: 2, blinkDuration: 0.5, blinkSpeed: 1 });
  assert.equal(motion.blink("a", 0), true);
  motion.update(0.6);
  assert.equal(motion.blink("a", 0), false);
  motion.update(1.4);
  assert.equal(motion.blink("a", 0), true);
});

test("setPhase overrides a phase and reset clears everything", () => {
  const motion = createProceduralMotion();
  motion.sample("a", 0);
  motion.setPhase("a", Math.PI);
  assert.equal(motion.stats().phases, 1);
  assert.ok(Math.abs(motion.value("a", "sway", 0, {})) < 1e-12);
  motion.reset();
  assert.equal(motion.time(), 0);
  assert.equal(motion.stats().phases, 0);
});

test("stats reports accumulated time and channel names", () => {
  const motion = createProceduralMotion({ channels: [{ name: "only", amplitude: 1 }] });
  motion.update(2);
  motion.sample("a", 0);
  motion.sample("b", 1);
  assert.deepEqual(motion.stats(), { time: 2, phases: 2, channels: ["only"] });
});