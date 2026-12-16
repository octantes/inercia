import test from "node:test";
import assert from "node:assert/strict";
import { createCollision } from "../../services/physcs/collidr.js";
import { createScene } from "../../systems/scene.js";

// a quad from four corners as positions + indices
function quad(a, b, c, d) {
  return { positions: new Float32Array([...a, ...b, ...c, ...d]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]) };
}

// a closed axis-aligned box mesh
function boxMesh(min, max) {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const v = [x0,y0,z0, x1,y0,z0, x1,y1,z0, x0,y1,z0, x0,y0,z1, x1,y0,z1, x1,y1,z1, x0,y1,z1];
  const i = [0,1,2,0,2,3, 4,6,5,4,7,6, 0,4,5,0,5,1, 3,2,6,3,6,7, 0,3,7,0,7,4, 1,5,6,1,6,2];
  return { positions: new Float32Array(v), indices: new Uint16Array(i) };
}

// a world with a big floor at y=0 built from mesh colliders
function world() {
  const scene = createScene();
  const collision = createCollision({ scene });
  collision.addMesh({ ...quad([-50, 0, -50], [-50, 0, 50], [50, 0, 50], [50, 0, -50]), tags: ["floor"] });
  return { scene, collision };
}

// run n fixed steps of a capsule with a constant horizontal wish velocity and gravity
function walk(collision, feet, wish, n, shape = {}, dt = 1 / 60) {
  const v = [wish[0], 0, wish[2]];

  let res = { grounded: true };

  for (let i = 0; i < n; i += 1) {
    v[0] = wish[0]; v[2] = wish[2];
    if (!res.grounded) v[1] -= 20 * dt;
    res = collision.moveCapsule(feet, v, dt, { radius: 0.3, height: 1.8, grounded: res.grounded, ...shape });
  }

  return res;
}

test("a capsule falls onto a mesh floor and rests on it grounded", () => {
  const { collision } = world();
  const feet = [0, 2, 0];
  const v = [0, 0, 0];

  let res = { grounded: false };

  for (let i = 0; i < 120; i += 1) {
    if (!res.grounded) v[1] -= 20 / 60;
    res = collision.moveCapsule(feet, v, 1 / 60, { radius: 0.3, height: 1.8, grounded: res.grounded });
  }

  assert.equal(res.grounded, true);
  assert.ok(Math.abs(feet[1]) < 0.01, "feet " + feet[1]);
  assert.equal(v[1], 0);
  assert.deepEqual(res.groundNormal.map((x) => Math.round(x)), [0, 1, 0]);
});

test("a capsule steps up a ledge below stepHeight and is blocked by a taller one", () => {
  const { collision } = world();
  collision.addMesh(boxMesh([1, 0, -5], [3, 0.25, 5]));

  const feet = [0, 0, 0];
  const res = walk(collision, feet, [3, 0, 0], 60);
  assert.ok(feet[0] > 1.5, "should be on the ledge: " + feet[0]);
  assert.ok(Math.abs(feet[1] - 0.25) < 0.02, "should stand at ledge height: " + feet[1]);
  assert.equal(res.grounded, true);

  const tall = world();
  tall.collision.addMesh(boxMesh([1, 0, -5], [3, 0.6, 5]));
  const f2 = [0, 0, 0];
  walk(tall.collision, f2, [3, 0, 0], 60);
  assert.ok(f2[0] < 0.71 && f2[0] > 0.6, "should stop at the wall: " + f2[0]);
  assert.ok(Math.abs(f2[1]) < 0.02);
});

test("a walkable ramp is climbed without sliding back; a steep one is not climbed", () => {
  const { collision } = world();
  const rise = Math.tan(30 * Math.PI / 180) * 4;
  collision.addMesh(quad([1, 0, -5], [1, 0, 5], [5, rise, 5], [5, rise, -5]));

  const feet = [0, 0, 0];
  walk(collision, feet, [2, 0, 0], 90);
  assert.ok(feet[1] > 1, "should have climbed: " + feet[1]);

  const held = [...feet];
  const res = walk(collision, feet, [0, 0, 0], 60);
  assert.equal(res.grounded, true);
  assert.ok(Math.abs(feet[1] - held[1]) < 0.01 && Math.abs(feet[0] - held[0]) < 0.01, "standing still on a slope must not slide");

  const steep = world();
  const steepRise = Math.tan(65 * Math.PI / 180) * 4;
  steep.collision.addMesh(quad([1, 0, -5], [1, 0, 5], [5, steepRise, 5], [5, steepRise, -5]));
  const f2 = [0, 0, 0];
  walk(steep.collision, f2, [3, 0, 0], 120);
  assert.ok(f2[1] < 0.6, "should not climb a 65 degree ramp: " + f2[1]);
});

test("a very fast capsule never passes through a zero-thickness wall", () => {
  const { collision } = world();
  collision.addMesh(quad([2, 0, -5], [2, 3, -5], [2, 3, 5], [2, 0, 5]));

  for (const speed of [10, 100, 1000]) {
    const feet = [0, 0, 0];
    collision.moveCapsule(feet, [speed, 0, 0], 1 / 60, { radius: 0.3, height: 1.8, grounded: true });
    collision.moveCapsule(feet, [speed, 0, 0], 1 / 60, { radius: 0.3, height: 1.8, grounded: true });
    assert.ok(feet[0] <= 1.7 + 1e-3, speed + ": " + feet[0]);
  }
});

test("walls slide the capsule along them and ceilings stop a jump", () => {
  const { collision } = world();
  collision.addMesh(quad([2, 0, -50], [2, 3, -50], [2, 3, 50], [2, 0, 50]));
  const feet = [0, 0, 0];
  walk(collision, feet, [3, 0, 3], 60);
  assert.ok(feet[0] <= 1.7 + 1e-3 && feet[2] > 2.5, JSON.stringify(feet));

  const low = world();
  low.collision.addMesh(quad([-5, 2.2, -5], [5, 2.2, -5], [5, 2.2, 5], [-5, 2.2, 5]));

  const f = [0, 0, 0];
  const v = [0, 8, 0];

  for (let i = 0; i < 30; i += 1) {
    v[1] -= 20 / 60;
    low.collision.moveCapsule(f, v, 1 / 60, { radius: 0.3, height: 1.8 });
    assert.ok(f[1] + 1.8 <= 2.2 + 1e-3, "head through ceiling at " + f[1]);
  }
});

test("walking down stairs snaps to each tread instead of hopping", () => {
  const { collision } = world();
  for (let i = 0; i < 5; i += 1) collision.addMesh(boxMesh([1 + i * 0.5, 0, -5], [1.5 + i * 0.5, 1 - i * 0.2, 5]));
  const feet = [0.5, 1, 0];
  feet[0] = 1.2;
  let airborne = 0;
  let res = { grounded: true };

  const v = [0, 0, 0];

  for (let i = 0; i < 90; i += 1) {
    v[0] = 2;
    if (!res.grounded) v[1] -= 20 / 60;
    res = collision.moveCapsule(feet, v, 1 / 60, { radius: 0.3, height: 1.8, grounded: res.grounded, snapDistance: 0.3 });
    if (!res.grounded) airborne += 1;
  }

  assert.ok(feet[0] > 3.5, "should have walked down: " + feet[0]);
  assert.ok(Math.abs(feet[1]) < 0.02, "should end on the floor: " + feet[1]);
  assert.ok(airborne <= 2, "should stay grounded down the stairs: " + airborne);
});

test("box entities and mesh colliders both block, filter and report", () => {
  const { scene, collision } = world();
  const mesh = { bounds: { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] } };
  scene.createEntity({ id: "crate", position: [2, 0.5, 0], mesh });

  const feet = [0, 0, 0];
  walk(collision, feet, [3, 0, 0], 60, { stepHeight: 0 });
  assert.ok(feet[0] < 1.21 && feet[0] > 1.1, "crate blocks: " + feet[0]);

  const ghost = [0, 0, 0];
  walk(collision, ghost, [3, 0, 0], 60, { stepHeight: 0, filter: (e) => e.id !== "crate" });
  assert.ok(ghost[0] > 2.5, "filtered crate does not block");

  const wall = collision.addMesh({ ...quad([0, 0, 3], [0, 3, 3], [5, 3, 3], [5, 0, 3]), entity: { id: "wall", visible: true } });
  const hit = collision.raycast([1, 1, 0], [0, 0, 1], 10);
  assert.equal(hit.entity.id, "wall");
  assert.equal(hit.collider, wall);
  assert.ok(Math.abs(hit.distance - 3) < 1e-6);
  assert.deepEqual(hit.normal.map(Math.round), [0, 0, -1]);
  assert.equal(collision.lineOfSight([1, 1, 0], [1, 1, 5]), false);
  assert.ok(collision.overlapSphere([1, 1, 2.8], 0.3).some((e) => e.id === "wall"));

  const sweep = collision.sweepSphere([0.5, 1, 0], 0.4, [0, 0, 5]);
  assert.ok(Math.abs(sweep.t - 0.52) < 1e-6, JSON.stringify(sweep));
  wall.setMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 2, 1]);
  assert.ok(Math.abs(collision.raycast([1, 1, 0], [0, 0, 1], 10).distance - 5) < 1e-6);
  assert.equal(collision.removeCollider(wall), true);
  assert.equal(collision.raycast([1, 1, 0], [0, 0, 1], 10), null);
  assert.equal(collision.stats().colliders, 1);
  assert.throws(() => collision.addMesh({ ...quad([0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]), id: collision.colliders[0].id }));
});

test("the sphere mover depenetrates and slides on mesh colliders too", () => {
  const { collision } = world();
  const p = [0, 0.2, 0];
  const v = [1, -5, 0];
  const res = collision.moveCharacter(p, v, 0.5, 1 / 60);
  assert.ok(p[1] >= 0.5 - 1e-3, "pushed out of floor: " + p[1]);
  assert.equal(res.grounded, true);
});

test("the character controller walks a capsule up a ledge through real collision", async () => {
  const { createCharacterController } = await import("../../systems/charctl.js");
  const { collision } = world();
  collision.addMesh(boxMesh([1, 0, -5], [3, 0.3, 5]));

  const held = new Set(["KeyD"]);
  const input = { snapshot: () => ({ held: [...held], pressed: [] }) };
  const c = createCharacterController({ input, collision, position: [0, 0, 0] });

  for (let i = 0; i < 36; i += 1) c.update(1 / 60);

  assert.ok(c.body.position[0] > 1.5 && Math.abs(c.body.position[1] - 0.3) < 0.02, JSON.stringify([...c.body.position]));
  assert.equal(c.body.grounded, true);
  assert.deepEqual(c.body.groundNormal.map((x) => Math.round(x) + 0), [0, 1, 0]);
  assert.throws(() => createCharacterController({ shape: "cone" }), TypeError);
});