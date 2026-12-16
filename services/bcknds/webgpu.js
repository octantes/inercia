// webgpu is the async GPU adapter; uploads are deferred until the device is ready
// owns pipelines, bind groups, buffers, textures, and depth attachment

// CONTRACT: createWebGPUBackend(canvas, backendOptions?) -> { clear, setShadowMapSize, setAmbientOcclusion,
//   setBounceLight, createMesh, createTexture, createMaterial, createInstances, createRenderTarget, createEffect,
//   runEffect, render, textureReady, abandon, readPixels, dispose, resize, stats, ready }

// INVARIANTS
// ready resolves once the device/context exist; texture uploads wait for it
// the canvas context is taken only once adapter and device exist, so a failed boot leaves the canvas clean
// a software adapter fails the boot unless allowFallbackAdapter is true; hardware webgl2 beats software webgpu
// textureReady is false before ready, after disposal, and after device loss
// render/clear/resize are no-ops after loss and report zero work
// abandon cancels a boot in progress and releases anything already allocated
// device loss resolves the lost signal once and notifies backendOptions.onLost
// every draw binds an instance buffer; a draw without instances binds the one-instance default
// absent vertex attributes bind zero-stride constant buffers, so one pipeline layout serves every mesh
// render targets draw with a y-flipped projection, so row 0 is the image bottom as in webgl2
// the canvas draws with 4 samples resolved into the swap chain, matching webgl2's default antialiased canvas
// an rgba8 target uses the canvas format, an rgba16f target rgba16float; pipelines are cached per color format and samples
// a target of 4 samples draws into a multisampled texture resolved into its own in the same pass; effects draw into 1
// an effect binds its source and up to two inputs at bindings 2 to 4; a missing input rebinds the source
// joint matrices for a frame live in one storage buffer; each draw slot carries its base joint
// occlusion is a normal and depth prepass, an occlusion pass and a depth-aware blur, all at full size
// the lit pass reads it from frame binding 7, which holds 1x1 (0, 0, 0, 1) when occlusion and bounce are off
// sun bounce draws the casters' albedo and normals into a 512 light map and gathers in the same pass
// occlusion targets are kept for the three most recent surface sizes

import { SHADERS } from "./wgslsrc.js";
import { VALID_MODES, IDENTITY, DEFAULT_LIGHTS, GPUShaderStage, GPUBufferUsage, GPUTextureUsage,
  INSTANCE_FLOATS, INSTANCE_BYTES, DEFAULT_INSTANCE, MAX_JOINTS, packInstances, skinAttributes, mat4Multiply,
  mat4Orthographic, mat4LookAt, mat4Invert, shadowSizeOf, shadowAnchor, rgbaOf, aoSettingsOf,
  bounceSettingsOf, AO_KERNEL
} from "./common.js";

// create the WebGPU adapter and start device boot
export function createWebGPUBackend(canvas, backendOptions = {}) {

  // resources by handle id, and the next id of each kind
  const meshes = new Map();
  const textures = new Map();
  const materials = new Map();
  const instanceSets = new Map();
  const targets = new Map();
  const effects = new Map();

  let nextMeshId = 0;
  let nextTextureId = 1;
  let nextMaterialId = 1;
  let nextInstancesId = 1;
  let nextTargetId = 1;
  let nextEffectId = 1;

  // uploads made before the device exists, flushed once it does
  const pendingMeshes = [];
  const pendingTextures = [];
  const pendingMaterials = [];

  // the device and the state of its boot
  let device = null;
  let queue = null;
  let context = null;
  let format = null;               // the canvas texture format
  let ownsDevice = false;          // the device was made here, so dispose destroys it
  let software = false;            // the adapter is a software fallback
  let ready = false;
  let initError = null;
  let readyResolve = null;
  let disposed = false;
  let deviceLost = false;

  const CANVAS_SAMPLES = 4;
  const readyPromise = new Promise((resolve) => { readyResolve = resolve; });

  // the surface
  let width = canvas.width || 0;
  let height = canvas.height || 0;
  let depthTexture = null;
  let canvasColor = null;          // the canvas's 4-sample color, resolved into the swap chain each render
  let lastFrame = null;            // texture of the last rendered frame, readable until it is presented

  // pipelines, layouts and samplers
  const pipelines = new Map();
  const samplers = new Map();

  let shaderModule = null;
  let pipelineLayout = null;
  let bindGroupLayoutFrame = null;
  let bindGroupLayoutMaterial = null;
  let bindGroupLayoutDraw = null;

  // return a cached sampler for a filter/wrap pair
  function getSampler(filter, wrap) {
    const key = `${filter ?? "linear"}|${wrap ?? "repeat"}`;
    if (samplers.has(key)) return samplers.get(key);

    const minFilter = filter === "nearest" ? "nearest" : "linear";
    const magFilter = minFilter;
    const addressMode = wrap === "clamp" ? "clamp-to-edge" : "repeat";
    const s = device.createSampler({ magFilter, minFilter, addressModeU: addressMode, addressModeV: addressMode });
    samplers.set(key, s);

    return s;
  }

  // frame, light and draw uniforms; the draw buffer holds DRAW_STRIDE bytes per draw slot
  const DRAW_CAPACITY = 256;
  const DRAW_STRIDE = 256;
  const overrideBindGroups = new Map();

  let frameUniformBuffer = null;
  let lightUniformBuffer = null;
  let lightUniformF32 = null;
  let lightUniformI32 = null;    // the same light buffer, for its integer counts
  let pointLightBuffer = null;
  let spotLightBuffer = null;
  let drawUniformBuffer = null;
  let drawCapacity = 0;          // draw slots the draw buffer holds now
  let drawBindGroup = null;
  let frameBindGroup = null;
  let frameGeneration = 0;       // bumps when the frame groups are rebuilt, so per-size groups follow

  // constant vertex buffers for meshes missing an attribute, so one layout serves every mesh
  const normalConstantBuffer = { ready: false, buffer: null };
  const uvConstantBuffer = { ready: false, buffer: null };
  const constants = { joints: null, weights: null, instance: null };

  // skin joints of the frame, gathered into one storage buffer
  let jointBuffer = null;
  let jointCapacity = 0;
  let jointScratch = new Float32Array(0);

  // fullscreen effects
  let effectLayout = null;
  let effectPipelineLayout = null;
  let effectUniformBuffer = null;

  const effectData = { tex: null, view: null, texels: 0 }; // the data texture effects read, grown as runs need

  // the shadow map and its pass
  let SHADOW_SIZE = shadowSizeOf(backendOptions.shadowMapSize ?? 2048);
  let shadowDepthTexture = null;
  let shadowComparisonSampler = null;
  let shadowFrameBindGroup = null; // shadow pass frame group: a dummy depth, so the map is never read while written
  let dummyDepthTexture = null;

  const CASTER_SLOTS = []; // shadow casters of the frame, with their draw slots

  // ambient occlusion and sun bounce
  const RSM_SIZE = 512; // the bounce light map, square

  let aoSettings = aoSettingsOf(backendOptions.ambientOcclusion);
  let bounceSettings = bounceSettingsOf(backendOptions.bounceLight);
  let neutralIndirect = null; // 1x1 (0, 0, 0, 1): no bounce light, no occlusion
  let gpuAo = null;           // occlusion pipelines and per-size targets, built on first use

  // projection fixes: webgpu depth runs 0..1, and targets draw y-flipped
  const FIXUP = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0.5, 1]);
  const FLIP_Y = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  // scratch, reused every frame so drawing allocates nothing
  const PROJ_SCRATCH = new Float32Array(16);
  const FLIP_SCRATCH = new Float32Array(16);
  const FRAME_SCRATCH = new Float32Array(64);
  const AO_SCRATCH = new Float32Array(156);
  const AO_INVERSE = new Float32Array(16);
  const SHADOW_ANCHOR = [0, 0, 0];
  const SHADOW_EYE = [0, 0, 0];
  const SHADOW_VIEW = new Float32Array(16);
  const SHADOW_PROJ = new Float32Array(16);
  const SHADOW_LVP_TMP = new Float32Array(16);
  const SHADOW_LVP = new Float32Array(16);
  const WGSL = SHADERS.WGSL;

  let ALLDATA_SCRATCH = new Float32Array(0); // every draw slot of a frame, 64 floats each; grows as needed

  const NORMAL_SCRATCH = new Float32Array(9);

  // build the inverse-transpose normal matrix
  function computeNormalMatrix(m, out) {
    const target = out || NORMAL_SCRATCH;

    // the upper 3x3 and its determinant
    const a = m[0], b = m[4], c = m[8];
    const d = m[1], e = m[5], f = m[9];
    const g = m[2], h = m[6], i = m[10];
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);

    // a singular matrix gives the identity
    if (det === 0) {
      target[0] = 1; target[1] = 0; target[2] = 0;
      target[3] = 0; target[4] = 1; target[5] = 0;
      target[6] = 0; target[7] = 0; target[8] = 1;
      return target;
    }

    // the inverse transpose
    const inv = 1 / det;
    target[0] = (e * i - f * h) * inv;
    target[1] = (c * h - b * i) * inv;
    target[2] = (b * f - c * e) * inv;
    target[3] = (f * g - d * i) * inv;
    target[4] = (a * i - c * g) * inv;
    target[5] = (c * d - a * f) * inv;
    target[6] = (d * h - e * g) * inv;
    target[7] = (b * g - a * h) * inv;
    target[8] = (a * e - b * d) * inv;

    return target;
  }

  // recreate the depth attachment at the current size
  function recreateDepthTexture() {
    if (!device) return;
    if (depthTexture) depthTexture.destroy();
    if (canvasColor) canvasColor.destroy();

    // the canvas draws with 4 samples, as a webgl2 canvas does by default
    const size = [Math.max(1, width), Math.max(1, height), 1];
    depthTexture = device.createTexture({ size, format: "depth24plus", sampleCount: CANVAS_SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    canvasColor = device.createTexture({ size, format, sampleCount: CANVAS_SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT });
  }

  // build vertex buffer layouts; absent attributes read a zero-stride constant
  function buildVertexBufferLayouts(mask) {
    // one attribute at offset zero
    const attr = (loc, format) => [{ shaderLocation: loc, offset: 0, format }];
    const instanceAttributes = [];

    for (let i = 0; i < 7; i += 1) instanceAttributes.push({ shaderLocation: 3 + i, offset: i * 16, format: "float32x4" });

    return [
      { arrayStride: 12, attributes: attr(0, "float32x3"), stepMode: "vertex" },
      { arrayStride: mask & 1 ? 12 : 0, attributes: attr(1, "float32x3"), stepMode: "vertex" },
      { arrayStride: mask & 2 ? 8 : 0, attributes: attr(2, "float32x2"), stepMode: "vertex" },
      { arrayStride: INSTANCE_BYTES, attributes: instanceAttributes, stepMode: "instance" },
      { arrayStride: mask & 4 ? 16 : 0, attributes: attr(10, "float32x4"), stepMode: "vertex" },
      { arrayStride: mask & 4 ? 16 : 0, attributes: attr(11, "float32x4"), stepMode: "vertex" },
    ];
  }

  // the attribute mask of a mesh record
  function maskOf(rec) {
    return (rec.hasNormal ? 1 : 0) | (rec.hasUv ? 2 : 0) | (rec.skinned ? 4 : 0);
  }

  // bind a mesh's vertex buffers and an instance buffer on a pass
  function bindVertices(pass, rec, instanceBuffer) {
    pass.setVertexBuffer(0, rec.gpuPosBuffer);
    pass.setVertexBuffer(1, rec.gpuNormalBuffer);
    pass.setVertexBuffer(2, rec.gpuUvBuffer);
    pass.setVertexBuffer(3, instanceBuffer);
    pass.setVertexBuffer(4, rec.gpuJointBuffer ?? constants.joints);
    pass.setVertexBuffer(5, rec.gpuWeightBuffer ?? constants.weights);
  }

  // resolve a draw item's instances to a buffer and count, throwing on stale handles
  function resolveInstances(item) {
    if (item.instances == null) return { buffer: constants.instance, count: 1 };
    const set = instanceSets.get(item.instances.id);
    if (!set || set.disposed) throw new Error("instances not found or disposed");
    if (ready && !set.buffer) uploadInstances(set);
    return { buffer: set.buffer, count: set.count };
  }

  // return a cached pipeline for a mode and attribute set
  function getPipeline(mode, mask, doubleSided, alphaMode, flipped, colorFormat = format, samples = 1) {
    const key = `${mode}|${mask}|${doubleSided ? 1 : 0}|${alphaMode || "opaque"}|${flipped ? 1 : 0}|${colorFormat}|${samples}`;
    if (pipelines.has(key)) return pipelines.get(key);

    const pipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module: shaderModule, entryPoint: mode === "skybox" ? "vs_skybox" : (mode === "sprite" ? "vs_sprite" : "vs_main"),
        buffers: buildVertexBufferLayouts(mask) },
      fragment: { module: shaderModule, entryPoint: mode === "lit" ? "fs_main" : "fs_unlit",
        targets: [{ format: colorFormat,
        blend: (alphaMode === "blend") ? {
          color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
          alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
        } : undefined }] },
      primitive: {
        topology: mode === "wireframe" ? "line-list" : "triangle-list",
        frontFace: flipped ? "cw" : "ccw",
        cullMode: (mode === "wireframe" || mode === "skybox" || mode === "sprite" || doubleSided) ? "none" : "back",
      },
      multisample: { count: samples },
      depthStencil: {
        depthWriteEnabled: mode !== "skybox" && alphaMode !== "blend",
        depthCompare: mode === "skybox" ? "less-equal" : "less",
        format: "depth24plus",
      },
    });
    pipelines.set(key, pipeline);

    return pipeline;
  }

  // return a cached shadow pipeline
  function getShadowPipeline(mask, doubleSided) {
    const key = `shadow|${mask}|${doubleSided ? 1 : 0}`;
    if (pipelines.has(key)) return pipelines.get(key);

    const pipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module: shaderModule, entryPoint: "vs_shadow", buffers: buildVertexBufferLayouts(mask) },
      fragment: { module: shaderModule, entryPoint: "fs_shadow", targets: [] },
      primitive: {
        topology: "triangle-list",
        frontFace: "ccw",
        cullMode: doubleSided ? "none" : "back",
      },
      depthStencil: {
        depthWriteEnabled: true,
        depthCompare: "less",
        format: "depth24plus",
      },
    });
    pipelines.set(key, pipeline);

    return pipeline;
  }

  // upload vertex and index buffers for one mesh
  function uploadMesh(record) {
    if (!device || record.uploaded || record.disposed) return;

    // positions, then normals and uvs or the shared constants
    const { positions, normals, uvs, indices } = record.desc;
    const posBuf = device.createBuffer({ size: positions.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    queue.writeBuffer(posBuf, 0, positions);
    record.gpuPosBuffer = posBuf;

    if (normals) {
      const nBuf = device.createBuffer({ size: normals.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(nBuf, 0, normals);
      record.gpuNormalBuffer = nBuf;
    } else {
      record.gpuNormalBuffer = normalConstantBuffer.buffer;
    }

    if (uvs) {
      const uBuf = device.createBuffer({ size: uvs.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(uBuf, 0, uvs);
      record.gpuUvBuffer = uBuf;
    } else {
      record.gpuUvBuffer = uvConstantBuffer.buffer;
    }

    // joints and weights, when skinned
    if (record.skin) {
      record.gpuJointBuffer = device.createBuffer({ size: record.skin.joints.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(record.gpuJointBuffer, 0, record.skin.joints);
      record.gpuWeightBuffer = device.createBuffer({ size: record.skin.weights.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(record.gpuWeightBuffer, 0, record.skin.weights);
    }

    // indices, padded to four bytes
    if (indices) {
      const alignedSize = (indices.byteLength + 3) & ~3;
      const iBuf = device.createBuffer({ size: alignedSize, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });

      if (indices.byteLength === alignedSize) {
        queue.writeBuffer(iBuf, 0, indices);
      } else {
        const padded = new Uint8Array(alignedSize);
        padded.set(new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength));
        queue.writeBuffer(iBuf, 0, padded);
      }

      record.gpuIndexBuffer = iBuf;
    } else {
      record.gpuIndexBuffer = null;
    }

    record.uploaded = true;
  }

  // upload pixels and create the texture view and sampler
  function uploadTexture(record) {
    if (!device || record.uploaded || record.disposed) return;

    // raw rgba, an image, or plain white
    const { data } = record.desc;
    const isRaw = data instanceof Uint8Array || data instanceof Uint8ClampedArray;
    const isImage = !isRaw && data != null && typeof data.width === "number" && typeof data.height === "number";
    const w = isRaw ? record.width : (isImage ? data.width : record.width);
    const h = isRaw ? record.height : (isImage ? data.height : record.height);

    // upload, flipped to match webgl
    const texture = device.createTexture({
      size: [Math.max(1, w), Math.max(1, h), 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });

    if (isRaw) {
      const flipped = new Uint8Array(data.length);

      for (let y = 0; y < h; y++) {
        const srcRow = (h - 1 - y) * w * 4;
        const dstRow = y * w * 4;
        flipped.set(data.subarray(srcRow, srcRow + w * 4), dstRow);
      }

      queue.writeTexture({ texture }, flipped, { bytesPerRow: w * 4 }, [w, h]);
    } else if (isImage) {
      queue.copyExternalImageToTexture({ source: data, flipY: true }, { texture }, [w, h]);
      if (typeof data.close === "function" && !backendOptions.keepSources) data.close();
    } else {
      const white = new Uint8Array(w * h * 4);
      white.fill(255);
      queue.writeTexture({ texture }, white, { bytesPerRow: w * 4 }, [w, h]);
    }

    // kept on the record
    const view = texture.createView();
    record.gpuTexture = texture;
    record.gpuTextureView = view;
    record.uploaded = true;
  }

  // create the GPU-side material record
  function createGpuMaterialRecord(id, desc) {
    // mode, alpha and textures, checked
    const mode = desc.mode ?? "lit";
    if (!VALID_MODES.has(mode)) throw new Error("invalid mode: " + mode);

    const alphaMode = desc.alphaMode ?? "opaque";
    if (!["opaque", "mask", "blend"].includes(alphaMode)) throw new Error("invalid alphaMode: " + alphaMode);
    if (desc.texture != null && (desc.texture.id == null || !textures.has(desc.texture.id))) throw new Error("texture not found");
    if (desc.mask != null && (desc.mask.id == null || !textures.has(desc.mask.id))) throw new Error("mask texture not found");

    // the material, patched in place by update
    const handle = {
      id,
      mode,
      color: Array.isArray(desc.color) ? [desc.color[0] ?? 1, desc.color[1] ?? 1, desc.color[2] ?? 1, desc.color[3] ?? 1] : [1, 1, 1, 1],
      texture: desc.texture ?? null,
      mask: desc.mask ?? null,
      metallic: desc.metallic ?? 0,
      roughness: desc.roughness ?? 1,
      emissive: Array.isArray(desc.emissive) ? [desc.emissive[0] ?? 0, desc.emissive[1] ?? 0, desc.emissive[2] ?? 0] : [0, 0, 0],
      alphaMode,
      alphaCutoff: desc.alphaCutoff ?? 0.5,
      doubleSided: !!desc.doubleSided,
      castShadow: desc.castShadow !== false,
      receiveShadow: desc.receiveShadow !== false,
      disposed: false,
      uploaded: false,
      gpuBuffer: null,
      bindGroup: null,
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
        if (this.uploaded && this.gpuBuffer) writeMaterialBuffer(this);
        if (this.uploaded && (patch.texture !== undefined || patch.mask !== undefined)) rebuildMaterialBindGroup(this);
      },

      dispose() {
        if (this.disposed) return;

        this.disposed = true;

        if (this.gpuBuffer) this.gpuBuffer.destroy();

        const prefix = `${this.id}|`;

        for (const k of overrideBindGroups.keys()) {
          if (k.startsWith(prefix)) overrideBindGroups.delete(k);
        }

        materials.delete(this.id);
      },
    };

    // its uniform buffer and bind group, now or once the device is up
    if (ready) {
      handle.gpuBuffer = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      handle.uploaded = true;
      writeMaterialBuffer(handle);
      rebuildMaterialBindGroup(handle);
    } else {
      handle.uploaded = false;
    }

    return handle;
  }

  // write material uniforms into its buffer
  function writeMaterialBuffer(mat) {
    if (!device || !mat.gpuBuffer) return;

    const data = new Float32Array(16);
    data[0] = mat.color[0] ?? 1; data[1] = mat.color[1] ?? 1; data[2] = mat.color[2] ?? 1; data[3] = mat.color[3] ?? 1;
    data[4] = mat.emissive[0] ?? 0; data[5] = mat.emissive[1] ?? 0; data[6] = mat.emissive[2] ?? 0; data[7] = mat.metallic ?? 0;
    data[8] = mat.roughness ?? 1; data[9] = mat.alphaCutoff
      ?? 0.5; data[10] = (mat.alphaMode === "blend" ? 2 : (mat.alphaMode === "mask" ? 1 : 0)); data[11] = mat.doubleSided ? 1 : 0;
    data[12] = (mat.receiveShadow !== false) ? 1 : 0;
    queue.writeBuffer(mat.gpuBuffer, 0, data);
  }

  // the uploaded texture entry for a handle, falling back to the white default
  function textureEntryOf(handle) {
    const entry = handle == null ? null : (handle.id != null ? textures.get(handle.id) : null);
    if (entry && !entry.record.disposed && entry.record.gpuTextureView) return entry;
    return textures.get(0);
  }

  // build a material bind group over a texture and a mask
  function materialBindGroup(mat, texHandle, maskHandle) {
    const tex = textureEntryOf(texHandle);
    const mask = textureEntryOf(maskHandle);

    return device.createBindGroup({
      layout: bindGroupLayoutMaterial,
      entries: [
        { binding: 0, resource: { buffer: mat.gpuBuffer, size: 256 } },
        { binding: 1, resource: getSampler(tex.record.desc?.filter, tex.record.desc?.wrap) },
        { binding: 2, resource: tex.record.gpuTextureView },
        { binding: 3, resource: mask.record.gpuTextureView },
      ],
    });
  }

  // rebuild the material bind group after a uniform or texture change
  function rebuildMaterialBindGroup(mat) {
    if (!device) return;
    mat.bindGroup = materialBindGroup(mat, mat.texture, mat.mask);
    mat.boundTexture = textureEntryOf(mat.texture).record;
    mat.boundMask = textureEntryOf(mat.mask).record;
  }

  // return a bind group for a material with optional per-draw texture and mask overrides
  function getItemBindGroup(mat, texHandle, maskHandle) {
    const tex = texHandle === undefined ? mat.texture : texHandle;
    const mask = maskHandle === undefined ? mat.mask : maskHandle;
    const texRecord = textureEntryOf(tex).record;
    const maskRecord = textureEntryOf(mask).record;
    if (texRecord === mat.boundTexture && maskRecord === mat.boundMask && mat.bindGroup) return mat.bindGroup;

    const key = `${mat.id}|${texRecord.id ?? 0}|${maskRecord.id ?? 0}`;

    let bg = overrideBindGroups.get(key);

    if (!bg) {
      bg = materialBindGroup(mat, tex, mask);
      overrideBindGroups.set(key, bg);
    }

    return bg;
  }

  // create a material handle backed by a GPU material record
  function createMaterial(desc = {}) {
    const id = nextMaterialId++;
    const handle = createGpuMaterialRecord(id, desc);

    if (ready) {
      if (!handle.uploaded) {
        handle.gpuBuffer = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        handle.uploaded = true;
        writeMaterialBuffer(handle);
        rebuildMaterialBindGroup(handle);
      }
    } else {
      pendingMaterials.push(handle);
    }

    materials.set(id, handle);

    return handle;
  }

  // build the frame bind groups for the main pass and the shadow pass
  function buildFrameBindGroups() {
    frameGeneration += 1;

    // frame entries with a given depth view in slot 4
    const entries = (depthView) => [
      { binding: 0, resource: { buffer: frameUniformBuffer } },
      { binding: 1, resource: { buffer: lightUniformBuffer } },
      { binding: 2, resource: { buffer: pointLightBuffer } },
      { binding: 3, resource: { buffer: spotLightBuffer } },
      { binding: 4, resource: depthView },
      { binding: 5, resource: shadowComparisonSampler },
      { binding: 6, resource: { buffer: jointBuffer } },
      { binding: 7, resource: neutralIndirect.createView() },
    ];
    frameBindGroup = device.createBindGroup({ layout: bindGroupLayoutFrame, entries: entries(shadowDepthTexture.createView()) });
    shadowFrameBindGroup = device.createBindGroup({ layout: bindGroupLayoutFrame, entries: entries(dummyDepthTexture.createView()) });
  }

  // the main pass frame group for one occlusion size: the regular entries with its blurred occlusion in slot 7
  function frameGroupFor(set) {
    if (set.frameGroup && set.generation === frameGeneration) return set.frameGroup;

    set.generation = frameGeneration;
    set.frameGroup = device.createBindGroup({
      layout: bindGroupLayoutFrame,
      entries: [
        { binding: 0, resource: { buffer: frameUniformBuffer } },
        { binding: 1, resource: { buffer: lightUniformBuffer } },
        { binding: 2, resource: { buffer: pointLightBuffer } },
        { binding: 3, resource: { buffer: spotLightBuffer } },
        { binding: 4, resource: shadowDepthTexture.createView() },
        { binding: 5, resource: shadowComparisonSampler },
        { binding: 6, resource: { buffer: jointBuffer } },
        { binding: 7, resource: set.blurredView },
      ],
    });

    return set.frameGroup;
  }

  // destroy one size's occlusion targets
  function freeGpuAoSet(set) {
    for (const t of [set.normals, set.depth, set.raw, set.blurred]) t.destroy();
  }

  // build the occlusion pipelines once and return the targets for one surface size, keeping the few most recent sizes
  function ensureGpuAo(w, h) {
    if (!gpuAo) {
      const module = device.createShaderModule({ code: SHADERS.AO_WGSL });
      const layout = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        ],
      });
      const pipelineLayoutAo = device.createPipelineLayout({ bindGroupLayouts: [layout] });

      // a fullscreen pipeline over one fragment entry point
      const full = (entryPoint) => device.createRenderPipeline({
        layout: pipelineLayoutAo,
        vertex: { module, entryPoint: "vs_full" },
        fragment: { module, entryPoint, targets: [{ format: "rgba8unorm" }] },
        primitive: { topology: "triangle-list" },
      });
      const lightUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
      const rsmAlbedo = device.createTexture({ size: [RSM_SIZE, RSM_SIZE, 1], format: "rgba8unorm", usage: lightUsage });
      const rsmNormal = device.createTexture({ size: [RSM_SIZE, RSM_SIZE, 1], format: "rgba8unorm", usage: lightUsage });
      const rsmDepth = device.createTexture({ size: [RSM_SIZE, RSM_SIZE, 1], format: "depth24plus", usage: lightUsage });

      gpuAo = {
        layout, occPipeline: full("fs_ao"), blurPipeline: full("fs_blur"),
          uniforms: device.createBuffer({ size: AO_SCRATCH.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), sets: new Map(),
        rsmAlbedo, rsmNormal, rsmDepth, rsmAlbedoView: rsmAlbedo.createView(), rsmNormalView: rsmNormal.createView(), rsmDepthView: rsmDepth.createView(),
      };
    }

    const key = w + "x" + h;

    let set = gpuAo.sets.get(key);
    if (set) { gpuAo.sets.delete(key); gpuAo.sets.set(key, set); return set; }         // most recent last
    if (gpuAo.sets.size >= 3) { const [oldest, old] = gpuAo.sets.entries().next().value; freeGpuAoSet(old); gpuAo.sets.delete(oldest); }

    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;

    // one full-size colour target
    const color = () => device.createTexture({ size: [w, h, 1], format: "rgba8unorm", usage });
    set = { normals: color(), depth: device.createTexture({ size: [w, h, 1], format: "depth24plus", usage }),
      raw: color(), blurred: color(), frameGroup: null, generation: -1 };
    set.normalsView = set.normals.createView();
    set.depthView = set.depth.createView();
    set.rawView = set.raw.createView();
    set.blurredView = set.blurred.createView();

    // an occlusion bind group reading depth and one colour source
    const group = (view) => device.createBindGroup({ layout: gpuAo.layout,
      entries: [{ binding: 0, resource: { buffer: gpuAo.uniforms } }, { binding: 1, resource: set.depthView }, { binding: 2, resource: view },
      { binding: 3, resource: gpuAo.rsmDepthView }, { binding: 4, resource: gpuAo.rsmNormalView }, { binding: 5, resource: gpuAo.rsmAlbedoView }] });
    set.occGroup = group(set.normalsView);
    set.blurGroup = group(set.rawView);
    gpuAo.sets.set(key, set);

    return set;
  }

  // a cached prepass pipeline writing view normals and depth
  function getPrepassPipeline(mask, doubleSided, flipped) {
    const key = `prepass|${mask}|${doubleSided ? 1 : 0}|${flipped ? 1 : 0}`;
    if (pipelines.has(key)) return pipelines.get(key);

    const pipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module: shaderModule, entryPoint: "vs_main", buffers: buildVertexBufferLayouts(mask) },
      fragment: { module: shaderModule, entryPoint: "fs_prepass", targets: [{ format: "rgba8unorm" }] },
      primitive: { topology: "triangle-list", frontFace: flipped ? "cw" : "ccw", cullMode: doubleSided ? "none" : "back" },
      depthStencil: { depthWriteEnabled: true, depthCompare: "less", format: "depth24plus" },
    });
    pipelines.set(key, pipeline);

    return pipeline;
  }

  // a cached light map pipeline writing albedo and world normals from the sun's view
  function getRsmPipeline(mask, doubleSided) {
    const key = `rsm|${mask}|${doubleSided ? 1 : 0}`;
    if (pipelines.has(key)) return pipelines.get(key);

    const pipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: { module: shaderModule, entryPoint: "vs_rsm", buffers: buildVertexBufferLayouts(mask) },
      fragment: { module: shaderModule, entryPoint: "fs_rsm", targets: [{ format: "rgba8unorm" }, { format: "rgba8unorm" }] },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: doubleSided ? "none" : "back" },
      depthStencil: { depthWriteEnabled: true, depthCompare: "less", format: "depth24plus" },
    });
    pipelines.set(key, pipeline);

    return pipeline;
  }

  // encode the light map, the opaque prepass, then occlusion, bounce and blur, into one size's targets
  function encodeOcclusion(encoder, set, items, flipped, aoOn, bounce) {
    if (bounce) {
      const rsm = encoder.beginRenderPass({
        colorAttachments: [
          { view: gpuAo.rsmAlbedoView, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" },
          { view: gpuAo.rsmNormalView, clearValue: { r: 0.5, g: 1, b: 0.5, a: 0 }, loadOp: "clear", storeOp: "store" },
        ],
        depthStencilAttachment: { view: gpuAo.rsmDepthView, depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "store" },
      });
      rsm.setBindGroup(0, shadowFrameBindGroup);

      for (let i = 0; i < CASTER_SLOTS.length; i++) {
        const { item, mat, rec, instances } = CASTER_SLOTS[i];
        rsm.setPipeline(getRsmPipeline(maskOf(rec), mat.doubleSided ?? false));
        bindVertices(rsm, rec, instances.buffer);
        rsm.setBindGroup(1, getItemBindGroup(mat, item.texture, item.mask));
        rsm.setBindGroup(2, drawBindGroup, [(items.length + i) * DRAW_STRIDE]);

        if (rec.indexed) {
          rsm.setIndexBuffer(rec.gpuIndexBuffer, indicesType(rec.desc.indices));
          rsm.drawIndexed(rec.count, instances.count);
        } else {
          rsm.draw(rec.count, instances.count);
        }
      }

      rsm.end();
    }

    const pre = encoder.beginRenderPass({
      colorAttachments: [{ view: set.normalsView, clearValue: { r: 0.5, g: 0.5, b: 1, a: 1 }, loadOp: "clear", storeOp: "store" }],
      depthStencilAttachment: { view: set.depthView, depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "store" },
    });

    // the shadow frame group: the prepass reads neither the shadow map nor the occlusion it feeds
    pre.setBindGroup(0, shadowFrameBindGroup);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
      const mode = item.mode ?? mat?.mode ?? "lit";

      // only what occludes: opaque or cut-out surfaces, never the sky, sprites, wires or glass
      if ((mode !== "lit" && mode !== "unlit") || (mat?.alphaMode ?? "opaque") === "blend") continue;

      const rec = meshes.get(item.mesh.id).record;
      const instances = resolveInstances(item);
      if (instances.count === 0) continue;

      pre.setPipeline(getPrepassPipeline(maskOf(rec), mat?.doubleSided ?? false, flipped));
      bindVertices(pre, rec, instances.buffer);
      pre.setBindGroup(1, getItemBindGroup(mat, item.texture, item.mask));
      pre.setBindGroup(2, drawBindGroup, [i * DRAW_STRIDE]);

      if (rec.indexed) {
        pre.setIndexBuffer(rec.gpuIndexBuffer, indicesType(rec.desc.indices));
        pre.drawIndexed(rec.count, instances.count);
      } else {
        pre.draw(rec.count, instances.count);
      }
    }

    pre.end();
    AO_SCRATCH.set(PROJ_SCRATCH, 0);
    mat4Invert(PROJ_SCRATCH, AO_INVERSE);
    AO_SCRATCH.set(AO_INVERSE, 16);

    for (let k = 0; k < 16; k += 1) { AO_SCRATCH[32 + k * 4] = AO_KERNEL[k * 3]; AO_SCRATCH[33
      + k * 4] = AO_KERNEL[k * 3 + 1]; AO_SCRATCH[34 + k * 4] = AO_KERNEL[k * 3 + 2]; }

    AO_SCRATCH[96] = aoSettings?.radius ?? 0.5; AO_SCRATCH[97] = aoSettings?.strength ?? 1; AO_SCRATCH[98] = 0.02; AO_SCRATCH[99] = aoOn ? 1 : 0;

    mat4Invert(bounce?.view ?? IDENTITY, AO_INVERSE);
    AO_SCRATCH.set(AO_INVERSE, 100);
    AO_SCRATCH.set(bounce ? bounce.lightViewProj : IDENTITY, 116);
    mat4Invert(bounce ? bounce.lightViewProj : IDENTITY, AO_INVERSE);
    AO_SCRATCH.set(AO_INVERSE, 132);
    AO_SCRATCH.set(bounce ? bounce.sun : [0, 0, 0, 0], 148);
    AO_SCRATCH.set(bounce ? [bounceSettings.radius, bounceSettings.radius / (2 * bounce.size), bounceSettings.strength, 1] : [0, 0, 0, 0], 152);
    queue.writeBuffer(gpuAo.uniforms, 0, AO_SCRATCH);

    for (const [view, pipeline, group] of [[set.rawView, gpuAo.occPipeline, set.occGroup], [set.blurredView, gpuAo.blurPipeline, set.blurGroup]]) {
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view, clearValue: { r: 1, g: 1, b: 1, a: 1 }, loadOp: "clear", storeOp: "store" }] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    }
  }

  // free every size's indirect targets once neither occlusion nor bounce needs them
  function freeIdleIndirect() {
    if (aoSettings || bounceSettings || !gpuAo) return;
    for (const set of gpuAo.sets.values()) freeGpuAoSet(set);
    gpuAo.sets.clear();
  }

  // turn ambient occlusion on, off (false) or retune it ({ radius, strength })
  function setAmbientOcclusion(value) {
    aoSettings = aoSettingsOf(value);
    freeIdleIndirect();
  }

  // turn sun bounce light on, off (false) or retune it ({ radius, strength })
  function setBounceLight(value) {
    bounceSettings = bounceSettingsOf(value);
    freeIdleIndirect();
  }

  // grow the joint storage buffer to hold at least count matrices
  function growJoints(count) {
    if (count <= jointCapacity && jointBuffer) return;
    const next = Math.max(count, jointCapacity * 2, MAX_JOINTS);
    if (jointBuffer) jointBuffer.destroy();
    jointBuffer = device.createBuffer({ size: next * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    jointCapacity = next;
    buildFrameBindGroups();
  }

  // boot the device, swap chain, and default pipelines
  async function init() {
    if (disposed || ready) return;
    try {
      // the device: the caller's, or one from the adapter
      ownsDevice = !backendOptions.device;

      if (backendOptions.device) {
        device = backendOptions.device;
        format = backendOptions.format ?? "bgra8unorm";
      } else {
        if (typeof navigator === "undefined" || !navigator.gpu) throw new Error("webgpu unavailable");

        const adapter = await navigator.gpu.requestAdapter();

        if (disposed) { if (readyResolve) { readyResolve(false); readyResolve = null; } return; }
        if (!adapter) throw new Error("webgpu adapter unavailable");

        software = adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter ?? false;

        if (software && backendOptions.allowFallbackAdapter !== true) throw new Error("webgpu adapter is a software fallback");

        device = await adapter.requestDevice();

        if (disposed) { if (ownsDevice && device
          && typeof device.destroy === "function") device.destroy(); if (readyResolve) { readyResolve(false); readyResolve = null; } return; }

        format = navigator.gpu.getPreferredCanvasFormat();
      }

      if (disposed) { if (ownsDevice && device
        && typeof device.destroy === "function") device.destroy(); if (readyResolve) { readyResolve(false); readyResolve = null; } return; }

      // device loss arrives on the lost promise; a loss we caused by disposing is not reported
      device?.lost?.then?.((info) => {
        if (disposed) return;
        ready = false;
        deviceLost = true;
        initError = new Error("webgpu device lost" + (info?.message ? ": " + info.message : ""));
        if (typeof backendOptions?.onError === "function") backendOptions.onError(initError);
        if (typeof backendOptions?.onLost === "function") backendOptions.onLost(initError);
      });

      // the canvas context
      queue = device.queue;
      context = canvas.getContext("webgpu");

      if (!context) throw new Error("webgpu context unavailable");

      context.configure({ device, format, alphaMode: "opaque", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });

      // shaders and the layouts of every bind group
      shaderModule = device.createShaderModule({ code: WGSL });
      bindGroupLayoutFrame = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
          { binding: 5, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "comparison" } },
          { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
          { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        ],
      });
      bindGroupLayoutMaterial = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform", minBindingSize: 64 } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        ],
      });
      effectLayout = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        ],
      });
      effectPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [effectLayout] });
      effectUniformBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      bindGroupLayoutDraw = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: DRAW_STRIDE } },
        ],
      });
      pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayoutFrame, bindGroupLayoutMaterial, bindGroupLayoutDraw] });

      // the default white texture
      const defaultTex = device.createTexture({ size: [1, 1, 1], format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      queue.writeTexture({ texture: defaultTex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
      const defaultView = defaultTex.createView();

      textures.set(0, {
        record: { id: 0, disposed: false, uploaded: true, width: 1, height: 1, gpuTexture: defaultTex, gpuTextureView: defaultView,
          bindGroup: null, isDefault: true },
        handle: null,
      });

      // frame, light and draw uniforms
      frameUniformBuffer = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      lightUniformBuffer = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      lightUniformF32 = new Float32Array(16);
      lightUniformI32 = new Int32Array(lightUniformF32.buffer);
      pointLightBuffer = device.createBuffer({ size: 16 * 8 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      spotLightBuffer = device.createBuffer({ size: 16 * 16 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      drawUniformBuffer = device.createBuffer({ size: DRAW_CAPACITY * DRAW_STRIDE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      drawCapacity = DRAW_CAPACITY;

      // constant vertex buffers for meshes missing an attribute
      normalConstantBuffer.buffer = device.createBuffer({ size: 12, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(normalConstantBuffer.buffer, 0, new Float32Array([0, 1, 0]));
      normalConstantBuffer.ready = true;
      uvConstantBuffer.buffer = device.createBuffer({ size: 8, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(uvConstantBuffer.buffer, 0, new Float32Array([0, 0]));
      uvConstantBuffer.ready = true;

      // the shadow map and its sampler
      shadowDepthTexture = device.createTexture({
        size: [Math.max(1, SHADOW_SIZE), Math.max(1, SHADOW_SIZE), 1],
        format: "depth24plus",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      shadowComparisonSampler = device.createSampler({
        compare: "less-equal",
        magFilter: "linear",
        minFilter: "linear",
      });

      // placeholders, and joint storage
      dummyDepthTexture = device.createTexture({ size: [1, 1, 1], format: "depth24plus", usage: GPUTextureUsage.TEXTURE_BINDING });
      neutralIndirect = device.createTexture({ size: [1, 1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      queue.writeTexture({ texture: neutralIndirect }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1]);
      growJoints(MAX_JOINTS);

      constants.joints = device.createBuffer({ size: 16, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(constants.joints, 0, new Float32Array([0, 0, 0, 0]));
      constants.weights = device.createBuffer({ size: 16, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(constants.weights, 0, new Float32Array([1, 0, 0, 0]));
      constants.instance = device.createBuffer({ size: INSTANCE_BYTES, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      queue.writeBuffer(constants.instance, 0, DEFAULT_INSTANCE);

      // the draw group and the default material
      drawBindGroup = device.createBindGroup({
        layout: bindGroupLayoutDraw,
        entries: [
          { binding: 0, resource: { buffer: drawUniformBuffer, size: DRAW_STRIDE } },
        ],
      });

      const defaultMat = createGpuMaterialRecord(0, {
        mode: "lit", color: [1, 1, 1, 1], texture: null,
        metallic: 0, roughness: 1, emissive: [0, 0, 0],
        alphaMode: "opaque", alphaCutoff: 0.5, doubleSided: false,
      });
      materials.set(0, defaultMat);
      pendingMaterials.push(defaultMat);

      // disposed while booting: release what the boot made, as dispose would (a caller's device survives)
      if (disposed) {
        release();
        return;
      }

      // ready: size the depth, resolve, and upload what waited
      width = Math.max(1, canvas.width || width || 1);
      height = Math.max(1, canvas.height || height || 1);
      recreateDepthTexture();

      ready = true;
      if (readyResolve) { readyResolve(true); readyResolve = null; }

      for (const r of pendingMeshes) uploadMesh(r);

      pendingMeshes.length = 0;

      for (const r of pendingTextures) uploadTexture(r);

      pendingTextures.length = 0;

      for (const m of pendingMaterials) {
        if (m.disposed) continue;
        m.gpuBuffer = device.createBuffer({ size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        m.uploaded = true;
        writeMaterialBuffer(m);
        rebuildMaterialBindGroup(m);
      }

      pendingMaterials.length = 0;

      // instances and targets made before boot
      for (const set of instanceSets.values()) uploadInstances(set);
      for (const t of targets.values()) allocateTarget(t);
    } catch (e) {
      initError = e;
      if (readyResolve) { readyResolve(false); readyResolve = null; }
      if (typeof backendOptions?.onError === "function") backendOptions.onError(e);
    }
  }

  init();

  // validate mesh arrays before creating a record
  function validateMesh({ positions, normals, uvs, indices, joints, weights }) {
    if (!(positions instanceof Float32Array) || positions.length === 0 || positions.length % 3 !== 0) {
      throw new Error("positions must be a non-empty Float32Array with length % 3 === 0");
    }

    const vertexCount = positions.length / 3;
    if (normals && normals.length !== vertexCount * 3) throw new Error("normals length mismatch");
    if (uvs && uvs.length !== vertexCount * 2) throw new Error("uvs length mismatch");
    if (indices && !(indices instanceof Uint16Array || indices instanceof Uint32Array)) throw new Error("indices must be Uint16Array or Uint32Array");
    if (indices && indices.length === 0) throw new Error("indices must be non-empty");
    if (indices && indices.length % 3 !== 0) throw new Error("indices length must be divisible by 3");

    return skinAttributes(joints, weights, vertexCount);
  }

  // create a mesh record and defer its upload until ready
  function createMesh({ positions, normals, uvs, indices, joints, weights }) {
    // checked, with its bounds
    const skin = validateMesh({ positions, normals, uvs, indices, joints, weights });
    const id = nextMeshId++;
    const indexed = !!indices;
    const count = indexed ? indices.length : positions.length / 3;
    const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };

    for (let i = 0; i < positions.length; i += 3) {
      for (let j = 0; j < 3; j++) {
        const v = positions[i + j];
        if (v < bounds.min[j]) bounds.min[j] = v;
        if (v > bounds.max[j]) bounds.max[j] = v;
      }
    }

    // the record, uploaded now or once the device is up
    const record = {
      id, disposed: false, uploaded: false,
      desc: { positions, normals, uvs, indices },
      hasNormal: !!normals, hasUv: !!uvs, indexed, count, bounds, skin, skinned: !!skin, gpuJointBuffer: null, gpuWeightBuffer: null,
      gpuPosBuffer: null, gpuNormalBuffer: null, gpuUvBuffer: null, gpuIndexBuffer: null,
      gpuWireBuffer: null, wireCount: 0, wireFormat: "uint16",
    };
    const handle = { id, count, indexed, skinned: !!skin, bounds, dispose: () => {
      if (record.disposed) return;

      record.disposed = true;

      if (record.gpuPosBuffer) record.gpuPosBuffer.destroy();
      if (record.gpuJointBuffer) record.gpuJointBuffer.destroy();
      if (record.gpuWeightBuffer) record.gpuWeightBuffer.destroy();
      if (record.gpuNormalBuffer && record.gpuNormalBuffer !== normalConstantBuffer.buffer) record.gpuNormalBuffer.destroy();
      if (record.gpuUvBuffer && record.gpuUvBuffer !== uvConstantBuffer.buffer) record.gpuUvBuffer.destroy();
      if (record.gpuIndexBuffer) record.gpuIndexBuffer.destroy();
      if (record.gpuWireBuffer) record.gpuWireBuffer.destroy();

      meshes.delete(id);
    } };

    // kept, and uploaded when it can be
    meshes.set(id, { record, handle });

    if (ready) uploadMesh(record); else pendingMeshes.push(record);

    return handle;
  }

  // validate texture data before creating a record
  function validateTexture({ data, width, height }) {
    const isRaw = data instanceof Uint8Array || data instanceof Uint8ClampedArray;
    const isImage = !isRaw && data != null && typeof data.width === "number" && typeof data.height === "number";
    const w = isRaw ? width : (isImage ? data.width : (width ?? 1));
    const h = isRaw ? height : (isImage ? data.height : (height ?? 1));

    if (!Number.isInteger(w) || w <= 0) throw new Error("texture width must be a positive integer");
    if (!Number.isInteger(h) || h <= 0) throw new Error("texture height must be a positive integer");
    if (isRaw && (!data || data.length !== w * h * 4)) throw new Error("raw texture data must be RGBA with length width*height*4");

    return { w, h, isRaw, isImage };
  }

  // create a texture record and defer its upload until ready
  function createTexture({ data, width, height, filter, wrap } = {}) {
    // checked
    const { w, h, isRaw, isImage } = validateTexture({ data, width, height });

    // the record and its handle; disposing drops its bind groups
    const id = nextTextureId++;
    const record = { id, disposed: false, uploaded: false, desc: { data, width: w, height: h, filter, wrap, isRaw, isImage },
      width: w, height: h, gpuTexture: null, gpuTextureView: null, bindGroup: null };
    const handle = { id, width: w, height: h, dispose: () => {
      if (record.disposed) return;

      record.disposed = true;

      if (!record.uploaded || backendOptions.keepSources) {
        const d = record.desc?.data;
        if (d && typeof d.close === "function") d.close();
      }

      if (record.gpuTexture) record.gpuTexture.destroy();

      for (const k of overrideBindGroups.keys()) {
        const parts = k.split("|");
        if (parts[1] === String(id) || parts[2] === String(id)) overrideBindGroups.delete(k);
      }

      textures.delete(id);
    } };

    // kept, and uploaded when it can be
    textures.set(id, { record, handle });

    if (ready) uploadTexture(record); else pendingTextures.push(record);

    return handle;
  }

  // write packed instances into the instance set's GPU buffer, creating it on first use
  function uploadInstances(set) {
    if (!device || set.disposed) return;
    if (!set.buffer) set.buffer = device.createBuffer({ size: set.data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    if (set.count > 0) queue.writeBuffer(set.buffer, 0, set.data, 0, set.count * INSTANCE_FLOATS);
  }

  // create a reusable instance buffer of a fixed capacity
  function createInstances({ capacity = 1, ...desc } = {}) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new Error("instance capacity must be a positive integer");

    // the handle: update packs, and uploads once the device is up
    const id = nextInstancesId++;
    const set = { buffer: null, data: new Float32Array(capacity * INSTANCE_FLOATS), count: 0, disposed: false };
    const handle = {
      id,
      capacity,
      get count() { return set.count; },
      update(next = {}) {
        if (set.disposed) throw new Error("instances disposed");
        set.count = packInstances(next, capacity, set.data);
        if (ready) uploadInstances(set);
        return handle;
      },
      dispose() {
        if (set.disposed) return;
        set.disposed = true;
        if (set.buffer) set.buffer.destroy();
        instanceSets.delete(id);
      },
    };
    instanceSets.set(id, set);

    // filled at once when given data
    if (desc.matrices || desc.count != null) handle.update(desc);

    return handle;
  }

  // allocate a target's color and depth textures at its current size
  function allocateTarget(t) {
    if (!device || t.disposed) return;
    if (t.color) t.color.destroy();
    if (t.depth) t.depth.destroy();
    if (t.msColor) t.msColor.destroy();

    // a multisampled target draws into msColor and resolves into color, the texture everything samples
    t.gpuFormat = t.format === "rgba16f" ? "rgba16float" : format;
    t.color = device.createTexture({ size: [t.width, t.height, 1], format: t.gpuFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
    const size = [t.width, t.height, 1], usage = GPUTextureUsage.RENDER_ATTACHMENT;
    t.msColor = t.samples > 1 ? device.createTexture({ size, format: t.gpuFormat, sampleCount: t.samples, usage }) : null;
    t.depth = device.createTexture({ size, format: "depth24plus", sampleCount: t.samples, usage });
    t.record.gpuTexture = t.color;
    t.record.gpuTextureView = t.color.createView();
    t.record.uploaded = true;

    for (const k of overrideBindGroups.keys()) {
      const parts = k.split("|");
      if (parts[1] === String(t.textureId) || parts[2] === String(t.textureId)) overrideBindGroups.delete(k);
    }

    for (const mat of materials.values()) {
      if (mat.uploaded && (mat.texture?.id === t.textureId || mat.mask?.id === t.textureId)) rebuildMaterialBindGroup(mat);
    }
  }

  // allocate an offscreen color and depth target whose .texture works anywhere a texture does
  function createRenderTarget({ width, height, filter, format: targetFormat = "rgba8", samples = 1 } = {}) {
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) throw new Error("render target size must be positive integers");
    if (targetFormat !== "rgba8" && targetFormat !== "rgba16f") throw new TypeError("render target format must be \"rgba8\" or \"rgba16f\"");
    if (samples !== 1 && samples !== 4) throw new TypeError("render target samples must be 1 or 4");

    // a target and the texture it renders into
    const id = nextTargetId++;
    const textureId = nextTextureId++;
    const record = { id: textureId, disposed: false, uploaded: false, desc: { filter, wrap: "clamp" }, width, height, gpuTexture: null, gpuTextureView: null };
    const t = { id, textureId, record, width, height, format: targetFormat, samples, gpuFormat: null, color: null, msColor: null, depth: null, disposed: false };
    const handle = {
      id,
      get width() { return t.width; },
      get height() { return t.height; },
      format: targetFormat,
      samples,
      texture: null,
      resize(w, h) {
        if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) throw new Error("render target size must be positive integers");
        t.width = record.width = w; t.height = record.height = h;
        if (ready) allocateTarget(t);
        return handle;
      },

      dispose() {
        if (t.disposed) return;

        t.disposed = record.disposed = true;

        if (t.color) t.color.destroy();
        if (t.depth) t.depth.destroy();
        if (t.msColor) t.msColor.destroy();

        for (const k of overrideBindGroups.keys()) {
          const parts = k.split("|");
          if (parts[1] === String(textureId) || parts[2] === String(textureId)) overrideBindGroups.delete(k);
        }

        textures.delete(textureId);
        targets.delete(id);
      },
    };

    // the texture side, readable like any texture
    handle.texture = { id: textureId, target: true, get width() { return t.width; }, get height() { return t.height; }, dispose: () => handle.dispose() };
    textures.set(textureId, { record, handle: handle.texture });
    targets.set(id, t);

    // allocated now, or once the device is up
    if (ready) allocateTarget(t);

    return handle;
  }

  // the live target record for a handle, or null for the canvas
  function resolveTarget(handle) {
    if (handle == null) return null;
    const t = targets.get(handle.id);
    if (!t || t.disposed) throw new Error("render target not found or disposed");
    if (ready && !t.color) allocateTarget(t);
    return t;
  }

  // compile a fullscreen effect; wgsl defines fn effect(uv: vec2<f32>) -> vec4<f32> over source, sourceSampler and params
  function createEffect({ wgsl } = {}) {
    if (typeof wgsl !== "string" || !wgsl.includes("effect")) throw new Error("effect needs wgsl defining fn effect(uv: vec2<f32>) -> vec4<f32>");
    const id = nextEffectId++;
    const fx = { wgsl, pipelines: new Map(), disposed: false };
    effects.set(id, fx);
    return { id, dispose() { fx.disposed = true; effects.delete(id); } };
  }

  // build an effect's pipeline for a color format on first use -> GPURenderPipeline
  function effectPipeline(fx, colorFormat) {
    if (fx.pipelines.has(colorFormat)) return fx.pipelines.get(colorFormat);

    const module = device.createShaderModule({ code: SHADERS.EFFECT_PREFIX + fx.wgsl + SHADERS.EFFECT_SUFFIX });

    const pipeline = device.createRenderPipeline({
      layout: effectPipelineLayout,
      vertex: { module, entryPoint: "vs_effect" },
      fragment: { module, entryPoint: "fs_effect", targets: [{ format: colorFormat }] },
      primitive: { topology: "triangle-list" },
    });

    fx.pipelines.set(colorFormat, pipeline);
    return pipeline;
  }

  // draw an effect over a source texture into a target or the canvas
  function runEffect(effect, { source, inputs = [], data = null, target = null, params = [0, 0, 0, 0] } = {}) {
    // the effect, its source and target, checked
    const fx = effect?.id != null ? effects.get(effect.id) : null;
    if (!fx || fx.disposed) throw new Error("effect not found or disposed");

    const t = resolveTarget(target);
    const src = source?.id != null ? textures.get(source.id) : null;
    if (!src || src.record.disposed) throw new Error("effect source not found or disposed");
    if (t && source.id === t.textureId) throw new Error("an effect cannot read and write the same target");
    if (!Array.isArray(inputs) || inputs.length > 2) throw new TypeError("effect inputs must be an array of at most two textures");
    if (t?.samples > 1) throw new TypeError("an effect draws into a target of one sample");
    if (data != null && (!(data instanceof Float32Array) || data.length % 4 !== 0 || data.length > 4096)) {
      throw new TypeError("effect data must be a Float32Array of at most 1024 texels, four floats each");
    }

    const extra = inputs.map((input, i) => {
      const entry = input?.id != null ? textures.get(input.id) : null;
      if (!entry || entry.record.disposed) throw new Error("effect input " + i + " not found or disposed");
      if (t && input.id === t.textureId) throw new Error("an effect cannot read and write the same target");
      return entry;
    });
    if (disposed || !ready || deviceLost || !src.record.gpuTextureView || extra.some((e) => !e.record.gpuTextureView)) return false;

    // params and texel size, and the source bound
    const uniforms = new Float32Array([params[0] ?? 0, params[1] ?? 0, params[2] ?? 0, params[3] ?? 0, 1 / src.record.width, 1 / src.record.height, t ? -1 : 1, 0]);
    queue.writeBuffer(effectUniformBuffer, 0, uniforms);
    const dataView = effectDataView(data);

    const bindGroup = device.createBindGroup({
      layout: effectLayout,
      entries: [
        { binding: 0, resource: { buffer: effectUniformBuffer } },
        { binding: 1, resource: getSampler(src.record.desc?.filter, "clamp") },
        { binding: 2, resource: src.record.gpuTextureView },
        { binding: 3, resource: (extra[0] ?? src).record.gpuTextureView },
        { binding: 4, resource: (extra[1] ?? src).record.gpuTextureView },
        { binding: 5, resource: dataView },
      ],
    });

    // into the target, or the canvas
    let view;

    if (t) view = t.color.createView();
    else { lastFrame = context.getCurrentTexture(); view = lastFrame.createView(); }

    // one fullscreen triangle
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(effectPipeline(fx, t ? t.gpuFormat : format));
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    queue.submit([encoder.finish()]);

    return true;
  }

  // the data texture effects read, grown to a power of two that holds the run's data, which is written into it -> view
  function effectDataView(data) {
    const texels = data ? data.length / 4 : 0;

    if (!effectData.tex || effectData.texels < texels) {
      effectData.tex?.destroy();
      effectData.texels = Math.max(1, 2 ** Math.ceil(Math.log2(Math.max(1, texels))));
      effectData.tex = device.createTexture({ size: [effectData.texels, 1, 1], format: "rgba32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      effectData.view = effectData.tex.createView();
    }

    if (texels) queue.writeTexture({ texture: effectData.tex }, data, { bytesPerRow: texels * 16 }, [texels, 1, 1]);
    return effectData.view;
  }

  // clear the current color and depth attachments
  function clear() {}

  // resize the swap chain and depth attachment
  function resize(w, h) {
    const newW = Math.max(1, Math.round(w || 1));
    const newH = Math.max(1, Math.round(h || 1));
    const changed = (newW !== width || newH !== height);
    width = newW;
    height = newH;

    // the last frame belonged to the old swapchain; nothing is readable until the next render
    if (changed) lastFrame = null;

    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    if (ready && changed) recreateDepthTexture();
  }

  // lazily build a line-list index buffer for wireframe
  function getWireframeBuffer(rec) {
    if (rec.gpuWireBuffer) return rec;

    // each triangle as three lines
    const { positions, indices } = rec.desc;

    let wireIndices;

    if (indices) {
      wireIndices = indices instanceof Uint32Array ? new Uint32Array(indices.length * 2) : new Uint16Array(indices.length * 2);

      let wi = 0;

      for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2];
        wireIndices[wi++] = a; wireIndices[wi++] = b;
        wireIndices[wi++] = b; wireIndices[wi++] = c;
        wireIndices[wi++] = c; wireIndices[wi++] = a;
      }
    } else {
      const vc = positions.length / 3;
      const triCount = Math.floor(vc / 3);
      wireIndices = vc > 65535 ? new Uint32Array(triCount * 6) : new Uint16Array(triCount * 6);

      let wi = 0;

      for (let t = 0; t < triCount; t++) {
        const base = t * 3;
        wireIndices[wi++] = base; wireIndices[wi++] = base + 1;
        wireIndices[wi++] = base + 1; wireIndices[wi++] = base + 2;
        wireIndices[wi++] = base + 2; wireIndices[wi++] = base;
      }
    }

    // uploaded, padded to four bytes, kept on the record
    const alignedWireSize = (wireIndices.byteLength + 3) & ~3;
    const buf = device.createBuffer({ size: alignedWireSize, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });

    if (wireIndices.byteLength === alignedWireSize) {
      queue.writeBuffer(buf, 0, wireIndices);
    } else {
      const padded = new Uint8Array(alignedWireSize);
      padded.set(new Uint8Array(wireIndices.buffer, wireIndices.byteOffset, wireIndices.byteLength));
      queue.writeBuffer(buf, 0, padded);
    }

    rec.gpuWireBuffer = buf;
    rec.wireCount = wireIndices.length;
    rec.wireFormat = wireIndices instanceof Uint32Array ? "uint32" : "uint16";

    return rec;
  }

  // pack one draw's model matrix, shadow flag, color and skin base
  function packDrawSlot(allData, slot, model, receiveShadow, color, skinBase = -1) {
    const nm = computeNormalMatrix(model, NORMAL_SCRATCH);
    const off = slot * 64;
    allData.set(model, off);
    allData[off + 16] = nm[0]; allData[off + 17] = nm[1]; allData[off + 18] = nm[2]; allData[off + 19] = 0;
    allData[off + 20] = nm[3]; allData[off + 21] = nm[4]; allData[off + 22] = nm[5]; allData[off + 23] = 0;
    allData[off + 24] = nm[6]; allData[off + 25] = nm[7]; allData[off + 26] = nm[8]; allData[off + 27] = 0;
    allData[off + 28] = receiveShadow ? 1 : 0;
    allData[off + 32] = color[0] ?? 1;
    allData[off + 33] = color[1] ?? 1;
    allData[off + 34] = color[2] ?? 1;
    allData[off + 35] = color[3] ?? 1;
    allData[off + 36] = Math.max(0, skinBase);
    allData[off + 37] = skinBase >= 0 ? 1 : 0;
  }

  // gather this frame's skins into the joint buffer; returns the base joint per item (or -1)
  function gatherJoints(list) {
    // a base slot for each skinned item
    const bases = new Map();

    let total = 0;

    for (const item of list) {
      if (!item.skin || bases.has(item)) continue;

      const rec = meshes.get(item.mesh?.id)?.record;
      if (!rec?.skinned) continue;

      const count = Math.min(Math.floor(item.skin.length / 16), MAX_JOINTS);
      if (count === 0) continue;

      bases.set(item, total);

      total += count;
    }

    if (total === 0) return bases;

    // every palette packed into one buffer
    growJoints(total);

    if (jointScratch.length < total * 16) jointScratch = new Float32Array(jointCapacity * 16);

    for (const [item, base] of bases) {
      const count = Math.min(Math.floor(item.skin.length / 16), MAX_JOINTS);
      for (let k = 0; k < count * 16; k += 1) jointScratch[base * 16 + k] = item.skin[k];
    }

    queue.writeBuffer(jointBuffer, 0, jointScratch, 0, total * 16);

    return bases;
  }

  // upload frame uniforms and draw the shadow then main pass, to the canvas or options.target
  function render(drawList, camera, lights, options = {}) {
    const items = [...(drawList ?? [])];
    const validModes = VALID_MODES;

    for (const item of items) {
      const mat = item.material == null ? (ready ? materials.get(0) : null) : materials.get(item.material.id);
      if (item.material != null && (!mat || mat.disposed)) throw new Error("material not found or disposed");

      const m = item.mode ?? mat?.mode ?? "lit";
      if (!validModes.has(m)) throw new Error("invalid mode: " + m);
      if (item.mesh == null || item.mesh.id == null) throw new Error("mesh not found or disposed");

      const meshEntry = meshes.get(item.mesh.id);
      if (!meshEntry || meshEntry.record.disposed || (ready && !meshEntry.record.uploaded)) throw new Error("mesh not found or disposed");
      if (item.material != null && item.material.id == null) throw new Error("material not found or disposed");

      const texHandle = item.texture !== undefined ? item.texture : mat?.texture;
      const texEntry = texHandle == null ? (ready ? textures.get(0) : null) : (texHandle.id != null ? textures.get(texHandle.id) : null);
      if (texHandle != null
        && (!texEntry || texEntry.record.disposed
        || (ready && !texEntry.record.uploaded && !texEntry.handle?.target))) throw new Error("texture not found or disposed");

      const maskHandle = item.mask !== undefined ? item.mask : mat?.mask;
      const maskEntry = maskHandle == null ? null : (maskHandle.id != null ? textures.get(maskHandle.id) : null);
      if (maskHandle != null && (!maskEntry || maskEntry.record.disposed)) throw new Error("mask texture not found or disposed");

      resolveInstances(item);
    }

    const target = resolveTarget(options.target);

    if (target) {
      for (const item of items) {
        const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
        const tex = item.texture !== undefined ? item.texture : mat?.texture;
        const mask = item.mask !== undefined ? item.mask : mat?.mask;
        if (tex?.id === target.textureId || mask?.id === target.textureId) throw new Error("a render target cannot sample itself");
      }
    }

    if (disposed || !ready || deviceLost) return { drawCalls: 0, triangles: 0 };

    const L = lights || DEFAULT_LIGHTS;
    const sh = L.shadow;
    const shadowEnabled = !!(sh && sh.enabled) && SHADOW_SIZE > 0;
    const casters = Array.isArray(options.casters) ? options.casters : (L.shadowDrawList && Array.isArray(L.shadowDrawList)) ? L.shadowDrawList : items;

    CASTER_SLOTS.length = 0;

    if (shadowEnabled) {
      for (const item of casters) {
        const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
        if (!mat || mat.disposed || mat.castShadow === false || item.castShadow === false) continue;

        const mode = item.mode ?? mat.mode ?? "lit";
        if (mode === "skybox" || mode === "wireframe" || mode === "sprite") continue;
        if ((mat.alphaMode ?? "opaque") === "blend") continue;

        const meshEntry = item.mesh?.id != null ? meshes.get(item.mesh.id) : null;
        if (!meshEntry || meshEntry.record.disposed || !meshEntry.record.uploaded) continue;

        const instances = resolveInstances(item);
        if (instances.count === 0) continue;

        CASTER_SLOTS.push({ item, mat, rec: meshEntry.record, instances });
      }
    }

    const totalSlots = items.length + CASTER_SLOTS.length;

    if (totalSlots > drawCapacity) {
      const newCap = Math.max(totalSlots, drawCapacity * 2 || DRAW_CAPACITY);

      if (drawUniformBuffer) drawUniformBuffer.destroy();

      drawUniformBuffer = device.createBuffer({ size: newCap * DRAW_STRIDE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      drawCapacity = newCap;

      if (drawBindGroup) drawBindGroup = device.createBindGroup({
        layout: bindGroupLayoutDraw,
        entries: [
          { binding: 0, resource: { buffer: drawUniformBuffer, size: DRAW_STRIDE } },
        ],
      });
    }

    if (width !== canvas.width || height !== canvas.height) {
      width = Math.max(1, canvas.width || 1);
      height = Math.max(1, canvas.height || 1);
      recreateDepthTexture();
    }

    const proj = camera?.projectionMatrix ?? IDENTITY;
    if (target) { mat4Multiply(FLIP_Y, proj, FLIP_SCRATCH); mat4Multiply(FIXUP, FLIP_SCRATCH, PROJ_SCRATCH); }
    else mat4Multiply(FIXUP, proj, PROJ_SCRATCH);
    const view = camera?.renderViewMatrix ?? camera?.viewMatrix ?? IDENTITY;

    let lightViewProj = IDENTITY;

    if (shadowEnabled) {
      const dir = sh.direction || [0, -1, 0];
      const size = sh.size ?? 25;
      const near = sh.near ?? -size * 2;
      const far = sh.far ?? size * 2;
      const up = Math.abs(dir[1]) > 0.99 ? [0, 0, -1] : [0, 1, 0];
      const camPos = camera && (camera.renderPosition || camera.position);
      shadowAnchor(camera, camPos, size, SHADOW_ANCHOR);

      // the light view sits at the anchor, so near/far are a depth range around it (negative near is behind)
      SHADOW_EYE[0] = SHADOW_ANCHOR[0] + dir[0];
      SHADOW_EYE[1] = SHADOW_ANCHOR[1] + dir[1];
      SHADOW_EYE[2] = SHADOW_ANCHOR[2] + dir[2];
      mat4LookAt(SHADOW_ANCHOR, SHADOW_EYE, up, SHADOW_VIEW);

      const texel = (2 * size) / SHADOW_SIZE;
      SHADOW_VIEW[12] = Math.round(SHADOW_VIEW[12] / texel) * texel;
      SHADOW_VIEW[13] = Math.round(SHADOW_VIEW[13] / texel) * texel;

      mat4Orthographic(-size, size, -size, size, near, far, SHADOW_PROJ);
      mat4Multiply(SHADOW_PROJ, SHADOW_VIEW, SHADOW_LVP_TMP);
      mat4Multiply(FIXUP, SHADOW_LVP_TMP, SHADOW_LVP);

      lightViewProj = SHADOW_LVP;
    }

    FRAME_SCRATCH.set(PROJ_SCRATCH, 0);
    FRAME_SCRATCH.set(view, 16);
    FRAME_SCRATCH.set(lightViewProj, 32);

    const camPos = camera && (camera.renderPosition || camera.position);

    if (camPos) {
      FRAME_SCRATCH[48] = camPos[0]; FRAME_SCRATCH[49] = camPos[1]; FRAME_SCRATCH[50] = camPos[2]; FRAME_SCRATCH[51] = 1;
    } else {
      FRAME_SCRATCH[48] = 0; FRAME_SCRATCH[49] = 0; FRAME_SCRATCH[50] = 0; FRAME_SCRATCH[51] = 1;
    }

    queue.writeBuffer(frameUniformBuffer, 0, FRAME_SCRATCH);

    const amb = L.ambient || DEFAULT_LIGHTS.ambient;
    const dir = L.directional || DEFAULT_LIGHTS.directional;
    const pc = Math.min(L.pointCount ?? 0, 16);
    const sc = Math.min(L.spotCount ?? 0, 16);
    lightUniformF32.set(amb, 0);
    lightUniformF32.set(dir.subarray(0, 4), 4);
    lightUniformF32.set(dir.subarray(4, 8), 8);
    lightUniformI32[12] = pc;
    lightUniformI32[13] = sc;
    lightUniformI32[14] = shadowEnabled ? 1 : 0;
    queue.writeBuffer(lightUniformBuffer, 0, lightUniformF32.buffer);

    if (pc > 0 && L.points) queue.writeBuffer(pointLightBuffer, 0, L.points.subarray(0, pc * 8));
    if (sc > 0 && L.spots) queue.writeBuffer(spotLightBuffer, 0, L.spots.subarray(0, sc * 16));

    const skinBases = gatherJoints([...items, ...CASTER_SLOTS.map((c) => c.item)]);
    const needed = totalSlots * 64;

    if (ALLDATA_SCRATCH.length < needed) ALLDATA_SCRATCH = new Float32Array(Math.max(needed, ALLDATA_SCRATCH.length * 2 || 64));

    const allData = ALLDATA_SCRATCH;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
      packDrawSlot(allData, i, item.modelMatrix ?? IDENTITY, mat?.receiveShadow !== false && item.receiveShadow !== false,
        rgbaOf(item.color ?? mat?.color), skinBases.get(item) ?? -1);
    }

    for (let i = 0; i < CASTER_SLOTS.length; i++) {
      packDrawSlot(allData, items.length + i, CASTER_SLOTS[i].item.modelMatrix ?? IDENTITY, false,
        rgbaOf(CASTER_SLOTS[i].item.color ?? CASTER_SLOTS[i].mat?.color), skinBases.get(CASTER_SLOTS[i].item) ?? -1);
    }

    if (totalSlots > 0) queue.writeBuffer(drawUniformBuffer, 0, allData, 0, needed);

    const encoder = device.createCommandEncoder();

    let frameBg = frameBindGroup;

    if (shadowEnabled) {
      const shadowPass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: shadowDepthTexture.createView(),
          depthClearValue: 1,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
      });
      shadowPass.setBindGroup(0, shadowFrameBindGroup);

      for (let i = 0; i < CASTER_SLOTS.length; i++) {
        const { item, mat, rec, instances } = CASTER_SLOTS[i];
        shadowPass.setPipeline(getShadowPipeline(maskOf(rec), mat.doubleSided ?? false));
        bindVertices(shadowPass, rec, instances.buffer);
        shadowPass.setBindGroup(1, getItemBindGroup(mat, item.texture, item.mask));
        shadowPass.setBindGroup(2, drawBindGroup, [(items.length + i) * DRAW_STRIDE]);

        if (rec.indexed) {
          shadowPass.setIndexBuffer(rec.gpuIndexBuffer, indicesType(rec.desc.indices));
          shadowPass.drawIndexed(rec.count, instances.count);
        } else {
          shadowPass.draw(rec.count, instances.count);
        }
      }

      shadowPass.end();
    }

    const surfaceWidth = target ? target.width : width, surfaceHeight = target ? target.height : height;
    const aoOn = !!aoSettings && options.ambientOcclusion !== false;

    // bounce light needs the sun's shadow box and some sun to bounce
    const sunIntensity = dir[3];
    const bounceOn = !!bounceSettings && options.bounceLight !== false && shadowEnabled && sunIntensity > 0 && CASTER_SLOTS.length > 0;
    const bounce = bounceOn ? { view, lightViewProj, size: sh.size ?? 25, sun: [dir[4] * sunIntensity, dir[5] * sunIntensity, dir[6] * sunIntensity, 0] } : null;

    if (camera && (aoOn || bounceOn) && surfaceWidth > 0 && surfaceHeight > 0) {
      const set = ensureGpuAo(surfaceWidth, surfaceHeight);
      encodeOcclusion(encoder, set, items, !!target, aoOn, bounce);
      frameBg = frameGroupFor(set);
    }

    let colorView, depthView;

    let resolveView;

    if (target) {
      colorView = (target.msColor ?? target.color).createView();
      resolveView = target.msColor ? target.color.createView() : undefined;
      depthView = target.depth.createView();
    } else {
      lastFrame = context.getCurrentTexture();
      colorView = canvasColor.createView();
      resolveView = lastFrame.createView();
      depthView = depthTexture.createView();
    }

    const cc = options.clearColor ?? [0, 0, 0, 1];
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: colorView, resolveTarget: resolveView, clearValue: { r: cc[0], g: cc[1], b: cc[2], a: cc[3] ?? 1 },
        loadOp: "clear", storeOp: "store" }],
      depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "store" },
    });

    pass.setBindGroup(0, frameBg);

    let drawCalls = 0;
    let triangles = 0;
    let idx = 0;

    for (const item of items) {
      const meshEntry = item.mesh?.id != null ? meshes.get(item.mesh.id) : null;
      if (!meshEntry || meshEntry.record.disposed || !meshEntry.record.uploaded) throw new Error("mesh not found or disposed");

      const rec = meshEntry.record;
      const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
      const mode = item.mode ?? mat?.mode ?? "lit";
      const instances = resolveInstances(item);
      const slot = idx++;

      if (instances.count === 0) continue;

      const samples = target ? target.samples : CANVAS_SAMPLES;
      pass.setPipeline(getPipeline(mode, maskOf(rec), mat?.doubleSided ?? false, mat?.alphaMode ?? "opaque", !!target, target?.gpuFormat, samples));
      bindVertices(pass, rec, instances.buffer);
      pass.setBindGroup(1, getItemBindGroup(mat, item.texture, item.mask));
      pass.setBindGroup(2, drawBindGroup, [slot * DRAW_STRIDE]);

      if (mode === "wireframe") {
        getWireframeBuffer(rec);
        pass.setIndexBuffer(rec.gpuWireBuffer, rec.wireFormat);
        pass.drawIndexed(rec.wireCount, instances.count);
      } else if (rec.indexed) {
        pass.setIndexBuffer(rec.gpuIndexBuffer, indicesType(rec.desc.indices));
        pass.drawIndexed(rec.count, instances.count);
      } else {
        pass.draw(rec.count, instances.count);
      }

      drawCalls++;
      triangles += ((item.mesh.count / 3) | 0) * instances.count;
    }

    pass.end();
    queue.submit([encoder.finish()]);

    return { drawCalls, triangles };
  }

  // pick the index format for a typed index array
  function indicesType(indices) {
    return indices instanceof Uint32Array ? "uint32" : "uint16";
  }

  // resize the shadow map; 0 turns shadows off
  function setShadowMapSize(size) {
    const next = shadowSizeOf(size);
    if (next === SHADOW_SIZE) return;

    SHADOW_SIZE = next;

    if (!ready || disposed || deviceLost || !shadowDepthTexture) return;

    shadowDepthTexture.destroy();
    shadowDepthTexture = device.createTexture({ size: [Math.max(1, SHADOW_SIZE), Math.max(1, SHADOW_SIZE), 1],
      format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });

    buildFrameBindGroups();
  }

  // go inert after device loss: nothing runs or is destroyed, so the renderer can rebuild on a fresh device
  function detach() {
    if (readyResolve) { readyResolve(false); readyResolve = null; }
    disposed = true;
  }

  // release GPU resources and stop further draws
  function dispose() {
    if (readyResolve) { readyResolve(false); readyResolve = null; }
    if (disposed) return;
    disposed = true;
    release();
  }

  // destroy every GPU object this backend made; safe to run again, since destroy and handle disposal are idempotent
  function release() {
    // what waited for the device
    pendingMeshes.length = 0;

    for (const r of pendingTextures) {
      const d = r.desc?.data;
      if (d && typeof d.close === "function" && !r.uploaded) d.close();
    }

    pendingTextures.length = 0;

    // caches
    pipelines.clear();
    samplers.clear();
    overrideBindGroups.clear();

    // meshes, targets, instances and effects
    for (const entry of meshes.values()) entry.handle.dispose();

    meshes.clear();

    for (const t of [...targets.values()]) textures.get(t.textureId)?.handle.dispose();
    for (const set of instanceSets.values()) if (set.buffer) set.buffer.destroy();

    instanceSets.clear();
    effects.clear();

    // shared buffers, textures and materials
    for (const b of [constants.joints, constants.weights, constants.instance, jointBuffer, effectUniformBuffer, dummyDepthTexture]) if (b) b.destroy();

    for (const entry of textures.values()) {
      if (entry.record.isDefault) {
        if (entry.record.gpuTexture) entry.record.gpuTexture.destroy();
      } else if (entry.handle) {
        entry.handle.dispose();
      }
    }

    textures.clear();

    for (const mat of materials.values()) {
      if (mat && typeof mat.dispose === "function") mat.dispose();
    }

    materials.clear();

    pendingMaterials.length = 0;

    // frame resources, the context, and the device if it is ours
    if (depthTexture) depthTexture.destroy();
    if (canvasColor) canvasColor.destroy();
    if (shadowDepthTexture) shadowDepthTexture.destroy();
    if (gpuAo) { for (const set of gpuAo.sets.values()) freeGpuAoSet(set); for (const t of [gpuAo.uniforms,
      gpuAo.rsmAlbedo, gpuAo.rsmNormal, gpuAo.rsmDepth]) t.destroy(); gpuAo = null; }
    if (neutralIndirect) neutralIndirect.destroy();
    if (frameUniformBuffer) frameUniformBuffer.destroy();
    if (lightUniformBuffer) lightUniformBuffer.destroy();
    if (pointLightBuffer) pointLightBuffer.destroy();
    if (spotLightBuffer) spotLightBuffer.destroy();
    if (drawUniformBuffer) drawUniformBuffer.destroy();
    if (normalConstantBuffer.buffer) normalConstantBuffer.buffer.destroy();
    if (uvConstantBuffer.buffer) uvConstantBuffer.buffer.destroy();
    if (context && typeof context.unconfigure === "function") context.unconfigure();
    if (ownsDevice && device && typeof device.destroy === "function") device.destroy();
  }

  // return backend handle counts and readiness
  function stats() {
    return { backend: "webgpu", canvasClaimed: context != null, meshes: meshes.size, textures: textures.size,
      materials: materials.size, instances: instanceSets.size, targets: targets.size, effects: effects.size, ready,
      error: initError, software, shadowMapSize: SHADOW_SIZE, ambientOcclusion: aoSettings ? { ...aoSettings } : false,
      bounceLight: bounceSettings ? { ...bounceSettings } : false, occlusionSizes: gpuAo ? gpuAo.sets.size : 0 };
  }

  // report whether a texture handle is usable yet
  function textureReady(texture) {
    if (disposed || deviceLost || !ready) return false;
    if (texture == null) return true;
    const entry = texture.id != null ? textures.get(texture.id) : null;
    return !!entry && !!entry.record.uploaded && !entry.record.disposed;
  }

  // cancel a boot in progress and release anything already allocated
  function abandon() {
    if (!disposed) dispose();
  }

  // one ieee half float, decoded -> number
  function halfToFloat(h) {
    const e = (h >> 10) & 31, m = h & 1023, sign = h & 32768 ? -1 : 1;
    if (e === 0) return sign * m * 2 ** -24;
    if (e === 31) return m ? NaN : sign * Infinity;
    return sign * (1 + m / 1024) * 2 ** (e - 15);
  }

  // copy the last rendered frame into rgba rows, top-down; call in the same task as render
  function readPixels(target = null) {
    // the frame or target to read
    const t = resolveTarget(target);
    const source = t ? t.color : lastFrame;
    if (disposed || !source || !device) return Promise.resolve(null);

    // copied into a buffer with rows padded to 256 bytes
    const width = source.width;
    const height = source.height;
    const half = t?.gpuFormat === "rgba16float";
    const texel = half ? 8 : 4;
    const bytesPerRow = Math.ceil(width * texel / 256) * 256;
    const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: source }, { buffer, bytesPerRow, rowsPerImage: height }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);

    // mapped, unpadded, and turned to rgba top-down
    const bgra = format === "bgra8unorm" || format === "bgra8unorm-srgb";

    return buffer.mapAsync(GPUMapMode.READ).then(() => {
      const mapped = buffer.getMappedRange();
      const src = new Uint8Array(mapped);
      const halves = half ? new Uint16Array(mapped) : null;
      const pixels = new Uint8Array(width * height * 4);

      for (let y = 0; y < height; y += 1) {
        const row = t ? height - 1 - y : y;
        for (let x = 0; x < width; x += 1) {
          const d = (y * width + x) * 4;

          // a float target: four halves per texel, clamped to bytes like the canvas would show them
          if (half) {
            const h = (row * bytesPerRow + x * 8) / 2;
            for (let c = 0; c < 4; c++) pixels[d + c] = Math.round(Math.min(1, Math.max(0, halfToFloat(halves[h + c]))) * 255);
            continue;
          }

          const s = row * bytesPerRow + x * 4;
          pixels[d] = src[s + (bgra ? 2 : 0)];
          pixels[d + 1] = src[s + 1];
          pixels[d + 2] = src[s + (bgra ? 0 : 2)];
          pixels[d + 3] = src[s + 3];
        }
      }

      buffer.unmap();
      buffer.destroy();

      return { width, height, pixels };
    });
  }

  const api = {
    clear,                                        // no-op; the render pass clears the surface
    createMesh,                                   // create a mesh handle (upload deferred until ready)
    createTexture,                                // create a texture handle (upload deferred until ready)
    createMaterial,                               // create a material handle
    render,                                       // draw one frame
    textureReady,                                 // report deferred texture upload readiness
    abandon,                                      // cancel boot and release resources
    detach,                                       // go inert after device loss without destroying or closing anything
    setShadowMapSize,                             // resize the shadow map, 0 for none
    setAmbientOcclusion,                          // turn ambient occlusion on, off or retune it
    setBounceLight,                               // turn sun bounce light on, off or retune it
    createInstances,                              // allocate a per-instance buffer for instanced draws
    createRenderTarget,                           // allocate an offscreen color and depth target
    createEffect,                                 // register a fullscreen post effect
    runEffect,                                    // draw an effect from a texture into a target or the canvas
    readPixels,                                   // read the last frame or a target back as rgba
    dispose,                                      // release GPU resources
    resize: (w, h, ratio) => resize(w, h, ratio), // resize the swap chain and depth target
    stats,                                        // return backend metrics
    ready: readyPromise,                          // resolves when the device is usable
  };

  resize(width || (typeof window !== "undefined" ? window.innerWidth : 1), height || (typeof window !== "undefined" ? window.innerHeight : 1), 1);

  return api;

}