import test from "node:test";
import assert from "node:assert/strict";
import { createLevelBuilder, nodeColliderMode } from "../../services/world/levels.js";
import { createScene } from "../../systems/scene.js";
import { createCollision } from "../../services/physcs/collidr.js";
import { createRenderer } from "../../services/render/render.js";
import { createGltf } from "../../services/world/gltfldr.js";
import { makeWebGLCanvas, makeGlb } from "./helpers.mjs";

// a scene, renderer, collision and builder wired together
function rig(extra = {}) {
  const scene = createScene();
  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2" });
  const collision = createCollision({ scene });
  const builder = createLevelBuilder({ scene, renderer, collision, ...extra });
  return { scene, renderer, collision, builder };
}

// two rooms sharing the wall x=4, with a door in the middle of it
const ROOMS = [
  { points: [[0, 0], [4, 0], [4, 4], [0, 4]], doors: [{ edge: 1, t: 0.5, width: 1.2 }] },
  { points: [[4, 0], [8, 0], [8, 4], [4, 4]], doors: [{ edge: 3, t: 0.5, width: 1.2 }] },
];

// walk a capsule with a constant wish velocity
function walk(collision, feet, wish, n) {
  const v = [0, 0, 0];

  let res = { grounded: true };

  for (let i = 0; i < n; i += 1) {
    v[0] = wish[0]; v[2] = wish[2];
    if (!res.grounded) v[1] -= 20 / 60;
    res = collision.moveCapsule(feet, v, 1 / 60, { radius: 0.3, height: 1.8, grounded: res.grounded });
  }

  return res;
}

test("a layout builds walls, floors and ceilings with colliders and a walkable doorway", () => {
  const { scene, collision, builder } = rig();
  const level = builder.buildLayout(ROOMS, { id: "house" });
  assert.deepEqual(level.errors, []);
  assert.deepEqual(level.entities, ["house:walls", "house:floors", "house:ceilings"]);
  assert.equal(level.colliders.length, 3);

  for (const id of level.entities) assert.equal(scene.getEntity(id).collider, "mesh");

  const down = collision.raycast([2, 2, 2], [0, -1, 0], 10);
  assert.ok(Math.abs(down.distance - 2) < 1e-6 && down.entity.id === "house:floors");

  const up = collision.raycast([2, 1, 2], [0, 1, 0], 10);
  assert.ok(Math.abs(up.distance - 2) < 1e-6 && up.entity.id === "house:ceilings");

  const wallHit = collision.raycast([2, 1, 0.8], [1, 0, 0], 10);
  assert.ok(Math.abs(wallHit.distance - (2 - 0.075)) < 1e-6, "the shared wall blocks beside the door, at its face half a thickness out: " + wallHit.distance);

  const through = [2, 0, 2];
  walk(collision, through, [3, 0, 0], 120);
  assert.ok(through[0] > 7 && through[0] < 7.71, "walks through the door to the far wall: " + through[0]);
  assert.ok(Math.abs(through[1]) < 0.01);

  const blocked = [2, 0, 0.8];
  walk(collision, blocked, [3, 0, 0], 120);
  assert.ok(blocked[0] < 3.71, "the wall beside the door stops the capsule: " + blocked[0]);
});

test("shared and collinear walls merge so each is meshed once", () => {
  const { builder } = rig();
  const single = builder.buildLayout([{ points: [[0, 0], [4, 0], [4, 4], [0, 4]] }], { id: "a", ceilings: false });
  const pair = builder.buildLayout([{ points: [[10, 0], [14, 0], [14, 4], [10, 4]] }, { points: [[14, 0], [18, 0], [18, 4], [14, 4]] }],
    { id: "b", ceilings: false });
  const paper = builder.buildLayout([{ points: [[30, 0], [34, 0], [34, 4], [30, 4]] }], { id: "c", ceilings: false, wallThickness: 0 });

  // a level's wall triangles: a solid wall is two faces and a top (six triangles), with no jamb where walls meet
  const tri = (h) => h.colliders[0].bvh.count;
  assert.equal(tri(single), 4 * 6);
  assert.equal(tri(pair), 5 * 6, "top, bottom, two ends and one shared wall, its ends stopping flush against the long walls");
  assert.equal(tri(paper), 4 * 4, "thickness 0 keeps double-sided quads");
});

test("concave rooms floor exactly their outline and accept compiled levels and atlas regions", () => {
  const { collision, builder } = rig();
  builder.buildLayout([{ points: [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]] }], { id: "L", regions: { floor: [0, 0, 0.5, 0.5] } });
  assert.ok(collision.raycast([0.5, 1, 3], [0, -1, 0], 5), "floor in the arm");
  assert.equal(collision.raycast([3, 1, 3], [0, -1, 0], 0.99), null, "no floor in the notch");
  assert.throws(() => builder.buildLayout({ nope: true }), TypeError);
  assert.throws(() => builder.buildLayout(ROOMS, { id: "L" }), /already built/);
});

test("disposing a level removes its entities, meshes and colliders only", () => {
  const { scene, collision, builder } = rig();
  const a = builder.buildLayout(ROOMS, { id: "a" });
  builder.buildLayout([{ points: [[20, 0], [24, 0], [24, 4], [20, 4]] }], { id: "b" });
  assert.equal(builder.stats().levels, 2);
  a.dispose();
  assert.equal(scene.getEntity("a:walls"), undefined);
  assert.ok(scene.getEntity("b:walls"));
  assert.equal(collision.stats().colliders, 3);
  builder.dispose();
  assert.equal(collision.stats().colliders, 0);
  assert.equal(scene.all().length, 0);
});

test("a level renders without a collision service", () => {
  const scene = createScene();
  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2" });
  const builder = createLevelBuilder({ scene, renderer });
  const level = builder.buildLayout(ROOMS);
  assert.equal(level.colliders.length, 0);
  assert.equal(scene.buildDrawList(null).length >= 3, true);
});

test("node collider modes come from extras, then name suffixes", () => {
  assert.equal(nodeColliderMode({ extras: { collider: "only" }, name: "x-col" }), "only");
  assert.equal(nodeColliderMode({ name: "Wall-col" }), "mesh");
  assert.equal(nodeColliderMode({ name: "blocker_colonly" }), "only");
  assert.equal(nodeColliderMode({ name: "grass.nocol" }), "none");
  assert.equal(nodeColliderMode({ name: "Floor" }), null);
  assert.equal(nodeColliderMode(null), null);
});

// a glb with a floor quad, a hidden blocker, and a decoration that must not collide
function levelGlb() {
  const quad = new Float32Array([-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5]);
  const wall = new Float32Array([0, 0, -1, 0, 0, 1, 0, 2, 1, 0, 2, -1]);
  const idx = new Uint16Array([0, 2, 1, 0, 3, 2]);
  const bin = new Uint8Array(quad.byteLength + wall.byteLength + idx.byteLength);
  bin.set(new Uint8Array(quad.buffer), 0);
  bin.set(new Uint8Array(wall.buffer), quad.byteLength);
  bin.set(new Uint8Array(idx.buffer), quad.byteLength + wall.byteLength);

  const json = {
    asset: { version: "2.0" }, scene: 0,
    scenes: [{ nodes: [0, 1, 2] }],
    nodes: [
      { name: "Floor", mesh: 0 },
      { name: "Blocker-colonly", mesh: 1, translation: [2, 0, 0] },
      { name: "Fern", mesh: 1, translation: [-2, 0, 0], extras: { collider: "none" } },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 2 }] }, { primitives: [{ attributes: { POSITION: 1 }, indices: 2 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3", min: [-5, 0, -5], max: [5, 0, 5] },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC3", min: [0, 0, -1], max: [0, 2, 1] },
      { bufferView: 2, componentType: 5123, count: 6, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: quad.byteLength },
      { buffer: 0, byteOffset: quad.byteLength, byteLength: wall.byteLength },
      { buffer: 0, byteOffset: quad.byteLength + wall.byteLength, byteLength: idx.byteLength },
    ],
    buffers: [{ byteLength: bin.byteLength }],
  };

  return makeGlb(json, bin);
}

test("a gltf level gets mesh colliders by tag, hides collider-only nodes and skips opted-out ones", async () => {
  const bytes = levelGlb();
  const scene = createScene();
  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2" });
  const collision = createCollision({ scene });
  const gltf = createGltf({ renderer, fetch: async () => ({ ok: true, arrayBuffer: async () => bytes.buffer }) });
  const builder = createLevelBuilder({ scene, renderer, collision, gltf });
  const level = await builder.buildGltf("/level.glb", { id: "yard" });
  assert.equal(level.colliders.length, 2);

  const floor = collision.raycast([0, 1, 0], [0, -1, 0], 5);
  assert.equal(floor.entity.id, level.gltf.nodes[0].entity);

  const blocker = collision.raycast([0, 1, 0], [1, 0, 0], 5);
  assert.ok(blocker && Math.abs(blocker.distance - 2) < 1e-6, "the collider-only blocker stands at x=2");
  assert.equal(scene.getEntity(level.gltf.nodes[1].entity).visible, false);
  assert.equal(collision.raycast([0, 1, 0], [-1, 0, 0], 5), null, "the fern does not collide as mesh or box");

  const feet = [0, 0, 0];
  walk(collision, feet, [3, 0, 0], 60);
  assert.ok(feet[0] < 1.71, "the capsule stops at the invisible blocker: " + feet[0]);
  level.dispose();
  assert.equal(collision.stats().colliders, 0);
  assert.equal(scene.all().length, 0);
  await assert.rejects(builder.buildGltf({}), TypeError);
});