// render is the rendering capability; thin adapter over Canvas 2D / WebGL2 / WebGPU
// owns canvas context, viewport, and clear; game owns scene and draw calls

// CONTRACT: createRenderer(options) -> { backend, canvas, resize, clear, createMesh, createTexture, createMaterial,
//   createInstances, createRenderTarget, createEffect, runEffect, render, readPixels, textureReady, isLost, lost, onLost,
//   onRestored, restore, abandon, setRenderScale, setOptions, getOptions, setShadowMapSize, setAmbientOcclusion,
//   setBounceLight, onReport, reports, dispose, disposed, stats, ready }

// INVARIANTS
// a loss is reported as lost with its reason; a resource a rebuild could not recreate is reported as restore
// and counted in restoreErrors
// a lost or restored listener that throws is isolated and reported as callback
// options.failures are the backends that failed at boot before this one; each is reported as fallback
// detaching a dead backend may throw; expected and silent; without a ResizeObserver, window resize, unreported
// readPixels() resolves the last frame as top-down rgba, or null when lost; it must run in the same task as render
// render(drawList, camera, lights?) skips null holes, clears once, uploads camera and lights, draws each entry
// material modes are "lit" (default), "unlit", "wireframe", "skybox" and "sprite"
// a draw entry may add instances, skin (16 floats per joint, for a skinned mesh) and mask (a matte texture)
// render(drawList, camera, lights, { target, clearColor }) draws into a render target; a target never samples itself
// render(..., { casters }) draws the shadow map from casters instead of the culled draw list, so off-screen objects cast
// runEffect(effect, { source, inputs?, data?, target?, params? }) draws a fullscreen effect, in glsl or wgsl per backend;
//   inputs are up to two more textures the effect reads, as uInput0/uInput1 in glsl and input0/input1 in wgsl
//   data is a Float32Array of up to 1024 texels of four floats, read by texel index as uData in glsl, data in wgsl
// createRenderTarget({ width, height, filter?, format?, samples? }): format "rgba8" (default) or "rgba16f", which holds
//   values past 1 for light that outshines white; webgl2 needs EXT_color_buffer_float for it, else creation throws
// createRenderTarget({ samples: 4 }) antialiases what render() draws into it, resolved into its texture; effects draw
//   into targets of one sample
// backend is "2d", "webgl2", or "webgpu"
// context is acquired once at creation
// resize updates canvas dimensions and viewport
// ready resolves true on usable init and false on failed init
// loss is observable: lost resolves once with { backend, reason }, onLost(cb) subscribes, isLost() reports
// while lost, render, clear and resize are no-ops returning zero counts; they never touch the GPU
// abandon is idempotent and prevents late device resources from publishing
// textureReady is false until a deferred GPU upload is usable
// dispose releases resources
// meshes are tracked and disposed with the renderer
// with restore (default true on GPU backends) every live resource is journaled
// after a loss a fresh backend is built and the journal replayed, so every handle the game holds keeps working
// webgl2 rebuilds on webglcontextrestored, webgpu at once on a new device, either on restore()
// after a loss backends detach() and go inert without touching the dead context
// a restorable renderer keeps ImageBitmap sources until their texture is disposed, to upload them again
// restore: false closes bitmaps after upload and makes a loss final; loaders never close the bitmaps they hand over
// render scale, shadow map size, occlusion and bounce are set while running, and all survive a rebuild
// onLost fires on every loss and onRestored after every rebuild; the lost promise settles on the first loss only
// renderScale (0.25 to 1) draws at a fraction of display resolution; the canvas keeps its css size
// shadowMapSize is a power of two from 256 to 4096, or 0 for no shadows; shaders read the size off the texture
// ambientOcclusion (default on; { radius = 0.5, strength = 1.4 } retunes) applies on the GPU backends
// bounceLight (default on; { radius = 2, strength = 1 }) adds one bounce of sunlight
// render(..., { ambientOcclusion: false, bounceLight: false }) skips either for one draw
// all four quality options survive a rebuild after loss
// stats().software is true on a software rasterizer (swiftshader, llvmpipe, basic render, isFallbackAdapter)
// every draw is instanced; a draw entry with instances draws count copies, each model * instance matrix
// an instance carries an rgba tint, a uv rect and a mask rect ([x, y, w, h] in sampling space, v up)
// without instances a draw uses one default instance, so instancing costs nothing to ignore
// packInstances (services/bcknds/common.js, 28 floats each) lays instances out the same for every backend
// a mask texture multiplies alpha at the instance mask rect; with atlas rects that is one rgb atlas, one matte, one draw
// mode "sprite" faces the camera and scales by the model's x and y axes; never culled, never casts shadows
// skinned meshes take 4 joints and weights per vertex (weights renormalized, joints below 256)
// a draw entry's skin (16 floats per joint) poses it; without one it draws its bind pose
// webgl2 uploads joints to a float texture per draw; webgpu gathers a frame's skins into one storage buffer
// render(list, camera, lights, { target }) draws into a render target, whose texture works like any other
// row 0 is the image bottom on both backends, so a target samples upright like an uploaded texture
// an effect is a fullscreen pass: glsl vec4 effect(vec2 uv) over uSource, wgsl fn effect(uv) over source
// backend is "webgl2", "webgpu", or "2d"; GPU/canvas resources stay encapsulated behind the internal backend adapter
// the "2d" backend validates every handle and clears the canvas but draws no geometry (0 draw calls)
// a game that lands on 2d should tell the player their browser can't draw it
// createMesh validates typed-array lengths; its bounds are the local AABB of its positions
// createTexture uploads an image or raw RGBA data
// webgpu loss is read from device.lost (a GPUDevice fires no event); a loss caused by our own dispose is not reported
// dispose() is idempotent: it deletes every tracked resource, observer and listener, and loses the webgl context
// DPR: a ResizeObserver first (device-pixel-content-box), window resize as fallback; a fixed dpr uses css size
// normals use the cofactor of model * instance (sign-corrected for mirrors), computed in the shader on both backends
// a draw entry is { mesh, modelMatrix?, material? }; the material is a renderer-owned handle from createMaterial()
// lit shading is metallic-roughness PBR (GGX, Smith, Schlick) on both GPU backends
// the sun casts one shadow map (2048 by default) sampled with 9 linear compare taps
// shadow bias is in shadow texels, a normal offset plus a slope-scaled depth bias, so it holds for any shadowSize
// the shadow box is centred half a box ahead of the camera: it reaches 1.5 shadowSize ahead and 0.5 behind
// shadows fade over the outer tenth of the box; a caster list should reach about 1.85 shadowSize from the camera
// ambient occlusion: a normals and depth prepass, 16 hemisphere samples, then a depth-aware 4x4 blur
// only geometry within radius in depth occludes, so near edges cast no halos on far walls
// occlusion runs at full size (half size stair-stepped along creases) and darkens only the ambient term
// occlusion targets are cached for the three most recent sizes, since post chains draw into targets each frame
// occlusion costs a second geometry pass and two fullscreen passes
// bounce light is a reflective shadow map: casters draw albedo and normals into a 512 square light map
// each pixel gathers 16 light-map texels within radius, as the physical one-bounce estimate
// bounce is stored in the occlusion target's rgb and blurs with it; the lit pass adds it to the ambient term
// bounce needs a shadow-casting sun and fades at the shadow box's edge like shadows
// bounce has no visibility test; the two cosines exclude most leaks, but light crosses walls thinner than radius
// ambient is hemispheric: full on floors, 0.8 on walls, 0.6 underneath, with a sky lift toward the sun
// two surfaces in shadow therefore still read apart; the constants live in the shaders
// mode picks the shader; wireframe builds its line index buffer lazily; skybox pins depth to the far plane
// webgpu uploads defer until init; a missing attribute is a zero-stride constant, so one layout serves every mesh
// webgpu remaps depth in the adapter, so camera and maths stay backend-agnostic
// vertex locations match on both backends: 0 position, 1 normal, 2 uv, 3-6 instance, 7 tint, 8 uv, 9 mask, 10-11 skin

import { createWebGL2Backend } from "../bcknds/webgl2.js";
import { createCanvas2DBackend } from "../bcknds/canvas.js";
import { createWebGPUBackend } from "../bcknds/webgpu.js";
import { VALID_BACKENDS, aoSettingsOf, bounceSettingsOf } from "../bcknds/common.js";
import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create a renderer bound to one canvas and backend
export function createRenderer(options) {

  options ??= {};

  const report = reporter("render");

  for (const f of Array.isArray(options.failures) ? options.failures : []) report.fallback("fallback",
    (f.backend ?? "a backend") + " failed, drawing with " + (options.backend ?? "webgl2") + ": " + (f.error?.message ?? String(f.error)),
    { from: f.backend, to: options.backend ?? "webgl2" });

  const canvas = options.canvas ?? (typeof document !== "undefined" ? document.createElement("canvas") : null);
  const backendName = options.backend ?? "webgl2";

  if (!canvas) throw new Error("renderer requires a canvas");
  if (!VALID_BACKENDS.includes(backendName)) throw new Error("invalid backend: " + backendName);

  const fixedDpr = options.dpr ?? null;

  // live device pixel ratio, 1 outside a browser
  const liveDpr = () => (typeof devicePixelRatio !== "undefined" ? devicePixelRatio : 1);

  let renderScale = scaleOf(options.renderScale ?? 1);
  let shadowMapSize = options.shadowMapSize ?? 2048;
  let ambientOcclusion = options.ambientOcclusion ?? true;
  let bounceLight = options.bounceLight ?? true;
  aoSettingsOf(ambientOcclusion);                          // throws on bad settings before any context exists
  bounceSettingsOf(bounceLight);

  // fixed or live device pixel ratio, times the render scale
  const dpr = () => (fixedDpr ?? liveDpr()) * renderScale;

  const state = {
    disposed: false,
    abandoned: false,
    lost: false,
    width: canvas.width || 0,
    cssWidth: 0,
    cssHeight: 0,
    height: canvas.height || 0,
    resizeObserver: null,
    resizeListener: null,
    drawCalls: 0,
    triangles: 0,
  };

  // device/context loss surface
  const lostListeners = new Set();

  let resolveLost = null;

  const lostPromise = new Promise((resolve) => { resolveLost = resolve; });

  // mark the renderer lost exactly once and notify subscribers
  function markLost(reason) {
    if (state.lost) return;

    state.lost = true;

    const detail = { backend: backendName, reason: reason ?? new Error("renderer lost") };
    report.warning("lost", backendName + " context lost: " + (detail.reason?.message ?? String(detail.reason)), { backend: backendName });

    if (resolveLost) { resolveLost(detail); resolveLost = null; }

    for (const fn of [...lostListeners]) {
      try { fn(detail); } catch (error) { report.error("callback", error, { listener: "onLost" }); }
    }
  }

  // subscribe to loss without exposing internals -> () => void
  function onLost(callback) {
    if (typeof callback !== "function") return () => {};
    lostListeners.add(callback);
    return () => lostListeners.delete(callback);
  }

  const restorable = options.restore !== false && backendName !== "2d";

  // build the backend; a rebuild never reuses a supplied device, which died with the loss
  function makeBackend(fresh) {
    if (backendName === "webgl2") return createWebGL2Backend(canvas, { onLost: markLost, keepSources: restorable, shadowMapSize, ambientOcclusion, bounceLight });
    if (backendName === "webgpu") return createWebGPUBackend(canvas,
      { device: fresh ? undefined : options.device, format: options.format, allowFallbackAdapter: options.allowFallbackAdapter,
      onError: options.onError, onLost: markLost, keepSources: restorable, shadowMapSize, ambientOcclusion, bounceLight });
    return createCanvas2DBackend(canvas);
  }

  let backend = makeBackend(false);

  // the restore journal: live handles with what rebuilds them
  const journal = new Set();
  const restoredListeners = new Set();

  let restores = 0;      // completed rebuilds
  let restoreErrors = 0; // handles a rebuild could not recreate
  let rebuilding = null; // the rebuild in flight

  // call the backend creator for one kind
  function make(kind, desc) {
    if (kind === "mesh") return backend.createMesh(desc);
    if (kind === "texture") return backend.createTexture(desc);
    if (kind === "material") return backend.createMaterial(desc);
    if (kind === "instances") return backend.createInstances(desc);
    if (kind === "target") return backend.createRenderTarget(desc);
    return backend.createEffect(desc);
  }

  // wrap a handle's dispose and mutators so the journal follows it
  function instrument(rec) {
    const h = rec.handle;
    const dispose = h.dispose;
    Object.defineProperty(h, "dispose", { value: () => { journal.delete(rec); return dispose?.call(h); }, configurable: true, enumerable: true, writable: true });

    if (rec.kind === "instances" && typeof h.update === "function") {
      const update = h.update;
      Object.defineProperty(h, "update",
        { value: (next) => { rec.last = next; update.call(h, next); return h; }, configurable: true, enumerable: true, writable: true });
    }

    if (rec.kind === "target" && typeof h.resize === "function") {
      const resizeTarget = h.resize;
      Object.defineProperty(h, "resize", { value: (w, hgt) => { resizeTarget.call(h, w, hgt); return h; }, configurable: true, enumerable: true, writable: true });
      if (h.texture) Object.defineProperty(h.texture, "dispose", { value: () => h.dispose(), configurable: true, enumerable: true, writable: true });
    }
  }

  // turn an old handle into a forwarder onto its rebuilt twin; a target keeps its own texture object
  function forward(old, fresh, kind) {
    for (const key of Object.keys(fresh)) {
      if (kind === "target" && key === "texture" && old.texture && fresh.texture) {
        forward(old.texture, fresh.texture, "texture");
        continue;
      }
      Object.defineProperty(old, key, { get: () => fresh[key], set: (v) => { fresh[key] = v; }, configurable: true, enumerable: true });
    }
  }

  // the description that rebuilds a journaled handle as it is now
  function descOf(rec) {
    const h = rec.handle;

    if (rec.kind === "material") {
      return { mode: h.mode, color: h.color, texture: h.texture, mask: h.mask, metallic: h.metallic, roughness: h.roughness, emissive: h.emissive,
        alphaMode: h.alphaMode, alphaCutoff: h.alphaCutoff, doubleSided: h.doubleSided, castShadow: h.castShadow, receiveShadow: h.receiveShadow };
    }

    if (rec.kind === "target") return { ...rec.desc, width: h.width, height: h.height };
    if (rec.kind === "instances") return { capacity: h.capacity ?? rec.desc?.capacity };

    return rec.desc;
  }

  // create through the backend and journal the handle; during a loss a stand-in is journaled for the rebuild to fill
  function track(kind, desc) {
    let handle;

    try { handle = make(kind, desc); } catch (e) {
      if (!state.lost || !restorable) throw e;
      handle = { id: null, dispose() {} };
    }

    if (!restorable || !handle || typeof handle !== "object") return handle;

    const rec = { kind, desc, handle, last: null };
    journal.add(rec);
    instrument(rec);

    return handle;
  }

  // rebuild the backend and replay the journal; resolves true when drawing works again -> Promise<boolean>
  function restore() {
    if (state.disposed || !restorable) return Promise.resolve(false);
    if (!state.lost) return Promise.resolve(true);

    rebuilding ??= (async () => {
      // a fresh backend
      try { backend.detach?.(); } catch {}
      const next = makeBackend(true);
      const ok = await (next.ready ?? true);
      if (ok === false || ok?.error || state.disposed) { try { next.detach?.(); } catch {} return false; }
      backend = next;

      // textures and targets first: materials may point at textures made after them
      for (const kind of ["texture", "target", "mesh", "instances", "effect", "material"]) {
        for (const rec of journal) {
          if (rec.kind !== kind) continue;
          try {
            const fresh = make(kind, descOf(rec));
            forward(rec.handle, fresh, kind);
            instrument(rec);
            if (kind === "instances" && rec.last) rec.handle.update(rec.last);
          } catch (error) { restoreErrors += 1; report.error("restore", error, { kind }); }
        }
      }

      // back, at its size, with listeners told
      state.lost = false;
      restores += 1;

      if (state.width > 0 && state.height > 0) backend.resize(state.width, state.height, dpr());

      for (const fn of [...restoredListeners]) {
        try { fn({ backend: backendName, restores }); } catch (error) { report.error("callback", error, { listener: "onRestored" }); }
      }

      return true;
    })().finally(() => { rebuilding = null; });

    return rebuilding;
  }

  // subscribe to completed rebuilds -> () => void
  function onRestored(callback) {
    if (typeof callback !== "function") throw new TypeError("onRestored needs a function");
    restoredListeners.add(callback);
    return () => restoredListeners.delete(callback);
  }

  // a restored webgl2 context rebuilds everything on it
  const onContextRestored = () => { restore(); };
  if (restorable && backendName === "webgl2" && typeof canvas.addEventListener === "function") canvas.addEventListener("webglcontextrestored", onContextRestored);
  if (restorable && backendName === "webgpu") onLost(() => { queueMicrotask(() => { restore(); }); });

  // resize the drawing buffer and notify the backend
  function resize(width, height) {
    if (state.disposed) throw new Error("renderer is disposed");
    if (state.lost) return;
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;

    state.cssWidth = width;
    state.cssHeight = height;

    const ratio = dpr();
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));

    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    state.width = w;
    state.height = h;

    backend.resize(w, h, ratio);

    if (typeof options.onResize === "function") {
      options.onResize(Math.max(1, width), Math.max(1, height));
    }
  }

  // draw at 0.25 to 1 of the display resolution; the canvas keeps its css size and the browser upscales -> number
  function setRenderScale(scale) {
    const next = scaleOf(scale);
    if (next === renderScale) return renderScale;
    renderScale = next;
    if (state.cssWidth > 0 && state.cssHeight > 0 && !state.lost && !state.disposed) resize(state.cssWidth, state.cssHeight);
    return renderScale;
  }

  // resize the directional shadow map; 0 turns shadows off
  function setShadowMapSize(size) {
    if (size !== 0 && !(size > 0)) throw new TypeError("shadowMapSize must be 0 or a positive number");
    shadowMapSize = size;
    backend.setShadowMapSize?.(size);
  }

  // turn ambient occlusion on (true), off (false) or retune it ({ radius, strength }); the 2d backend ignores it
  function setAmbientOcclusion(value) {
    aoSettingsOf(value);
    ambientOcclusion = value;
    backend.setAmbientOcclusion?.(value);
  }

  // turn sun bounce light on (true), off (false) or retune it ({ radius, strength }); the 2d backend ignores it
  function setBounceLight(value) {
    bounceSettingsOf(value);
    bounceLight = value;
    backend.setBounceLight?.(value);
  }

  // the player-facing quality knobs, as live options -> { renderScale, shadowMapSize, ambientOcclusion, bounceLight }
  function getOptions() {
    return { renderScale, shadowMapSize, ambientOcclusion, bounceLight };
  }

  // change quality knobs while running; a refused value is reported as option; returns the keys taken -> string[]
  function setOptions(partial) {
    const taken = [];
    const setters = { renderScale: setRenderScale, shadowMapSize: setShadowMapSize, ambientOcclusion: setAmbientOcclusion, bounceLight: setBounceLight };

    for (const [key, set] of Object.entries(setters)) {
      if (partial?.[key] === undefined) continue;
      try { set(partial[key]); taken.push(key); } catch (error) { report.warning("option", key + " ignored: " + error.message, { key }); }
    }

    return taken;
  }

  // clear the canvas through the backend
  function clear() {
    if (state.disposed) throw new Error("renderer is disposed");
    state.drawCalls = 0;
    state.triangles = 0;
    if (state.lost) return;
    backend.clear();
  }

  // validate draw entries and draw one frame -> { drawCalls, triangles }
  function render(drawList, camera, lights, renderOptions) {
    if (state.disposed) throw new Error("renderer is disposed");

    state.drawCalls = 0;
    state.triangles = 0;

    if (state.lost) return { drawCalls: 0, triangles: 0 };
    if (!Array.isArray(drawList)) throw new TypeError("drawList must be an array of draw entries");
    if (drawList.some((item) => !item || typeof item !== "object")) drawList = drawList.filter((item) => item && typeof item === "object");

    const result = backend.render(drawList, camera, lights, renderOptions);
    state.drawCalls = result.drawCalls;
    state.triangles = result.triangles;

    return result;
  }

  // report whether a texture handle is usable yet -> boolean
  function textureReady(texture) {
    if (state.lost) return false;
    if (typeof backend.textureReady === "function") return backend.textureReady(texture);
    return texture === null || texture === undefined || texture.disposed !== true;
  }

  // report whether the device or context has been lost -> boolean
  function isLost() {
    return state.lost;
  }

  // create and track a mesh handle -> mesh
  function createMesh(desc) {
    if (state.disposed) throw new Error("renderer is disposed");
    return track("mesh", desc);
  }

  // create and track a texture handle -> texture
  function createTexture(desc) {
    if (state.disposed) throw new Error("renderer is disposed");
    return track("texture", desc);
  }

  // create and track a material handle -> material
  function createMaterial(desc) {
    if (state.disposed) throw new Error("renderer is disposed");
    return track("material", desc);
  }

  // create a per-instance buffer for instanced draws -> instances
  function createInstances(desc) {
    if (state.disposed) throw new Error("renderer is disposed");
    return track("instances", desc);
  }

  // create an offscreen render target whose .texture works anywhere a texture does -> target
  function createRenderTarget(desc) {
    if (state.disposed) throw new Error("renderer is disposed");
    return track("target", desc);
  }

  // compile a fullscreen effect from { glsl, wgsl } -> effect
  function createEffect(desc) {
    if (state.disposed) throw new Error("renderer is disposed");
    return track("effect", desc);
  }

  // draw an effect from a source texture into a target or the canvas -> boolean
  function runEffect(effect, desc) {
    if (state.disposed) throw new Error("renderer is disposed");
    if (state.lost) return false;
    return backend.runEffect(effect, desc);
  }

  // dispose tracked resources and the backend
  function dispose() {
    if (state.disposed) return;

    state.disposed = true;

    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }

    if (typeof canvas.removeEventListener === "function") canvas.removeEventListener("webglcontextrestored", onContextRestored);

    journal.clear();
    restoredListeners.clear();

    if (state.resizeListener && typeof window !== "undefined") {
      window.removeEventListener("resize", state.resizeListener);
      state.resizeListener = null;
    }

    backend.dispose();
  }

  // cancel a boot in progress and release anything already allocated
  function abandon() {
    if (state.abandoned) return;
    state.abandoned = true;
    state.lost = true;
    if (resolveLost) { resolveLost({ backend: backendName, reason: new Error("renderer abandoned") }); resolveLost = null; }
    dispose();
    if (typeof backend.abandon === "function") backend.abandon();
  }

  // read the last frame as rgba, top-down; call in the same task as render -> Promise<{ width, height, pixels } | null>
  function readPixels(target) {
    if (state.lost || state.disposed || typeof backend.readPixels !== "function") return Promise.resolve(null);
    return backend.readPixels(target);
  }

  // report draw and handle counts
  function stats() {
    const bs = (typeof backend.stats === "function") ? backend.stats() : {};
    return { backend: backendName, width: state.width, height: state.height, disposed: state.disposed, abandoned: state.abandoned, lost: state.lost,
      drawCalls: state.drawCalls, triangles: state.triangles, restorable, restores, restoreErrors, journaled: journal.size, renderScale, shadowMapSize, ...bs };
  }

  if (typeof window !== "undefined") {
    try {
      state.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (fixedDpr === null && entry.devicePixelContentBoxSize && entry.devicePixelContentBoxSize[0]) {
            const w = entry.devicePixelContentBoxSize[0].inlineSize / (fixedDpr ?? liveDpr());
            const h = entry.devicePixelContentBoxSize[0].blockSize / (fixedDpr ?? liveDpr());
            resize(w, h);
          } else if (entry.contentRect) {
            resize(entry.contentRect.width, entry.contentRect.height);
          }
        }
      });
      state.resizeObserver.observe(canvas, { box: "device-pixel-content-box" });
    } catch {
      if (state.resizeObserver) {
        state.resizeObserver.disconnect();
        state.resizeObserver = null;
      }

      state.resizeListener = () => resize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight);
      window.addEventListener("resize", state.resizeListener);
    }

    const cw = canvas.clientWidth || canvas.width || window.innerWidth;
    const ch = canvas.clientHeight || canvas.height || window.innerHeight;
    resize(cw, ch);
  }

  const api = {
    backend: backendName,                          // chosen backend name
    canvas,                                        // the canvas this renderer draws to
    resize,                                        // update canvas and viewport
    clear,                                         // clear the draw surface
    createMesh,                                    // create a tracked mesh handle
    createTexture,                                 // create a tracked texture handle
    createMaterial,                                // create a tracked material handle
    createInstances,                               // create a per-instance buffer
    createRenderTarget,                            // create an offscreen render target
    createEffect,                                  // compile a fullscreen effect
    runEffect,                                     // draw a fullscreen effect
    render,                                        // draw one frame
    textureReady,                                  // report deferred texture upload readiness
    isLost,                                        // report device/context loss
    lost: lostPromise,                             // resolves once on loss
    onLost,                                        // subscribe to loss
    onRestored,                                    // subscribe to rebuilds after loss
    restore,                                       // rebuild after a loss now; resolves whether drawing works
    setRenderScale,                                // draw at a fraction of display resolution
    setOptions,                                    // change quality knobs while running
    getOptions,                                    // read the quality knobs
    setShadowMapSize,                              // resize the shadow map, 0 for none
    setAmbientOcclusion,                           // toggle or retune ambient occlusion
    setBounceLight,                                // toggle or retune sun bounce light
    abandon,                                       // cancel boot and release resources
    readPixels,                                    // read the last frame back as rgba
    dispose,                                       // release resources
    stats,                                         // return renderer metrics
    ready: backend.ready ?? Promise.resolve(true), // resolves when the backend is usable
  };

  return finishApi(api, options.signal, () => state.disposed, report);

}

// a render scale clamped to 0.25..1
function scaleOf(scale) {
  if (!Number.isFinite(scale)) throw new TypeError("renderScale must be a number");
  return Math.min(1, Math.max(0.25, scale));
}

defineFactory(createRenderer, {
  name:    "render",
  tier:    "service",
  summary: "thin adapter over webgl2, webgpu and canvas 2d; meshes, textures, materials, frames",
  options: {
    failures: {
      kind: "value",
      type: "array",
      doc: "the backends that failed before this one at boot, as { backend, error }; reported as fallbacks"
    },
    canvas: {
      kind: "value",
      type: "Canvas",
      doc: "draw surface"
    },
    backend: {
      kind: "value",
      type: "string",
      doc: "webgl2, webgpu or 2d",
      default: "webgl2"
    },
    allowFallbackAdapter: {
      kind: "value",
      type: "boolean",
      doc: "accept a software webgpu adapter instead of failing over to webgl2",
      default: false
    },
    dpr: {
      kind: "value",
      type: "number",
      doc: "fixed device pixel ratio"
    },
    device: {
      kind: "value",
      type: "GPUDevice",
      doc: "existing webgpu device"
    },
    format: {
      kind: "value",
      type: "string",
      doc: "webgpu canvas format"
    },
    onResize: {
      kind: "hook",
      doc: "(width, height) after a resize"
    },
    onError: {
      kind: "hook",
      doc: "receives backend errors"
    },
    renderScale: {
      kind: "value",
      live: true,
      setting: true,
      min: 0.25,
      max: 1,
      step: 0.05,
      group: "quality",
      type: "number",
      doc: "fraction of display resolution to draw at, 0.25 to 1",
      default: 1
    },
    shadowMapSize: {
      kind: "value",
      live: true,
      setting: true,
      values: [0, 512, 1024, 2048, 4096],
      unit: "px",
      group: "quality",
      type: "number",
      doc: "directional shadow map size, rounded to a power of two from 256 to 4096; 0 for no shadows",
      default: 2048
    },
    ambientOcclusion: {
      kind: "value",
      live: true,
      setting: true,
      group: "quality",
      type: "boolean | { radius?, strength? }",
      doc: "screen-space ambient occlusion on the gpu backends: creases, corners and contact darken their ambient light; "
        + "radius in world units (0.5), strength as an exponent (1.4)",
      default: true
    },
    bounceLight: {
      kind: "value",
      live: true,
      setting: true,
      group: "quality",
      type: "boolean | { radius?, strength? }",
      doc: "one bounce of sunlight on the gpu backends: sunlit surfaces light and tint what faces them within radius metres (2); "
        + "needs a shadow-casting directional light; strength scales the physical estimate (1)",
      default: true
    },
    restore: {
      kind: "value",
      type: "boolean",
      doc: "rebuild every handle after a context or device loss; keeps image sources alive until their texture is disposed",
      default: true
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "setOptions",
    "getOptions",
    "onReport",
    "resize",
    "clear",
    "createMesh",
    "createTexture",
    "createMaterial",
    "createInstances",
    "createRenderTarget",
    "createEffect",
    "runEffect",
    "render",
    "textureReady",
    "isLost",
    "onLost",
    "onRestored",
    "restore",
    "setRenderScale",
    "setShadowMapSize",
    "setAmbientOcclusion",
    "setBounceLight",
    "abandon",
    "readPixels",
    "dispose",
    "stats"
  ],
  values: [
    "reports",
    "backend",
    "canvas",
    "lost",
    "ready",
    "disposed"
  ],
  reports: [
    "lost",
    "restore",
    "callback",
    "fallback",
    "option"
  ]
});