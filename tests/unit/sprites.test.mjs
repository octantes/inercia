import { test } from "node:test";
import assert from "node:assert/strict";
import { createAtlas } from "../../services/render/atlas.js";
import { createSprites } from "../../services/render/sprites.js";
import { createText } from "../../services/render/labels.js";
import { createPost, POST_EFFECTS } from "../../services/render/postfx.js";
import { createParticles } from "../../systems/prtcls.js";
import { createRenderer } from "../../services/render/render.js";
import { createCamera } from "../../systems/camera.js";
import { makeWebGLCanvas } from "./helpers.mjs";

// a webgl2 renderer over the fake context
const makeRenderer = () => {
  const canvas = makeWebGLCanvas();
  canvas.width = 64; canvas.height = 32;
  return createRenderer({ canvas, backend: "webgl2" });
};

// a solid rgba image
const solid = (w, h, rgba = [255, 255, 255, 255]) => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { data, width: w, height: h };
};

test("atlas packs images on shelves with padding and sampling-space uvs", () => {
  const atlas = createAtlas({ renderer: makeRenderer(), size: 16, padding: 1 });
  const a = atlas.add("a", solid(4, 2));
  const b = atlas.add("b", solid(4, 4));
  assert.deepEqual([a.x, a.y], [1, 1]);
  assert.deepEqual([b.x, b.y], [1, 5], "taller than the first shelf, so a new shelf opens");
  assert.deepEqual(a.uv, [1 / 16, 1 - 3 / 16, 4 / 16, 2 / 16]);
  assert.equal(atlas.add("a", solid(8, 8)), a, "a known key keeps its rect");
  assert.ok(atlas.has("b"));
  assert.throws(() => atlas.uv("missing"), /no missing/);
  assert.throws(() => atlas.add("huge", solid(32, 1)), /atlas full/);

  const first = atlas.texture;
  assert.equal(atlas.texture, first, "no change, no re-upload");
  atlas.add("c", solid(1, 1));
  assert.notEqual(atlas.texture, first);
  assert.equal(atlas.stats().commits, 2);
  atlas.reset();
  assert.equal(atlas.keys.length, 0);
});

test("atlas pixels land at their rect with row 0 at the top", () => {
  const renderer = makeRenderer();
  const original = renderer.createTexture;

  let uploaded = null;
  renderer.createTexture = (desc) => { uploaded = desc; return original(desc); };

  const atlas = createAtlas({ renderer, size: 8, padding: 0 });
  const image = solid(2, 2, [9, 9, 9, 255]);
  image.data.set([1, 2, 3, 4], 0);
  atlas.add("x", solid(8, 1));
  atlas.add("y", image);
  atlas.commit();

  const at = (x, y) => Array.from(uploaded.data.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4));
  assert.deepEqual(at(0, 1), [1, 2, 3, 4]);
  assert.deepEqual(at(1, 2), [9, 9, 9, 255]);
});

test("sprites batch into one instanced draw and resolve atlas frames", () => {
  const renderer = makeRenderer();
  const atlas = createAtlas({ renderer, size: 16 });
  atlas.add("hero", solid(4, 4));

  const sprites = createSprites({ renderer, atlas, capacity: 2 });
  assert.deepEqual(sprites.drawItems(), []);

  const s = sprites.add({ position: [1, 2, 3], size: [2, 1], frame: "hero", color: [1, 0, 0, 1] });

  sprites.add({ position: [0, 0, 0], frame: [0, 0, 0.5, 0.5] });
  assert.throws(() => sprites.add({}), /full/);

  const [item] = sprites.drawItems();
  assert.equal(item.instances.count, 2);
  assert.equal(item.texture, atlas.texture);
  assert.equal(item.material.mode, "sprite");
  assert.throws(() => sprites.add({ frame: "nope" }), /full|no nope/);
  s.remove();
  assert.equal(sprites.sprites, 1);
  assert.throws(() => s.set({}), /removed/);
  assert.throws(() => createSprites({ renderer }).add({ frame: "hero" }), /needs an atlas/);
  renderer.render(sprites.drawItems(), null, null);
});

test("blended sprites sort back to front for a camera", () => {
  const renderer = makeRenderer();
  const sprites = createSprites({ renderer, capacity: 2 });
  const near = sprites.add({ position: [0, 0, -1], color: [1, 0, 0, 1] });

  let packed = null;

  sprites.add({ position: [0, 0, -5], color: [0, 1, 0, 1] });

  const camera = createCamera({ position: [0, 0, 0] });
  camera.update();

  const [item] = sprites.drawItems(camera);
  const original = item.instances.update;
  item.instances.update = (desc) => { packed = Array.from(desc.colors.subarray(0, 8)); return original(desc); };

  sprites.drawItems(camera);
  assert.deepEqual(packed, [0, 1, 0, 1, 1, 0, 0, 1], "the far sprite draws first");
  near.remove();
});

test("text rasterizes each glyph once and lays labels out by advance", () => {
  const renderer = makeRenderer();
  const calls = [];
  const rasterize = (char, font) => { calls.push(char); return { ...solid(2, 4), advance: char === " " ? 2 : 2 }; };
  const text = createText({ renderer, atlasSize: 64, rasterize });
  const label = text.label("abba", { position: [0, 1, 0], height: 1, align: "left" });
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(text.stats().sprites, 4);
  label.set({ text: "ab\nc" });
  assert.deepEqual(calls, ["a", "b", "c"]);
  assert.equal(text.stats().sprites, 3);

  const [item] = text.drawItems(createCamera({}));
  assert.equal(item.instances.count, 3);
  label.remove();
  assert.equal(text.labels, 0);
  assert.throws(() => text.label("x", { align: "middle" }), /align/);
});

test("post renders straight to the canvas without passes, and through a target per pass with them", () => {
  const renderer = makeRenderer();
  const runs = [];
  const run = renderer.runEffect;
  renderer.runEffect = (effect, desc) => { runs.push(desc.target ? "target" : "canvas"); return run(effect, desc); };

  const post = createPost({ renderer });
  post.render([], null, null);
  assert.equal(post.targets.length, 0);
  post.setPasses(["grayscale", { effect: "blur", params: () => [1, 0, 0, 0] }, "vignette"]);
  post.render([], null, null);
  assert.deepEqual(runs, ["target", "target", "canvas"]);
  assert.deepEqual(post.passes, ["grayscale", "blur", "vignette"]);
  assert.equal(post.targets[0].width, 64);
  assert.throws(() => post.setPasses(["sparkle"]), /unknown/);
  assert.ok(Object.keys(POST_EFFECTS).every((k) => POST_EFFECTS[k].glsl.includes("effect") && POST_EFFECTS[k].wgsl.includes("effect")));
  post.dispose();
});

test("post passes read earlier outputs by name, run at their own scale, and take a float format", () => {
  const renderer = makeRenderer();
  const runs = [], made = [];
  const run = renderer.runEffect, make = renderer.createRenderTarget;
  renderer.runEffect = (effect, desc) => { runs.push(desc); return run(effect, desc); };
  renderer.createRenderTarget = (desc) => { made.push(desc); return make(desc); };

  // a bloom: a quarter-size blur of the scene, then the scene with the blur added
  const post = createPost({ renderer, format: "rgba16f", passes: [
    { effect: "blur", name: "glow", scale: 0.25 },
    { effect: "add", inputs: ["glow"], params: [0.8, 0, 0, 0] },
  ] });
  post.render([], null, null);

  const [scene, glow] = post.targets;
  assert.equal(glow.width, scene.width / 4, "the glow pass runs at a quarter of the scene");
  assert.ok(made.every((d) => d.format === "rgba16f"), "every target takes the chain's format");
  assert.equal(runs[0].source, scene.texture);
  assert.deepEqual(runs[1].inputs, [glow.texture], "the add pass reads the glow by name");
  assert.equal(runs[1].source, glow.texture);
  assert.equal(post.stats().format, "rgba16f");

  // an input must name an earlier output; scene always is one
  assert.throws(() => post.setPasses([{ effect: "add", inputs: ["later"] }, { effect: "copy", name: "later" }]), /no earlier output/);
  assert.throws(() => post.setPasses([{ effect: "add", inputs: ["scene", "scene", "scene"] }]), /at most two/);
  assert.throws(() => post.setPasses([{ effect: "copy", scale: 0 }]), /scale/);
  assert.throws(() => createPost({ renderer, format: "rgba32f" }), /format/);
  post.setPasses([{ effect: "add", inputs: ["scene"] }]);
  post.dispose();
});

test("post samples antialias the scene target alone, and a pass's data is read each frame", () => {
  const renderer = makeRenderer();
  const runs = [], made = [];
  const run = renderer.runEffect, make = renderer.createRenderTarget;
  renderer.runEffect = (effect, desc) => { runs.push(desc); return run(effect, desc); };
  renderer.createRenderTarget = (desc) => { made.push(desc); return make(desc); };

  let n = 0;

  const post = createPost({ renderer, samples: 4, passes: [{ effect: "copy", name: "mid" }, { effect: "copy", data: () => new Float32Array([++n, 0, 0, 0]) }] });
  post.render([], null, null);
  post.render([], null, null);

  assert.deepEqual(made.map((d) => d.samples), [4, 1], "the scene takes four samples, a pass's target one");
  assert.equal(post.stats().samples, 4);
  assert.equal(runs[0].data, null, "a pass without data passes none");
  assert.deepEqual([runs[1].data[0], runs[3].data[0]], [1, 2], "data as a function is read each frame");
  assert.throws(() => createPost({ renderer, samples: 2 }), /samples/);
  post.dispose();
});

test("render targets take one or four samples, and effects refuse four and data that is not whole texels", () => {
  const renderer = makeRenderer();
  const effect = renderer.createEffect({ glsl: "vec4 effect(vec2 uv) { return vec4(1.0); }" });
  const many = renderer.createRenderTarget({ width: 8, height: 8, samples: 4 });
  const one = renderer.createRenderTarget({ width: 8, height: 8 });

  assert.equal(many.samples, 4);
  assert.throws(() => renderer.createRenderTarget({ width: 8, height: 8, samples: 2 }), /samples/);
  assert.throws(() => renderer.runEffect(effect, { source: one.texture, target: many }), /one sample/);
  assert.throws(() => renderer.runEffect(effect, { source: many.texture, target: one, data: new Float32Array(3) }), /data/);
  assert.throws(() => renderer.runEffect(effect, { source: many.texture, target: one, data: [1, 2, 3, 4] }), /data/);
  renderer.runEffect(effect, { source: many.texture, target: one, data: new Float32Array(8) });
});

test("particles spread deterministically, fall, fade and draw as sprites", () => {
  const renderer = makeRenderer();

  // one emitter's first particle velocity under a seed
  const run = (seed) => {
    const particles = createParticles({ renderer, seed });
    const e = particles.createEmitter({ rate: 0, spread: 1, lifetime: 2, gravity: [0, -10, 0], color: [1, 1, 1, 1], endColor: [1, 1, 1, 0], size: 1, endSize: 3 });
    e.burst(3);
    particles.tick({ stepTime: 1 });
    return { particles, e };
  };
  const a = run(7), b = run(7), c = run(8);
  assert.deepEqual(a.e.particles.map((p) => p.velocity), b.e.particles.map((p) => p.velocity));
  assert.notDeepEqual(a.e.particles.map((p) => p.velocity), c.e.particles.map((p) => p.velocity));

  const p = a.e.particles[0];
  assert.ok(Math.abs(p.color[3] - 0.5) < 1e-9);
  assert.ok(Math.abs(p.size - 2) < 1e-9);
  assert.ok(p.velocity[1] < -9);

  const [item] = a.particles.drawItems();
  assert.equal(item.instances.count, 3);
  a.e.remove();
  assert.equal(a.particles.stats().emitters, 0);
});