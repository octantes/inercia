import test from "node:test";
import assert from "node:assert/strict";
import { createLineBatch } from "../../services/render/lnbatch.js";

function makeRenderer() {
  const meshes = [];

  let nextId = 0;

  return {
    meshes,
    createMesh(desc) {
      const handle = {
        id: nextId++,
        count: desc.indices.length,
        positions: desc.positions,
        indices: desc.indices,
        disposed: false,
        dispose() {
          if (this.disposed) return;
          this.disposed = true;
          meshes.splice(meshes.indexOf(this), 1);
        },
      };
      meshes.push(handle);

      return handle;
    },
    stats() {
      return { width: 800, height: 600 };
    },
  };
}

function makeCamera() {
  return {
    position: [0, 0, 0],
    getForward: (out = new Float32Array(3)) => { out[0] = 0; out[1] = 0; out[2] = -1; return out; },
    getUp: (out = new Float32Array(3)) => { out[0] = 0; out[1] = 1; out[2] = 0; return out; },
    stats: () => ({ fov: 75 }),
  };
}

test("linebatch requires a renderer", () => {
  assert.throws(() => createLineBatch({}), TypeError);
  assert.throws(() => createLineBatch({ renderer: {} }), TypeError);
});

test("one segment builds one draw with two triangles", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  batch.add([0, 0, 0], [1, 0, 0]);

  const list = batch.build(makeCamera());
  assert.equal(list.length, 1);
  assert.equal(list[0].mesh.count, 6);
  assert.equal(batch.stats().segments, 1);
  assert.equal(batch.stats().groups, 1);
  assert.equal(batch.stats().triangles, 2);
  batch.dispose();
});

test("segments group by color", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  batch.add([0, 0, 0], [1, 0, 0], { color: [1, 0, 0, 1] });
  batch.add([0, 1, 0], [1, 1, 0], { color: [0, 1, 0, 1] });
  batch.add([0, 2, 0], [1, 2, 0], { color: [1, 0, 0, 1] });

  const list = batch.build(makeCamera());
  assert.equal(list.length, 2);
  assert.equal(batch.stats().segments, 3);
  assert.equal(batch.stats().groups, 2);
  batch.dispose();
});

test("segments group by material", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  const a = { id: 7 };
  const b = { id: 8 };
  batch.add([0, 0, 0], [1, 0, 0], { material: a });
  batch.add([0, 1, 0], [1, 1, 0], { material: b });
  batch.add([0, 2, 0], [1, 2, 0], { material: a });

  const list = batch.build(makeCamera());
  assert.equal(list.length, 2);
  assert.equal(batch.stats().groups, 2);
  batch.dispose();
});

test("polyline adds connected segments", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  assert.equal(batch.polyline([[0, 0, 0], [1, 0, 0], [1, 1, 0]]), 2);
  batch.build(makeCamera());
  assert.equal(batch.stats().segments, 2);
  batch.dispose();
});

test("world-space batch reuses meshes until changed", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  batch.add([0, 0, 0], [1, 0, 0]);

  const first = batch.build(makeCamera());
  const second = batch.build(makeCamera());
  assert.equal(first[0].mesh, second[0].mesh);
  batch.add([0, 1, 0], [1, 1, 0]);

  const third = batch.build(makeCamera());
  assert.notEqual(second[0].mesh, third[0].mesh);
  batch.dispose();
});

test("screen-space batch rebuilds each build", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer, pixelWidth: 2 });
  batch.add([0, 0, -5], [1, 0, -5]);

  const first = batch.build(makeCamera());
  const second = batch.build(makeCamera());
  assert.notEqual(first[0].mesh, second[0].mesh);
  assert.equal(renderer.meshes.length, 1);
  batch.dispose();
});

test("clear disposes meshes", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  batch.add([0, 0, 0], [1, 0, 0]);
  batch.build(makeCamera());
  assert.equal(renderer.meshes.length, 1);
  batch.clear();
  assert.equal(renderer.meshes.length, 0);
  assert.equal(batch.getDrawList().length, 0);
  batch.dispose();
});

test("dispose is idempotent", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  batch.add([0, 0, 0], [1, 0, 0]);
  batch.build(makeCamera());
  batch.dispose();
  batch.dispose();
  assert.equal(renderer.meshes.length, 0);
});

test("bad input throws before touching meshes", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  assert.throws(() => batch.add([0, 0], [1, 0, 0]), Error);
  assert.throws(() => batch.add([0, 0, 0], [NaN, 0, 0]), Error);
  assert.throws(() => batch.add([0, 0, 0], [1, 0, 0], { thickness: -1 }), Error);
  assert.throws(() => batch.add([0, 0, 0], [1, 0, 0], { color: [1, 1] }), Error);
  assert.equal(renderer.meshes.length, 0);
});

test("build without a camera uses defaults", () => {
  const renderer = makeRenderer();
  const batch = createLineBatch({ renderer });
  batch.add([0, 0, 0], [1, 0, 0]);
  const list = batch.build(null);
  assert.equal(list.length, 1);
  batch.dispose();
});