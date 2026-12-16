import test from "node:test";
import assert from "node:assert/strict";
import { createCharacterController } from "../../systems/charctl.js";
import { makeInput } from "./helpers.mjs";

function makeCollision(overrides = {}) {
  return {
    moveCharacter(position, velocity, radius, dt) {
      position[0] += velocity[0] * dt;
      position[1] += velocity[1] * dt;
      position[2] += velocity[2] * dt;
      return { position, grounded: false, hits: [], hit: null, velocity, ...overrides };
    },
  };
}

test("character owns a body and does not need a camera", () => {
  const c = createCharacterController({ input: makeInput() });
  assert.ok(c.body);
  assert.ok(c.body.position instanceof Float32Array);
  assert.equal(c.getPosition(), c.body.position);
  c.dispose();
});

test("dt <= 0 is a no-op", () => {
  const c = createCharacterController({ input: makeInput(["KeyW"]) });
  const before = [...c.body.position];
  c.update(0);
  assert.deepEqual([...c.body.position], before);
});

test("forward input moves along -z at yaw 0", () => {
  const c = createCharacterController({ input: makeInput(["KeyW"]) });
  c.update(1 / 60);
  assert.ok(c.body.velocity[2] < 0);
  assert.ok(c.body.position[2] < 0);
});

test("yaw rotates the movement basis", () => {
  const c = createCharacterController({ input: makeInput(["KeyW"]) });
  c.setYaw(Math.PI / 2);
  c.update(1 / 60);
  assert.ok(c.body.velocity[0] < 0);
  assert.ok(Math.abs(c.body.velocity[2]) < 1e-6);
});

test("gravity applies while airborne", () => {
  const c = createCharacterController({ input: makeInput() });
  c.update(0.1);
  assert.ok(c.body.velocity[1] < 0);
});

test("collision grounds the body", () => {
  const c = createCharacterController({ input: makeInput(), collision: makeCollision({ grounded: true }) });
  const result = c.update(1 / 60);
  assert.equal(result.grounded, true);
  assert.equal(c.body.grounded, true);
});

test("jump only works while grounded", () => {
  const c = createCharacterController({ input: makeInput([], ["Space"]) });
  c.body.grounded = true;
  c.update(1 / 60);
  assert.ok(c.body.velocity[1] > 0);
});

test("friction slows horizontal motion without input", () => {
  const c = createCharacterController({ input: makeInput(), collision: makeCollision() });
  c.body.velocity[0] = 5;
  c.body.grounded = true;
  c.update(0.1);
  assert.ok(c.body.velocity[0] < 5);
});

test("head bob is stored on the body, not a camera", () => {
  const c = createCharacterController({ input: makeInput(["KeyW"]), collision: makeCollision({ grounded: true }) });
  c.update(0.1);
  c.update(0.1);
  assert.ok(c.body.bobOffset !== 0);
  assert.ok(Number.isFinite(c.body.bobOffset));
});

test("setPosition and teleport keep position identity", () => {
  const c = createCharacterController({ input: makeInput() });
  const identity = c.body.position;
  c.setPosition([1, 2, 3]);
  assert.deepEqual([...c.body.position], [1, 2, 3]);
  c.body.velocity[0] = 4;
  c.teleport([0, 0, 0]);
  assert.equal(c.body.position, identity);
  assert.deepEqual([...c.body.velocity], [0, 0, 0]);
});

test("stats returns a snapshot", () => {
  const c = createCharacterController({ input: makeInput() });
  const s = c.stats();
  assert.ok(Array.isArray(s.position));
  assert.equal(s.grounded, false);
});

test("the walk eases in and out, and the bob follows the stride and settles without a snap", async () => {
  const { createCollision } = await import("../../services/physcs/collidr.js");
  const { createScene } = await import("../../systems/scene.js");
  const collision = createCollision({ scene: createScene() });
  collision.addMesh({ positions: [-50, 0, -50, 50, 0, -50, 50, 0, 50, -50, 0, 50], indices: [0, 2, 1, 0, 3, 2] });

  const held = new Set(["KeyW"]);
  const input = { snapshot: () => ({ held: [...held], pressed: [] }) };
  const c = createCharacterController({ input, collision, position: [0, 0, 0] });
  const speeds = [];

  for (let i = 0; i < 90; i += 1) { c.update(1 / 60); speeds.push(Math.hypot(c.body.velocity[0], c.body.velocity[2])); }

  assert.ok(speeds[5] < 4.4 * 0.7 && Math.abs(speeds[89] - 4.4) < 0.05, "eases up to a 4.4 m/s walk");
  assert.ok(Math.abs(c.body.bobOffset) <= 0.035 + 1e-9);
  held.clear();

  let jump = 0, last = c.body.bobOffset;

  for (let i = 0; i < 90; i += 1) { c.update(1 / 60); jump = Math.max(jump, Math.abs(c.body.bobOffset - last)); last = c.body.bobOffset; }

  assert.ok(jump < 0.01, "the bob never jumps between steps: " + jump);
  assert.ok(Math.abs(c.body.bobOffset) < 0.002, "and settles at rest");
});

test("one frame's jump press jumps once, even when the frame runs several steps", () => {
  const snap = { held: [], pressed: ["Space"], released: [] };
  const input = { snapshot: () => snap };
  const c = createCharacterController({ input, position: [0, 0, 0] });

  let jumps = 0;

  for (let i = 0; i < 4; i += 1) {
    c.body.grounded = true;
    const before = c.body.velocity[1];
    c.update(1 / 60);
    if (c.body.velocity[1] > before + 1) jumps += 1;
  }

  assert.equal(jumps, 1);
});

test("setOptions changes the feel of a running body; bad values are ignored", () => {
  const c = createCharacterController({ input: makeInput(), collision: makeCollision() });
  const taken = c.setOptions({ maxSpeed: 9, height: 1.5, accel: Number.NaN, gravity: "x", nope: 1, position: [9, 9, 9] });
  assert.deepEqual(taken.sort(), ["height", "maxSpeed"]);
  assert.equal(c.getOptions().maxSpeed, 9);
  assert.equal(c.body.height, 1.5);
  assert.equal(c.getOptions().accel, 10);
  assert.deepEqual([...c.body.position], [0, 0, 0]);
});

test("the manifest marks exactly the options setOptions takes as live", () => {
  const c = createCharacterController({});
  const live = Object.entries(createCharacterController.manifest.options).filter(([, o]) => o.live).map(([k]) => k).sort();
  assert.deepEqual(live, Object.keys(c.getOptions()).sort());
});