import test from "node:test";
import assert from "node:assert/strict";
import { createOrchestrator } from "../../control/orchstr.js";
import { makeScheduler } from "./helpers.mjs";
import { createScene } from "../../systems/scene.js";

test("loop returns expected api shape", () => {
  const s = makeScheduler();
  const loop = createOrchestrator({ update: () => {}, render: () => {}, requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  assert.equal(typeof loop.start, "function");
  assert.equal(typeof loop.stop, "function");
  assert.equal(typeof loop.pause, "function");
  assert.equal(typeof loop.resume, "function");
  assert.equal(typeof loop.step, "function");
  assert.equal(typeof loop.stats, "function");
});

test("loop calls update and render", () => {
  const s = makeScheduler();
  const calls = [];
  const loop = createOrchestrator({
    update: (dt) => calls.push(["u", dt]),
    render: (alpha) => calls.push(["r", alpha]),
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  loop.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  assert.ok(calls.some((c) => c[0] === "u"));
  assert.ok(calls.some((c) => c[0] === "r"));
});

test("loop pauses on throwing update", () => {
  const s = makeScheduler();
  const errors = [];
  const loop = createOrchestrator({
    update: () => { const e = new Error("boom"); e.fatal = true; throw e; },
    render: () => {},
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
    onError: (e) => errors.push(e),
  });
  loop.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  assert.equal(loop.paused, true);
  assert.equal(errors.length, 1);
});

test("orchestrator registers optional systems", () => {
  const s = makeScheduler();
  const calls = [];
  const orch = createOrchestrator({
    update: () => calls.push("u"),
    render: () => calls.push("r"),
    systems: [{ id: "s", phase: "update", tick: () => calls.push("s") }],
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  orch.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  assert.ok(calls.includes("s"));
});

test("orchestrator state snapshot and interpolation", () => {
  const s = makeScheduler();
  const state = { current: 0, previous: 0, blend: 0, clone: (v) => v, interpolate: (b) => { state.blend = b; } };
  const orch = createOrchestrator({
    update: () => { state.current += 1; },
    render: (b) => { assert.equal(b, state.blend); },
    state,
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  orch.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  assert.ok(state.previous !== undefined);
});

test("orchestrator input phase", () => {
  const s = makeScheduler();
  const calls = [];
  const orch = createOrchestrator({
    update: () => calls.push("u"),
    render: () => calls.push("r"),
    input: (ctx) => calls.push("i"),
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  orch.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);
  assert.ok(calls.includes("i"));
  assert.ok(calls.indexOf("i") < calls.indexOf("u"));
});

test("orchestrator delegates lifecycle", () => {
  const s = makeScheduler();
  const orch = createOrchestrator({ update: () => {}, render: () => {}, requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  orch.start();
  assert.equal(orch.paused, false);
  orch.pause();
  assert.equal(orch.paused, true);
  orch.resume();
  assert.equal(orch.paused, false);
  orch.stop();
  assert.equal(orch.stats().clock.running, false);
});

test("multi-step snapshot updates per step", () => {
  const s = makeScheduler();
  const state = { current: 0, previous: 0, clone: (v) => v };
  const orch = createOrchestrator({
    update: () => { state.current += 1; },
    render: () => {},
    state,
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  orch.start();
  s.setNow(0);
  s.flush(0);

  // force 3 catch-up steps
  s.setNow(50);
  s.flush(50);

  // previous should be current - 1 (last step's previous)
  assert.equal(state.current - state.previous, 1);
});

test("state.copy rejects aliased previous", () => {
  const s = makeScheduler();
  const state = { current: { x: 1 }, previous: { x: 1 }, copy: (p, c) => { p.x = c.x; } };

  // alias previous to current
  state.previous = state.current;
  assert.throws(() => createOrchestrator({ update: () => {}, render: () => {}, state, requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now }),
    TypeError);
});

test("state.copy rejects null previous", () => {
  const s = makeScheduler();
  const state = { current: { x: 1 }, previous: null, copy: (p, c) => { p.x = c.x; } };
  assert.throws(() => createOrchestrator({ update: () => {}, render: () => {}, state, requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now }),
    TypeError);
});

test("a first frame that runs no step draws the world as set up, not as created", () => {
  const s = makeScheduler();
  const scene = createScene();
  const entity = scene.createEntity({ id: "turned" });
  const drawn = [];

  entity.local.position.set([2, 3, 4]);                                  // placed after creation, before the loop starts

  const loop = createOrchestrator({
    world: { scene },
    update: () => {},
    render: () => drawn.push([...entity.renderWorld.slice(12, 15)]),
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  loop.start();
  s.setNow(0);
  s.flush(0);   // the first frame: no time has passed, no step runs

  assert.deepEqual(drawn, [[2, 3, 4]]);
  loop.dispose();
});

test("orchestrator rejects reserved system id", () => {
  const s = makeScheduler();
  assert.throws(() => createOrchestrator({
    update: () => {},
    render: () => {},
    systems: [{ id: "update", phase: "update", tick: () => {} }],
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  }), TypeError);
});

test("orchestrator rejects duplicate system id", () => {
  const s = makeScheduler();
  assert.throws(() => createOrchestrator({
    update: () => {},
    render: () => {},
    systems: [
      { id: "x", phase: "update", tick: () => {} },
      { id: "x", phase: "update", tick: () => {} },
    ],
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  }), TypeError);
});