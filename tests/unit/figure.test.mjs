import test from "node:test";
import assert from "node:assert/strict";
import { createRig } from "../../services/render/figure.js";
import { rigBasis } from "../../services/render/basis.js";

const flat = { forward: [0, 0, -1] };

test("defaults produce three centered layers", () => {
  const rig = createRig();
  const { layers } = rig.compute(flat);
  assert.equal(layers.length, 3);
  assert.deepEqual(layers.map((layer) => layer.offset), [-0.14, 0, 0.14]);

  for (const layer of layers) assert.equal(layer.center[1], 1.1);

  assert.equal(layers[0].center[2], -2.46);
  assert.equal(layers[1].center[2], -2.6);
  assert.equal(layers[2].center[2], -2.74);
});

test("layer size comes from height, layers, and layerScale", () => {
  const rig = createRig();
  const { layers } = rig.compute(flat);

  for (const layer of layers) {
    assert.equal(layer.width, 0.62);
    assert.ok(Math.abs(layer.height - 0.516) < 1e-12);
  }
});

test("corners lie in the layer plane around the center", () => {
  const rig = createRig();
  const [layer] = rig.compute(flat).layers;
  assert.equal(layer.corners.length, 4);

  const halfDiag = Math.hypot(layer.width / 2, layer.height / 2);

  for (const corner of layer.corners) {
    const dx = corner[0] - layer.center[0];
    const dy = corner[1] - layer.center[1];
    const dz = corner[2] - layer.center[2];
    assert.ok(Math.abs(Math.hypot(dx, dy, dz) - halfDiag) < 1e-12);
  }
});

test("bad params fall back and clamp", () => {
  const rig = createRig();
  rig.setParams({ height: -5, width: 0, layers: 0, gap: NaN, x: Infinity });

  const clean = rig.setParams({});
  assert.equal(clean.height, 0.5);
  assert.equal(clean.width, 0.1);
  assert.equal(clean.layers, 1);
  assert.equal(clean.gap, 0.14);
  assert.equal(clean.x, 0);
});

test("layer count is clamped to maxLayers", () => {
  const rig = createRig({ maxLayers: 4 });
  rig.setParams({ layers: 99 });
  assert.equal(rig.layerCount(), 4);
  assert.equal(rig.compute(flat).layers.length, 4);
});

test("layerScale clamps into 0..1", () => {
  const rig = createRig();
  rig.setParams({ layerScale: 4 });
  assert.equal(rig.compute(flat).layers[0].height, 0.6);
  rig.setParams({ layerScale: -1 });
  assert.equal(rig.compute(flat).layers[0].height, 0);
});

test("setParams merges and getParams copies", () => {
  const rig = createRig();
  rig.setParams({ height: 2, layers: 2 });
  assert.equal(rig.getParams().height, 2);
  assert.equal(rig.getParams().layers, 2);

  const copy = rig.getParams();
  copy.height = 9;

  assert.equal(rig.getParams().height, 2);
});

test("rigBasis reads a camera-like source", () => {
  const basis = rigBasis({
    position: [1, 2, 3],
    getForward: () => [0, 0, -1],
    getRight: () => [1, 0, 0],
    getUp: () => [0, 1, 0],
  });
  assert.deepEqual(basis.origin, [1, 2, 3]);
  assert.deepEqual(basis.forward, [0, 0, -1]);
  assert.deepEqual(basis.right, [1, 0, 0]);
  assert.deepEqual(basis.up, [0, 1, 0]);
});

test("rigBasis derives missing axes and normalizes", () => {
  const basis = rigBasis({ forward: [0, 0, -5] });
  assert.deepEqual(basis.forward, [0, 0, -1]);
  assert.deepEqual(basis.right, [1, 0, 0]);
  assert.deepEqual(basis.up, [0, 1, 0]);
});

test("rigBasis defaults to an identity camera", () => {
  const basis = rigBasis();
  assert.deepEqual(basis.origin, [0, 0, 0]);
  assert.deepEqual(basis.forward, [0, 0, -1]);
});

test("authored anchors replace the generated stack", () => {
  const rig = createRig({
    anchors: [
      { x: 0, y: 1, z: -2, width: 1, height: 2 },
      { x: 1, y: 1.5, z: -2 },
    ],
  });
  assert.equal(rig.layerCount(), 2);

  const { layers } = rig.compute(flat);
  assert.equal(layers.length, 2);
  assert.equal(layers[0].width, 1);
  assert.equal(layers[0].height, 2);
  assert.deepEqual(layers[0].center, [0, 1, -2]);
  assert.equal(layers[1].width, 0.62);
  assert.deepEqual(layers[1].center, [1, 1.5, -2]);
  assert.equal(rig.stats().authored, true);
});

test("authored anchors honor offsets along the eye ray", () => {
  const rig = createRig({ anchors: [{ x: 0, y: 1, z: -2, offset: 0.5 }] });
  const [layer] = rig.compute({ forward: [0, 0, 1] }).layers;
  assert.deepEqual(layer.center, [0, 1, -1.5]);
  assert.equal(layer.offset, 0.5);
});

test("spine runs from base to the top of the rig", () => {
  const rig = createRig();
  assert.deepEqual(rig.spine(flat), { a: [0, 0.2, -2.6], b: [0, 2, -2.6] });
});

test("compute is deterministic", () => {
  const rig = createRig();
  assert.deepEqual(rig.compute(flat), rig.compute(flat));
});

test("stats reports proportions", () => {
  const rig = createRig();
  assert.deepEqual(rig.stats(), { layers: 3, height: 1.8, width: 0.62, gap: 0.14, authored: false });
});