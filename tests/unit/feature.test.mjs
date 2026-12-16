import { test } from "node:test";
import assert from "node:assert/strict";
import { packInstances, skinAttributes, INSTANCE_FLOATS, DEFAULT_INSTANCE } from "../../services/bcknds/common.js";
import { createRenderer } from "../../services/render/render.js";
import { createCamera } from "../../systems/camera.js";
import { makeWebGLCanvas } from "./helpers.mjs";

const QUAD = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]) };

test("packInstances fills defaults and copies the arrays it is given", () => {
  const out = new Float32Array(2 * INSTANCE_FLOATS);
  const count = packInstances({ matrices: new Float32Array(32).fill(2), colors: [1, 0, 0, 1, 0, 1, 0, 1] }, 2, out);
  assert.equal(count, 2);
  assert.equal(out[0], 2);
  assert.deepEqual(Array.from(out.subarray(16, 20)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(out.subarray(INSTANCE_FLOATS + 16, INSTANCE_FLOATS + 20)), [0, 1, 0, 1]);
  assert.deepEqual(Array.from(out.subarray(20, 28)), Array.from(DEFAULT_INSTANCE.subarray(20, 28)));
});

test("packInstances rejects overflow and short arrays", () => {
  const out = new Float32Array(INSTANCE_FLOATS);
  assert.throws(() => packInstances({ count: 2 }, 1, out), /capacity/);
  assert.throws(() => packInstances({ count: 1, colors: [1, 1] }, 1, out), /colors/);
  assert.equal(packInstances({ count: 1 }, 1, out), 1);
  assert.deepEqual(Array.from(out), Array.from(DEFAULT_INSTANCE));
});

test("skinAttributes renormalizes weights and binds weightless vertices to joint 0", () => {
  assert.equal(skinAttributes(null, null, 1), null);

  const skin = skinAttributes(new Uint8Array([1, 2, 0, 0, 3, 0, 0, 0]), new Float32Array([2, 2, 0, 0, 0, 0, 0, 0]), 2);
  assert.deepEqual(Array.from(skin.weights), [0.5, 0.5, 0, 0, 1, 0, 0, 0]);
  assert.deepEqual(Array.from(skin.joints.subarray(0, 2)), [1, 2]);
  assert.throws(() => skinAttributes(new Uint8Array(4), null, 1), /both/);
  assert.throws(() => skinAttributes(new Uint16Array([300, 0, 0, 0]), new Float32Array([1, 0, 0, 0]), 1), /out of range/);
  assert.throws(() => skinAttributes(new Uint8Array(4), new Float32Array(8), 1), /weights length/);
});

for (const backend of ["webgl2", "2d"]) {
  test(backend + " exposes instances, targets and effects with handle validation", () => {
    const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend });
    const mesh = renderer.createMesh(QUAD);
    const instances = renderer.createInstances({ capacity: 3, count: 2 });
    assert.equal(instances.count, 2);
    instances.update({ matrices: new Float32Array(48) });
    assert.equal(instances.count, 3);
    assert.throws(() => instances.update({ count: 4 }), /capacity/);

    const target = renderer.createRenderTarget({ width: 8, height: 4 });
    assert.equal(target.texture.width, 8);

    const material = renderer.createMaterial({ mode: "sprite", texture: target.texture, mask: target.texture });
    assert.equal(material.mode, "sprite");
    assert.throws(() => renderer.render([{ mesh, material }], null, null, { target }), /sample itself/);

    const effect = renderer.createEffect({ glsl: "vec4 effect(vec2 uv) { return vec4(1.0); }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(1.0); }" });
    renderer.runEffect(effect, { source: target.texture });

    renderer.render([{ mesh, instances }], null, null);
    instances.dispose();
    assert.throws(() => renderer.render([{ mesh, instances }], null, null), /instances/);
    target.dispose();
    assert.throws(() => renderer.runEffect(effect, { source: target.texture }), /source/);
    assert.throws(() => renderer.createMesh({ ...QUAD, joints: new Uint8Array(4) }), /both/);
    renderer.dispose();
  });
}

test("the camera switches to an orthographic projection sized by half-height", () => {
  const camera = createCamera({ projection: "orthographic", size: 2, aspect: 2 });
  assert.equal(camera.projectionMatrix[0], 1 / 4);
  assert.equal(camera.projectionMatrix[5], 1 / 2);
  assert.equal(camera.projectionMatrix[11], 0);
  camera.setProjection("perspective");
  assert.equal(camera.projectionMatrix[11], -1);
  camera.setProjection("orthographic", 4);
  assert.equal(camera.stats().size, 4);
  assert.throws(() => camera.setProjection("fisheye"), /projection/);
  assert.throws(() => createCamera({ size: 0 }), /size/);
});