import test from "node:test";
import assert from "node:assert/strict";
import { createProfiler } from "../../systems/profilr.js";

function makeSource(stats) {
  return { stats };
}

test("addSource validates and removeSource reports", () => {
  const profiler = createProfiler();
  assert.throws(() => profiler.addSource("", makeSource(() => ({}))), /non-empty/);
  assert.throws(() => profiler.addSource("a", {}), /stats/);
  assert.equal(profiler.addSource("a", makeSource(() => ({}))), "a");
  assert.equal(profiler.removeSource("a"), true);
  assert.equal(profiler.removeSource("a"), false);
});

test("sample flattens prefixed finite stats", () => {
  const profiler = createProfiler({ now: () => 10 });
  profiler.addSource("renderer", makeSource(() => ({ drawCalls: 5, triangles: 10, name: "x", bad: NaN })));
  const snap = profiler.sample();
  assert.deepEqual(snap, { t: 10, "renderer.drawCalls": 5, "renderer.triangles": 10 });
});

test("a throwing or malformed source is skipped, never fatal", () => {
  const profiler = createProfiler({ now: () => 7 });
  profiler.addSource("throws", { stats() { throw new Error("boom"); } });
  profiler.addSource("wrong", { stats: () => null });
  profiler.addSource("ok", makeSource(() => ({ n: 1 })));
  assert.deepEqual(profiler.sample(), { t: 7, "ok.n": 1 });
});

test("record stages a finite value for the next sample only", () => {
  const profiler = createProfiler();
  assert.throws(() => profiler.record("", 1), /non-empty/);
  assert.throws(() => profiler.record("x", NaN), /finite/);
  profiler.record("custom", 42);
  assert.equal(profiler.sample().custom, 42);
  assert.equal(profiler.sample().custom, undefined);
});

test("sample merges finite extra fields", () => {
  const profiler = createProfiler();
  const snap = profiler.sample({ extra: 7, bad: Infinity, name: "x" });
  assert.equal(snap.extra, 7);
  assert.equal(snap.bad, undefined);
  assert.equal(snap.name, undefined);
});

test("history drops the oldest sample at capacity", () => {
  const profiler = createProfiler({ history: 3 });

  let value = 0;
  profiler.addSource("s", makeSource(() => ({ value: ++value })));

  for (let i = 0; i < 4; i++) profiler.sample();

  assert.equal(profiler.stats().samples, 3);
  assert.equal(profiler.latest()["s.value"], 4);
  assert.deepEqual(profiler.summary("s.value"), { name: "s.value", count: 3, min: 2, max: 4, avg: 3, last: 4 });
});

test("latest returns null before any sample and a copy after", () => {
  const profiler = createProfiler();
  assert.equal(profiler.latest(), null);
  profiler.sample({ x: 1 });

  const snap = profiler.latest();
  assert.equal(snap.x, 1);
  snap.x = 9;
  assert.equal(profiler.latest().x, 1);
});

test("summary returns null for an unknown metric", () => {
  const profiler = createProfiler();
  profiler.sample({ x: 1 });
  assert.equal(profiler.summary("missing"), null);
});

test("begin and end measure with the injectable clock", () => {
  let time = 0;

  const profiler = createProfiler({ now: () => time });
  profiler.begin("frame");

  time = 5;

  assert.equal(profiler.end("frame"), 5);
  assert.equal(profiler.sample().frame, 5);
  assert.equal(profiler.end("missing"), null);
});

test("end without begin is ignored", () => {
  const profiler = createProfiler();
  assert.equal(profiler.end("frame"), null);
});

test("format prints one line per metric", () => {
  const profiler = createProfiler();
  profiler.addSource("s", makeSource(() => ({ draws: 2 })));
  profiler.sample();
  profiler.sample({ extra: 4 });

  const text = profiler.format();
  assert.match(text, /s\.draws last=2 min=2 max=2 avg=2\.000/);
  assert.match(text, /extra last=4 min=4 max=4 avg=4\.000/);
});

test("reset clears history and staged values", () => {
  const profiler = createProfiler();
  profiler.record("x", 1);
  profiler.sample();
  profiler.begin("frame");
  profiler.reset();
  assert.equal(profiler.stats().samples, 0);
  assert.equal(profiler.stats().timers, 0);
  assert.equal(profiler.sample().x, undefined);
});

test("export returns a JSON-safe copy", () => {
  const profiler = createProfiler({ now: () => 1 });
  profiler.sample({ x: 2 });

  const data = profiler.export();
  assert.equal(data.version, 1);
  assert.equal(data.samples.length, 1);
  assert.deepEqual(data.samples[0], { t: 1, x: 2 });
  data.samples[0].x = 9;
  assert.equal(profiler.latest().x, 2);
});

test("sources may be given as a map or pairs", () => {
  const source = makeSource(() => ({ n: 1 }));
  const mapped = createProfiler({ sources: { a: source } });
  assert.equal(mapped.sample()["a.n"], 1);
  const paired = createProfiler({ sources: [["b", source]] });
  assert.equal(paired.sample()["b.n"], 1);
});

test("tick samples by default and can be disabled", () => {
  const profiler = createProfiler({ now: () => 1 });
  profiler.tick();
  assert.equal(profiler.stats().samples, 1);
  const quiet = createProfiler({ autoSample: false });
  assert.equal(quiet.tick(), null);
  assert.equal(quiet.stats().samples, 0);
});

test("stats reports counters, never a copy of a sample", () => {
  const profiler = createProfiler({ history: 5, now: () => 3 });
  profiler.addSource("a", makeSource(() => ({ n: 1 })));
  profiler.sample();
  assert.deepEqual(profiler.stats(), { profiler: true, samples: 1, history: 5, sources: 1, timers: 0, sourceErrors: 0, monitored: false });
});

test("a throwing source is counted and reported once; nested stats flatten, non-numbers become state", () => {
  const profiler = createProfiler({ now: () => 1 });
  const seen = [];
  profiler.onReport((r) => seen.push(r.code));
  profiler.addSource("bad", { stats() { throw new Error("boom"); } });
  profiler.addSource("r", makeSource(() => ({ drawCalls: 3, backend: "webgl2", lost: false, phases: { update: { lastMs: 1.5 } }, list: [1, 2] })));

  const sample = profiler.sample();

  profiler.sample();
  assert.equal(sample["r.drawCalls"], 3);
  assert.equal(sample["r.phases.update.lastMs"], 1.5);
  assert.equal(sample["r.list"], undefined, "arrays are left out");
  assert.deepEqual(profiler.state(), { "r.backend": "webgl2", "r.lost": false });
  assert.equal(profiler.stats().sourceErrors, 2);
  assert.deepEqual(seen, ["stats"]);
});

test("with a monitor it samples everything the monitor measures, and never itself", async () => {
  const { createMonitor } = await import("../../control/monitor.js");
  const monitor = createMonitor();
  const profiler = createProfiler({ monitor, now: () => 0 });
  monitor.add("physics", makeSource(() => ({ bodies: 4, sleeping: true })));
  monitor.add("profiler", profiler);
  profiler.stats();

  const first = profiler.sample();
  assert.equal(first["physics.bodies"], 4);
  assert.equal(profiler.state()["physics.sleeping"], true);

  for (let i = 0; i < 3; i += 1) { profiler.stats(); profiler.sample(); }

  assert.ok(!Object.keys(profiler.latest()).some((k) => k.startsWith("profiler.")), "its own counters never feed back");
});

test("dispose drops sources and data", () => {
  const profiler = createProfiler();
  profiler.addSource("a", makeSource(() => ({ n: 1 })));
  profiler.sample();
  profiler.dispose();
  assert.equal(profiler.stats().sources, 0);
  assert.equal(profiler.stats().samples, 0);
});