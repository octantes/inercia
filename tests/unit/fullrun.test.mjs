import test from "node:test";
import assert from "node:assert/strict";
import { createOrchestrator } from "../../control/orchstr.js";
import { createInput } from "../../systems/input.js";
import { createCamera } from "../../systems/camera.js";
import { makeScheduler } from "./helpers.mjs";

test("end-to-end: clock to camera", () => {
  const s = makeScheduler();
  const input = createInput({ target: null });
  const camera = createCamera({ fov: 75, aspect: 16 / 9 });
  const calls = [];
  const orch = createOrchestrator({
    update: (delta) => { calls.push("u"); },
    render: (blend) => { calls.push("r"); },
    systems: [input, camera],
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  orch.start();

  // seed
  s.setNow(0);
  s.flush(0);

  // frame 1
  s.setNow(16.67);
  s.flush(16.67);

  // frame 2
  s.setNow(33.33);
  s.flush(33.33);
  assert.ok(calls.includes("u"));
  assert.ok(calls.includes("r"));

  // camera matrices valid
  for (let i = 0; i < 16; i++) {
    assert.ok(Number.isFinite(camera.viewMatrix[i]));
    assert.ok(Number.isFinite(camera.projectionMatrix[i]));
  }

  // input snapshot available
  const snap = input.snapshot();
  assert.ok(snap !== null);
});

test("end-to-end: state interpolation", () => {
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