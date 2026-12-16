import test from "node:test";
import assert from "node:assert/strict";
import { createClock } from "../../control/clock.js";
import { makeScheduler } from "./helpers.mjs";

test("first frame seeds time and simulates nothing", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const ticks = [];
  clock.onTick((ctx) => ticks.push(ctx));
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].catchUpSteps, 0);
  assert.equal(clock.stats().simulatedTime, 0);
});

test("25ms frame produces one step and blend 0.5", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const ticks = [];
  clock.onTick((ctx) => ticks.push(ctx));
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);

  const last = ticks[ticks.length - 1];
  assert.equal(last.catchUpSteps, 1);
  assert.ok(Math.abs(last.blend - 0.5) < 1e-9);
  assert.ok(Math.abs(clock.stats().simulatedTime - 1 / 60) < 1e-9);
});

test("100ms frame caps catch-up at 5 steps", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const ticks = [];
  clock.onTick((ctx) => ticks.push(ctx));
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(100);
  s.flush(100);

  const stats = clock.stats();
  assert.equal(stats.totalSteps, 5);
  assert.equal(stats.capped, true);
  assert.ok(stats.droppedTime > 0);
});

test("500ms frame clamps to 250ms max", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now, maxFrameDelta: 0.25 });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(500);
  s.flush(500);

  const stats = clock.stats();
  assert.ok(Math.abs(stats.wallTime - 0.5) < 1e-9);
  assert.ok(Math.abs(stats.acceptedTime - 0.25) < 1e-9);
});

test("negative delta is ignored", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(10);
  s.flush(10);

  const before = clock.stats().wallTime;

  s.setNow(5);
  s.flush(5);
  assert.equal(clock.stats().wallTime, before);
  s.setNow(15);
  s.flush(15);
  assert.ok(Math.abs(clock.stats().wallTime - 0.015) < 1e-9);
});

test("pause and resume preserve metrics", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(16.67);
  s.flush(16.67);

  const simBefore = clock.stats().simulatedTime;

  clock.pause();
  assert.equal(clock.paused, true);
  clock.resume();
  assert.equal(clock.paused, false);
  assert.equal(clock.stats().simulatedTime, simBefore);
});

test("step advances one tick when stopped", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const ticks = [];
  clock.onTick((ctx) => ticks.push(ctx));
  clock.step();
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].catchUpSteps, 1);
  assert.equal(clock.stats().simulatedTime, 1 / 60);
});

test("restart resets metrics", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  clock.restart();

  const stats = clock.stats();
  assert.equal(stats.simulatedTime, 0);
  assert.equal(stats.frame, 0);
  assert.equal(stats.totalSteps, 0);
});

test("AbortSignal prevents start", () => {
  const ac = new AbortController();
  ac.abort();
  const s = makeScheduler();
  const clock = createClock({ signal: ac.signal, requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  assert.equal(clock.stats().running, false);
});

test("listener error pauses clock", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now, onError: () => {} });
  const error = new Error("boom");
  error.fatal = true;
  clock.onTick(() => { throw error; });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(clock.paused, true);
});

test("zero-valued frame handle is cancellable", () => {
  let cancelled = null;

  const s = {
    now: () => 0,
    requestFrame: (cb) => 0,
    cancelFrame: (id) => { cancelled = id; },
    frames: [],
  };
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  clock.pause();
  assert.equal(cancelled, 0);
});

test("restart during listener does not corrupt frame count", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.onTick(() => clock.restart());
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  assert.equal(clock.stats().frame, 0);
});

test("stop during listener prevents duplicate frames", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.onTick(() => clock.stop());
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(s.pending(), 0);
});

test("nested step is guarded", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let nested = 0;
  clock.onTick(() => { nested++; clock.step(); });
  clock.step();
  assert.equal(nested, 1);
});

test("listener added during dispatch runs next tick", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let late = 0;

  clock.onTick(() => {
    clock.onTick(() => { late++; });
  });
  clock.step();
  assert.equal(late, 0);
  clock.step();
  assert.equal(late, 1);
});

test("listener removed during dispatch does not run", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let calls = 0;
  let unsubscribeSecond;

  clock.onTick(() => { if (unsubscribeSecond) unsubscribeSecond(); });
  unsubscribeSecond = clock.onTick(() => { calls++; });
  clock.step();
  assert.equal(calls, 0);
});

test("callback after cancellation is ignored", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let calls = 0;
  clock.onTick(() => { calls++; });
  clock.start();

  const staleId = 0;

  clock.pause();
  s.flushStale(staleId, 0);
  assert.equal(calls, 0);
  assert.equal(clock.paused, true);
});

test("onError restart keeps clock alive", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now, onError: () => clock.restart() });
  clock.onTick(() => { throw new Error("boom"); });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(clock.stats().running, true);
});

test("long run with fractional timestamps", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();

  let t = 0;

  for (let i = 0; i < 100000; i++) {
    t += 16.6666667;
    s.setNow(t);
    s.flush(t);
  }

  const stats = clock.stats();
  const accountedTime = stats.simulatedTime + stats.accumulator + stats.droppedTime;
  assert.ok(Math.abs(accountedTime - stats.acceptedTime) < 1e-6);
});

test("repeated pause resume stays consistent", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);

  for (let i = 0; i < 5; i++) {
    clock.pause();
    clock.resume();
  }

  assert.equal(clock.paused, false);
  assert.equal(clock.stats().running, true);
});

test("abort then step advances simulation", () => {
  const ac = new AbortController();
  const s = makeScheduler();
  const clock = createClock({ signal: ac.signal, requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  ac.abort();

  const before = clock.stats().simulatedTime;

  clock.step();
  assert.ok(clock.stats().simulatedTime > before);
  assert.equal(clock.stats().running, false);
});

test("resetAccumulatorOnResume false keeps debt", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now, resetAccumulatorOnResume: false });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);

  const accBefore = clock.stats().accumulator;
  const blendBefore = clock.stats().blend;

  clock.pause();
  clock.resume();
  assert.ok(Math.abs(clock.stats().accumulator - accBefore) < 1e-12);
  assert.ok(Math.abs(clock.stats().blend - blendBefore) < 1e-12);
});

test("resetAccumulatorOnResume true resets accumulator and blend", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  clock.pause();
  clock.resume();
  assert.equal(clock.stats().accumulator, 0);
  assert.equal(clock.stats().blend, 0);
});

test("abort after start cancels scheduling but allows step", () => {
  const ac = new AbortController();
  const s = makeScheduler();
  const clock = createClock({ signal: ac.signal, requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);

  const before = clock.stats().simulatedTime;

  ac.abort();
  assert.equal(clock.stats().running, false);
  assert.equal(s.pending(), 0);
  clock.step();
  assert.ok(clock.stats().simulatedTime > before);
});

test("listener context is frozen", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.onTick((ctx) => {
    assert.throws(() => { ctx.blend = 999; }, TypeError);
  });
  clock.start();
  s.setNow(0);
  s.flush(0);
});

test("onTick rejects non-functions", () => {
  const clock = createClock();
  assert.throws(() => clock.onTick(null), TypeError);
  assert.throws(() => clock.onTick({}), TypeError);
});

test("lastError retained without reporter", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const error = new Error("boom");
  clock.onTick(() => { throw error; });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(clock.stats().lastError, error);
});

test("lastError survives restart", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const error = new Error("boom");
  clock.onTick(() => { throw error; });
  clock.start();
  s.setNow(0);
  s.flush(0);
  clock.stop();
  clock.start();
  assert.equal(clock.stats().lastError, error);
});

test("listener pauses and resumes during dispatch", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let calls = 0;
  clock.onTick(() => { clock.pause(); clock.resume(); calls++; });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(calls, 1);
});

test("listener calls step during regular tick", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.onTick(() => { clock.step(); });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(clock.stats().totalSteps, 0);
  assert.equal(clock.stats().simulatedTime, 0);
});

test("scheduler throws during requestFrame", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: () => { throw new Error("schedule fail"); }, cancelFrame: s.cancelFrame, now: s.now, onError: () => {} });
  clock.start();
  assert.equal(clock.stats().running, true);
  assert.equal(clock.stats().paused, true);
});

test("onError itself throws is isolated", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now, onError: () => { throw new Error("reporter fail"); } });
  const error = new Error("boom");
  error.fatal = true;
  clock.onTick(() => { throw error; });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(clock.paused, true);
});

test("exact step boundary", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const ticks = [];
  clock.onTick((ctx) => ticks.push(ctx));
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(16.666666666666668);
  s.flush(16.666666666666668);
  assert.equal(ticks[1].catchUpSteps, 1);
  assert.ok(ticks[1].blend < 1e-9);
});

test("repeated start stop restart", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  for (let i = 0; i < 5; i++) {
    clock.start();
    s.setNow(0);
    s.flush(0);
    clock.stop();
  }

  assert.equal(clock.stats().running, false);
});

test("accounting identity with catch-up", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(200);
  s.flush(200);

  const stats = clock.stats();
  assert.equal(stats.totalSteps, 5);
  assert.equal(stats.capped, true);
  assert.ok(stats.droppedTime > 0);

  const accounted = stats.simulatedTime + stats.accumulator + stats.droppedTime;
  assert.ok(Math.abs(accounted - stats.acceptedTime) < 1e-9);
});

test("frame index consistency", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const frames = [];
  clock.onTick((ctx) => frames.push(ctx.frame));
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  assert.equal(frames[0], 0);
  assert.equal(frames[1], 1);
  assert.equal(clock.stats().frame, 2);
});

test("manual step during listener throws preserves stopped state", () => {
  const clock = createClock();
  const error = new Error("boom");
  error.fatal = true;
  clock.onTick(() => { throw error; });
  clock.step();

  const stats = clock.stats();
  assert.equal(stats.running, false);
  assert.equal(stats.paused, false);
  assert.equal(stats.lastError, error);
  assert.equal(stats.totalSteps, 1);
  assert.equal(stats.frame, 0);
});

test("frozen context cannot be mutated", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.onTick((ctx) => {
    assert.throws(() => { ctx.blend = 999; }, TypeError);
  });
  clock.start();
  s.setNow(0);
  s.flush(0);
});

test("re-registration during dispatch waits for next tick", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let calls = 0;
  let offB;
  let replaced = false;

  const listenerB = () => calls++;

  clock.onTick(() => {
    if (!replaced) {
      offB();
      offB = clock.onTick(listenerB);
      replaced = true;
    }
  });

  offB = clock.onTick(listenerB);

  clock.step();
  assert.equal(calls, 0);

  clock.step();
  assert.equal(calls, 1);
});

test("paused interval excluded from wallTime", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(10);
  s.flush(10);

  const before = clock.stats().wallTime;

  clock.pause();
  s.setNow(100);
  clock.resume();
  s.setNow(110);
  s.flush(110);
  assert.equal(clock.stats().wallTime, before);
  s.setNow(120);
  s.flush(120);
  assert.ok(Math.abs(clock.stats().wallTime - before - 0.01) < 1e-9);
});

test("requestFrame returning null is handled", () => {
  const clock = createClock({ requestFrame: () => null, cancelFrame: () => {}, now: () => 0 });
  clock.start();
  assert.equal(clock.paused, true);
  assert.equal(clock.stats().running, true);
});

test("old unsubscribe cannot remove new registration", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let calls = 0;

  const listener = () => calls++;
  const offOld = clock.onTick(listener);
  const offNew = clock.onTick(listener);
  offOld();
  clock.step();
  assert.equal(calls, 1);
});

test("recordPhase stores seconds and ignores invalid values", () => {
  const clock = createClock();
  clock.recordPhase("update", 0.005);
  assert.equal(clock.stats().updateTime, 0.005);
  clock.recordPhase("update", -1);
  assert.equal(clock.stats().updateTime, 0.005);
  clock.recordPhase("update", NaN);
  assert.equal(clock.stats().updateTime, 0.005);
});

test("pause resume during dispatch skips remaining listeners", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const calls = [];
  clock.onTick(() => { calls.push("a"); clock.pause(); clock.resume(); });
  clock.onTick(() => { calls.push("b"); });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.deepEqual(calls, ["a"]);
  assert.equal(clock.stats().frame, 0);
  assert.equal(s.pending(), 1);
});

test("phase metrics reset between dispatches", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });

  let recorded = false;

  clock.onTick(() => {
    if (!recorded) {
      clock.recordPhase("update", 0.005);
      clock.recordPhase("render", 0.002);
      recorded = true;
    }
  });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(clock.stats().updateTime, 0.005);
  assert.equal(clock.stats().renderTime, 0.002);
  s.setNow(16.67);
  s.flush(16.67);
  assert.equal(clock.stats().updateTime, 0);
  assert.equal(clock.stats().renderTime, 0);
});

test("manual step resets phase metrics", () => {
  const clock = createClock();
  clock.recordPhase("update", 0.005);
  assert.equal(clock.stats().updateTime, 0.005);
  clock.step();
  assert.equal(clock.stats().updateTime, 0);
  assert.equal(clock.stats().renderTime, 0);
});

test("recordPhase accumulates across calls", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.onTick(() => {
    clock.recordPhase("update", 0.002);
    clock.recordPhase("update", 0.002);
  });
  clock.start();
  s.setNow(0);
  s.flush(0);
  assert.equal(clock.stats().updateTime, 0.004);
});

test("locked 60hz cadence produces one step per frame", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  const steps = [];
  clock.onTick((ctx) => steps.push(ctx.catchUpSteps));
  clock.start();

  const frames = [0, 16.666666666666668, 33.333333333333336, 50];

  for (let i = 0; i < frames.length; i++) {
    s.setNow(frames[i]);
    s.flush(frames[i]);
  }

  // first frame seeds (0 steps), rest should be 1
  assert.deepEqual(steps.slice(1), [1, 1, 1]);
});
test("timeScale runs simulated time faster or slower against real time, live", () => {
  let t = 0;
  let steps = 0;

  const frames = [];
  const clock = createClock({ timeScale: 2, now: () => t, requestFrame: (fn) => { frames.push(fn); return frames.length; }, cancelFrame: () => {} });
  clock.onTick((ctx) => { steps += ctx.catchUpSteps; });
  clock.start();

  for (let i = 1; i <= 60; i += 1) { t = i * (1000 / 60); frames.shift()?.(t); }

  const fast = steps;
  assert.ok(fast >= 118 && fast <= 120, "twice the steps in the same real second: " + fast);
  assert.deepEqual(clock.setOptions({ timeScale: 0 }), ["timeScale"]);

  steps = 0;

  for (let i = 61; i <= 90; i += 1) { t = i * (1000 / 60); frames.shift()?.(t); }

  assert.equal(steps, 0, "0 holds the simulation");
  assert.deepEqual(clock.setOptions({ timeScale: -1 }), []);
  assert.equal(clock.getOptions().timeScale, 0);
  assert.ok(clock.stats().wallTime >= clock.stats().acceptedTime);
});