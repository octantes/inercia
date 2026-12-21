import test from "node:test";
import assert from "node:assert/strict";
import { createMonitor } from "../../control/monitor.js";
import { createOrchestrator } from "../../control/orchstr.js";
import { createCharacterController } from "../../systems/charctl.js";
import { createStore } from "../../services/state/store.js";
import { reporter, finishApi } from "../../control/factory.js";

// a source that reports, with stats
function source(name) {
  const report = reporter(name);
  return { report, api: finishApi({ stats: () => ({ n: 1, on: true, mode: "x" }), dispose() {} }, undefined, undefined, report) };
}

test("metrics are one namespaced snapshot of every source's own stats, built when asked", () => {
  const m = createMonitor();
  const a = source("a");
  m.add("first", a.api);
  m.add("broken", { stats: () => { throw new Error("stats broke"); } });

  const snap = m.metrics();
  assert.deepEqual(snap.first, { n: 1, on: true, mode: "x" }, "booleans and strings are kept, not only numbers");
  assert.equal(snap.broken, undefined);
  m.metrics();
  assert.equal(m.stats().sourceErrors, 2, "every failed stats() is counted");
  assert.equal(m.diagnostics.filter((d) => d.code === "stats").length, 1, "and reported once per source");
});

test("diagnostics arrive stamped, counted by source and kind, and a throwing listener changes nothing", () => {
  let frame = 7;

  const m = createMonitor({ ticks: () => ({ frame, step: frame * 2 }) });
  const a = source("alpha");
  m.add("alpha", a.api);
  m.onDiagnostic(() => { throw new Error("listener broke"); });

  const seen = [];
  m.onDiagnostic((d) => seen.push(d));
  a.report.fallback("device", "no gpu, running on the cpu", { from: "webgpu", to: "cpu" });

  frame = 8;

  a.report.error("callback", new Error("bad listener"));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].frame, 7);
  assert.equal(seen[0].step, 14);
  assert.ok(Number.isFinite(seen[0].t), "every diagnostic carries monotonic time");
  assert.equal(seen[0].detail.from, "webgpu");
  assert.deepEqual(m.counts().alpha, { fallback: 1, error: 1 });
  assert.equal(m.stats().dropped, 2);

  for (let i = 0; i < 250; i += 1) a.report.warning("w", "n" + i);

  assert.equal(m.diagnostics.length, 200, "the history is bounded");
  m.remove("alpha");
  a.report.warning("w", "after");
  assert.equal(m.diagnostics.at(-1).message, "n249", "a removed source is no longer heard");
});

test("inspect lists live options from manifests and debug toggles, and both can be set", () => {
  const m = createMonitor();
  const walker = createCharacterController({});
  m.add("walker", walker);

  let wire = false;
  m.addToggle("colliders", { get: () => wire, set: (on) => { wire = on; }, doc: "collider wireframes" });
  m.addToggle("broken", { get: () => { throw new Error("no"); }, set: () => { throw new Error("no"); } });

  const view = m.inspect();
  const speed = view.options.find((o) => o.source === "walker" && o.key === "maxSpeed");
  assert.equal(speed.unit, "m/s");
  assert.equal(speed.value, 4.4);
  assert.equal(m.setOption("walker", "maxSpeed", 6), true);
  assert.equal(walker.getOptions().maxSpeed, 6);
  assert.equal(m.setOption("walker", "maxSpeed", "fast"), false);
  assert.ok(m.diagnostics.some((d) => d.source === "charctl" && d.code === "option"), "the ignored value is a diagnostic");
  assert.equal(m.setDebug("colliders", true), true);
  assert.equal(wire, true);
  assert.equal(m.setDebug("broken", true), false);
  assert.deepEqual(m.inspect().debug.find((t) => t.name === "colliders"), { name: "colliders", doc: "collider wireframes", on: true });
  assert.doesNotThrow(() => JSON.stringify(m.inspect()));
});

test("the orchestrator measures clock, kernel and world by name, and every error reaches onError once", () => {
  const errors = [];
  const store = createStore();

  let fail = true;

  const orch = createOrchestrator({
    world: { store },
    update: () => { if (fail) { fail = false; throw new Error("update broke"); } },
    render: () => {},
    requestFrame: () => 1, cancelFrame: () => {}, now: () => 0,
    onError: (d) => errors.push(d),
  });

  store.onChange?.(() => { throw new Error("subscriber broke"); });
  orch.step();
  store.set("k", 1);

  const s = orch.stats();
  assert.ok(s.clock && s.kernel && s.store, "namespaced: " + Object.keys(s));
  assert.equal(s.kernel.timings.update.calls, 1);
  assert.deepEqual(errors.map((e) => [e.source, e.code]), [["kernel", "system"], ["store", "callback"]]);
  assert.equal(errors[0].detail.system, "update");

  const view = orch.inspect();
  assert.ok(Array.isArray(view.diagnostics) && view.counts.kernel.error === 1);
  orch.dispose();
});

test("a traced loop is a timeline: frames of phase and system spans, with the diagnostics raised among them", () => {
  let t = 0;

  const orch = createOrchestrator({
    world: {},
    update: () => { t += 2; },
    render: () => { t += 1; },
    systems: [{ id: "noisy", phase: "update", order: 5, tick: () => { t += 1; throw new Error("noisy broke"); } }],
    requestFrame: () => 1, cancelFrame: () => {}, now: () => t,
  });
  orch.onReport(() => {});
  orch.monitor.onDiagnostic(() => {});
  assert.deepEqual(orch.timeline().frames, [], "nothing is traced until asked");
  orch.trace(2);

  for (let i = 0; i < 3; i += 1) orch.step();

  const { frames } = orch.timeline();
  assert.equal(frames.length, 2, "only the last frames are kept");

  const update = frames.at(-1).phases.find((p) => p.phase === "update");
  assert.deepEqual(update.systems.map((s) => s.id), ["update", "noisy"]);
  assert.equal(update.systems[1].failed, true);
  assert.ok(update.t1 >= update.t0 && update.systems[0].t1 - update.systems[0].t0 === 2);
  orch.trace(0);
  assert.deepEqual(orch.timeline().frames, []);
  orch.dispose();
});

test("a settings menu is one list and one call: player options from factories and the game, saved and restored", async () => {
  const { createRenderer } = await import("../../services/render/render.js");
  const { createAudioDirector } = await import("../../services/audio/audiodr.js");
  const { makeWebGLCanvas } = await import("./helpers.mjs");
  const m = createMonitor();
  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2" });
  const music = createAudioDirector({ audio: { context: { createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }), currentTime: 0 } } });
  m.add("renderer", renderer);
  m.add("music", music);
  m.add("walker", createCharacterController({}));

  let sensitivity = 1;
  m.addOption("game", "lookSensitivity",
    { get: () => sensitivity, set: (v) => { sensitivity = v; }, type: "number", min: 0.1,
    max: 3, step: 0.1, group: "controls", setting: true, doc: "mouse look speed" });

  const menu = m.settings();
  assert.deepEqual(menu.map((o) => o.source + "." + o.key).sort(),
    ["game.lookSensitivity", "music.volume", "renderer.ambientOcclusion", "renderer.bounceLight", "renderer.renderScale", "renderer.shadowMapSize"],
    "dev tuning like maxSpeed is not a player setting");
  assert.deepEqual(menu.find((o) => o.key === "shadowMapSize").values, [0, 512, 1024, 2048, 4096]);
  m.setOption("renderer", "renderScale", 0.5);
  m.setOption("game", "lookSensitivity", 2);

  const saved = JSON.parse(JSON.stringify(m.exportOptions({ settings: true })));

  m.setOption("renderer", "renderScale", 1);

  sensitivity = 1;

  const taken = m.applyOptions(saved);

  assert.equal(renderer.getOptions().renderScale, 0.5);
  assert.equal(sensitivity, 2);
  assert.equal(taken, Object.values(saved).reduce((n, v) => n + Object.keys(v).length, 0));
  assert.equal(m.applyOptions({ gone: { nope: 1 } }), 0);
  assert.ok(m.diagnostics.some((d) => d.code === "option" && /gone.nope/.test(d.message)));
  renderer.dispose();
});

test("monitors appear on the inspection hook for tools in the page, unless kept off it", () => {
  const hook = (globalThis[Symbol.for("inercia.inspect")] ??= { monitors: new Set(), listeners: new Set() });
  const seen = [];
  hook.listeners.add((m) => seen.push(m));

  const shown = createMonitor();
  const hidden = createMonitor({ expose: false });
  assert.ok(hook.monitors.has(shown));
  assert.ok(!hook.monitors.has(hidden));
  assert.ok(seen.includes(shown) && !seen.includes(hidden));
  shown.dispose();
  assert.ok(!hook.monitors.has(shown), "disposing takes it off");
  hook.listeners.clear();
});
test("onTrace hears every source that traces, later ones too, and follows them only while someone listens", async () => {
  const { createBehaviours } = await import("../../systems/behavr.js");
  const { createEvents } = await import("../../services/state/events.js");
  const events = createEvents();
  const graph = {
    nodes: [{ id: "a", type: "on", values: { event: "go" } }, { id: "b", type: "emit", values: { event: "went" } }],
    wires: [{ from: ["a", "out"], to: ["b", "in"] }],
  };
  const first = createBehaviours({ events, graphs: { g: graph } });
  const monitor = createMonitor();
  monitor.add("first", first);

  const heard = [];
  const off = monitor.onTrace((t) => heard.push(t.source + ":" + t.trace.events.map((e) => e.type).join()));
  const second = createBehaviours({ events, graphs: { g: graph } });
  monitor.add("second", second);

  events.emit("go", 1);
  first.tick({}); second.tick({});
  assert.deepEqual(heard, ["first:go", "second:go"]);

  off();
  events.emit("go", 2);
  first.tick({});
  assert.equal(heard.length, 2, "nothing after the last listener leaves");
  assert.equal(first.trace().tick, 1, "and the source stops building traces");
  monitor.dispose();
});

test("source(name) hands out the api added under that name, and null for any other", () => {
  const monitor = createMonitor({ expose: false });
  const api = { stats: () => ({}) };

  monitor.add("thing", api);
  assert.equal(monitor.source("thing"), api);
  assert.equal(monitor.source("other"), null);
  monitor.remove("thing");
  assert.equal(monitor.source("thing"), null);
});