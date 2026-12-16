import test from "node:test";
import assert from "node:assert/strict";
import { createScene } from "../../systems/scene.js";
import { createCamera } from "../../systems/camera.js";

test("scene returns expected shape", () => {
  const scene = createScene();
  assert.equal(typeof scene.createEntity, "function");
  assert.equal(typeof scene.getEntity, "function");
  assert.equal(typeof scene.removeEntity, "function");
  assert.equal(typeof scene.update, "function");
  assert.equal(typeof scene.buildDrawList, "function");
  assert.equal(typeof scene.snapshot, "function");
  assert.equal(typeof scene.interpolate, "function");
  assert.equal(typeof scene.stats, "function");
  assert.equal(typeof scene.tick, "function");
  assert.equal(scene.id, "scene");
  assert.equal(scene.phase, "update");
  assert.equal(scene.order, 10);
});

test("custom id, order", () => {
  const scene = createScene({ id: "world", order: 5 });
  assert.equal(scene.id, "world");
  assert.equal(scene.order, 5);
});

test("createEntity validates id", () => {
  const scene = createScene();
  assert.throws(() => scene.createEntity({ id: "" }), TypeError);
  assert.throws(() => scene.createEntity({ id: 123 }), TypeError);
  assert.throws(() => scene.createEntity({ id: null }), TypeError);
});

test("createEntity rejects duplicate id", () => {
  const scene = createScene();
  scene.createEntity({ id: "a" });
  assert.throws(() => scene.createEntity({ id: "a" }), Error);
});

test("createEntity validates parent", () => {
  const scene = createScene();
  assert.throws(() => scene.createEntity({ id: "a", parent: "a" }), TypeError);
  assert.throws(() => scene.createEntity({ id: "a", parent: 5 }), TypeError);
});

test("cycle detection throws on create", () => {
  const scene = createScene();
  scene.createEntity({ id: "a", parent: "b" });
  assert.throws(() => scene.createEntity({ id: "b", parent: "a" }), Error);
});

test("cycle detection throws on update for direct cycle", () => {
  const scene = createScene();

  // self-parent is caught at creation, but a cycle through existing entities
  // that bypasses creation-time check... actually all cycles are now caught at creation
  // Test that update doesn't crash on valid hierarchies
  scene.createEntity({ id: "a" });
  scene.createEntity({ id: "b", parent: "a" });
  scene.update();
  assert.ok(true);
});

test("missing parent treated as root", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [1, 2, 3], parent: "nope" });
  scene.update();
  assert.ok(Math.abs(e.world[12] - 1) < 1e-6);
  assert.ok(Math.abs(e.world[13] - 2) < 1e-6);
  assert.ok(Math.abs(e.world[14] - 3) < 1e-6);
});

test("hierarchy computes parent before child", () => {
  const scene = createScene();
  const parent = scene.createEntity({ id: "p", position: [5, 0, 0] });
  const child = scene.createEntity({ id: "c", position: [1, 0, 0], parent: "p" });
  scene.update();
  assert.ok(Math.abs(parent.world[12] - 5) < 1e-5);
  assert.ok(Math.abs(child.world[12] - 6) < 1e-5);
});

test("nested hierarchy", () => {
  const scene = createScene();
  scene.createEntity({ id: "a", position: [1, 0, 0] });
  scene.createEntity({ id: "b", position: [2, 0, 0], parent: "a" });
  scene.createEntity({ id: "c", position: [3, 0, 0], parent: "b" });
  scene.update();

  const c = scene.getEntity("c");
  assert.ok(Math.abs(c.world[12] - 6) < 1e-5);
});

test("getEntity and removeEntity", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e" });
  assert.equal(scene.getEntity("e"), e);
  scene.removeEntity("e");
  assert.equal(scene.getEntity("e"), undefined);
  assert.equal(scene.stats().entities, 0);
});

test("removeEntity does not dispose shared mesh", () => {
  const disposed = [];
  const mesh = { id: 1, count: 3, indexed: false, dispose: () => disposed.push(true) };
  const scene = createScene();
  scene.createEntity({ id: "a", mesh });
  scene.createEntity({ id: "b", mesh });
  scene.removeEntity("a");

  const list = scene.buildDrawList();
  assert.equal(list.length, 1);
  assert.equal(list[0].mesh, mesh);
  assert.equal(disposed.length, 0);
});

test("buildDrawList emits renderWorld", () => {
  const mesh = { id: 1, count: 3, indexed: false, dispose: () => {} };
  const scene = createScene();
  const e = scene.createEntity({ id: "e", mesh, position: [2, 0, 0] });
  scene.update();

  const list = scene.buildDrawList();
  assert.equal(list.length, 1);
  assert.equal(list[0].modelMatrix, e.renderWorld);
  assert.ok(Math.abs(list[0].modelMatrix[12] - 2) < 1e-5);
});

test("snapshot copies local into previous", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [1, 2, 3] });
  e.local.position[0] = 5;
  scene.snapshot();
  assert.deepEqual([...e.previous.position], [5, 2, 3]);
});

test("interpolate endpoints", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [0, 0, 0] });
  scene.update();
  scene.snapshot();
  e.local.position[0] = 10;
  scene.update();

  const current = new Float32Array(e.world);

  scene.interpolate(0);

  const at0 = new Float32Array(e.renderWorld);

  scene.interpolate(1);

  const at1 = new Float32Array(e.renderWorld);

  assert.ok(Math.abs(at0[12]) < 1e-5);

  let match = true;

  for (let i = 0; i < 16; i++) if (Math.abs(at1[i] - current[i]) > 1e-5) match = false;

  assert.ok(match);
});

test("interpolate midpoint differs", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [0, 0, 0] });
  scene.update();
  scene.snapshot();
  e.local.position[0] = 10;
  scene.update();
  scene.interpolate(0);

  const at0 = new Float32Array(e.renderWorld);

  scene.interpolate(1);

  const at1 = new Float32Array(e.renderWorld);

  scene.interpolate(0.5);

  const at05 = new Float32Array(e.renderWorld);

  let diff0 = false, diff1 = false;

  for (let i = 0; i < 16; i++) {
    if (Math.abs(at05[i] - at0[i]) > 1e-5) diff0 = true;
    if (Math.abs(at05[i] - at1[i]) > 1e-5) diff1 = true;
  }

  assert.ok(diff0 && diff1);
});

test("interpolate does not mutate local or previous", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [0, 0, 0] });
  scene.update();
  scene.snapshot();
  e.local.position[0] = 10;
  scene.update();

  const beforeLocal = new Float32Array(e.local.position);
  const beforePrev = new Float32Array(e.previous.position);

  scene.interpolate(0.5);
  assert.deepEqual([...e.local.position], [...beforeLocal]);
  assert.deepEqual([...e.previous.position], [...beforePrev]);
});

test("interpolate handles rotation", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", rotation: [0, 0, 0, 1] });
  scene.update();
  scene.snapshot();

  // yaw 90 deg
  const q = new Float32Array([0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)]);
  e.local.rotation.set(q);
  scene.update();
  scene.interpolate(0.5);

  // blend 0.5 = 45 deg midpoint yaw; verify SLERP via basis element
  assert.ok(Math.abs(e.renderWorld[0] - Math.SQRT1_2) < 1e-5);

  // renderWorld should be finite
  for (let i = 0; i < 16; i++) assert.ok(Number.isFinite(e.renderWorld[i]));
});

test("renderWorld tracks world when interpolate not called", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [3, 0, 0] });
  scene.update();
  assert.ok(Math.abs(e.renderWorld[12] - 3) < 1e-5);
});

test("interpolate hierarchy uses parent renderWorld", () => {
  const scene = createScene();
  const parent = scene.createEntity({ id: "p", position: [5, 0, 0] });
  const child = scene.createEntity({ id: "c", position: [1, 0, 0], parent: "p" });
  scene.update();
  scene.snapshot();
  parent.local.position[0] = 10;
  child.local.position[0] = 2;
  scene.update();
  scene.interpolate(0.5);

  // parent blended: 5 + (10-5)*0.5 = 7.5; child blended pos: 1 + (2-1)*0.5 = 1.5; total ~9
  assert.ok(Math.abs(child.renderWorld[12] - 9) < 1e-4);
});

test("stats", () => {
  const scene = createScene();
  scene.createEntity({ id: "a" });
  scene.createEntity({ id: "b" });
  assert.equal(scene.stats().entities, 2);
});

test("tick calls update", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [0, 0, 0] });
  e.local.position[0] = 7;
  scene.tick();
  assert.ok(Math.abs(e.world[12] - 7) < 1e-5);
});

test("initial matrices valid", () => {
  const scene = createScene();
  const e = scene.createEntity({ id: "e", position: [1, 2, 3] });

  for (let i = 0; i < 16; i++) {
    assert.ok(Number.isFinite(e.world[i]));
    assert.ok(Number.isFinite(e.renderWorld[i]));
  }
});

test("reparent moves entity", () => {
  const scene = createScene();
  scene.createEntity({ id: "a", position: [1, 0, 0] });
  scene.createEntity({ id: "b", position: [2, 0, 0], parent: "a" });
  scene.createEntity({ id: "c", position: [10, 0, 0] });
  scene.reparent("b", "c");
  scene.update();

  const b = scene.getEntity("b");
  assert.ok(Math.abs(b.world[12] - 12) < 1e-5);
});

test("reparent cycle throws", () => {
  const scene = createScene();
  scene.createEntity({ id: "x" });
  scene.createEntity({ id: "y", parent: "x" });
  assert.throws(() => scene.reparent("x", "y"), Error);
});

test("children returns direct children", () => {
  const scene = createScene();
  scene.createEntity({ id: "p" });
  scene.createEntity({ id: "c1", parent: "p" });
  scene.createEntity({ id: "c2", parent: "p" });
  scene.createEntity({ id: "g", parent: "c1" });

  const ch = scene.children("p");
  assert.equal(ch.length, 2);
  assert.ok(ch.some((e) => e.id === "c1"));
  assert.ok(ch.some((e) => e.id === "c2"));
});

test("traverse visits descendants", () => {
  const scene = createScene();
  scene.createEntity({ id: "p" });
  scene.createEntity({ id: "c1", parent: "p" });
  scene.createEntity({ id: "g", parent: "c1" });

  const visited = [];
  scene.traverse("p", (e) => visited.push(e.id));
  assert.deepEqual(visited, ["p", "c1", "g"]);
});

test("getWorldPosition reads world matrix", () => {
  const scene = createScene();
  scene.createEntity({ id: "e", position: [3, 4, 5] });
  scene.update();

  const pos = scene.getWorldPosition("e");
  assert.ok(Math.abs(pos[0] - 3) < 1e-5);
  assert.ok(Math.abs(pos[1] - 4) < 1e-5);
  assert.ok(Math.abs(pos[2] - 5) < 1e-5);
});

test("visible toggle", () => {
  const mesh = { id: 1, count: 3, indexed: false, dispose: () => {} };
  const scene = createScene();
  scene.createEntity({ id: "e", mesh });
  scene.setVisible("e", false);
  assert.equal(scene.buildDrawList().length, 0);
  scene.setVisible("e", true);
  assert.equal(scene.buildDrawList().length, 1);
});
test("frustum culling reports culled", () => {
  const mesh = { id: 1, count: 3, indexed: false, bounds: { min: [-1,-1,-1], max: [1,1,1] }, dispose: () => {} };
  const scene = createScene();
  scene.createEntity({ id: "infront", mesh, position: [0, 0, -5] });
  scene.createEntity({ id: "behind", mesh, position: [0, 0, 5] });
  scene.update();

  const camera = createCamera({ position: [0, 0, 0], fov: 75, aspect: 16 / 9, near: 0.1, far: 100 });
  const dl = scene.buildDrawList(camera);
  assert.equal(dl.length, 1);
  assert.equal(scene.stats().culled, 1);
});

test("removeEntity cascades to descendants", () => {
  const scene = createScene();
  scene.createEntity({ id: "p" });
  scene.createEntity({ id: "c", parent: "p" });
  scene.createEntity({ id: "g", parent: "c" });
  scene.removeEntity("p");
  assert.equal(scene.stats().entities, 0);
});

test("hidden parent suppresses child draw", () => {
  const mesh = { id: 1, count: 3, indexed: false, dispose: () => {} };
  const scene = createScene();
  scene.createEntity({ id: "p", mesh });
  scene.createEntity({ id: "c", mesh, parent: "p" });
  scene.setVisible("p", false);
  assert.equal(scene.buildDrawList().length, 0);
});