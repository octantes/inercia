import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../../control/kernel.js";

function makeKernel(options = {}) {
  let paused = false;

  const kernel = createKernel({
    now: options.now ?? (() => 0),
    pause: () => { paused = true; },
    stepTime: options.stepTime ?? 1 / 60,
    budgetMs: options.budgetMs,
    onOverrun: options.onOverrun,
    onError: options.onError,
    ...options.extra,
  });

  return { kernel, get paused() { return paused; }, setPaused: (v) => { paused = v; } };
}

test("phase ordering", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "input", phase: "input", tick: () => calls.push("input") });
  kernel.register({ id: "update", phase: "update", tick: () => calls.push("update") });
  kernel.register({ id: "presentation", phase: "presentation", tick: () => calls.push("presentation") });
  kernel.register({ id: "render", phase: "render", tick: () => calls.push("render") });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["input", "update", "presentation", "render"]);
});

test("multiple catch-up steps", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "update", phase: "update", tick: () => calls.push("u") });
  kernel.register({ id: "render", phase: "render", tick: () => calls.push("r") });
  kernel.dispatch({ catchUpSteps: 3 }, {});
  assert.deepEqual(calls, ["u", "u", "u", "r"]);
});

test("snapshot integrity", () => {
  const { kernel } = makeKernel();
  const calls = [];
  const sys = { id: "target", phase: "update", order: 0, tick() { calls.push("original"); } };
  kernel.register(sys);
  kernel.register({ id: "render", phase: "render", tick: () => calls.push("render") });

  // mutate after registration
  sys.phase = "render";
  sys.order = -10;
  sys.tick = () => calls.push("mutated");
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["original", "render"]);

  // re-register to capture new descriptor
  calls.length = 0;
  kernel.register(sys);
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["mutated", "render"]);
});

test("receiver preservation", () => {
  const { kernel } = makeKernel();
  const system = { id: "receiver", phase: "update", value: 42, tick() { this.seen = this.value; } };
  kernel.register(system);
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.equal(system.seen, 42);
});

test("reentrant dispatch ignored", () => {
  const { kernel } = makeKernel();

  let count = 0;

  kernel.register({
    id: "a",
    phase: "update",
    tick() {
      count++;
      if (count === 1) kernel.dispatch({ catchUpSteps: 1 }, {});
    },
  });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.equal(count, 1);
});

test("error behavior", () => {
  const errors = [];
  const pausedRef = { value: false };
  const k = createKernel({ now: () => 0, pause: () => { pausedRef.value = true; }, onError: (e) => errors.push(e) });
  k.register({ id: "bad", phase: "update", tick: () => { const e = new Error("boom"); e.fatal = true; throw e; } });
  k.register({ id: "after", phase: "update", tick: () => {} });
  k.dispatch({ catchUpSteps: 1 }, {});
  assert.equal(errors.length, 1);
  assert.equal(errors[0].systemId, "bad");
  assert.equal(errors[0].phase, "update");
  assert.equal(pausedRef.value, true);
});

test("zero catch-up steps skips update", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "u", phase: "update", tick: () => calls.push("u") });
  kernel.register({ id: "r", phase: "render", tick: () => calls.push("r") });
  kernel.dispatch({ catchUpSteps: 0 }, {});
  assert.deepEqual(calls, ["r"]);
});

test("equal order preserves registration order", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "a", phase: "update", order: 0, tick: () => calls.push("a") });
  kernel.register({ id: "b", phase: "update", order: 0, tick: () => calls.push("b") });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["a", "b"]);
});

test("dispose is idempotent", () => {
  const { kernel } = makeKernel();
  kernel.dispose();
  kernel.dispose();
  assert.ok(true);
});

test("register after dispose throws", () => {
  const { kernel } = makeKernel();
  kernel.dispose();
  assert.throws(() => kernel.register({ id: "x", phase: "update", tick: () => {} }), Error);
});

test("invalid registration throws", () => {
  const { kernel } = makeKernel();
  assert.throws(() => kernel.register({ phase: "update", tick: () => {} }), TypeError);
  assert.throws(() => kernel.register({ id: "x", phase: "bogus", tick: () => {} }), TypeError);
  assert.throws(() => kernel.register({ id: "x", phase: "update" }), TypeError);
  assert.throws(() => kernel.register({ id: "x", phase: "update", tick: () => {}, order: "bad" }), TypeError);
});

test("disposal from inside system stops subsequent systems", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "a", phase: "update", tick: () => { calls.push("a"); kernel.dispose(); } });
  kernel.register({ id: "b", phase: "update", tick: () => { calls.push("b"); } });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["a"]);
});

test("registration during dispatch applies next tick", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "a", phase: "update", tick: () => { calls.push("a"); kernel.register({ id: "b", phase: "update", tick: () => calls.push("b") }); } });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["a"]);
  calls.length = 0;
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["a", "b"]);
});

test("unregistration during dispatch applies next tick", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "a", phase: "update", tick: () => { calls.push("a"); kernel.unregister("b"); } });
  kernel.register({ id: "b", phase: "update", tick: () => calls.push("b") });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["a", "b"]);
  calls.length = 0;
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["a"]);
});

test("non-fatal system error continues", () => {
  const { kernel } = makeKernel();
  const calls = [];
  kernel.register({ id: "a", phase: "update", tick: () => { calls.push("a"); throw new Error("recoverable"); } });
  kernel.register({ id: "b", phase: "update", tick: () => { calls.push("b"); } });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(calls, ["a", "b"]);
});

test("onOverrun fires when step exceeds budget", () => {
  let t = 0;
  let overrun = false;

  const k = createKernel({ now: () => (t += 5), budgetMs: 1, onOverrun: () => { overrun = true; }, stepTime: 1 / 60 });
  k.register({ id: "slow", phase: "update", tick: () => {} });
  k.dispatch({ catchUpSteps: 1 }, {});
  assert.equal(overrun, true);
});

test("dispatch returns phase timings", () => {
  let time = 0;

  const { kernel } = makeKernel({ now: () => time++ });
  kernel.register({ id: "u", phase: "update", tick: () => {} });
  kernel.register({ id: "r", phase: "render", tick: () => {} });

  const result = kernel.dispatch({ catchUpSteps: 2 }, {});
  assert.ok(result.updateTime !== null);
  assert.ok(Number.isFinite(result.renderTime));
});

test("dispatch returns null updateTime when zero catch-up", () => {
  const { kernel } = makeKernel();
  kernel.register({ id: "r", phase: "render", tick: () => {} });
  const result = kernel.dispatch({ catchUpSteps: 0 }, {});
  assert.equal(result.updateTime, null);
  assert.ok(Number.isFinite(result.renderTime));
});

test("dispatch passes world to system ticks", () => {
  const { kernel } = makeKernel();
  const calls = [];
  const world = { x: 42 };
  kernel.register({ id: "u", phase: "update", tick: (ctx, w) => calls.push(w.x) });
  kernel.dispatch({ catchUpSteps: 1 }, world);
  assert.deepEqual(calls, [42]);
});

test("reentrant dispatch during system tick is ignored", () => {
  const { kernel } = makeKernel();

  let count = 0;

  kernel.register({
    id: "a",
    phase: "update",
    tick(ctx, world) {
      count++;
      if (count === 1) {
        const result = kernel.dispatch({ catchUpSteps: 1 }, world);
        assert.equal(result.updateTime, null);                      // reentrant returns null
      }
    },
  });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.equal(count, 1);
});

test("fatal error during dispatch reports and pauses", () => {
  const errors = [];
  const pausedRef = { value: false };
  const kernel = createKernel({
    now: () => 0,
    pause: () => { pausedRef.value = true; },
    onError: (e) => errors.push(e),
  });
  kernel.register({ id: "bad", phase: "update", tick: () => { const e = new Error("boom"); e.fatal = true; throw e; } });

  const result = kernel.dispatch({ catchUpSteps: 1 }, {});

  assert.equal(errors.length, 1);
  assert.equal(errors[0].systemId, "bad");
  assert.equal(pausedRef.value, true);
});
test("every system and phase is timed, and an overrun is pinned on the slowest system", () => {
  let t = 0;

  const kernel = createKernel({ now: () => t, budgetMs: 5 });
  kernel.register({ id: "slow", phase: "update", tick: () => { t += 4; } });
  kernel.register({ id: "fast", phase: "update", tick: () => { t += 2; } });
  kernel.register({ id: "draw", phase: "render", tick: () => { t += 1; } });

  const seen = [];
  kernel.onReport((r) => seen.push(r));
  kernel.dispatch({ catchUpSteps: 2 }, {});

  const s = kernel.stats();
  assert.equal(s.timings.slow.calls, 2);
  assert.equal(s.timings.slow.lastMs, 4);
  assert.equal(s.timings.fast.totalMs, 4);
  assert.equal(s.phases.update.calls, 2);
  assert.equal(s.phases.render.lastMs, 1);
  assert.equal(s.phases.input.calls, 1, "input and presentation are timed too");
  assert.equal(s.overruns, 2);
  assert.equal(s.lastOverrun.system, "slow");
  assert.deepEqual(seen.map((r) => [r.kind, r.code]), [["warning", "overrun"], ["warning", "overrun"]]);
  assert.doesNotThrow(() => JSON.stringify(s));
});

test("a tick that returns a promise is reported once, and its rejection is reported", async () => {
  const kernel = createKernel({ now: () => 0 });
  const seen = [];
  kernel.onReport((r) => seen.push(r));
  kernel.register({ id: "later", phase: "update", tick: async () => { throw new Error("late failure"); } });
  kernel.dispatch({ catchUpSteps: 2 }, {});
  await new Promise((r) => setTimeout(r, 0));

  const codes = seen.map((r) => r.code);
  assert.equal(codes.filter((c) => c === "async").length, 1, "the async contract break is reported once");
  assert.equal(codes.filter((c) => c === "system").length, 2, "each rejection is reported");
  assert.equal(seen.find((r) => r.code === "system").message, "late failure");
  assert.equal(kernel.stats().errors, 2);
});

test("a hook that throws is reported, never rethrown, and system errors carry their system", () => {
  const kernel = createKernel({ now: () => 0, onPhase: () => { throw new Error("hook broke"); }, onError: () => { throw new Error("reporter broke"); } });
  const seen = [];
  kernel.onReport((r) => seen.push(r));
  kernel.register({ id: "bad", phase: "update", tick: () => { throw new Error("tick broke"); } });
  assert.doesNotThrow(() => kernel.dispatch({ catchUpSteps: 1 }, {}));

  const sys = seen.find((r) => r.code === "system");
  assert.equal(sys.detail.system, "bad");
  assert.equal(sys.detail.phase, "update");
  assert.ok(seen.some((r) => r.code === "hook" && r.detail.hook === "onPhase"));
  assert.ok(seen.some((r) => r.code === "hook" && r.detail.hook === "onError"));
});