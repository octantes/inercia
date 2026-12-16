import test from "node:test";
import assert from "node:assert/strict";
import { createCollision } from "../../services/physcs/collidr.js";

function translation(x, y, z) {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function boxEntity(id, min, max, extra = {}) {
  return {
    id,
    visible: true,
    world: translation(0, 0, 0),
    mesh: { bounds: { min, max } },
    ...extra,
  };
}

function makeScene(entities) {
  return { all: () => entities };
}

test("collision requires a scene with all()", () => {
  assert.throws(() => createCollision({}), TypeError);
  assert.throws(() => createCollision({ scene: {} }), TypeError);
});

test("raycast returns nearest hit and normal", () => {
  const near = boxEntity("near", [-1, -1, 2], [1, 1, 4]);
  const far = boxEntity("far", [-1, -1, 8], [1, 1, 10]);
  const c = createCollision({ scene: makeScene([far, near]) });
  const hit = c.raycast([0, 0, 0], [0, 0, 1], 100);
  assert.equal(hit.entity.id, "near");
  assert.ok(Math.abs(hit.distance - 2) < 1e-9);
  assert.deepEqual(hit.normal, [0, 0, -1]);
});

test("raycast respects maxDistance", () => {
  const c = createCollision({ scene: makeScene([boxEntity("a", [-1, -1, 2], [1, 1, 4])]) });
  assert.equal(c.raycast([0, 0, 0], [0, 0, 1], 1), null);
});

test("raycastAll sorts by distance", () => {
  const c = createCollision({
    scene: makeScene([
      boxEntity("far", [-1, -1, 8], [1, 1, 10]),
      boxEntity("near", [-1, -1, 2], [1, 1, 4]),
    ]),
  });
  const hits = c.raycastAll([0, 0, 0], [0, 0, 1]);
  assert.deepEqual(hits.map((h) => h.entity.id), ["near", "far"]);
});

test("raycast skips skybox and non-collidable", () => {
  const c = createCollision({
    scene: makeScene([
      boxEntity("sky", [-1, -1, 2], [1, 1, 4], { material: { mode: "skybox" } }),
      boxEntity("ghost", [-1, -1, 2], [1, 1, 4], { collidable: false }),
    ]),
  });
  assert.equal(c.raycast([0, 0, 0], [0, 0, 1], 100), null);
});

test("raycast honors filter", () => {
  const c = createCollision({ scene: makeScene([boxEntity("a", [-1, -1, 2], [1, 1, 4])]) });
  assert.equal(c.raycast([0, 0, 0], [0, 0, 1], 100, () => false), null);
});

test("overlapSphere finds expanded overlaps", () => {
  const c = createCollision({ scene: makeScene([boxEntity("a", [0, 0, 0], [1, 1, 1])]) });
  assert.equal(c.overlapSphere([2, 0.5, 0.5], 1.01).length, 1);
  assert.equal(c.overlapSphere([2.5, 0.5, 0.5], 1.01).length, 0);
});

test("sweepSphere reports earliest contact", () => {
  const c = createCollision({ scene: makeScene([boxEntity("wall", [2, -1, -1], [3, 1, 1])]) });
  const hit = c.sweepSphere([0, 0, 0], 0.25, [5, 0, 0]);
  assert.equal(hit.entity.id, "wall");
  assert.ok(Math.abs(hit.t - 0.35) < 1e-6);
  assert.deepEqual(hit.normal, [-1, 0, 0]);
});

test("moveCharacter does not tunnel at high speed", () => {
  const c = createCollision({ scene: makeScene([boxEntity("wall", [2, -1, -1], [3, 1, 1])]) });
  const position = [0, 0, 0];
  const velocity = [1000, 0, 0];
  const result = c.moveCharacter(position, velocity, 0.25, 1);
  assert.ok(position[0] + 0.25 <= 2 + 1e-3);
  assert.equal(result.grounded, false);
  assert.equal(velocity[0], 0);
});

test("moveCharacter slides along a wall", () => {
  const c = createCollision({ scene: makeScene([boxEntity("wall", [2, -1, -5], [3, 1, 5])]) });
  const position = [0, 0, 0];
  const velocity = [5, 0, 5];
  c.moveCharacter(position, velocity, 0.25, 0.5);
  assert.ok(position[0] + 0.25 <= 2 + 1e-3);
  assert.ok(position[2] > 0.5);
});

test("moveCharacter grounds on a floor", () => {
  const c = createCollision({ scene: makeScene([boxEntity("floor", [-5, -1, -5], [5, 0, 5])]) });
  const position = [0, 1, 0];
  const velocity = [0, -10, 0];
  const result = c.moveCharacter(position, velocity, 0.25, 1);
  assert.equal(result.grounded, true);
  assert.equal(velocity[1], 0);
  assert.ok(Math.abs(position[1] - 0.25) < 1e-2);
});

test("moveCharacter depenetrates a sphere inside a box", () => {
  const c = createCollision({ scene: makeScene([boxEntity("block", [-1, -1, -1], [1, 1, 1])]) });
  const position = [0, 0, 0];
  const velocity = [0, 0, 0];
  const result = c.moveCharacter(position, velocity, 0.25, 0);
  const outside = Math.abs(position[0]) >= 1.25 - 1e-3 || Math.abs(position[1]) >= 1.25 - 1e-3 || Math.abs(position[2]) >= 1.25 - 1e-3;
  assert.equal(outside, true);
  assert.ok(result.hits.length > 0);
});

test("lineOfSight is blocked by a wall and clear without one", () => {
  const wall = boxEntity("wall", [-1, -1, 2], [1, 1, 3]);
  const blocked = createCollision({ scene: makeScene([wall]) });
  assert.equal(blocked.lineOfSight([0, 0, 0], [0, 0, 10]), false);
  const clear = createCollision({ scene: makeScene([]) });
  assert.equal(clear.lineOfSight([0, 0, 0], [0, 0, 10]), true);
  assert.equal(blocked.lineOfSight([0, 0, 5], [0, 0, 10]), true);
});

test("lastMove exposes detail", () => {
  const c = createCollision({ scene: makeScene([boxEntity("wall", [2, -1, -1], [3, 1, 1])]) });
  c.moveCharacter([0, 0, 0], [5, 0, 0], 0.25, 1);
  assert.ok(c.lastMove);
  assert.equal(c.lastMove.hit.entity.id, "wall");
});