// draws instancing, atlas sprites with a matte, a skinned quad, a render target through an effect; reads back each

import { createRendererFor } from "../../services/render/startup.js";
import { POST_EFFECTS } from "../../services/render/postfx.js";
import { createCamera } from "../../systems/camera.js";

const QUAD = {
  positions: new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
  uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
  indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
};

// a column-major translate-scale matrix
function placed(x, y, s = 1) {
  return [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, 0, 1];
}

// an orthographic camera looking down -z with a half-height of size
function orthoCamera(aspect, size = 3) {
  const camera = createCamera({ projection: "orthographic", size, aspect, position: [0, 0, 10], near: 0.1, far: 50 });
  camera.lookAt([0, 0, 0]);
  camera.update();
  return camera;
}

// the rgba at a world point under an ortho camera of half-height size
function at(frame, x, y, aspect, size = 3) {
  const px = Math.floor((x / (size * aspect) * 0.5 + 0.5) * frame.width);
  const py = Math.floor((0.5 - y / (2 * size)) * frame.height);
  const o = (py * frame.width + px) * 4;
  return Array.from(frame.pixels.subarray(o, o + 4));
}

// run every stage on the requested backend
export default async function ({ canvas, params }) {
  const preferred = params.get("backend") ?? "webgl2";

  if (preferred === "webgpu") {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    if (!adapter) return { skipped: "no webgpu adapter" };
  }

  const { renderer, backend } = await createRendererFor({ canvas, preferred, strict: true, allowFallbackAdapter: true, timeout: 8000 });
  await renderer.ready;

  const aspect = canvas.width / canvas.height;
  const camera = orthoCamera(aspect);
  const quad = renderer.createMesh(QUAD);
  const out = { backend };

  // instancing: three quads in one draw, tinted per instance
  const unlit = renderer.createMaterial({ mode: "unlit" });
  const instances = renderer.createInstances({
    capacity: 4,
    matrices: [...placed(-2, 0), ...placed(0, 0), ...placed(2, 0)],
    colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1],
  });
  out.instancedCounts = renderer.render([{ mesh: quad, material: unlit, instances }], camera, null);

  let frame = await renderer.readPixels();
  out.instanced = [at(frame, -2, 0, aspect), at(frame, 0, 0, aspect), at(frame, 2, 0, aspect), at(frame, 1, 0, aspect)];

  // sprites: an atlas rect picks the green texel, a matte rect hides the second sprite
  const atlas = renderer.createTexture({ data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]), width: 2, height: 1, filter: "nearest", wrap: "clamp" });
  const matte = renderer.createTexture({ data: new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0]), width: 2, height: 1, filter: "nearest", wrap: "clamp" });
  const spriteMat = renderer.createMaterial({ mode: "sprite", texture: atlas, mask: matte, alphaMode: "mask" });
  const sprites = renderer.createInstances({
    capacity: 2,
    matrices: [...placed(-1.5, 0, 1.5), ...placed(1.5, 0, 1.5)],
    uvRects: [0.5, 0, 0.5, 1, 0, 0, 0.5, 1],
    maskRects: [0, 0, 0.5, 1, 0.5, 0, 0.5, 1],
  });
  renderer.render([{ mesh: quad, material: spriteMat, instances: sprites }], camera, null);
  frame = await renderer.readPixels();
  out.sprites = [at(frame, -1.5, 0, aspect), at(frame, 1.5, 0, aspect)];

  // skinning: every vertex bound to joint 0, which moves the quad two units right
  const skinned = renderer.createMesh({ ...QUAD, joints: new Uint8Array(16), weights: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]) });
  const red = renderer.createMaterial({ mode: "unlit", color: [1, 0, 0, 1] });
  renderer.render([{ mesh: skinned, material: red, skin: new Float32Array(placed(2, 0)) }], camera, null);
  frame = await renderer.readPixels();
  out.skinned = [at(frame, 0, 0, aspect), at(frame, 2, 0, aspect)];
  renderer.render([{ mesh: skinned, material: red }], camera, null);
  frame = await renderer.readPixels();
  out.bindPose = [at(frame, 0, 0, aspect), at(frame, 2, 0, aspect)];

  // render target: a red quad in the upper half, then an inverting effect onto the canvas
  const target = renderer.createRenderTarget({ width: 64, height: 64 });
  const squareCamera = orthoCamera(1);
  renderer.render([{ mesh: quad, material: red, modelMatrix: new Float32Array(placed(0, 1.5, 2)) }], squareCamera, null, { target, clearColor: [0, 0, 0, 1] });

  const targetFrame = await renderer.readPixels(target);
  out.target = [at(targetFrame, 0, 1.5, 1), at(targetFrame, 0, -1.5, 1)];

  const invert = renderer.createEffect({
    glsl: "vec4 effect(vec2 uv) { vec4 c = texture(uSource, uv); return vec4(1.0 - c.rgb, 1.0); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = textureSample(source, sourceSampler, uv); return vec4<f32>(1.0 - c.rgb, 1.0); }",
  });
  renderer.runEffect(invert, { source: target.texture });
  frame = await renderer.readPixels();
  out.effect = [at(frame, 0, 1.5, aspect), at(frame, 0, -1.5, aspect)];

  // the target's texture on a quad samples upright
  const shown = renderer.createMaterial({ mode: "unlit", texture: target.texture });
  renderer.render([{ mesh: quad, material: shown, modelMatrix: new Float32Array(placed(0, 0, 5)) }], camera, null);
  frame = await renderer.readPixels();
  out.textured = [at(frame, 0, 1.5, aspect), at(frame, 0, -1.5, aspect)];

  // a float target holds light past white: a quad of 3.0 in the lower half, scaled by a quarter, reads 0.75, not 0.25
  const hdr = renderer.createRenderTarget({ width: 64, height: 64, format: "rgba16f" });
  const bright = renderer.createMaterial({ mode: "unlit", color: [3, 3, 3, 1] });
  const brightQuad = [{ mesh: quad, material: bright, modelMatrix: new Float32Array(placed(0, -1.5, 2)) }];
  renderer.render(brightQuad, squareCamera, null, { target: hdr, clearColor: [0, 0, 0, 1] });
  out.hdrRead = at(await renderer.readPixels(hdr), 0, -1.5, 1);

  // one effect reads both targets: red from the 8-bit one as input0, a quarter of the float one as its source
  const both = renderer.createEffect({
    glsl: "vec4 effect(vec2 uv) { return vec4(texture(uInput0, uv).r, texture(uSource, uv).g * 0.25, 0.0, 1.0); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(textureSample(input0, sourceSampler, uv).r, "
      + "textureSample(source, sourceSampler, uv).g * 0.25, 0.0, 1.0); }",
  });
  renderer.runEffect(both, { source: hdr.texture, inputs: [target.texture] });
  frame = await renderer.readPixels();
  out.inputs = [at(frame, 0, 1.5, aspect), at(frame, 0, -1.5, aspect)];
  out.hdrFormat = hdr.format;

  // a slanted triangle into a target of one sample and one of four: only four samples leave edge pixels in between
  const slant = renderer.createMesh({
    positions: new Float32Array([-2.5, -2.2, 0, 2.5, -0.9, 0, -1.2, 2.4, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
  });

  // the triangle at one or four samples, optionally through an effect into a target of the same size -> in-between pixels
  const between = async (samples, effect) => {
    const t = renderer.createRenderTarget({ width: 64, height: 64, samples });
    renderer.render([{ mesh: slant, material: red, modelMatrix: new Float32Array(placed(0, 0, 1)) }], squareCamera, null, { target: t, clearColor: [0, 0, 0, 1] });
    let read = t;

    if (effect) {
      read = renderer.createRenderTarget({ width: 64, height: 64 });
      renderer.runEffect(renderer.createEffect(POST_EFFECTS[effect]), { source: t.texture, target: read });
    }

    const f = await renderer.readPixels(read);

    let n = 0;
    for (let i = 0; i < f.pixels.length; i += 4) if (f.pixels[i] > 20 && f.pixels[i] < 235) n++;
    t.dispose();
    if (read !== t) read.dispose();
    return n;
  };
  out.edgeOneSample = await between(1);
  out.edgeFourSamples = await between(4);
  out.edgeCopied = await between(1, "copy");
  out.edgeFxaa = await between(1, "fxaa");

  // the canvas itself antialiases, on either backend: the triangle drawn straight to it leaves edge pixels in between
  renderer.render([{ mesh: slant, material: red, modelMatrix: new Float32Array(placed(0, 0, 1)) }], squareCamera, null, { clearColor: [0, 0, 0, 1] });
  const onCanvas = await renderer.readPixels();
  out.edgeCanvas = 0;
  for (let i = 0; i < onCanvas.pixels.length; i += 4) if (onCanvas.pixels[i] > 20 && onCanvas.pixels[i] < 235) out.edgeCanvas++;

  // an effect paints the second texel of its data, twice, so a second run with other data overwrites the first
  const fromData = renderer.createEffect({
    glsl: "vec4 effect(vec2 uv) { return texelFetch(uData, ivec2(1, 0), 0); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return textureLoad(data, vec2<i32>(1, 0), 0); }",
  });
  const dataTarget = renderer.createRenderTarget({ width: 4, height: 4 });
  const dataSource = renderer.createRenderTarget({ width: 4, height: 4 });
  renderer.runEffect(fromData, { source: dataSource.texture, target: dataTarget, data: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1]) });
  renderer.runEffect(fromData, { source: dataSource.texture, target: dataTarget, data: new Float32Array([1, 1, 1, 1, 0, 0.5, 1, 1, 0, 0, 0, 0]) });
  out.dataTexel = Array.from((await renderer.readPixels(dataTarget)).pixels.slice(0, 3));

  out.stats = renderer.stats();
  return out;
}