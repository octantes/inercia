// canvas is the renderer's api fallback: it validates handles like the GPU backends and clears, but draws no geometry
// owns no GPU resources; tracks handle registries only

// CONTRACT: createCanvas2DBackend(canvas) -> { clear, createMesh, createTexture, createMaterial, createInstances,
//   createRenderTarget, createEffect, runEffect, render, textureReady, abandon, readPixels, dispose, resize, stats, ready }

// INVARIANTS
// mesh/material/texture handles validate the same way as the GPU backends
// render throws on missing or disposed handles and otherwise clears the canvas
// textureReady is false for disposed or unknown handles
// ready resolves synchronously because 2d has no async boot
// instances, render targets and effects are tracked handles that validate like the GPU ones and draw nothing
// nothing is drawn: render reports zero draw calls and triangles, so a game landing here can tell and say so

import { VALID_MODES, packInstances, skinAttributes, INSTANCE_FLOATS } from "./common.js";

// create the Canvas 2D fallback adapter
export function createCanvas2DBackend(canvas) {

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2d context unavailable");
  const meshes = new Map();
  const textures = new Map();
  const materials = new Map();

  let nextId = 0;
  let nextTextureId = 0;
  let nextMaterialId = 1;
  materials.set(0,
    { id: 0, mode: "lit", color: [1, 1, 1, 1], texture: null, metallic: 0, roughness: 1, emissive: [0, 0, 0], alphaMode: "opaque",
    alphaCutoff: 0.5, doubleSided: false, castShadow: true, receiveShadow: true, disposed: false, update() {}, dispose() { this.disposed = true; } });

  // validate and register a mesh handle
  function createMesh({ positions, normals, uvs, indices, joints, weights }) {
    // positions, normals, uvs and indices, checked
    if (!(positions instanceof Float32Array) || positions.length === 0 || positions.length % 3 !== 0) {
      throw new Error("positions must be a non-empty Float32Array with length % 3 === 0");
    }

    const vertexCount = positions.length / 3;
    if (normals && normals.length !== vertexCount * 3) throw new Error("normals length mismatch");
    if (uvs && uvs.length !== vertexCount * 2) throw new Error("uvs length mismatch");

    const skinned = !!skinAttributes(joints, weights, vertexCount);

    if (indices && !(indices instanceof Uint16Array || indices instanceof Uint32Array)) throw new Error("indices must be Uint16Array or Uint32Array");
    if (indices && indices.length === 0) throw new Error("indices must be non-empty");
    if (indices && indices.length % 3 !== 0) throw new Error("indices length must be divisible by 3");

    // the handle, with its bounds
    const id = nextId++;
    const indexed = !!indices;
    const count = indexed ? indices.length : vertexCount;
    const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };

    for (let i = 0; i < positions.length; i += 3) {
      for (let j = 0; j < 3; j++) {
        const v = positions[i + j];
        if (v < bounds.min[j]) bounds.min[j] = v;
        if (v > bounds.max[j]) bounds.max[j] = v;
      }
    }

    const handle = { id, count, indexed, skinned, bounds, dispose: () => meshes.delete(id) };
    meshes.set(id, handle);

    return handle;
  }

  // validate and register a texture handle
  function createTexture({ data, width, height } = {}) {
    const isRaw = data instanceof Uint8Array || data instanceof Uint8ClampedArray;
    const isImage = !isRaw && data != null && typeof data.width === "number" && typeof data.height === "number";
    const w = isRaw ? width : (isImage ? data.width : (width ?? 1));
    const h = isRaw ? height : (isImage ? data.height : (height ?? 1));

    if (!Number.isInteger(w) || w <= 0) throw new Error("texture width must be a positive integer");
    if (!Number.isInteger(h) || h <= 0) throw new Error("texture height must be a positive integer");
    if (isRaw && (!data || data.length !== w * h * 4)) throw new Error("raw texture data must be RGBA with length width*height*4");

    const id = nextTextureId++;
    const handle = { id, width: w, height: h, dispose: () => textures.delete(id) };
    textures.set(id, handle);

    return handle;
  }

  // validate and register a material handle
  function createMaterial(desc = {}) {
    // mode, alpha and textures, checked
    const mode = desc.mode ?? "lit";
    if (!VALID_MODES.has(mode)) throw new Error("invalid mode: " + mode);

    const alphaMode = desc.alphaMode ?? "opaque";
    if (!["opaque", "mask", "blend"].includes(alphaMode)) throw new Error("invalid alphaMode: " + alphaMode);

    const texture = desc.texture ?? null;
    if (texture != null && (texture.id == null || !textures.has(texture.id))) throw new Error("texture not found");

    const mask = desc.mask ?? null;
    if (mask != null && (mask.id == null || !textures.has(mask.id))) throw new Error("mask texture not found");

    // the material, patched in place by update
    const id = nextMaterialId++;
    const handle = {
      id,
      mode,
      mask,
      color: Array.isArray(desc.color) ? [desc.color[0] ?? 1, desc.color[1] ?? 1, desc.color[2] ?? 1, desc.color[3] ?? 1] : [1, 1, 1, 1],
      texture,
      metallic: desc.metallic ?? 0,
      roughness: desc.roughness ?? 1,
      emissive: Array.isArray(desc.emissive) ? [desc.emissive[0] ?? 0, desc.emissive[1] ?? 0, desc.emissive[2] ?? 0] : [0, 0, 0],
      alphaMode,
      alphaCutoff: desc.alphaCutoff ?? 0.5,
      doubleSided: !!desc.doubleSided,
      castShadow: desc.castShadow !== false,
      receiveShadow: desc.receiveShadow !== false,
      disposed: false,
      update(patch = {}) {
        if (patch.mode !== undefined) {
          if (!VALID_MODES.has(patch.mode)) throw new Error("invalid mode: " + patch.mode);
          this.mode = patch.mode;
        }

        if (patch.color !== undefined) {
          this.color = Array.isArray(patch.color) ? [patch.color[0] ?? 1, patch.color[1] ?? 1, patch.color[2] ?? 1, patch.color[3] ?? 1] : this.color;
        }

        if (patch.texture !== undefined) {
          if (patch.texture != null && (patch.texture.id == null || !textures.has(patch.texture.id))) throw new Error("texture not found");
          this.texture = patch.texture;
        }

        if (patch.mask !== undefined) {
          if (patch.mask != null && (patch.mask.id == null || !textures.has(patch.mask.id))) throw new Error("mask texture not found");
          this.mask = patch.mask;
        }

        if (patch.metallic !== undefined) this.metallic = patch.metallic;
        if (patch.roughness !== undefined) this.roughness = patch.roughness;

        if (patch.emissive !== undefined) {
          this.emissive = Array.isArray(patch.emissive) ? [patch.emissive[0] ?? 0, patch.emissive[1] ?? 0, patch.emissive[2] ?? 0] : this.emissive;
        }

        if (patch.alphaMode !== undefined) {
          if (!["opaque", "mask", "blend"].includes(patch.alphaMode)) throw new Error("invalid alphaMode: " + patch.alphaMode);
          this.alphaMode = patch.alphaMode;
        }

        if (patch.alphaCutoff !== undefined) this.alphaCutoff = patch.alphaCutoff;
        if (patch.doubleSided !== undefined) this.doubleSided = !!patch.doubleSided;
        if (patch.castShadow !== undefined) this.castShadow = !!patch.castShadow;
        if (patch.receiveShadow !== undefined) this.receiveShadow = !!patch.receiveShadow;
      },
      dispose() { this.disposed = true; materials.delete(this.id); },
    };
    materials.set(id, handle);

    return handle;
  }

  // clear the canvas surface
  function clear() {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  const instanceSets = new Map();
  const targets = new Map();
  const effects = new Map();

  let nextHandleId = 1;

  // register an instance buffer that packs and validates like the GPU ones
  function createInstances({ capacity = 1, ...desc } = {}) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new Error("instance capacity must be a positive integer");

    const id = nextHandleId++;
    const data = new Float32Array(capacity * INSTANCE_FLOATS);
    const set = { count: 0, disposed: false };
    const handle = {
      id,
      capacity,
      get count() { return set.count; },
      update(next = {}) { if (set.disposed) throw new Error("instances disposed"); set.count = packInstances(next, capacity, data); return handle; },
      dispose() { set.disposed = true; instanceSets.delete(id); },
    };
    instanceSets.set(id, set);

    if (desc.matrices || desc.count != null) handle.update(desc);

    return handle;
  }

  // register a render target whose texture validates as a texture handle
  function createRenderTarget({ width, height, format = "rgba8", samples = 1 } = {}) {
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) throw new Error("render target size must be positive integers");
    if (format !== "rgba8" && format !== "rgba16f") throw new TypeError("render target format must be \"rgba8\" or \"rgba16f\"");
    if (samples !== 1 && samples !== 4) throw new TypeError("render target samples must be 1 or 4");

    const id = nextHandleId++;
    const textureId = nextTextureId++;
    const size = { width, height };
    const handle = {
      id,
      get width() { return size.width; },
      get height() { return size.height; },
      format,
      samples,
      texture: null,
      resize(w, h) {
        if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) throw new Error("render target size must be positive integers");
        size.width = w; size.height = h;
        return handle;
      },
      dispose() { targets.delete(id); textures.delete(textureId); },
    };
    handle.texture = { id: textureId, target: true, get width() { return size.width; }, get height() { return size.height; }, dispose: () => handle.dispose() };
    textures.set(textureId, handle.texture);
    targets.set(id, handle);

    return handle;
  }

  // register an effect; 2d never runs it
  function createEffect({ glsl, wgsl } = {}) {
    if (typeof glsl !== "string" && typeof wgsl !== "string") throw new Error("effect needs glsl or wgsl source");
    const id = nextHandleId++;
    const handle = { id, dispose() { effects.delete(id); } };
    effects.set(id, handle);
    return handle;
  }

  // validate an effect run; 2d draws nothing
  function runEffect(effect, runOptions) {
    const { source, inputs = [], data = null, target = null } = runOptions ?? {};

    if (!effect || !effects.has(effect.id)) throw new Error("effect not found or disposed");
    if (!source || !textures.has(source.id)) throw new Error("effect source not found or disposed");
    if (target && !targets.has(target.id)) throw new Error("render target not found or disposed");
    if (target && source.id === target.texture?.id) throw new Error("an effect cannot read and write the same target");
    if (target?.samples > 1) throw new TypeError("an effect draws into a target of one sample");
    if (!Array.isArray(inputs) || inputs.length > 2) throw new TypeError("effect inputs must be an array of at most two textures");
    if (data != null && (!(data instanceof Float32Array) || data.length % 4 !== 0 || data.length > 4096)) {
      throw new TypeError("effect data must be a Float32Array of at most 1024 texels, four floats each");
    }

    inputs.forEach((input, i) => {
      if (!input || !textures.has(input.id)) throw new Error("effect input " + i + " not found or disposed");
      if (target && input.id === target.texture?.id) throw new Error("an effect cannot read and write the same target");
    });

    return false;
  }

  // validate every handle, then clear the surface
  function render(drawList, camera, lights, options = {}) {
    if (options.target && !targets.has(options.target.id)) throw new Error("render target not found or disposed");

    // every item checked as the real backends would; nothing is drawn
    const items = [...(drawList ?? [])];

    for (const item of items) {
      const mat = item.material?.id != null ? materials.get(item.material.id) : materials.get(0);
      if (!mat || mat.disposed) throw new Error("material not found or disposed");

      const m = item.mode ?? mat.mode ?? "lit";
      if (!VALID_MODES.has(m)) throw new Error("invalid mode: " + m);

      const entry = item.mesh?.id != null ? meshes.get(item.mesh.id) : null;
      if (!entry) throw new Error("mesh not found or disposed");

      const texHandle = item.texture !== undefined ? item.texture : mat.texture;
      if (texHandle != null && !textures.has(texHandle.id)) throw new Error("texture not found or disposed");

      const maskHandle = item.mask !== undefined ? item.mask : (mat.mask ?? null);
      if (maskHandle != null && !textures.has(maskHandle.id)) throw new Error("mask texture not found or disposed");
      if (item.instances != null && !instanceSets.has(item.instances.id)) throw new Error("instances not found or disposed");

      const own = options.target?.texture?.id;
      if (own != null && (texHandle?.id === own || maskHandle?.id === own)) throw new Error("a render target cannot sample itself");
    }

    // only a cleared canvas
    clear();

    return { drawCalls: 0, triangles: 0 };
  }

  // dispose materials and clear handle registries
  function dispose() {
    for (const mat of materials.values()) if (mat && typeof mat.dispose === "function") mat.dispose();

    meshes.clear();
    textures.clear();
    materials.clear();
    instanceSets.clear();
    targets.clear();
    effects.clear();
  }

  // resize the backing store and apply the dpr transform
  function resize(width, height, ratio) {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  // report whether a texture handle is usable (canvas 2d draws are always ready)
  function textureReady(texture) {
    if (texture == null) return true;
    return texture.id != null && textures.has(texture.id);
  }

  // stop drawing after a boot failure
  function abandon() {
    dispose();
  }

  // read the canvas as rgba rows
  function readPixels() {
    if (!ctx || typeof ctx.getImageData !== "function") return Promise.resolve(null);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return Promise.resolve({ width: image.width, height: image.height, pixels: new Uint8Array(image.data.buffer) });
  }

  const api = {
    clear,                        // clear the canvas surface
    createMesh,                   // register a mesh handle
    createTexture,                // register a texture handle
    createMaterial,               // create a material handle
    createInstances,              // register an instance buffer
    createRenderTarget,           // register a render target
    createEffect,                 // register a fullscreen effect
    runEffect,                    // validate an effect run
    render,                       // validate and clear one frame
    textureReady,                 // report texture handle readiness
    abandon,                      // stop drawing after boot failure
    readPixels,                   // read the canvas back as rgba
    dispose,                      // release handles
    resize,                       // update canvas size and transform

    // return backend metrics
    stats: () => ({ backend: "2d", meshes: meshes.size, textures: textures.size, materials: materials.size }),
    ready: Promise.resolve(true), // canvas 2d is usable synchronously
  };

  return api;

}