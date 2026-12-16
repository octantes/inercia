import test from "node:test";
import assert from "node:assert/strict";
import { createCamera } from "../../systems/camera.js";
import { createOrchestrator } from "../../control/orchstr.js";
import { makeScheduler } from "./helpers.mjs";

test("camera returns expected shape", () => {
  const cam = createCamera();
  assert.equal(typeof cam.tick, "function");
  assert.equal(typeof cam.beginFrame, "function");
  assert.equal(typeof cam.interpolate, "function");
  assert.equal(typeof cam.setTarget, "function");
  assert.equal(typeof cam.look, "function");
  assert.equal(typeof cam.stats, "function");
  assert.ok(cam.viewMatrix instanceof Float32Array);
  assert.ok(cam.projectionMatrix instanceof Float32Array);
  assert.ok(cam.renderViewMatrix instanceof Float32Array);
  assert.ok(cam.position instanceof Float32Array);
  assert.ok(cam.rotation instanceof Float32Array);
  assert.ok(cam.previousPosition instanceof Float32Array);
  assert.ok(cam.previousRotation instanceof Float32Array);
});

test("camera matrices valid before tick", () => {
  const cam = createCamera();
  for (let i = 0; i < 16; i++) {
    assert.ok(Number.isFinite(cam.viewMatrix[i]));
    assert.ok(Number.isFinite(cam.renderViewMatrix[i]));
    assert.ok(Number.isFinite(cam.projectionMatrix[i]));
  }
});

test("camera matrices are valid", () => {
  const cam = createCamera();
  cam.tick({});

  for (let i = 0; i < 16; i++) {
    assert.ok(Number.isFinite(cam.viewMatrix[i]));
    assert.ok(Number.isFinite(cam.projectionMatrix[i]));
  }
});

test("camera invariants", () => {
  const cam = createCamera({ fov: 90, near: 0.5, far: 500 });
  const stats = cam.stats();
  assert.equal(stats.fov, 90);
  assert.equal(stats.near, 0.5);
  assert.equal(stats.far, 500);
  assert.notEqual(cam.previousPosition, cam.position);
  assert.notEqual(cam.previousRotation, cam.rotation);
});

test("camera interpolation does not mutate state", () => {
  const cam = createCamera({ position: [1, 2, 3] });
  cam.beginFrame();
  cam.position[0] = 5;

  const before = new Float32Array(cam.position);

  cam.interpolate(0.5);
  assert.deepEqual([...cam.position], [...before]);
  assert.deepEqual([...cam.previousPosition], [1, 2, 3]);
});

test("camera look sets rotation and affects viewMatrix", () => {
  const cam = createCamera();
  const before = new Float32Array(cam.viewMatrix);
  cam.look(1, 0.5, 0);
  cam.update();

  let diff = false;

  for (let i = 0; i < 16; i++) if (before[i] !== cam.viewMatrix[i]) diff = true;

  assert.ok(diff);

  const len = Math.sqrt(cam.rotation[0]**2 + cam.rotation[1]**2 + cam.rotation[2]**2 + cam.rotation[3]**2);
  assert.ok(Math.abs(len - 1) < 1e-6);
});

test("camera setTarget", () => {
  const cam = createCamera();
  cam.setTarget([10, 20, 30]);
  assert.deepEqual([...cam.position], [10, 20, 30]);
});

test("multiple cameras are independent", () => {
  const a = createCamera({ position: [0, 0, 0] });
  const b = createCamera({ position: [5, 5, 5] });
  a.tick({});
  b.tick({});
  assert.notEqual(a.viewMatrix[12], b.viewMatrix[12]);
});

test("camera validation", () => {
  assert.throws(() => createCamera({ fov: 0 }), Error);
  assert.throws(() => createCamera({ near: 0 }), Error);
  assert.throws(() => createCamera({ near: 5, far: 3 }), Error);
});

test("camera interpolation exact endpoints", () => {
  const cam = createCamera({ position: [0, 0, 0] });
  cam.beginFrame();
  cam.position[0] = 10;
  cam.update();

  const v1 = new Float32Array(cam.viewMatrix);

  cam.interpolate(0);

  const v0 = new Float32Array(cam.renderViewMatrix);

  cam.interpolate(1);

  const v1r = new Float32Array(cam.renderViewMatrix);

  // blend 0 should reproduce previous pose (position 0)
  assert.ok(Math.abs(v0[12]) < 1e-5);

  // blend 1 should match current viewMatrix
  let match = true;
  for (let i = 0; i < 16; i++) if (Math.abs(v1r[i] - v1[i]) > 1e-5) match = false;
  assert.ok(match);

  // blend 0.5 should differ from both
  cam.interpolate(0.5);

  const v05 = new Float32Array(cam.renderViewMatrix);

  let diff0 = false, diff1 = false;

  for (let i = 0; i < 16; i++) {
    if (Math.abs(v05[i] - v0[i]) > 1e-5) diff0 = true;
    if (Math.abs(v05[i] - v1[i]) > 1e-5) diff1 = true;
  }

  assert.ok(diff0 && diff1);
});

test("camera + orchestrator lifecycle", () => {
  const s = makeScheduler();
  const cam = createCamera({ position: [0, 0, 0] });
  const orch = createOrchestrator({
    update: (delta) => { cam.beginFrame(); cam.position[0] += 1; },
    render: (blend) => { cam.interpolate(blend); },
    systems: [cam],
    requestFrame: s.requestFrame,
    cancelFrame: s.cancelFrame,
    now: s.now,
  });
  orch.start();
  s.setNow(0);
  s.flush(0);
  s.setNow(25);
  s.flush(25);

  // after two frames, camera should have moved
  assert.ok(cam.position[0] > 0);

  // renderViewMatrix should reflect interpolated position at blend 0.5
  assert.ok(Math.abs(cam.renderViewMatrix[12] + 0.5) < 1e-5);
});

test("setAspect updates projection", () => {
  const cam = createCamera({ aspect: 16 / 9 });
  const before = new Float32Array(cam.projectionMatrix);
  cam.setAspect(4 / 3);
  assert.equal(cam.stats().aspect, 4 / 3);

  let changed = false;

  for (let i = 0; i < 16; i++) if (before[i] !== cam.projectionMatrix[i]) changed = true;

  assert.ok(changed);
});

test("setAspect validation", () => {
  const cam = createCamera();
  assert.throws(() => cam.setAspect(0), Error);
  assert.throws(() => cam.setAspect(NaN), Error);
  assert.throws(() => cam.setAspect(-1), Error);
});

test("basis vectors", () => {
  const cam = createCamera();
  cam.look(Math.PI / 2, 0, 0);  // yaw 90
  const fwd = cam.getForward();

  // yaw 90 should turn forward into +/-X
  assert.ok(Math.abs(fwd[0]) > 0.9);
  const right = cam.getRight();
  const up = cam.getUp();

  // basis should be orthonormal
  const dotFR = fwd[0]*right[0] + fwd[1]*right[1] + fwd[2]*right[2];
  assert.ok(Math.abs(dotFR) < 1e-6);
});

test("lookAt aims at target", () => {
  const cam = createCamera({ position: [0, 0, 0] });
  cam.lookAt([0, 0, -5]);
  cam.update();
  const fwd = cam.getForward();

  // looking at -Z, forward should be ~[0,0,-1]
  assert.ok(Math.abs(fwd[2] + 1) < 1e-5);
});

test("setFov updates projection", () => {
  const cam = createCamera({ fov: 75 });
  const before = new Float32Array(cam.projectionMatrix);
  cam.setFov(90);
  assert.equal(cam.stats().fov, 90);

  let changed = false;

  for (let i = 0; i < 16; i++) if (before[i] !== cam.projectionMatrix[i]) changed = true;

  assert.ok(changed);
});

test("setFov validation", () => {
  const cam = createCamera();
  assert.throws(() => cam.setFov(0), Error);
  assert.throws(() => cam.setFov(-1), Error);
});

test("setFromMatrix roundtrip", async () => {
  const cam = createCamera({ position: [1, 2, 3] });
  cam.look(0.5, 0.3, 0);
  cam.update();
  const mat = new Float32Array(cam.viewMatrix);      // view matrix, not world

  // use position/rotation directly instead
  const pos = new Float32Array(cam.position);
  const rot = new Float32Array(cam.rotation);

  // setFromMatrix on a compose of pos+rot should recover them
  const { mat4Compose } = await import("../../services/maths/matrix.js");
  const m = mat4Compose(pos, rot, new Float32Array([1,1,1]));
  const cam2 = createCamera();
  cam2.setFromMatrix(m);
  assert.ok(Math.abs(cam2.position[0] - pos[0]) < 1e-5);
  assert.ok(Math.abs(cam2.position[1] - pos[1]) < 1e-5);
  assert.ok(Math.abs(cam2.position[2] - pos[2]) < 1e-5);
});

test("attachTo and detach", () => {
  const cam = createCamera({ position: [0, 0, 0] });
  const parent = { world: new Float32Array(16), renderWorld: new Float32Array(16) };

  // identity world
  for (let i = 0; i < 16; i++) parent.world[i] = (i % 5 === 0) ? 1 : 0;
  parent.renderWorld.set(parent.world);
  cam.attachTo(parent);
  cam.update();

  // camera should be at parent's position (offset 0)
  assert.ok(Math.abs(cam.position[0] - 0) < 1e-5);
  cam.detach();
  assert.equal(cam.position[0], 0);                // stays
});