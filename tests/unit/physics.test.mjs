import test from "node:test";
import assert from "node:assert/strict";
import { createPhysics } from "../../systems/physics.js";
import { createCollision } from "../../services/physcs/collidr.js";
import { createScene } from "../../systems/scene.js";

const DT = 1 / 60;

// a floor quad mesh collider at y=0 and a physics world over it
function world(extra = {}) {
  const scene = createScene();
  const collision = createCollision({ scene });
  collision.addMesh({ positions: new Float32Array([-50, 0, -50, -50, 0, 50, 50, 0, 50, 50, 0, -50]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]) });
  const physics = createPhysics({ scene, collision, ...extra });
  return { scene, collision, physics };
}

// run the solver for n steps
function run(physics, n) {
  for (let i = 0; i < n; i += 1) physics.step(DT);
}

test("a sphere falls under gravity and comes to rest on a mesh floor", () => {
  const { physics } = world();
  const ball = physics.createBody({ shape: { type: "sphere", radius: 0.5 }, position: [0, 3, 0] });
  run(physics, 30);
  assert.ok(ball.position[1] < 3 && ball.velocity[1] < 0, "falling");
  run(physics, 240);
  assert.ok(Math.abs(ball.position[1] - 0.5) < 0.02, "rests on the floor: " + ball.position[1]);
  assert.equal(ball.sleeping, true);
});

test("restitution bounces and friction stops a sliding box", () => {
  const { physics } = world();
  const bouncy = physics.createBody({ shape: { type: "sphere", radius: 0.25 }, position: [0, 3, 0], restitution: 0.8 });

  let peak = 0, landed = false;

  for (let i = 0; i < 240; i += 1) {
    physics.step(DT);
    if (bouncy.velocity[1] > 0) landed = true;
    if (landed) peak = Math.max(peak, bouncy.position[1]);
  }

  assert.ok(peak > 1.2, "bounces back up: " + peak);

  const crate = physics.createBody({ shape: { type: "box", halfExtents: [0.5, 0.5, 0.5] }, position: [5, 0.5, 0], velocity: [4, 0, 0], friction: 0.6 });
  run(physics, 180);
  assert.ok(Math.abs(crate.velocity[0]) < 0.05, "friction stops it: " + crate.velocity[0]);
  assert.ok(crate.position[0] > 5.5 && crate.position[0] < 8, "slid a plausible distance: " + crate.position[0]);
  assert.ok(Math.abs(crate.position[1] - 0.5) < 0.03, "stays on the floor: " + crate.position[1]);
});

test("a stack of three boxes settles upright and sleeps", () => {
  const { physics } = world();
  const boxes = [0, 1, 2].map((i) => physics.createBody({ shape: { type: "box", halfExtents: [0.5, 0.5, 0.5] }, position: [0, 0.5 + i * 1.0 + 0.01, 0] }));
  run(physics, 300);
  boxes.forEach((box, i) => {
    assert.ok(Math.abs(box.position[1] - (0.5 + i)) < 0.06, "box " + i + " height " + box.position[1]);
    assert.ok(Math.abs(box.position[0]) < 0.05 && Math.abs(box.position[2]) < 0.05, "box " + i + " stays centred");
  });
  assert.ok(boxes.every((b) => b.sleeping), "the stack sleeps");
});

test("a tilted box tips over onto a face; a capsule lies down and rolls to rest", () => {
  const { physics } = world();
  const s = Math.sin(Math.PI / 12), c = Math.cos(Math.PI / 12);
  const box = physics.createBody({ shape: { type: "box", halfExtents: [0.5, 0.5, 0.5] }, position: [0, 1.5, 0], rotation: [0, 0, s, c] });
  const pill = physics.createBody({ shape: { type: "capsule", radius: 0.25, height: 1.5 }, position: [4, 1.5, 0], rotation: [0, 0, Math.sin(0.6), Math.cos(0.6)] });
  run(physics, 400);
  assert.ok(Math.abs(box.position[1] - 0.5) < 0.05, "box rests on a face: " + box.position[1]);

  const up = [2 * (box.rotation[0] * box.rotation[1] - box.rotation[3] * box.rotation[2]),
    1 - 2 * (box.rotation[0] ** 2 + box.rotation[2] ** 2), 2 * (box.rotation[1] * box.rotation[2] + box.rotation[3] * box.rotation[0])];
  assert.ok(Math.max(...up.map(Math.abs)) > 0.98, "a box axis points straight up: " + up);
  assert.ok(Math.abs(pill.position[1] - 0.25) < 0.05, "capsule lies flat: " + pill.position[1]);
});

test("sphere, box and capsule bodies collide with each other and push apart", () => {
  const physics = createPhysics({ gravity: [0, 0, 0] });
  const still = { linearDamping: 0, angularDamping: 0 };
  const a = physics.createBody({ shape: { type: "sphere", radius: 0.5 }, position: [-2, 0, 0], velocity: [3, 0, 0], ...still });
  const b = physics.createBody({ shape: { type: "box", halfExtents: [0.5, 0.5, 0.5] }, position: [0, 0, 0], ...still });
  const c = physics.createBody({ shape: { type: "capsule", radius: 0.3, height: 1.2 }, position: [2, 0, 0], ...still });
  run(physics, 120);
  assert.ok(b.velocity[0] > 0 || c.velocity[0] > 0, "momentum is passed on");
  assert.ok(a.position[0] < b.position[0] && b.position[0] < c.position[0], "order kept, nothing passes through");

  const p0 = a.velocity[0] + b.velocity[0] + c.velocity[0];
  assert.ok(Math.abs(p0 - 3) < 0.05, "momentum conserved without gravity or floor: " + p0);
});

test("a kinematic follower pushes dynamic bodies and static bodies never move", () => {
  const { physics } = world();

  let x = -3;

  const pusher = physics.createBody({ type: "kinematic", shape: { type: "capsule", radius: 0.3, height: 1.8 }, position: [x, 0.9, 0], follow: () => [x, 0.9, 0] });
  const crate = physics.createBody({ shape: { type: "box", halfExtents: [0.4, 0.4, 0.4] }, position: [0, 0.4, 0] });
  const wall = physics.createBody({ type: "static", shape: { type: "box", halfExtents: [0.5, 2, 2] }, position: [4, 2, 0] });

  for (let i = 0; i < 180; i += 1) { x += 3 * DT; physics.step(DT); }

  assert.ok(crate.position[0] > 1, "pushed along: " + crate.position[0]);
  assert.ok(crate.position[0] < 3.2, "stopped by the static wall: " + crate.position[0]);
  assert.deepEqual(wall.position, [4, 2, 0]);
  assert.equal(pusher.invMass, 0);
});

test("sleeping bodies wake on impulses and when an awake body hits them", () => {
  const { physics } = world();
  const resting = physics.createBody({ shape: { type: "box", halfExtents: [0.5, 0.5, 0.5] }, position: [0, 0.5, 0] });
  run(physics, 90);
  assert.equal(resting.sleeping, true);
  resting.applyImpulse([0, 5, 0]);
  assert.equal(resting.sleeping, false);
  run(physics, 240);
  assert.equal(resting.sleeping, true);
  physics.createBody({ shape: { type: "sphere", radius: 0.3 }, position: [-3, 0.5, 0], velocity: [6, 0, 0] });

  let woke = false;

  for (let i = 0; i < 60; i += 1) { physics.step(DT); if (!resting.sleeping) woke = true; }

  assert.ok(woke, "the hit woke it");
});

test("the same inputs give the same motion", () => {
  // simulate a small pile and return final positions
  function pile() {
    const { physics } = world();
    for (let i = 0; i < 6; i += 1) physics.createBody({ shape: { type: i % 2 ? "sphere" : "box", radius: 0.3, halfExtents: [0.3, 0.3, 0.3] },
      position: [i * 0.17, 1 + i * 0.7, i * 0.05] });
    run(physics, 200);
    return physics.bodies.map((b) => [...b.position, ...b.rotation]);
  }
  assert.deepEqual(pile(), pile());
});

test("bodies drive their entities, rest on scene boxes, and ray casts hit them", () => {
  const scene = createScene();
  scene.createEntity({ id: "table", position: [0, 0.5, 0], mesh: { bounds: { min: [-1, -0.5, -1], max: [1, 0.5, 1] } } });
  scene.createEntity({ id: "cup", position: [0, 3, 0], mesh: { bounds: { min: [-0.2, -0.2, -0.2], max: [0.2, 0.2, 0.2] } } });
  scene.update(0);

  const physics = createPhysics({ scene });
  const cup = physics.createBody({ shape: { type: "box", halfExtents: [0.2, 0.2, 0.2] }, position: [0, 3, 0], entity: "cup" });
  assert.equal(scene.getEntity("cup").physics, cup);

  for (let i = 0; i < 180; i += 1) { physics.step(DT); scene.update(DT); }

  assert.ok(Math.abs(cup.position[1] - 1.2) < 0.03, "rests on the table box: " + cup.position[1]);
  assert.ok(Math.abs(scene.getEntity("cup").local.position[1] - cup.position[1]) < 1e-6, "entity follows the body");

  const hit = physics.raycast([0, 5, 0], [0, -1, 0]);
  assert.equal(hit.body, cup);
  assert.ok(Math.abs(hit.distance - (5 - 1.4)) < 0.03);
  assert.equal(physics.removeBody(cup), true);
  assert.equal(scene.getEntity("cup").physics, undefined);
  assert.equal(physics.raycast([0, 5, 0], [0, -1, 0]), null);
});

test("bad descriptions throw and the system ticks with the kernel step", () => {
  const physics = createPhysics({});
  assert.throws(() => physics.createBody({ shape: { type: "cone" } }), TypeError);
  assert.throws(() => physics.createBody({ shape: { type: "sphere" }, type: "ghost" }), TypeError);
  assert.throws(() => physics.createBody({ shape: { type: "sphere" }, mass: 0 }), TypeError);
  physics.createBody({ id: "x", shape: { type: "sphere" } });
  assert.throws(() => physics.createBody({ id: "x", shape: { type: "sphere" } }), /exists/);

  const ball = physics.getBody("x");

  physics.tick({ stepTime: 0.5 });
  assert.ok(ball.velocity[1] < -4.8);
  assert.equal(physics.stats().steps, 1);
});

test("a mixed pile of forty bodies stays finite, above the floor, and sleeps", () => {
  const { physics } = world();
  const kinds = [{ type: "sphere", radius: 0.3 }, { type: "box", halfExtents: [0.3, 0.2, 0.25] }, { type: "capsule", radius: 0.2, height: 0.9 }];

  for (let i = 0; i < 40; i += 1) {
    physics.createBody({ shape: kinds[i % 3], position: [(i % 4) * 0.45 - 0.7, 0.5 + Math.floor(i / 4) * 0.7, ((i * 7) % 5) * 0.3 - 0.6],
      rotation: [0, Math.sin(i * 0.3), 0, Math.cos(i * 0.3)] });
  }

  const started = performance.now();

  run(physics, 900);

  const elapsed = performance.now() - started;

  for (const body of physics.bodies) {
    assert.ok(body.position.every(Number.isFinite) && body.rotation.every(Number.isFinite), body.id + " went non-finite");
    assert.ok(body.position[1] > 0.05, body.id + " sank through the floor: " + body.position[1]);
  }

  assert.ok(physics.stats().sleeping >= 36, "most of the pile sleeps: " + physics.stats().sleeping);
  assert.ok(elapsed < 6000, "900 steps of 40 bodies took " + Math.round(elapsed) + "ms");
});

test("a fast body never passes through another body, at any speed or offset", () => {
  for (const type of ["dynamic", "static"]) {
    for (let i = 0; i < 40; i += 1) {
      const speed = 40 + i * 7.3;
      const physics = createPhysics({ gravity: [0, 0, 0] });
      const bullet = physics.createBody({ shape: { type: "sphere", radius: 0.05 }, mass: 0.1, position: [-3 - i * 0.137, 0, 0], velocity: [speed, 0, 0] });
      const plate = physics.createBody({ shape: { type: "box", halfExtents: [0.08, 0.5, 0.5] }, type, mass: 2, position: [0, 0, 0] });

      for (let s = 0; s < 60; s += 1) physics.step(1 / 60);

      assert.ok(bullet.position[0] < plate.position[0], `${type} plate, speed ${speed}: bullet at ${bullet.position[0]} passed the plate at ${plate.position[0]}`);
      assert.ok(physics.stats().ccdHits >= 1);
    }
  }
});

test("a body-body sweep keeps momentum and bounces by restitution, and wakes a sleeper", () => {
  const physics = createPhysics({ gravity: [0, 0, 0] });
  const bullet = physics.createBody({ shape: { type: "sphere", radius: 0.05 }, mass: 0.1,
    position: [-4.3, 0, 0], velocity: [200, 0, 0], restitution: 0.3, linearDamping: 0 });
  const plate = physics.createBody({ shape: { type: "box", halfExtents: [0.1, 0.5, 0.5] }, mass: 2, position: [0, 0, 0], restitution: 0, linearDamping: 0 });

  plate.sleeping = true;

  physics.step(1 / 60);
  physics.step(1 / 60);

  const momentum = bullet.velocity[0] * 0.1 + plate.velocity[0] * 2;
  assert.ok(Math.abs(momentum - 20) < 1e-6, "momentum " + momentum);
  assert.ok(Math.abs((plate.velocity[0] - bullet.velocity[0]) / 200 - 0.3) < 1e-6, "restitution from the bouncier body");
  assert.equal(plate.sleeping, false);
});

test("a body on a parented entity writes its pose in the parent's space, so the parent's offset is applied once", async () => {
  const { createScene } = await import("../../systems/scene.js");
  const scene = createScene();
  scene.createEntity({ id: "parent", position: [10, 0, 0], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
  scene.createEntity({ id: "child", parent: "parent", position: [2, 0, 0] });
  scene.updateWorld?.() ?? scene.tick?.({ stepTime: 1 / 60 });

  const before = [...scene.getWorldPosition("child")];
  const physics = createPhysics({ scene, gravity: [0, 0, 0] });
  physics.createBody({ entity: "child", type: "kinematic", shape: { type: "sphere", radius: 0.5 }, position: before, rotation: [0, 0, 0, 1] });
  physics.step(1 / 60);
  scene.updateWorld?.() ?? scene.tick?.({ stepTime: 1 / 60 });

  const after = scene.getWorldPosition("child");

  for (let i = 0; i < 3; i += 1) assert.ok(Math.abs(after[i] - before[i]) < 1e-4, "world position kept: " + [...after] + " vs " + before);

  const w = scene.getEntity("child").world;
  assert.ok(Math.abs(w[0] - 1) < 1e-4 && Math.abs(w[10] - 1) < 1e-4, "world rotation is the body's, identity, not the parent's turn added on top");
});

test("createBody refuses descriptions that would poison the solver", () => {
  const physics = createPhysics({ gravity: [0, -9.8, 0] });
  const sphere = { type: "sphere", radius: 0.5 };
  assert.throws(() => physics.createBody({ shape: { type: "sphere", radius: -1 } }), /shape.radius/);
  assert.throws(() => physics.createBody({ shape: { type: "box", halfExtents: [1, 0, 1] } }), /halfExtents/);
  assert.throws(() => physics.createBody({ shape: sphere, friction: -0.5 }), /friction/);
  assert.throws(() => physics.createBody({ shape: sphere, restitution: 2 }), /restitution/);
  assert.throws(() => physics.createBody({ shape: sphere, position: [0, Number.NaN, 0] }), /position/);
  assert.throws(() => physics.createBody({ shape: sphere, linearDamping: Infinity }), /linearDamping/);
  assert.doesNotThrow(() => physics.createBody({ shape: sphere, friction: 0, restitution: 1 }));
});

test("a fast body stops at a thin scene wall even without a collision capability", () => {
  for (const withCollision of [false, true]) {
    const scene = createScene();
    scene.createEntity({ id: "wall", position: [2, 0, 0], mesh: { bounds: { min: [-0.025, -2, -2], max: [0.025, 2, 2] } } });
    scene.update();

    const physics = createPhysics({ scene, ...(withCollision ? { collision: createCollision({ scene }) } : {}), gravity: [0, 0, 0] });
    const ball = physics.createBody({ shape: { type: "sphere", radius: 0.2 }, position: [0, 0, 0], velocity: [150, 0, 0], restitution: 0.5 });

    for (let i = 0; i < 10; i += 1) physics.step(1 / 60);

    assert.ok(ball.position[0] < 2, (withCollision ? "with" : "without") + " collision the ball stays on its side: x = " + ball.position[0]);
  }
});