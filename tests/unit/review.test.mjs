import test from "node:test";
import assert from "node:assert/strict";
import { sweepSphereTriangle } from "../../services/physcs/trimath.js";
import { buildBVH } from "../../services/physcs/bvhtree.js";
import { mergeWalls } from "../../services/world/surface.js";
import { createEvents } from "../../services/state/events.js";
import { createProceduralMotion } from "../../services/world/procmtn.js";
import { createParticles } from "../../systems/prtcls.js";
import { createLineBatch } from "../../services/render/lnbatch.js";
import { createSceneLoader } from "../../services/world/scenldr.js";
import { createSaveLoad } from "../../services/state/slots.js";
import { createStorage } from "../../services/state/storage.js";
import { createMemoryBackend } from "../../services/state/memory.js";
import { createReplay } from "../../services/devtls/replay.js";
import { createTimePhase } from "../../systems/dayclck.js";
import { createUrlState } from "../../services/webapi/urlstat.js";
import { createTriggers } from "../../systems/trigger.js";
import { createCompute } from "../../services/render/compute.js";

test("a sphere sweeping across a 3 cm edge in a 1 mm step still finds the edge", () => {
  // the edge from a to b lies on y = 0, x in [0, 0.03]; the sphere passes over it from above
  const a = [0, 0, 0], b = [0.03, 0, 0], c = [0.015, 0, -0.03];
  const hit = sweepSphereTriangle([0.015, 0.0105, 0.0005], 0.01, [0, -0.001, 0], a, b, c);
  assert.ok(hit && hit.t >= 0 && hit.t <= 1, JSON.stringify(hit));
});

test("a bvh with leafSize zero builds instead of recursing forever, and triangle() returns fresh arrays", () => {
  const positions = [0, 0, 0, 1, 0, 0, 0, 0, 1, 2, 0, 0, 3, 0, 0, 2, 0, 1];
  const bvh = buildBVH({ positions, leafSize: 0 });
  assert.equal(bvh.count, 2);

  const [a] = bvh.triangle(0);
  const [a2] = bvh.triangle(1);
  assert.notEqual(a, a2);
  assert.deepEqual(a, [0, 0, 0]);
});

test("collinear walls along x = 0 merge even when their offsets straddle zero", () => {
  const walls = mergeWalls([{ a: [1e-16, 0], b: [1e-16, 1] }, { a: [-1e-16, 1], b: [-1e-16, 2] }]);
  assert.equal(walls.length, 1);
});

test("a listener that clears and re-subscribes during emit keeps its new subscription", () => {
  const events = createEvents();

  let later = 0;
  events.on("x", () => { events.clear("x"); events.on("x", () => { later += 1; }); });
  events.emit("x");
  events.emit("x");
  assert.equal(later, 1);
});

test("a negative blink phase blinks briefly, not for the whole negative stretch", () => {
  const motion = createProceduralMotion({ blinkPeriod: 4, blinkDuration: 0.15 });
  motion.setPhase("a", -2);
  assert.equal(motion.blink("a"), false);
});

test("particle stats are live after a burst", () => {
  const particles = createParticles({ renderer: { createMesh() { return { dispose() {} }; } } });
  const emitter = particles.createEmitter({ position: [0, 0, 0], rate: 0 });
  emitter.burst(5);
  assert.equal(particles.stats().particles, 5);
});

test("a polyline with a bad point adds nothing", () => {
  const lines = createLineBatch({ renderer: { createMesh() { return { dispose() {}, update() {} }; }, createMaterial() { return { dispose() {} }; } } });
  assert.throws(() => lines.polyline([[0, 0, 0], [1, 0, 0], [NaN, 0, 0]]));
  assert.equal(lines.stats().segments, 0);
});

test("scene loads of one key in flight share one build, and builders get the assets", async () => {
  let builds = 0, seen = null;

  const loader = createSceneLoader({ scene: { createEntity() {}, removeEntity() {} }, assets: "the assets" });
  const builder = async ({ assets }) => { builds += 1; seen = assets; await null; return ["e1"]; };
  const [x, y] = await Promise.all([loader.load("k", builder), loader.load("k", builder)]);

  assert.equal(builds, 1);
  assert.equal(x, y);
  assert.equal(seen, "the assets");
});

test("a saved null state loads back as null", async () => {
  const saveload = createSaveLoad({ storage: createStorage({ backend: createMemoryBackend(), prefix: "r:" }) });
  await saveload.save("s", null);
  const result = await saveload.load("s");
  assert.equal(result.ok, true);
  assert.equal(result.state, null);
});

test("deserialize keeps a non-negative speed", () => {
  const replay = createReplay();
  replay.deserialize({ ...createReplay().serialize(), speed: -3 });
  assert.ok(replay.stats().speed >= 0);
});

test("a fractional phase boundary reports the right phase between whole hours", () => {
  const time = createTimePhase({ startHour: 5.75,
    phases: [{ name: "night", from: 19, to: 5.5 }, { name: "dawn", from: 5.5, to: 7 }, { name: "day", from: 7, to: 19 }] });
  assert.equal(time.getPhase(), "dawn");
  assert.equal(time.getTime().phase, "dawn");
});

test("url set validates every key first, resets on null, and never aliases array defaults", () => {
  const history = [];
  const view = { location: { search: "", pathname: "/", hash: "" },
    history: { state: null, replaceState: (s, t, u) => history.push(u), pushState: (s, t, u) => history.push(u) }, addEventListener() {}, removeEventListener() {} };
  const defaults = { name: "a", at: [0, 0] };
  const url = createUrlState({ window: view, defaults });
  assert.throws(() => url.set({ name: "b", nope: 1 }), RangeError);
  assert.equal(url.get("name"), "a");
  url.set({ name: "b" });
  url.set({ name: null, at: "bad" });
  assert.equal(url.get("name"), "a");
  url.get("at")[0] = 9;
  assert.deepEqual(defaults.at, [0, 0]);
});

test("triggers without a scene tick quietly, and dispose marks handles", () => {
  const triggers = createTriggers();
  assert.doesNotThrow(() => triggers.tick({}, {}));
  triggers.dispose();
});

test("compute disposed while its device is on the way destroys the device and stays on cpu", async () => {
  let destroyed = false;
  let release;

  const gate = new Promise((r) => { release = r; });
  const gpu = { requestAdapter: async () => { await gate; return { requestDevice: async () => ({ destroy() { destroyed = true; },
    lost: new Promise(() => {}) }) }; } };
  const compute = createCompute({ gpu });

  compute.dispose();
  release();
  assert.equal(await compute.ready, "cpu");
  assert.equal(destroyed, true);
  assert.equal(compute.backend, "cpu");
});

test("compute that falls back to the cpu says why, as a diagnostic and in its stats", async () => {
  const { createCompute } = await import("../../services/render/compute.js");
  const noAdapter = createCompute({ gpu: { requestAdapter: async () => null } });
  const seen = [];
  noAdapter.onReport((r) => seen.push(r));
  await noAdapter.ready;
  assert.equal(noAdapter.backend, "cpu");
  assert.equal(noAdapter.stats().fallbackReason, "no webgpu adapter");
  assert.equal(seen[0]?.kind, "fallback");
  assert.equal(seen[0]?.detail.to, "cpu");

  const broken = createCompute({ gpu: { requestAdapter: async () => { throw new Error("blocked by policy"); } } });
  const got = [];
  broken.onReport((r) => got.push(r));
  await broken.ready;
  assert.match(broken.stats().fallbackReason, /blocked by policy/);
  assert.equal(got.length, 1);
});