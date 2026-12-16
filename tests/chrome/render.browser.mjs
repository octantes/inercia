import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { useBrowser, coverage, noBrowser } from "./session.mjs";

describe("renderer in chromium", { skip: noBrowser }, () => {
const session = useBrowser();

// whether a pixel is strongly red
const red = ([r, g, b]) => r > 200 && g < 40 && b < 40;

test("webgl2 boots strictly and draws an unlit cube that covers the centre", async () => {
  const { page, result } = await session.runCase("drawing", { backend: "webgl2" });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.backend, "webgl2");
  assert.equal(result.data.lost, false);
  assert.equal(result.data.counts.drawCalls, 1);
  assert.equal(result.data.counts.triangles, 12);
  assert.ok(result.data.centre.red > 0.95, "readPixels centre should be red");

  const shot = await page.screenshot();
  assert.ok(coverage(shot, red, { x0: 560, y0: 280, x1: 720, y1: 440 }) > 0.95, "centre should be red");
  assert.deepEqual(page.errors, []);
});

test("webgpu boots strictly and draws the same cube when an adapter exists (read back; headless screenshots omit webgpu)", async (t) => {
  const { page, result } = await session.runCase("drawing", { backend: "webgpu" });
  assert.equal(result.ok, true, result.error);

  if (result.data.skipped) return t.skip(result.data.skipped);

  assert.equal(result.data.backend, "webgpu");
  assert.equal(result.data.counts.drawCalls, 1);
  assert.ok(result.data.centre.red > 0.95, "readPixels centre should be red, got " + JSON.stringify(result.data.centre.pixel));
  assert.deepEqual(page.errors, []);
  assert.deepEqual(page.warnings, []);
});

test("a lost webgl2 context is reported once and later frames draw nothing", async (t) => {
  const { result } = await session.runCase("ctxloss");
  assert.equal(result.ok, true, result.error);

  if (result.data.skipped) return t.skip(result.data.skipped);

  assert.equal(result.data.before.drawCalls, 1);
  assert.equal(result.data.reported, true);
  assert.equal(result.data.isLost, true);
  assert.equal(result.data.after.drawCalls, 0);
  assert.equal(result.data.back, true, "the context comes back");
  assert.equal(result.data.again.drawCalls, 1, "the same handles draw again");
  assert.deepEqual(result.data.centre, [0, 255, 0], "the same frame comes back");
  assert.equal(result.data.restores, 1);
  assert.equal(result.data.restoreErrors, 0);
});

test("asked for webgpu with only a software adapter, the boot draws webgl2 on the page's own canvas", async () => {
  const { page, result } = await session.runCase("gpufall");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.backend, "webgl2");
  assert.equal(result.data.sameCanvas, true, "the page's canvas draws, not a replacement");

  if (result.data.fallback) assert.deepEqual(result.data.failures, ["webgpu"], "the failure is kept with its backend");

  assert.ok(result.data.center.pixel[1] > 200, "the cube is drawn: " + JSON.stringify(result.data.center));
  assert.deepEqual(page.errors, []);
});

test("an object culled from the view keeps casting its shadow through the caster list", async () => {
  const { page, result } = await session.runCase("casters");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.drawn, 1, "the box is culled from the draw list");
  assert.ok(result.data.kept < result.data.lost - 10, "its shadow stays on the floor: " + JSON.stringify(result.data));
  assert.deepEqual(page.errors, []);
});

for (const backend of ["webgl2", "webgpu"]) {
  test(backend + " lights a slab, shades a red cube and casts its shadow", async (t) => {
    const { page, result } = await session.runCase("shadow", { backend });
    assert.equal(result.ok, true, result.error);

    if (result.data.skipped) return t.skip(result.data.skipped);

    const { cube, shadow, open } = result.data;
    assert.ok(open.l > 80, "open ground should be lit: " + JSON.stringify(open));
    assert.ok(shadow.l < open.l * 0.5, "shadow should be darker than open ground: " + JSON.stringify({ shadow, open }));
    assert.ok(cube.px[0] > cube.px[1] * 2, "cube top should read red: " + JSON.stringify(cube));
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });
}

for (const backend of ["webgl2", "webgpu"]) {
  test(backend + " ambient occlusion darkens the floor where a box meets it and leaves open floor alone, on the canvas and in a target", async (t) => {
    const { page, result } = await session.runCase("ambocc", { backend });
    assert.equal(result.ok, true, result.error);

    if (result.data.skipped) return t.skip(result.data.skipped);

    const d = result.data;

    for (const p of [d.contact, d.open]) assert.ok(p.every((f) => f > 0.02 && f < 0.98), "probes in frame: " + JSON.stringify(d));

    for (const [on, off] of [[d.canvasOn, d.canvasOff], [d.targetOn, d.targetOff]]) {
      assert.ok(on.contact < off.contact * 0.85, "the contact darkens: " + JSON.stringify(d));
      assert.ok(Math.abs(on.open - off.open) < off.open * 0.03, "open floor keeps its light: " + JSON.stringify(d));
    }

    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });
}

for (const backend of ["webgl2", "webgpu"]) {
  test(backend + " bounce light tints a white wall red where it stands on a sunlit red floor", async (t) => {
    const { page, result } = await session.runCase("bounce", { backend });
    assert.equal(result.ok, true, result.error);

    if (result.data.skipped) return t.skip(result.data.skipped);

    const { on, off } = result.data;

    t.diagnostic(JSON.stringify(result.data));
    assert.ok(on[0] - off[0] > 15, "the wall gains red: " + JSON.stringify(result.data));
    assert.ok(on[0] - off[0] > 3 * (on[1] - off[1]), "and much more red than green: " + JSON.stringify(result.data));
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });
}

for (const backend of ["webgl2", "webgpu"]) {
  test(backend + " draws a built room's wall, floor and ceiling from inside", async (t) => {
    const { page, result } = await session.runCase("lvlroom", { backend });
    assert.equal(result.ok, true, result.error);
    if (result.data.skipped) return t.skip(result.data.skipped);
    for (const key of ["wall", "floor", "ceiling", "left"]) assert.ok(result.data[key] > 25, key + " should be drawn: " + JSON.stringify(result.data));
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });
}

for (const backend of ["webgl2", "webgpu"]) {
  test(backend + " draws instances, atlas sprites with a matte, a skinned quad, targets through effects, float, multisampled, inputs, data, fxaa", async (t) => {
    const { page, result } = await session.runCase("feature", { backend });
    assert.equal(result.ok, true, result.error);

    if (result.data.skipped) return t.skip(result.data.skipped);

    const d = result.data;
    const near = (px, rgb) => rgb.every((v, i) => Math.abs(px[i] - v) < 40);
    const snap = JSON.stringify(d);
    assert.equal(d.instancedCounts.drawCalls, 1);
    assert.equal(d.instancedCounts.triangles, 6);
    assert.ok(near(d.instanced[0], [255, 0, 0]) && near(d.instanced[1], [0, 255, 0]) && near(d.instanced[2], [0, 0, 255]), "instances tint per instance: " + snap);
    assert.ok(near(d.instanced[3], [0, 0, 0]), "gap between instances stays clear: " + snap);
    assert.ok(near(d.sprites[0], [0, 255, 0]), "uv rect picks the green atlas texel: " + snap);
    assert.ok(near(d.sprites[1], [0, 0, 0]), "matte rect hides the second sprite: " + snap);
    assert.ok(near(d.skinned[0], [0, 0, 0]) && near(d.skinned[1], [255, 0, 0]), "joint moves the quad: " + snap);
    assert.ok(near(d.bindPose[0], [255, 0, 0]) && near(d.bindPose[1], [0, 0, 0]), "no skin draws the bind pose: " + snap);
    assert.ok(near(d.target[0], [255, 0, 0]) && near(d.target[1], [0, 0, 0]), "target reads back upright: " + snap);
    assert.ok(near(d.effect[0], [0, 255, 255]) && near(d.effect[1], [255, 255, 255]), "effect inverts the target upright: " + snap);
    assert.ok(near(d.textured[0], [255, 0, 0]) && near(d.textured[1], [0, 0, 0]), "target texture samples upright: " + snap);
    assert.equal(d.hdrFormat, "rgba16f");
    assert.ok(near(d.hdrRead, [255, 255, 255]), "a float target reads back clamped, as the canvas would show it: " + snap);
    assert.ok(near(d.inputs[0], [255, 0, 0]), "an effect reads a second texture as an input: " + snap);
    assert.ok(near(d.inputs[1], [0, 191, 0]), "a float target keeps light past white, 3.0 x 0.25 = 0.75: " + snap);
    assert.equal(d.edgeOneSample, 0, "one sample leaves every edge pixel in or out: " + snap);
    assert.ok(d.edgeFourSamples > 20, "four samples antialias the edges: " + snap);
    assert.equal(d.edgeCopied, 0, "a copy keeps the edges hard: " + snap);
    assert.ok(d.edgeFxaa > 20, "fxaa smooths the edges of one sample: " + snap);
    assert.ok(d.edgeCanvas > 20, "the canvas antialiases what is drawn straight to it: " + snap);
    assert.ok(near(d.dataTexel, [0, 128, 255]), "an effect reads its run's data by texel: " + snap);
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });
}

for (const backend of ["webgl2", "webgpu"]) {
  test(backend + " draws a text label, an atlas sprite, particles and a post chain", async (t) => {
    const { page, result } = await session.runCase("sprites", { backend });
    assert.equal(result.ok, true, result.error);

    if (result.data.skipped) return t.skip(result.data.skipped);

    const d = result.data;
    const snap = JSON.stringify(d);
    assert.ok(d.textWhite > 0.003 && d.textWhite < 0.5, "label glyphs draw white: " + snap);
    assert.equal(d.textGlyphs, 6, "I, N, E, R, C, A rasterize once each");
    assert.ok(d.spriteCentre[0] > 200 && d.spriteCentre[1] < 40, "atlas sprite is red: " + snap);
    assert.ok(d.particleGreen > 0.005, "particles draw green: " + snap);

    const [r, g, b] = d.postCentre;
    assert.ok(Math.abs(r - g) < 12 && Math.abs(g - b) < 12 && r > 50, "grayscale pass turns red gray: " + snap);
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.warnings, []);
  });
}
});