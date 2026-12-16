// postfx is the post-processing chain service; renders the scene into an offscreen target and runs fullscreen passes over it
// owns the scene target, one target per pass that is not last, compiled effects for its passes, and the chain order

// CONTRACT: createPost(options) -> { render, setPasses, passes, targets, stats, dispose, disposed };
//   POST_EFFECTS -> { copy, invert, grayscale, vignette, blur, tint, fxaa, add } as { glsl, wgsl } sources

// INVARIANTS
// without passes render draws to the canvas; with passes the scene goes to a target, the last pass to the canvas
// passes run in order; each reads the previous output as its source and never the target it writes
// a pass is { effect: { glsl, wgsl } | a POST_EFFECTS name, params?, data?, name?, inputs?, scale? }; params and data as
//   functions are read each frame; data is a Float32Array the effect reads by texel, uData (glsl) and data (wgsl)
// inputs name up to two earlier outputs, "scene" or an earlier pass's name, read as uInput0/uInput1 (glsl), input0/input1
//   (wgsl); a name no earlier output carries is refused when the passes are set
// a pass's scale sizes its target against the chain's; the last pass draws to the canvas and has no target
// targets follow the canvas size times scale and are reallocated only when that size changes; format sets them all
// samples (4 by default, as the canvas) antialias the scene target only: the passes draw into targets of one sample
// fxaa smooths edges by local contrast and leaves low-contrast pixels untouched, so noise and gradients stay sharp
// effect sources define vec4 effect(vec2 uv) in glsl and fn effect(uv: vec2<f32>) -> vec4<f32> in wgsl

import { defineFactory, finishApi } from "../../control/factory.js";

export const POST_EFFECTS = Object.freeze({
  copy: {
    glsl: "vec4 effect(vec2 uv) { return texture(uSource, uv); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return textureSample(source, sourceSampler, uv); }",
  },
  invert: {
    glsl: "vec4 effect(vec2 uv) { vec4 c = texture(uSource, uv); return vec4(1.0 - c.rgb, c.a); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = textureSample(source, sourceSampler, uv); return vec4<f32>(1.0 - c.rgb, c.a); }",
  },
  grayscale: {
    glsl: "vec4 effect(vec2 uv) { vec4 c = texture(uSource, uv); float l = dot(c.rgb, vec3(0.299, 0.587, 0.114)); "
      + "return vec4(mix(c.rgb, vec3(l), uParams.x), c.a); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = textureSample(source, sourceSampler, uv); "
      + "let l = dot(c.rgb, vec3<f32>(0.299, 0.587, 0.114)); "
      + "return vec4<f32>(mix(c.rgb, vec3<f32>(l), params.values.x), c.a); }",
  },
  vignette: {
    glsl: "vec4 effect(vec2 uv) { vec4 c = texture(uSource, uv); float d = distance(uv, vec2(0.5)); "
      + "return vec4(c.rgb * (1.0 - smoothstep(uParams.y, uParams.y + 0.5, d) * uParams.x), c.a); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = textureSample(source, sourceSampler, uv); "
      + "let d = distance(uv, vec2<f32>(0.5)); "
      + "return vec4<f32>(c.rgb * (1.0 - smoothstep(params.values.y, params.values.y + 0.5, d) * params.values.x), c.a); }",
  },
  blur: {
    glsl: "vec4 effect(vec2 uv) { vec2 step = uParams.xy * uTexel; vec4 c = texture(uSource, uv) * 0.227; "
      + "c += (texture(uSource, uv + step) + texture(uSource, uv - step)) * 0.316; "
      + "c += (texture(uSource, uv + step * 2.0) + texture(uSource, uv - step * 2.0)) * 0.07; return c; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let s = params.values.xy * params.texel; "
      + "var c = textureSample(source, sourceSampler, uv) * 0.227; "
      + "c += (textureSample(source, sourceSampler, uv + s) + textureSample(source, sourceSampler, uv - s)) * 0.316; "
      + "c += (textureSample(source, sourceSampler, uv + s * 2.0) + textureSample(source, sourceSampler, uv - s * 2.0)) * 0.07; "
      + "return c; }",
  },
  tint: {
    glsl: "vec4 effect(vec2 uv) { vec4 c = texture(uSource, uv); return vec4(c.rgb * uParams.rgb, c.a); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = textureSample(source, sourceSampler, uv); "
      + "return vec4<f32>(c.rgb * params.values.rgb, c.a); }",
  },
  fxaa: {
    glsl: "vec4 effect(vec2 uv) { vec3 w = vec3(0.299, 0.587, 0.114); vec2 t = uTexel; vec4 m = texture(uSource, uv); "
      + "float lm = dot(m.rgb, w), nw = dot(texture(uSource, uv + vec2(-t.x, -t.y)).rgb, w); "
      + "float ne = dot(texture(uSource, uv + vec2(t.x, -t.y)).rgb, w), sw = dot(texture(uSource, uv + vec2(-t.x, t.y)).rgb, w); "
      + "float se = dot(texture(uSource, uv + t).rgb, w); "
      + "float lo = min(lm, min(min(nw, ne), min(sw, se))), hi = max(lm, max(max(nw, ne), max(sw, se))); "
      + "vec2 d = vec2((sw + se) - (nw + ne), (nw + sw) - (ne + se)); "
      + "float reduce = max((nw + ne + sw + se) * 0.03125, 0.0078125); "
      + "d = clamp(d / (min(abs(d.x), abs(d.y)) + reduce), -8.0, 8.0) * t; "
      + "vec3 a = 0.5 * (texture(uSource, uv - d * 0.1667).rgb + texture(uSource, uv + d * 0.1667).rgb); "
      + "vec3 b = 0.5 * a + 0.25 * (texture(uSource, uv - d * 0.5).rgb + texture(uSource, uv + d * 0.5).rgb); "
      + "float lb = dot(b, w); vec3 c = (lb < lo || lb > hi) ? a : b; "
      + "return vec4(hi - lo < max(0.0312, hi * 0.125) ? m.rgb : c, m.a); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let w = vec3<f32>(0.299, 0.587, 0.114); let t = params.texel; "
      + "let m = textureSample(source, sourceSampler, uv); let lm = dot(m.rgb, w); "
      + "let nw = dot(textureSample(source, sourceSampler, uv + vec2<f32>(-t.x, -t.y)).rgb, w); "
      + "let ne = dot(textureSample(source, sourceSampler, uv + vec2<f32>(t.x, -t.y)).rgb, w); "
      + "let sw = dot(textureSample(source, sourceSampler, uv + vec2<f32>(-t.x, t.y)).rgb, w); "
      + "let se = dot(textureSample(source, sourceSampler, uv + t).rgb, w); let lo = min(lm, min(min(nw, ne), min(sw, se))); "
      + "let hi = max(lm, max(max(nw, ne), max(sw, se))); var d = vec2<f32>((sw + se) - (nw + ne), (nw + sw) - (ne + se)); "
      + "let reduce = max((nw + ne + sw + se) * 0.03125, 0.0078125); "
      + "d = clamp(d / (min(abs(d.x), abs(d.y)) + reduce), vec2<f32>(-8.0), vec2<f32>(8.0)) * t; "
      + "let a = 0.5 * (textureSample(source, sourceSampler, uv - d * 0.1667).rgb + textureSample(source, sourceSampler, uv + d * 0.1667).rgb); "
      + "let b = 0.5 * a + 0.25 * (textureSample(source, sourceSampler, uv - d * 0.5).rgb + textureSample(source, sourceSampler, uv + d * 0.5).rgb); "
      + "let lb = dot(b, w); let c = select(b, a, lb < lo || lb > hi); "
      + "return vec4<f32>(select(c, m.rgb, hi - lo < max(0.0312, hi * 0.125)), m.a); }",
  },
  add: {
    glsl: "vec4 effect(vec2 uv) { vec4 c = texture(uSource, uv); return vec4(c.rgb + texture(uInput0, uv).rgb * uParams.x, c.a); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = textureSample(source, sourceSampler, uv); "
      + "return vec4<f32>(c.rgb + textureSample(input0, sourceSampler, uv).rgb * params.values.x, c.a); }",
  },
});

// create a post chain over a renderer
export function createPost(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createRenderTarget !== "function"
    || typeof renderer.runEffect !== "function") throw new TypeError("renderer with render targets and effects is required");

  const scale = options.scale ?? 1;
  if (!(scale > 0)) throw new TypeError("scale must be > 0");
  const format = options.format ?? "rgba8";
  if (format !== "rgba8" && format !== "rgba16f") throw new TypeError("format must be \"rgba8\" or \"rgba16f\"");
  const samples = options.samples ?? 4;
  if (samples !== 1 && samples !== 4) throw new TypeError("samples must be 1 or 4");

  const compiled = new Map();   // source object -> effect handle

  let chain = [];
  let scene = null;
  let frames = 0;

  // the compiled effect for a source, compiling once
  function effectOf(source) {
    const desc = typeof source === "string" ? POST_EFFECTS[source] : source;
    if (!desc || (typeof desc.glsl !== "string" && typeof desc.wgsl !== "string")) throw new TypeError("unknown post effect: " + source);

    let effect = compiled.get(desc);

    if (!effect) {
      effect = renderer.createEffect(desc);
      compiled.set(desc, effect);
    }

    return effect;
  }

  // replace the pass list, compiling new effects and checking every input names an earlier output
  function setPasses(passes = []) {
    if (!Array.isArray(passes)) throw new TypeError("passes must be an array");

    const names = ["scene"];

    const next = passes.map((pass) => {
      const spec = typeof pass === "string" ? { effect: pass } : pass;
      if (!spec || typeof spec !== "object") throw new TypeError("a pass is an effect name or { effect, params?, data?, name?, inputs?, scale? }");

      const name = typeof spec.name === "string" ? spec.name : (typeof spec.effect === "string" ? spec.effect : "custom");
      const inputs = spec.inputs ?? [];
      if (!Array.isArray(inputs) || inputs.length > 2) throw new TypeError("a pass's inputs are at most two output names");
      for (const input of inputs) if (!names.includes(input)) throw new TypeError("pass " + name + " reads " + input + ", which no earlier output is");

      const passScale = spec.scale ?? 1;
      if (!(passScale > 0)) throw new TypeError("a pass's scale must be > 0");
      names.push(name);

      return { effect: effectOf(spec.effect), params: spec.params ?? [1, 0, 0, 0], data: spec.data ?? null, name, inputs, scale: passScale, target: null };
    });

    for (const pass of chain) pass.target?.dispose();
    chain = next;
  }

  // a target sized to the canvas times a scale, made or resized as needed -> target
  function sized(target, factor, targetSamples = 1) {
    const canvas = renderer.canvas ?? {};
    const width = Math.max(1, Math.round((canvas.width || 1) * scale * factor));
    const height = Math.max(1, Math.round((canvas.height || 1) * scale * factor));
    if (!target) return renderer.createRenderTarget({ width, height, format, samples: targetSamples });
    if (target.width !== width || target.height !== height) target.resize(width, height);
    return target;
  }

  // draw the scene through the chain onto the canvas -> { drawCalls, triangles }
  function render(drawList, camera, lights, renderOptions = {}) {
    renderOptions ??= {};

    if (drawList == null || typeof drawList[Symbol.iterator] !== "function") throw new TypeError("drawList must be an array of draw entries");

    frames += 1;
    if (chain.length === 0) return renderer.render(drawList, camera, lights, renderOptions);

    // the scene offscreen, then every pass reading the previous output and the outputs it names
    scene = sized(scene, 1, samples);
    const counts = renderer.render(drawList, camera, lights, { ...renderOptions, target: scene });
    const outputs = new Map([["scene", scene]]);

    let source = scene;

    chain.forEach((pass, i) => {
      const last = i === chain.length - 1;
      if (!last) pass.target = sized(pass.target, pass.scale);

      const params = typeof pass.params === "function" ? pass.params() : pass.params;
      const data = typeof pass.data === "function" ? pass.data() : pass.data;
      const inputs = pass.inputs.map((name) => outputs.get(name).texture);
      renderer.runEffect(pass.effect, { source: source.texture, inputs, data, target: last ? null : pass.target, params });

      if (!last) { outputs.set(pass.name, pass.target); source = pass.target; }
    });

    return counts;
  }

  // report the chain
  function stats() {
    return { passes: chain.map((p) => p.name), frames, format, samples, width: scene?.width ?? 0, height: scene?.height ?? 0 };
  }

  // release targets and effects
  function dispose() {
    scene?.dispose();
    scene = null;
    for (const pass of chain) pass.target?.dispose();
    for (const effect of compiled.values()) effect.dispose();
    compiled.clear();
    chain = [];
  }

  setPasses(options.passes ?? []);

  // the scene target first, then each pass's -> target[]
  function targets() {
    return scene ? [scene, ...chain.map((p) => p.target).filter(Boolean)] : [];
  }

  const api = {
    render,                                            // draw the scene through the chain
    setPasses,                                         // replace the pass list
    get passes() { return chain.map((p) => p.name); }, // pass names in order
    get targets() { return targets(); },               // scene first, then passes
    stats,                                             // chain report
    dispose,                                           // release targets and effects
  };

  return finishApi(api, options.signal);

}

defineFactory(createPost, {
  name:    "postfx",
  tier:    "service",
  summary: "renders the scene offscreen and runs fullscreen effect passes onto the canvas",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "provides targets and effects"
    },
    passes: {
      kind: "value",
      type: "array",
      doc: "[{ effect, params?, data?, name?, inputs?, scale? }] run in order; inputs name earlier outputs, \"scene\" or a pass"
    },
    scale: {
      kind: "value",
      type: "number",
      default: 1,
      doc: "target size relative to the canvas"
    },
    format: {
      kind: "value",
      type: "string",
      default: "rgba8",
      values: ["rgba8", "rgba16f"],
      doc: "target format; rgba16f holds light brighter than white, for bloom"
    },
    samples: {
      kind: "value",
      type: "number",
      default: 4,
      values: [1, 4],
      doc: "samples of the scene target; 4, the default, antialiases the scene the passes read, as the canvas is"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "render",
    "setPasses",
    "stats",
    "dispose"
  ],
  values: [
    "passes",
    "targets",
    "disposed"
  ],
});