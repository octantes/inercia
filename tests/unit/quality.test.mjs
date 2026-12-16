// render scale, shadow map size and software detection: the knobs a weak machine turns down

import test from "node:test";
import assert from "node:assert/strict";
import { createRenderer } from "../../services/render/render.js";
import { shadowSizeOf } from "../../services/bcknds/common.js";
import { makeWebGLCanvas } from "./helpers.mjs";

test("shadow map sizes round to a power of two between 256 and 4096, 0 is none", () => {
  assert.equal(shadowSizeOf(0), 0);
  assert.equal(shadowSizeOf(false), 0);
  assert.equal(shadowSizeOf(1000), 1024);
  assert.equal(shadowSizeOf(2048), 2048);
  assert.equal(shadowSizeOf(10), 256);
  assert.equal(shadowSizeOf(1e6), 4096);
  assert.throws(() => shadowSizeOf(-1), TypeError);
  assert.throws(() => shadowSizeOf(NaN), TypeError);
});

test("render scale shrinks the drawing buffer and survives later resizes", () => {
  const canvas = makeWebGLCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2", dpr: 1 });
  renderer.resize(1000, 500);
  assert.deepEqual([canvas.width, canvas.height], [1000, 500]);
  assert.equal(renderer.setRenderScale(0.5), 0.5);
  assert.deepEqual([canvas.width, canvas.height], [500, 250]);
  renderer.resize(800, 400);
  assert.deepEqual([canvas.width, canvas.height], [400, 200]);
  assert.equal(renderer.setRenderScale(0.01), 0.25, "clamped low");
  assert.equal(renderer.setRenderScale(3), 1, "clamped high");
  assert.deepEqual([canvas.width, canvas.height], [800, 400]);
  assert.throws(() => renderer.setRenderScale("half"), TypeError);
  renderer.dispose();
});

test("shadow map size is an option and a live setter, reported rounded by stats", () => {
  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2", shadowMapSize: 700 });
  assert.equal(renderer.stats().shadowMapSize, 512);
  renderer.setShadowMapSize(0);
  assert.equal(renderer.stats().shadowMapSize, 0);
  renderer.setShadowMapSize(4096);
  assert.equal(renderer.stats().shadowMapSize, 4096);
  assert.throws(() => renderer.setShadowMapSize(-5), TypeError);
  renderer.render([], null, { shadow: { enabled: true, direction: [0, -1, 0] } });
  renderer.dispose();
});

test("a fake context is not mistaken for a software rasterizer", () => {
  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2" });
  assert.equal(renderer.stats().software, false);
  renderer.dispose();
});

test("the shadow box sits half a box ahead of the camera along its view", async () => {
  const { shadowAnchor } = await import("../../services/bcknds/common.js");
  const { createCamera } = await import("../../systems/camera.js");
  const camera = createCamera({ position: [1, 2, 3] });
  camera.lookAt([1, 2, -10]);

  const at = shadowAnchor(camera, camera.position, 10, [0, 0, 0]);
  assert.ok(Math.abs(at[0] - 1) < 1e-5 && Math.abs(at[1] - 2) < 1e-5 && Math.abs(at[2] + 2) < 1e-5, JSON.stringify(at));
  assert.deepEqual(shadowAnchor({}, [4, 5, 6], 10, [0, 0, 0]), [4, 5, 6], "no view matrix: centred on the camera");
  assert.deepEqual(shadowAnchor(null, null, 10, [9, 9, 9]), [0, 0, 0]);
});

test("ambient occlusion settings: off with false or 0, defaults with true, overrides validated", async () => {
  const { aoSettingsOf, AO_KERNEL } = await import("../../services/bcknds/common.js");
  assert.equal(aoSettingsOf(false), null);
  assert.equal(aoSettingsOf(0), null);
  assert.deepEqual(aoSettingsOf(true), { radius: 0.5, strength: 1.4 });
  assert.deepEqual(aoSettingsOf(undefined), { radius: 0.5, strength: 1.4 });
  assert.deepEqual(aoSettingsOf({ radius: 1 }), { radius: 1, strength: 1.4 });
  assert.throws(() => aoSettingsOf({ radius: -1 }), TypeError);
  assert.throws(() => aoSettingsOf({ strength: NaN }), TypeError);

  // every kernel sample sits inside the unit hemisphere above the surface
  for (let i = 0; i < 16; i += 1) {
    const [x, y, z] = AO_KERNEL.subarray(i * 3, i * 3 + 3);
    assert.ok(z > 0 && Math.hypot(x, y, z) <= 1 + 1e-6, `sample ${i}: ${[x, y, z]}`);
  }
});

test("ambient occlusion is an option and a live setter, reported by stats and refused when malformed", () => {
  assert.throws(() => createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2", ambientOcclusion: { radius: 0 } }), TypeError);

  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2", ambientOcclusion: { strength: 2 } });
  assert.deepEqual(renderer.stats().ambientOcclusion, { radius: 0.5, strength: 2 });
  renderer.setAmbientOcclusion(false);
  assert.equal(renderer.stats().ambientOcclusion, false);
  renderer.setAmbientOcclusion(true);
  assert.deepEqual(renderer.stats().ambientOcclusion, { radius: 0.5, strength: 1.4 });
  assert.throws(() => renderer.setAmbientOcclusion({ radius: "big" }), TypeError);
  renderer.dispose();
});

test("ambient occlusion draws through every surface size without growing past three cached sizes", async () => {
  const { createCamera } = await import("../../systems/camera.js");
  const canvas = makeWebGLCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2", dpr: 1 });
  const mesh = renderer.createMesh({ positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) });
  const camera = createCamera({ position: [0, 0, 5] });
  const targets = [[64, 64], [32, 16], [8, 8], [100, 50]].map(([width, height]) => renderer.createRenderTarget({ width, height }));

  for (const target of targets) renderer.render([{ mesh }], camera, null, { target });

  assert.equal(renderer.stats().occlusionSizes, 3, "the oldest size was let go");
  renderer.render([{ mesh }], camera, null, { ambientOcclusion: false });
  renderer.render([{ mesh }], null, null);
  assert.equal(renderer.stats().occlusionSizes, 3, "no camera or a per-call false skips occlusion");
  renderer.setAmbientOcclusion(false);
  assert.equal(renderer.stats().occlusionSizes, 3, "bounce light still uses the targets");
  renderer.setBounceLight(false);
  assert.equal(renderer.stats().occlusionSizes, 0, "turning both off frees the targets");
  renderer.dispose();
});

test("bounce light is an option and a live setter, reported by stats and refused when malformed", async () => {
  const { bounceSettingsOf } = await import("../../services/bcknds/common.js");
  assert.equal(bounceSettingsOf(false), null);
  assert.deepEqual(bounceSettingsOf(true), { radius: 2, strength: 1 });
  assert.deepEqual(bounceSettingsOf({ strength: 0 }), { radius: 2, strength: 0 });
  assert.throws(() => bounceSettingsOf({ radius: 0 }), TypeError);
  assert.throws(() => createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2", bounceLight: { strength: -1 } }), TypeError);

  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2", bounceLight: { radius: 3 } });
  assert.deepEqual(renderer.stats().bounceLight, { radius: 3, strength: 1 });
  renderer.setBounceLight(false);
  assert.equal(renderer.stats().bounceLight, false);
  assert.throws(() => renderer.setBounceLight({ radius: "far" }), TypeError);
  renderer.dispose();
});

test("bounce light draws the light map only under a shadow-casting sun", async () => {
  const { createCamera } = await import("../../systems/camera.js");
  const { createLighting } = await import("../../systems/lights.js");
  const renderer = createRenderer({ canvas: makeWebGLCanvas(), backend: "webgl2", dpr: 1, ambientOcclusion: false });
  renderer.resize(64, 32);

  const mesh = renderer.createMesh({ positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) });
  const camera = createCamera({ position: [0, 0, 5] });
  const lighting = createLighting();
  lighting.setDirectional([1, -1, 0], [1, 1, 1], 3, { castShadow: false });
  renderer.render([{ mesh }], camera, lighting.getRenderData());
  assert.equal(renderer.stats().occlusionSizes, 0, "no shadow box, no bounce, no pass");
  lighting.setDirectional([1, -1, 0], [1, 1, 1], 3, { castShadow: true });
  renderer.render([{ mesh }], camera, lighting.getRenderData());
  assert.equal(renderer.stats().occlusionSizes, 1);
  renderer.dispose();
});