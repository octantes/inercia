import test from "node:test";
import assert from "node:assert/strict";
import { createSkeletons } from "../../systems/skeletn.js";

// an arm (shoulder, elbow, hand, half a metre a bone, hanging from 1.6 m) and a spine of four links up from the hips
const body = (extra = {}) => ({
  id: "a",
  position: [0, 0, 0],
  joints: [
    { name: "hips", offset: [0, 1, 0] },
    { name: "spine1", parent: "hips", offset: [0, 0.2, 0] },
    { name: "spine2", parent: "spine1", offset: [0, 0.2, 0] },
    { name: "spine3", parent: "spine2", offset: [0, 0.2, 0] },
    { name: "head", parent: "spine3", offset: [0, 0.2, 0] },
    { name: "shoulder", parent: "spine3", offset: [0.2, 0, 0] },
    { name: "elbow", parent: "shoulder", offset: [0, -0.5, 0] },
    { name: "hand", parent: "elbow", offset: [0, -0.5, 0] },
  ],
  chains: [{ name: "arm", joints: ["shoulder", "elbow", "hand"] }, { name: "spine", joints: ["hips", "spine1", "spine2", "spine3", "head"] }],
  ...extra,
});

// distance between two points
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

test("a rest pose places every joint by its offsets, turned by the skeleton's yaw and moved by its position", () => {
  const s = createSkeletons();
  const h = s.add(body({ position: [2, 0, 0], yaw: Math.PI / 2 }));
  const p = h.pose();

  assert.ok(dist(p.head.position, [2, 1.8, 0]) < 1e-6);
  assert.ok(dist(p.shoulder.position, [2, 1.6, -0.2]) < 1e-6, "+x of the body turns to -z under a quarter turn left");
  assert.ok(dist(p.hand.position, [2, 0.6, -0.2]) < 1e-6);
});

test("a two-bone chain reaches a point in range, bending toward its pole, and keeps its bone lengths", () => {
  const s = createSkeletons();
  const h = s.add(body());
  const target = [0.6, 1.4, -0.4];

  h.reach("arm", target, { pole: [0.2, 1.2, 1] });
  s.tick({ stepTime: 1 / 60 });

  const p = h.pose(), c = h.params().chains.arm;
  assert.ok(dist(p.hand.position, target) < 1e-4);
  assert.equal(c.reached, true);
  assert.ok(Math.abs(dist(p.shoulder.position, p.elbow.position) - 0.5) < 1e-6 && Math.abs(dist(p.elbow.position, p.hand.position) - 0.5) < 1e-6);
  assert.ok(p.elbow.position[2] > 0, "the elbow bends to the pole's side, behind");
  assert.ok(h.params().joints.elbow.bend > 0.1);
});

test("a target out of reach stretches the chain toward it and says it is unreached", () => {
  const s = createSkeletons();
  const h = s.add(body());

  h.reach("arm", [3, 1.6, 0]);
  s.tick({ stepTime: 1 / 60 });

  const c = h.params().chains.arm, p = h.pose();
  assert.equal(c.reached, false);
  assert.ok(c.reach > 1 && c.error > 1);
  assert.ok(p.hand.position[0] > 1.1, "pointing at it, straight");
});

test("a longer chain solves by fabrik with its root fixed", () => {
  const s = createSkeletons();
  const h = s.add(body());
  const target = [0.3, 1.6, -0.3];

  h.reach("spine", target);
  s.tick({ stepTime: 1 / 60 });

  const p = h.pose();
  assert.ok(dist(p.head.position, target) < 1e-3);
  assert.ok(dist(p.hips.position, [0, 1, 0]) < 1e-9);
  assert.equal(h.params().chains.spine.reached, true);
});

test("limits clamp ik and authored rotations; a clamped chain reports its error", () => {
  const s = createSkeletons();
  const def = body();
  def.joints[6] = { name: "elbow", parent: "shoulder", offset: [0, -0.5, 0], limit: 10 };
  const h = s.add(def);

  h.reach("arm", [0.2, 1.4, -0.3], { pole: [0.2, 1.2, 1] });
  s.tick({ stepTime: 1 / 60 });
  assert.ok(h.params().joints.elbow.turn <= (10 * Math.PI) / 180 + 1e-6);
  assert.equal(h.params().chains.arm.reached, false);

  h.release("arm");
  h.rotate("elbow", [0, Math.PI / 2, 0]);
  s.tick({ stepTime: 1 / 60 });
  assert.ok(Math.abs(h.params().joints.elbow.turn - (10 * Math.PI) / 180) < 1e-6);
});

test("the view says where the camera sits for each joint, cut into direction sectors", () => {
  const camera = { position: [0, 1.5, -5] };
  const s = createSkeletons({ camera });
  const h = s.add(body());

  s.tick({ stepTime: 1 / 60 });
  assert.equal(h.params().view.direction, 0, "in front of the body");
  assert.ok(Math.abs(h.params().view.azimuth) < 1e-9);

  camera.position = [5, 1.5, 0];
  s.tick({ stepTime: 1 / 60 });
  assert.equal(h.params().view.direction, 2, "to its right, a quarter of eight sectors");

  h.set({ yaw: -Math.PI / 2 });
  s.tick({ stepTime: 1 / 60 });
  assert.equal(h.params().view.direction, 0, "turned to face it");
  assert.equal(h.params().joints.head.view.direction, 0, "every joint has its own view");

  const none = createSkeletons();
  none.add(body());
  none.tick({ stepTime: 1 / 60 });
  assert.equal(none.get("a").params().view, null);
});

test("weight blends from the authored pose; a target function is read each solve; a throwing one is reported and rests", () => {
  const s = createSkeletons();
  const h = s.add(body());
  const reports = [];
  s.onReport((r) => reports.push(r.code));

  h.reach("arm", [0.7, 1.6, 0], { weight: 0.5 });
  s.tick({ stepTime: 1 / 60 });
  const half = h.pose().hand.position;
  assert.ok(dist(half, [0.2, 0.6, 0]) > 0.1 && dist(half, [0.7, 1.6, 0]) > 0.1, "neither the rest pose nor the target");

  let at = [0.2, 1.6, -0.9];
  h.reach("arm", () => at);
  s.tick({ stepTime: 1 / 60 });
  assert.ok(dist(h.pose().hand.position, at) < 1e-4);
  at = [0.2, 1.6, 0.9];
  s.tick({ stepTime: 1 / 60 });
  assert.ok(dist(h.pose().hand.position, at) < 1e-4);

  h.reach("arm", () => { throw new Error("gone"); });
  s.tick({ stepTime: 1 / 60 });
  assert.deepEqual(reports, ["target"]);
  assert.equal(h.params().chains.arm, undefined);
});

test("add refuses a malformed skeleton whole, and handles refuse bad input", () => {
  const s = createSkeletons();

  assert.throws(() => s.add({ id: "x", joints: [{ name: "a", parent: "b" }] }), TypeError);
  assert.throws(() => s.add({ id: "x", joints: [{ name: "a" }, { name: "a" }] }), TypeError);
  assert.throws(() => s.add({ id: "x", joints: [{ name: "a", offset: [0, NaN, 0] }] }), TypeError);
  assert.throws(() => s.add({ id: "x", joints: [{ name: "a" }, { name: "b" }], chains: [{ name: "c", joints: ["a", "b"] }] }), TypeError);
  assert.deepEqual(s.skeletons(), []);

  const h = s.add(body());

  assert.throws(() => s.add(body()), TypeError);
  assert.throws(() => h.reach("leg", [0, 0, 0]), TypeError);
  assert.throws(() => h.rotate("elbow", [1, 2]), TypeError);
  assert.throws(() => h.set({ yaw: Infinity }), TypeError);
  h.remove();
  h.remove();
  assert.equal(s.get("a"), null);
});

test("the same inputs pose the same, and a snapshot restores poses and point targets exactly", () => {
  // run one skeleton through steps of moving targets
  const run = (s) => {
    const h = s.get("a") ?? s.add(body());

    for (let i = 0; i < 30; i++) {
      h.set({ position: [i * 0.01, 0, 0], yaw: i * 0.02 });
      h.reach("arm", [0.5, 1.2 + i * 0.01, -0.3]);
      h.reach("spine", [0.1, 1.7, -0.1 * (i % 3)]);
      s.tick({ stepTime: 1 / 60 });
    }

    return JSON.stringify(h.pose());
  };

  assert.equal(run(createSkeletons()), run(createSkeletons()));

  const a = createSkeletons(), b = createSkeletons();
  run(a);
  b.add(body());
  b.restore(JSON.parse(JSON.stringify(a.snapshot())));
  a.tick({ stepTime: 1 / 60 });
  b.tick({ stepTime: 1 / 60 });
  assert.equal(JSON.stringify(b.get("a").pose()), JSON.stringify(a.get("a").pose()));
});

test("any target, in reach or not, keeps every bone its length and every number finite", () => {
  const s = createSkeletons({ camera: { position: [1, 2, 3] } });
  const h = s.add(body());

  let seed = 7;

  // the next number of a small seeded stream, in -2..2
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed / 2147483648) * 4 - 2; };
  const rest = h.pose(), length = (p, a, b) => dist(p[a].position, p[b].position);

  for (let i = 0; i < 300; i++) {
    h.reach("arm", [next(), 1.5 + next(), next()], { pole: i % 2 ? [next(), next(), next()] : undefined });
    h.reach("spine", [next() * 0.3, 1.6 + next() * 0.2, next() * 0.3]);
    s.tick({ stepTime: 1 / 60 });

    const p = h.pose();

    for (const [a, b] of [["shoulder", "elbow"], ["elbow", "hand"], ["hips", "spine1"], ["spine3", "head"]]) {
      assert.ok(Math.abs(length(p, a, b) - length(rest, a, b)) < 1e-6, `${a}-${b} keeps its length`);
    }

    assert.ok(JSON.stringify(h.params()).match(/null|NaN/) === null, "no number goes missing");
  }
});