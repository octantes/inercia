// webgl2 is the primary GPU adapter for the renderer
// owns programs, buffers, textures, and context recovery
// exposes the same handle surface as the 2d and WebGPU adapters

// CONTRACT: createWebGL2Backend(canvas, backendOptions?) -> { clear, setShadowMapSize, setAmbientOcclusion,
//   setBounceLight, createMesh, createTexture, createMaterial, createInstances, createRenderTarget, createEffect,
//   runEffect, render, textureReady, abandon, readPixels, dispose, resize, stats, ready }

// INVARIANTS
// shader compile/link errors throw before the adapter is returned
// resize reapplies the canvas transform after changing the drawing buffer
// context loss is reported once through backendOptions.onLost and makes draws no-ops
// textureReady is false for unknown, disposed, or lost textures
// dispose idempotently deletes programs, buffers, and textures
// every draw is instanced: one without instances uses a default (identity, white tint, full uv and mask rects)
// render targets keep row 0 at the image bottom, so a target texture samples upright like any uploaded texture
// a target is rgba8 or rgba16f; rgba16f holds values past 1 and needs EXT_color_buffer_float, else creation throws
// a target of 4 samples draws multisampled and resolves into its texture after each render; effects draw into 1 sample
// an effect binds its source at unit 0 and up to two inputs at units 1 and 2; a missing input rebinds the source
// an effect's data goes to unit 3 as an rgba32f row; a run without data leaves the row as it was
// a skinned mesh drawn without item.skin renders its bind pose
// sun bounce draws the casters' albedo and normals into a 512 light map from the shadow's view
// the occlusion pass then gathers one bounce per pixel; it needs a shadow-casting sun, and bounceLight false skips it
// occlusion is a depth and normal prepass, an occlusion pass and a depth-aware blur, all at full size
// it darkens only ambient light, keeps targets for three sizes, and is skipped without a camera or when off

import { SHADERS } from "./glslsrc.js";
import { VALID_MODES, IDENTITY, DEFAULT_LIGHTS, INSTANCE_FLOATS, INSTANCE_BYTES,
  DEFAULT_INSTANCE, MAX_JOINTS, packInstances, skinAttributes, mat4Multiply, mat4Orthographic,
  mat4LookAt, mat4Invert, shadowSizeOf, shadowAnchor, rgbaOf, aoSettingsOf, bounceSettingsOf, AO_KERNEL
} from "./common.js";

// create the WebGL2 adapter and compile its programs
export function createWebGL2Backend(canvas, backendOptions = {}) {

  const gl = canvas.getContext("webgl2", { antialias: true });    // the canvas draws multisampled, as the webgpu one
  if (!gl) throw new Error("webgl2 context unavailable");

  let lost = false;

  // report context loss once and notify the renderer
  function onContextLost(e) {
    if (typeof e.preventDefault === "function") e.preventDefault();
    if (lost) return;
    lost = true;
    if (typeof backendOptions.onLost === "function") backendOptions.onLost(new Error("webgl2 context lost"));
  }

  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

  if (typeof canvas.addEventListener === "function") {
    canvas.addEventListener("webglcontextlost", onContextLost);
  }

  const vsSource = SHADERS.vsSource;

  const fsSource = SHADERS.fsSource;

  // compile one shader stage and throw on compile errors
  function compileShader(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error("Shader compile error: " + log);
    }

    return shader;
  }

  const vs = compileShader(gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    gl.deleteProgram(program);
    throw new Error("Program link error: " + log);
  }

  // main program uniforms: camera and model
  const uProjection = gl.getUniformLocation(program, "uProjection");
  const uView = gl.getUniformLocation(program, "uView");
  const uModel = gl.getUniformLocation(program, "uModel");

  // material colour and texture
  const uColor = gl.getUniformLocation(program, "uColor");
  const uEmissive = gl.getUniformLocation(program, "uEmissive");
  const uTexture = gl.getUniformLocation(program, "uTexture");

  // lights
  const uAmbient = gl.getUniformLocation(program, "uAmbient");
  const uDirDir = gl.getUniformLocation(program, "uDirDir");
  const uDirColor = gl.getUniformLocation(program, "uDirColor");
  const uPointCount = gl.getUniformLocation(program, "uPointCount");
  const uPointPosRange = gl.getUniformLocation(program, "uPointPosRange");
  const uPointColorInt = gl.getUniformLocation(program, "uPointColorInt");
  const uSpotCount = gl.getUniformLocation(program, "uSpotCount");
  const uSpotPosRange = gl.getUniformLocation(program, "uSpotPosRange");
  const uSpotDirInner = gl.getUniformLocation(program, "uSpotDirInner");
  const uSpotColorInt = gl.getUniformLocation(program, "uSpotColorInt");
  const uSpotOuter = gl.getUniformLocation(program, "uSpotOuter");

  // shading mode, surface and alpha
  const uMode = gl.getUniformLocation(program, "uMode");
  const uMetallic = gl.getUniformLocation(program, "uMetallic");
  const uRoughness = gl.getUniformLocation(program, "uRoughness");
  const uCameraPos = gl.getUniformLocation(program, "uCameraPos");
  const uAlphaMode = gl.getUniformLocation(program, "uAlphaMode");
  const uAlphaCutoff = gl.getUniformLocation(program, "uAlphaCutoff");

  // shadows
  const uLightViewProj = gl.getUniformLocation(program, "uLightViewProj");
  const uShadowMap = gl.getUniformLocation(program, "uShadowMap");
  const uHasShadow = gl.getUniformLocation(program, "uHasShadow");
  const uReceiveShadow = gl.getUniformLocation(program, "uReceiveShadow");

  // matte, skin and indirect light
  const uMask = gl.getUniformLocation(program, "uMask");
  const uSkinned = gl.getUniformLocation(program, "uSkinned");
  const uJoints = gl.getUniformLocation(program, "uJoints");
  const uAO = gl.getUniformLocation(program, "uAO");
  const uScreenTexel = gl.getUniformLocation(program, "uScreenTexel");

  const shadowVsSource = SHADERS.shadowVsSource;
  const shadowFsSource = SHADERS.shadowFsSource;
  const shadowVs = compileShader(gl.VERTEX_SHADER, shadowVsSource);
  const shadowFs = compileShader(gl.FRAGMENT_SHADER, shadowFsSource);
  const shadowProgram = gl.createProgram();
  gl.attachShader(shadowProgram, shadowVs);
  gl.attachShader(shadowProgram, shadowFs);
  gl.linkProgram(shadowProgram);

  if (!gl.getProgramParameter(shadowProgram, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(shadowProgram);
    throw new Error("Shadow program link error: " + log);
  }

  // shadow program uniforms
  const uShadowLVP = gl.getUniformLocation(shadowProgram, "uLightViewProj");
  const uShadowModel = gl.getUniformLocation(shadowProgram, "uModel");
  const uShadowTexture = gl.getUniformLocation(shadowProgram, "uTexture");
  const uShadowColor = gl.getUniformLocation(shadowProgram, "uColor");
  const uShadowAlphaMode = gl.getUniformLocation(shadowProgram, "uAlphaMode");
  const uShadowAlphaCutoff = gl.getUniformLocation(shadowProgram, "uAlphaCutoff");
  const uShadowMask = gl.getUniformLocation(shadowProgram, "uMask");
  const uShadowSkinned = gl.getUniformLocation(shadowProgram, "uSkinned");
  const uShadowJoints = gl.getUniformLocation(shadowProgram, "uJoints");

  // resources by handle id, and the next id of each kind
  const instanceSets = new Map();
  const targets = new Map();
  const effects = new Map();
  const effectVao = gl.createVertexArray();
  const effectData = { tex: null };             // the data texture effects read as uData, made on first use
  const defaultInstanceBuf = gl.createBuffer();

  let nextInstancesId = 1;
  let nextTargetId = 1;
  let nextEffectId = 1;
  gl.bindBuffer(gl.ARRAY_BUFFER, defaultInstanceBuf);
  gl.bufferData(gl.ARRAY_BUFFER, DEFAULT_INSTANCE, gl.STATIC_DRAW);

  const jointTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, jointTexture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, MAX_JOINTS * 4, 1, 0, gl.RGBA, gl.FLOAT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  // point instance attributes 3..9 at a buffer, one step per instance, on the bound vertex array
  function bindInstanceAttributes(buffer) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);

    const sizes = [4, 4, 4, 4, 4, 4, 4];

    for (let i = 0; i < sizes.length; i += 1) {
      gl.enableVertexAttribArray(3 + i);
      gl.vertexAttribPointer(3 + i, sizes[i], gl.FLOAT, false, INSTANCE_BYTES, i * 16);
      gl.vertexAttribDivisor(3 + i, 1);
    }
  }

  // resolve a draw item's instances to a buffer and count, throwing on stale handles
  function resolveInstances(item) {
    if (item.instances == null) return { buffer: defaultInstanceBuf, count: 1 };
    const set = instanceSets.get(item.instances.id);
    if (!set || set.disposed) throw new Error("instances not found or disposed");
    return { buffer: set.buffer, count: set.count };
  }

  // upload joint matrices for one skinned draw; returns whether skinning applies
  function bindSkin(rec, skin) {
    if (!rec.skinned || !skin) return false;

    const count = Math.min(Math.floor(skin.length / 16), MAX_JOINTS);
    if (count === 0) return false;

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, jointTexture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, count * 4, 1, gl.RGBA, gl.FLOAT,
      skin instanceof Float32Array ? skin.subarray(0, count * 16) : new Float32Array(skin).subarray(0, count * 16));
    gl.activeTexture(gl.TEXTURE0);

    return true;
  }

  // create a reusable instance buffer of a fixed capacity
  function createInstances({ capacity = 1, ...desc } = {}) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new Error("instance capacity must be a positive integer");

    // a dynamic buffer sized for capacity
    const id = nextInstancesId++;
    const data = new Float32Array(capacity * INSTANCE_FLOATS);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);

    // the handle: update packs and uploads
    const set = { buffer, data, count: 0, disposed: false };
    const handle = {
      id,
      capacity,
      get count() { return set.count; },
      update(next = {}) {
        if (set.disposed) throw new Error("instances disposed");

        set.count = packInstances(next, capacity, data);

        if (set.count > 0 && !lost) {
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.subarray(0, set.count * INSTANCE_FLOATS));
        }

        return handle;
      },
      dispose() {
        if (set.disposed) return;
        set.disposed = true;
        gl.deleteBuffer(buffer);
        instanceSets.delete(id);
      },
    };
    instanceSets.set(id, set);

    // filled at once when given data
    if (desc.matrices || desc.count != null) handle.update(desc);

    return handle;
  }

  const meshes = new Map();
  const textures = new Map();
  const materials = new Map();

  let nextMeshId = 0;
  let nextTextureId = 1;
  let nextMaterialId = 1;

  // light uniforms, packed every frame
  const pointPosRange = new Float32Array(16 * 4);
  const pointColorInt = new Float32Array(16 * 4);
  const spotPosRange = new Float32Array(16 * 4);
  const spotDirInner = new Float32Array(16 * 4);
  const spotColorInt = new Float32Array(16 * 4);
  const spotOuter = new Float32Array(16 * 4);

  // shadow scratch, reused every frame
  const SHADOW_ANCHOR = [0, 0, 0];
  const SHADOW_EYE = [0, 0, 0];
  const SHADOW_VIEW = new Float32Array(16);
  const SHADOW_PROJ = new Float32Array(16);
  const SHADOW_LVP = new Float32Array(16);

  const defaultTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, defaultTexture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  textures.set(0, { record: { glTex: defaultTexture, width: 1, height: 1, disposed: false, isDefault: true }, handle: null });

  // a software rasterizer (swiftshader, llvmpipe, microsoft basic render) names itself in the renderer string
  const software = (() => {
    try {
      const info = gl.getExtension?.("WEBGL_debug_renderer_info");
      const name = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter?.(gl.RENDERER);
      return typeof name === "string" && /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
    } catch { return false; }
  })();

  let SHADOW_SIZE = shadowSizeOf(backendOptions.shadowMapSize ?? 2048);
  let shadowTexture = null;
  let shadowFbo = null;

  if (typeof gl.createTexture === "function" && typeof gl.createFramebuffer === "function") {
    shadowTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, shadowTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, Math.max(1, SHADOW_SIZE), Math.max(1, SHADOW_SIZE), 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);

    // linear on a compare texture is hardware 2x2 pcf, so each of the 9 taps is already a soft edge
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (typeof gl.texParameteri === "function") {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, (gl.COMPARE_REF_TO_TEXTURE ?? 0));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, (gl.LEQUAL ?? 0));
    }

    shadowFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadowTexture, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  let fallbackDepth = null;

  if (typeof gl.createTexture === "function") {
    fallbackDepth = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, fallbackDepth);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, 1, 1, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, new Uint32Array([0xffffffff]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (typeof gl.texParameteri === "function") {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, (gl.COMPARE_REF_TO_TEXTURE ?? 0));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, (gl.LEQUAL ?? 0));
    }
  }

  // fill material defaults and validate the mode
  function normalizeMaterial(desc = {}) {
    // mode, alpha, colour and textures, checked
    const mode = desc.mode ?? "lit";
    if (!VALID_MODES.has(mode)) throw new Error("invalid mode: " + mode);

    const alphaMode = desc.alphaMode ?? "opaque";
    if (!["opaque", "mask", "blend"].includes(alphaMode)) throw new Error("invalid alphaMode: " + alphaMode);

    const color = Array.isArray(desc.color) ? [desc.color[0] ?? 1, desc.color[1] ?? 1, desc.color[2] ?? 1, desc.color[3] ?? 1] : [1, 1, 1, 1];
    const texture = desc.texture ?? null;
    if (texture != null && (texture.id == null || !textures.has(texture.id))) throw new Error("texture not found");

    const mask = desc.mask ?? null;
    if (mask != null && (mask.id == null || !textures.has(mask.id))) throw new Error("mask texture not found");

    // the material, patched in place by update
    const handle = {
      id: null,
      mode,
      color,
      texture,
      mask,
      metallic: typeof desc.metallic === "number" ? desc.metallic : 0,
      roughness: typeof desc.roughness === "number" ? desc.roughness : 1,
      emissive: Array.isArray(desc.emissive) ? [desc.emissive[0] ?? 0, desc.emissive[1] ?? 0, desc.emissive[2] ?? 0] : [0, 0, 0],
      alphaMode,
      alphaCutoff: typeof desc.alphaCutoff === "number" ? desc.alphaCutoff : 0.5,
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
          if (patch.texture != null && !textures.has(patch.texture.id)) throw new Error("texture not found");
          this.texture = patch.texture;
        }

        if (patch.mask !== undefined) {
          if (patch.mask != null && !textures.has(patch.mask.id)) throw new Error("mask texture not found");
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

      dispose() {
        if (this.disposed) return;
        this.disposed = true;
        materials.delete(this.id);
      },
    };

    return handle;
  }

  // build a material handle with update and dispose
  function createMaterialHandle(id, desc) {
    const h = normalizeMaterial(desc);
    h.id = id;
    return h;
  }

  // create a material handle from a description
  function createMaterial(desc = {}) {
    const id = nextMaterialId++;
    const handle = createMaterialHandle(id, desc);
    materials.set(id, handle);
    return handle;
  }

  const defaultMaterialHandle = createMaterialHandle(0, {
    mode: "lit", color: [1, 1, 1, 1], texture: null,
    metallic: 0, roughness: 1, emissive: [0, 0, 0],
    alphaMode: "opaque", alphaCutoff: 0.5, doubleSided: false,
  });
  materials.set(0, defaultMaterialHandle);

  // validate geometry and upload a mesh
  function createMesh({ positions, normals, uvs, indices, joints, weights }) {
    // attributes, checked
    if (!(positions instanceof Float32Array) || positions.length === 0 || positions.length % 3 !== 0) {
      throw new Error("positions must be a non-empty Float32Array with length % 3 === 0");
    }

    const vertexCount = positions.length / 3;
    if (normals && normals.length !== vertexCount * 3) throw new Error("normals length mismatch");
    if (uvs && uvs.length !== vertexCount * 2) throw new Error("uvs length mismatch");
    if (indices && !(indices instanceof Uint16Array || indices instanceof Uint32Array)) throw new Error("indices must be Uint16Array or Uint32Array");
    if (indices && indices.length === 0) throw new Error("indices must be non-empty");
    if (indices && indices.length % 3 !== 0) throw new Error("indices length must be divisible by 3");

    const skin = skinAttributes(joints, weights, vertexCount);

    // one vertex array: positions, then normals and uvs or constant defaults
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const buffers = [];

    let posBuf = null;
    let normalBuf = null;
    let uvBuf = null;
    posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    buffers.push(posBuf);

    if (normals) {
      normalBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, normalBuf);
      gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
      buffers.push(normalBuf);
    } else {
      gl.disableVertexAttribArray(1);
      gl.vertexAttrib3f(1, 0, 1, 0);
    }

    if (uvs) {
      uvBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
      buffers.push(uvBuf);
    } else {
      gl.disableVertexAttribArray(2);
      gl.vertexAttrib2f(2, 0, 0);
    }

    // joints and weights, when skinned
    const skinBuffers = [];

    if (skin) {
      for (const [loc, values] of [[10, skin.joints], [11, skin.weights]]) {
        const buf = gl.createBuffer();
        skinBuffers.push(buf);
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 0, 0);
        buffers.push(buf);
      }
    }

    // indices, 16 or 32 bit
    let indexBuf = null;
    let indexed = false;
    let indexType = gl.UNSIGNED_SHORT;

    if (indices) {
      indexBuf = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      buffers.push(indexBuf);
      indexed = true;
      indexType = indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    }

    gl.bindVertexArray(null);

    // the handle, with its bounds
    const id = nextMeshId++;
    const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };

    for (let i = 0; i < positions.length; i += 3) {
      for (let j = 0; j < 3; j++) {
        const v = positions[i + j];
        if (v < bounds.min[j]) bounds.min[j] = v;
        if (v > bounds.max[j]) bounds.max[j] = v;
      }
    }

    const record = { vao, buffers, posBuf, normalBuf, uvBuf, indexBuf, indices: indices ?? null,
      count: indices ? indices.length : positions.length / 3, indexed, indexType,
      disposed: false, bounds, hasNormals: !!normals, hasUvs: !!uvs, skinned: !!skin,
      skinBuffers: skin ? skinBuffers : null, wireVao: null, wireBuf: null, wireCount: 0, wireType: null };
    const handle = { id, count: record.count, indexed: record.indexed, skinned: !!skin, bounds: record.bounds, dispose: () => {
      if (record.disposed) return;

      record.disposed = true;

      gl.deleteVertexArray(vao);
      buffers.forEach((b) => gl.deleteBuffer(b));

      if (record.wireVao) gl.deleteVertexArray(record.wireVao);
      if (record.wireBuf) gl.deleteBuffer(record.wireBuf);

      meshes.delete(id);
    } };
    meshes.set(id, { record, handle });

    return handle;
  }

  // validate and upload a texture
  function createTexture({ data, width, height, filter, wrap } = {}) {
    // raw rgba, an image, or plain white
    const isRaw = data instanceof Uint8Array || data instanceof Uint8ClampedArray;
    const isImage = !isRaw && data != null && typeof data.width === "number" && typeof data.height === "number";
    const w = isRaw ? width : (isImage ? data.width : (width ?? 1));
    const h = isRaw ? height : (isImage ? data.height : (height ?? 1));

    // its size, checked
    if (!Number.isInteger(w) || w <= 0) throw new Error("texture width must be a positive integer");
    if (!Number.isInteger(h) || h <= 0) throw new Error("texture height must be a positive integer");
    if (isRaw && (!data || data.length !== w * h * 4)) throw new Error("raw texture data must be RGBA with length width*height*4");

    // sampling
    const minFilter = filter === "nearest" ? gl.NEAREST : gl.LINEAR;
    const magFilter = minFilter;
    const wrapMode = wrap === "clamp" ? gl.CLAMP_TO_EDGE : gl.REPEAT;

    // upload
    const glTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, glTex);

    if (isRaw) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    } else if (isImage) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data);
      if (typeof data.close === "function" && !backendOptions.keepSources) data.close();
    } else {
      const white = new Uint8Array(w * h * 4);

      for (let i = 0; i < white.length; i += 4) {
        white[i] = 255; white[i + 1] = 255; white[i + 2] = 255; white[i + 3] = 255;
      }

      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, white);
    }

    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, magFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapMode);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapMode);

    // the handle
    const id = nextTextureId++;
    const record = { glTex, width: w, height: h, disposed: false };
    const handle = { id, width: w, height: h, dispose: () => {
      if (record.disposed) return;
      record.disposed = true;
      if (backendOptions.keepSources && isImage && typeof data.close === "function") data.close();
      gl.deleteTexture(glTex);
      textures.delete(id);
    } };
    textures.set(id, { record, handle });

    return handle;
  }

  // clear color and depth buffers
  function clear() {
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  }

  // upload the projection and view matrices once per frame
  function setCamera(projection, view) {
    gl.useProgram(program);
    gl.uniformMatrix4fv(uProjection, false, projection ?? IDENTITY);
    gl.uniformMatrix4fv(uView, false, view ?? IDENTITY);
  }

  // lazily build a line-list index buffer for wireframe
  function getWireframeVAO(rec) {
    if (rec.wireVao) return rec;

    // a second vertex array over the same buffers
    const vao = gl.createVertexArray();

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, rec.posBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    if (rec.hasNormals && rec.normalBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, rec.normalBuf);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    } else {
      gl.disableVertexAttribArray(1);
      gl.vertexAttrib3f(1, 0, 1, 0);
    }

    if (rec.hasUvs && rec.uvBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, rec.uvBuf);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
    } else {
      gl.disableVertexAttribArray(2);
      gl.vertexAttrib2f(2, 0, 0);
    }

    if (rec.skinBuffers) {
      for (let k = 0; k < 2; k += 1) {
        gl.bindBuffer(gl.ARRAY_BUFFER, rec.skinBuffers[k]);
        gl.enableVertexAttribArray(10 + k);
        gl.vertexAttribPointer(10 + k, 4, gl.FLOAT, false, 0, 0);
      }
    }

    // each triangle as three lines
    let wireIndices;

    if (rec.indexed && rec.indices) {
      wireIndices = rec.indices instanceof Uint32Array
        ? new Uint32Array(rec.indices.length * 2)
        : new Uint16Array(rec.indices.length * 2);
      let wi = 0;
      for (let i = 0; i < rec.indices.length; i += 3) {
        const a = rec.indices[i], b = rec.indices[i + 1], c = rec.indices[i + 2];
        wireIndices[wi++] = a; wireIndices[wi++] = b;
        wireIndices[wi++] = b; wireIndices[wi++] = c;
        wireIndices[wi++] = c; wireIndices[wi++] = a;
      }
    } else {
      const vc = rec.count;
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

    // the lines uploaded, kept on the record
    const wireBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wireBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, wireIndices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    rec.wireVao = vao;
    rec.wireBuf = wireBuf;
    rec.wireCount = wireIndices.length;
    rec.wireType = wireIndices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;

    return rec;
  }

  // the gl texture for a handle, falling back to white for null
  function glTextureOf(handle) {
    const entry = handle == null ? textures.get(0) : (handle.id != null ? textures.get(handle.id) : null);
    if (!entry || entry.record.disposed) throw new Error("texture not found or disposed");
    return entry.record.glTex;
  }

  // issue the draw call for a bound vertex array, instanced
  function issueDraw(rec, wire, instanceCount) {
    if (wire) gl.drawElementsInstanced(gl.LINES, rec.wireCount, rec.wireType, 0, instanceCount);
    else if (rec.indexed) gl.drawElementsInstanced(gl.TRIANGLES, rec.count, rec.indexType, 0, instanceCount);
    else gl.drawArraysInstanced(gl.TRIANGLES, 0, rec.count, instanceCount);
  }

  // bind state and draw one item's mesh with its material, instances and skin
  function drawMesh(item, mat, mode) {
    // the mesh and its instances
    const entry = item.mesh?.id != null ? meshes.get(item.mesh.id) : null;
    if (!entry || entry.record.disposed) throw new Error("mesh not found or disposed");

    const rec = entry.record;
    const texHandle = item.texture !== undefined ? item.texture : (mat?.texture ?? null);
    const instances = resolveInstances(item);
    if (instances.count === 0) return 0;

    // mode and alpha
    gl.useProgram(program);

    const modeIdx = mode === "unlit" ? 1 : mode === "wireframe" ? 2 : mode === "skybox" ? 3 : mode === "sprite" ? 4 : 0;
    gl.uniform1i(uMode, modeIdx);

    const alphaMode = mat?.alphaMode ?? "opaque";
    gl.uniform1i(uAlphaMode, alphaMode === "mask" ? 1 : (alphaMode === "blend" ? 2 : 0));
    gl.uniform1f(uAlphaCutoff, mat?.alphaCutoff ?? 0.5);
    gl.uniform1i(uReceiveShadow, mat?.receiveShadow !== false && item.receiveShadow !== false ? 1 : 0);

    // the vertex array, wire or solid, with defaults for missing attributes
    const wire = mode === "wireframe";

    if (wire) getWireframeVAO(rec);

    gl.bindVertexArray(wire ? rec.wireVao : rec.vao);
    bindInstanceAttributes(instances.buffer);

    if (!rec.hasNormals) gl.vertexAttrib3f(1, 0, 1, 0);
    if (!rec.hasUvs) gl.vertexAttrib2f(2, 0, 0);
    if (!rec.skinned) { gl.vertexAttrib4f(10, 0, 0, 0, 0); gl.vertexAttrib4f(11, 1, 0, 0, 0); }

    // per-draw uniforms and textures, then the draw
    gl.uniform1i(uSkinned, bindSkin(rec, item.skin) ? 1 : 0);
    gl.uniformMatrix4fv(uModel, false, item.modelMatrix ?? IDENTITY);
    gl.uniform4fv(uColor, rgbaOf(item.color ?? mat?.color));
    gl.uniform3fv(uEmissive, mat?.emissive ?? [0, 0, 0]);
    gl.uniform1f(uMetallic, mat?.metallic ?? 0);
    gl.uniform1f(uRoughness, mat?.roughness ?? 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, glTextureOf(item.mask !== undefined ? item.mask : (mat?.mask ?? null)));
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glTextureOf(texHandle));
    issueDraw(rec, wire, instances.count);
    gl.bindVertexArray(null);

    return instances.count;
  }

  // allocate a color texture with a depth buffer that render() and runEffect() can draw into
  function createRenderTarget({ width, height, filter, format = "rgba8", samples = 1 } = {}) {
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) throw new Error("render target size must be positive integers");
    if (format !== "rgba8" && format !== "rgba16f") throw new TypeError("render target format must be \"rgba8\" or \"rgba16f\"");
    if (format === "rgba16f" && !gl.getExtension?.("EXT_color_buffer_float")) throw new Error("rgba16f render targets need EXT_color_buffer_float");
    if (samples !== 1 && samples !== 4) throw new TypeError("render target samples must be 1 or 4");

    const half = format === "rgba16f";
    const id = nextTargetId++;
    const textureId = nextTextureId++;
    const record = { glTex: gl.createTexture(), width, height, disposed: false };
    const t = { id, textureId, fbo: gl.createFramebuffer(), depth: gl.createRenderbuffer(), width, height, format, samples, disposed: false };

    // a multisampled target draws into its own framebuffer, resolved into the texture after each render
    if (samples > 1) { t.msFbo = gl.createFramebuffer(); t.msColor = gl.createRenderbuffer(); t.msDepth = gl.createRenderbuffer(); }

    // size the color texture and depth buffer, then reattach them
    const allocate = () => {
      gl.bindTexture(gl.TEXTURE_2D, record.glTex);
      if (half) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, t.width, t.height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, t.width, t.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

      const f = filter === "nearest" ? gl.NEAREST : gl.LINEAR;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindRenderbuffer(gl.RENDERBUFFER, t.depth);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, t.width, t.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, record.glTex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, t.depth);

      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

      let msStatus = gl.FRAMEBUFFER_COMPLETE;

      if (samples > 1) {
        gl.bindRenderbuffer(gl.RENDERBUFFER, t.msColor);
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, half ? gl.RGBA16F : gl.RGBA8, t.width, t.height);
        gl.bindRenderbuffer(gl.RENDERBUFFER, t.msDepth);
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, t.width, t.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.msFbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, t.msColor);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, t.msDepth);
        msStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error("render target incomplete: " + status);
      if (msStatus !== gl.FRAMEBUFFER_COMPLETE) throw new Error("multisampled render target incomplete: " + msStatus);
    };
    allocate();

    const handle = {
      id,
      get width() { return t.width; },
      get height() { return t.height; },
      format,
      samples,
      texture: null,
      resize(w, h) {
        if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) throw new Error("render target size must be positive integers");
        t.width = record.width = w; t.height = record.height = h;
        allocate();
        return handle;
      },

      dispose() {
        if (t.disposed) return;

        t.disposed = record.disposed = true;
        gl.deleteFramebuffer(t.fbo);

        if (samples > 1) { gl.deleteFramebuffer(t.msFbo); gl.deleteRenderbuffer(t.msColor); gl.deleteRenderbuffer(t.msDepth); }

        gl.deleteRenderbuffer(t.depth);
        gl.deleteTexture(record.glTex);
        textures.delete(textureId);
        targets.delete(id);
      },
    };
    handle.texture = { id: textureId, target: true, get width() { return t.width; }, get height() { return t.height; }, dispose: () => handle.dispose() };
    textures.set(textureId, { record, handle: handle.texture });
    targets.set(id, t);

    return handle;
  }

  // the live target record for a handle, or null for the canvas
  function resolveTarget(handle) {
    if (handle == null) return null;
    const t = targets.get(handle.id);
    if (!t || t.disposed) throw new Error("render target not found or disposed");
    return t;
  }

  // an effect's data, checked: a Float32Array of whole texels, at most 1024 of them
  function checkEffectData(data) {
    if (data == null) return;
    if (!(data instanceof Float32Array) || data.length % 4 !== 0 || data.length > 4096) {
      throw new TypeError("effect data must be a Float32Array of at most 1024 texels, four floats each");
    }
  }

  // bind the data texture at unit 3, uploading the run's data into it when there is some
  function bindEffectData(data) {
    gl.activeTexture(gl.TEXTURE3);

    if (!effectData.tex) {
      effectData.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, effectData.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));
    }

    gl.bindTexture(gl.TEXTURE_2D, effectData.tex);
    if (data?.length) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, data.length / 4, 1, 0, gl.RGBA, gl.FLOAT, data);
  }

  // an effect's extra input textures, checked: at most two, live, and never the target written -> texture entry[]
  function effectInputs(inputs, t) {
    if (!Array.isArray(inputs) || inputs.length > 2) throw new TypeError("effect inputs must be an array of at most two textures");
    return inputs.map((input, i) => {
      const entry = input?.id != null ? textures.get(input.id) : null;
      if (!entry || entry.record.disposed) throw new Error("effect input " + i + " not found or disposed");
      if (t && input.id === t.textureId) throw new Error("an effect cannot read and write the same target");
      return entry;
    });
  }

  // compile a fullscreen effect; glsl defines vec4 effect(vec2 uv) over uSource, uInput0, uInput1, uParams and uTexel
  function createEffect({ glsl } = {}) {
    if (typeof glsl !== "string" || !glsl.includes("effect")) throw new Error("effect needs glsl defining vec4 effect(vec2 uv)");

    const vsh = compileShader(gl.VERTEX_SHADER, SHADERS.effectVsSource);
    const fsh = compileShader(gl.FRAGMENT_SHADER, SHADERS.effectFsPrefix + glsl + SHADERS.effectFsSuffix);
    const prog = gl.createProgram();
    gl.attachShader(prog, vsh);
    gl.attachShader(prog, fsh);
    gl.linkProgram(prog);

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("effect link error: " + gl.getProgramInfoLog(prog));

    const id = nextEffectId++;
    const fx = { prog, vsh, fsh, uSource: gl.getUniformLocation(prog, "uSource"),
      uInputs: [gl.getUniformLocation(prog, "uInput0"), gl.getUniformLocation(prog, "uInput1")], uData: gl.getUniformLocation(prog, "uData"),
      uParams: gl.getUniformLocation(prog, "uParams"), uTexel: gl.getUniformLocation(prog, "uTexel"), disposed: false };
    effects.set(id, fx);

    return {
      id,
      dispose() {
        if (fx.disposed) return;
        fx.disposed = true;
        gl.deleteProgram(prog); gl.deleteShader(vsh); gl.deleteShader(fsh);
        effects.delete(id);
      },
    };
  }

  // draw an effect over a source texture into a target or the canvas
  function runEffect(effect, { source, inputs = [], data = null, target = null, params = [0, 0, 0, 0] } = {}) {
    if (lost) return false;
    checkEffectData(data);

    // the effect, its source, inputs and target, checked
    const fx = effect?.id != null ? effects.get(effect.id) : null;
    if (!fx || fx.disposed) throw new Error("effect not found or disposed");

    const t = resolveTarget(target);
    const src = source?.id != null ? textures.get(source.id) : null;
    if (!src || src.record.disposed) throw new Error("effect source not found or disposed");
    if (t && source.id === t.textureId) throw new Error("an effect cannot read and write the same target");
    if (t?.samples > 1) throw new TypeError("an effect draws into a target of one sample");
    const extra = effectInputs(inputs, t);

    // one fullscreen triangle, depth and culling off
    gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fbo : null);
    gl.viewport(0, 0, t ? t.width : canvas.width, t ? t.height : canvas.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.useProgram(fx.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.record.glTex);
    gl.uniform1i(fx.uSource, 0);

    for (let i = 0; i < 2; i++) {
      gl.activeTexture(gl.TEXTURE1 + i);
      gl.bindTexture(gl.TEXTURE_2D, (extra[i] ?? src).record.glTex);
      gl.uniform1i(fx.uInputs[i], 1 + i);
    }

    bindEffectData(data);
    gl.uniform1i(fx.uData, 3);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform4fv(fx.uParams, params);
    gl.uniform2f(fx.uTexel, 1 / src.record.width, 1 / src.record.height);
    gl.bindVertexArray(effectVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);

    if (t) gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    return true;
  }

  // report whether a texture handle is currently usable
  function textureReady(texture) {
    if (lost) return false;
    if (texture == null) return true;
    const entry = texture.id != null ? textures.get(texture.id) : null;
    return !!entry && !entry.record.disposed;
  }

  // stop using the context after a boot failure
  function abandon() {
    lost = true;
  }

  // read the drawing buffer as rgba rows, top-down; call in the same task as render
  function readPixels(target = null) {
    if (lost || typeof gl.readPixels !== "function") return Promise.resolve(null);

    const t = resolveTarget(target);
    const width = t ? t.width : gl.drawingBufferWidth;
    const height = t ? t.height : gl.drawingBufferHeight;

    let raw = new Uint8Array(width * height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fbo : null);

    // a float target reads as floats, clamped to bytes like the canvas would show them
    if (t?.format === "rgba16f") {
      const floats = new Float32Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, floats);
      for (let i = 0; i < floats.length; i++) raw[i] = Math.round(Math.min(1, Math.max(0, floats[i])) * 255);
    } else {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const pixels = new Uint8Array(raw.length);
    const row = width * 4;

    for (let y = 0; y < height; y += 1) pixels.set(raw.subarray((height - 1 - y) * row, (height - y) * row), y * row);

    return Promise.resolve({ width, height, pixels });
  }

  // render a draw list to the canvas or to options.target
  let aoSettings = aoSettingsOf(backendOptions.ambientOcclusion);
  let bounceSettings = bounceSettingsOf(backendOptions.bounceLight);
  let ao = null; // programs, the light map and per-size targets, built on first use

  const RSM_SIZE = 512;
  const INV_SCRATCH = new Float32Array(16);
  const INV_VIEW = new Float32Array(16);
  const INV_LIGHT = new Float32Array(16);

  // 1x1 (0, 0, 0, 1): no bounce light, no occlusion, for frames that skip the indirect pass
  const neutralIndirect = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, neutralIndirect);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  // link a program from a vertex and a fragment source, throwing with the log on failure
  function link(vsText, fsText, label) {
    const v = compileShader(gl.VERTEX_SHADER, vsText), f = compileShader(gl.FRAGMENT_SHADER, fsText), p = gl.createProgram();
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(label + " program link error: " + gl.getProgramInfoLog(p));
    return { p, v, f };
  }

  // a texture of a given format with nearest, clamped sampling
  function aoTexture(internal, format, type, w, h) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    return t;
  }

  // a framebuffer over colour textures and an optional depth texture
  function aoFramebuffer(colors, depth) {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    colors.forEach((color, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, color, 0));

    if (colors.length > 1 && typeof gl.drawBuffers === "function") gl.drawBuffers(colors.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    if (depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    return fb;
  }

  // release one size's indirect targets
  function freeAoSet(set) {
    for (const t of [set.normals, set.depth, set.raw, set.blurred]) gl.deleteTexture(t);
    for (const f of [set.prepassFbo, set.rawFbo, set.blurFbo]) gl.deleteFramebuffer(f);
  }

  // release every size's indirect targets, keeping the programs and the light map
  function freeAoTargets() {
    for (const set of ao.sets.values()) freeAoSet(set);
    ao.sets.clear();
  }

  // build the programs and light map once and return the targets for one surface size, keeping the few most recent sizes
  function ensureAo(w, h) {
    // programs and the light map, made once
    if (!ao) {
      const pre = link(SHADERS.vsSource, SHADERS.prepassFsSource, "occlusion prepass");
      const rsm = link(SHADERS.vsSource, SHADERS.rsmFsSource, "light map");
      const occ = link(SHADERS.effectVsSource, SHADERS.aoFsSource, "indirect light");
      const blur = link(SHADERS.effectVsSource, SHADERS.aoBlurFsSource, "indirect blur");

      // the uniform locations a surface program (main vertex shader) needs
      const surface = (prog) => Object.fromEntries(["uProjection", "uView", "uModel", "uMode", "uSkinned", "uJoints",
        "uTexture", "uMask", "uColor", "uAlphaMode", "uAlphaCutoff"].map((name) => [name, gl.getUniformLocation(prog.p, name)]));

      // a uniform location in one of the fullscreen programs
      const at = (prog, name) => gl.getUniformLocation(prog.p, name);
      const rsmAlbedo = aoTexture(gl.RGBA8 ?? gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, RSM_SIZE, RSM_SIZE);
      const rsmNormal = aoTexture(gl.RGBA8 ?? gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, RSM_SIZE, RSM_SIZE);
      const rsmDepth = aoTexture(gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, RSM_SIZE, RSM_SIZE);

      ao = {
        programs: [pre, rsm, occ, blur], pre, rsm, occ, blur, sets: new Map(),
        rsmAlbedo, rsmNormal, rsmDepth, rsmFbo: aoFramebuffer([rsmAlbedo, rsmNormal], rsmDepth),
        preU: surface(pre), rsmU: surface(rsm),
        u: {
          occDepth: at(occ, "uDepth"), occNormals: at(occ, "uNormals"),
            occProjection: at(occ, "uProjection"), occInv: at(occ, "uInvProjection"), occInvView: at(occ, "uInvView"),
          occKernel: at(occ, "uKernel"), occParams: at(occ, "uAOParams"),
            occRsmAlbedo: at(occ, "uRsmAlbedo"), occRsmNormal: at(occ, "uRsmNormal"), occRsmDepth: at(occ, "uRsmDepth"),
          occLight: at(occ, "uLightViewProj"), occInvLight: at(occ, "uInvLightViewProj"), occSun: at(occ, "uSun"), occBounce: at(occ, "uBounce"),
          blurSource: at(blur, "uSource"), blurDepth: at(blur, "uDepth"), blurInv: at(blur, "uInvProjection"),
        },
      };
    }

    // targets per size, the three most recent kept
    const key = w + "x" + h;

    let set = ao.sets.get(key);
    if (set) { ao.sets.delete(key); ao.sets.set(key, set); return set; }   // most recent last
    if (ao.sets.size >= 3) { const [oldest, old] = ao.sets.entries().next().value; freeAoSet(old); ao.sets.delete(oldest); }

    // a new set for this size
    const rgba = gl.RGBA8 ?? gl.RGBA;

    set = {
      width: w, height: h,
      normals: aoTexture(rgba, gl.RGBA, gl.UNSIGNED_BYTE, w, h),
      depth: aoTexture(gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, w, h),
      raw: aoTexture(rgba, gl.RGBA, gl.UNSIGNED_BYTE, w, h),
      blurred: aoTexture(rgba, gl.RGBA, gl.UNSIGNED_BYTE, w, h),
    };
    set.prepassFbo = aoFramebuffer([set.normals], set.depth);
    set.rawFbo = aoFramebuffer([set.raw], null);
    set.blurFbo = aoFramebuffer([set.blurred], null);
    ao.sets.set(key, set);

    return set;
  }

  // draw opaque and cut-out surfaces with a program on the main vertex shader; casters honours castShadow
  function drawSurfaces(items, prog, u, projection, view, casters) {
    // uniforms shared by every surface
    gl.useProgram(prog.p);
    gl.uniformMatrix4fv(u.uProjection, false, projection);
    gl.uniformMatrix4fv(u.uView, false, view);
    gl.uniform1i(u.uMode, 0);
    gl.uniform1i(u.uTexture, 0);
    gl.uniform1i(u.uMask, 2);
    gl.uniform1i(u.uJoints, 3);

    // each solid surface, drawn plain
    for (const item of items) {
      const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
      if (!mat || mat.disposed) continue;
      const mode = item.mode ?? mat.mode ?? "lit";

      // only solid surfaces: never the sky, sprites, wires or glass
      if ((mode !== "lit" && mode !== "unlit") || (mat.alphaMode ?? "opaque") === "blend") continue;
      if (casters && (mat.castShadow === false || item.castShadow === false)) continue;

      const entry = item.mesh?.id != null ? meshes.get(item.mesh.id) : null;
      if (!entry || entry.record.disposed) continue;

      const rec = entry.record;
      const instances = resolveInstances(item);
      if (instances.count === 0) continue;
      if (mat.doubleSided) gl.disable(gl.CULL_FACE); else gl.enable(gl.CULL_FACE);

      // bind and draw
      gl.bindVertexArray(rec.vao);
      bindInstanceAttributes(instances.buffer);

      if (!rec.hasNormals) gl.vertexAttrib3f(1, 0, 1, 0);
      if (!rec.hasUvs) gl.vertexAttrib2f(2, 0, 0);
      if (!rec.skinned) { gl.vertexAttrib4f(10, 0, 0, 0, 0); gl.vertexAttrib4f(11, 1, 0, 0, 0); }

      gl.uniform1i(u.uSkinned, bindSkin(rec, item.skin) ? 1 : 0);
      gl.uniformMatrix4fv(u.uModel, false, item.modelMatrix ?? IDENTITY);
      gl.uniform1i(u.uAlphaMode, mat.alphaMode === "mask" ? 1 : 0);
      gl.uniform1f(u.uAlphaCutoff, mat.alphaCutoff ?? 0.5);
      gl.uniform4fv(u.uColor, rgbaOf(item.color ?? mat.color));

      const texHandle = item.texture !== undefined ? item.texture : (mat.texture ?? null);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, glTextureOf(item.mask !== undefined ? item.mask : (mat.mask ?? null)));
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, glTextureOf(texHandle));
      issueDraw(rec, false, instances.count);
    }

    gl.bindVertexArray(null);
    gl.enable(gl.CULL_FACE);
  }

  // a frame's indirect light: light map, prepass, occlusion and bounce, blur; returns what the lit pass reads
  function renderIndirect(items, camera, w, h, aoOn, bounce) {
    const set = ensureAo(w, h);
    const u = ao.u;
    const projection = camera.projectionMatrix ?? IDENTITY;
    const view = camera.renderViewMatrix ?? camera.viewMatrix ?? IDENTITY;

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.BLEND);

    // the textures the light map and prepass write must not sit on a unit the fullscreen passes left bound
    for (const unit of [1, 4, 5]) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, null); }

    if (bounce) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, ao.rsmFbo);
      gl.viewport(0, 0, RSM_SIZE, RSM_SIZE);
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      drawSurfaces(bounce.casters, ao.rsm, ao.rsmU, bounce.lightViewProj, IDENTITY, true);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, set.prepassFbo);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0.5, 0.5, 1, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    drawSurfaces(items, ao.pre, ao.preU, projection, view, false);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(effectVao);

    // occlusion and bounce
    gl.bindFramebuffer(gl.FRAMEBUFFER, set.rawFbo);
    gl.useProgram(ao.occ.p);

    const bindings = [[set.depth, u.occDepth], [set.normals, u.occNormals],
      [ao.rsmAlbedo, u.occRsmAlbedo], [ao.rsmNormal, u.occRsmNormal], [ao.rsmDepth, u.occRsmDepth]];
    bindings.forEach(([texture, location], unit) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, texture); gl.uniform1i(location, unit); });

    gl.uniformMatrix4fv(u.occProjection, false, projection);
    gl.uniformMatrix4fv(u.occInv, false, mat4Invert(projection, INV_SCRATCH));
    gl.uniformMatrix4fv(u.occInvView, false, mat4Invert(view, INV_VIEW));
    gl.uniform3fv(u.occKernel, AO_KERNEL);
    gl.uniform4fv(u.occParams, [aoSettings?.radius ?? 0.5, aoSettings?.strength ?? 1, 0.02, aoOn ? 1 : 0]);
    gl.uniformMatrix4fv(u.occLight, false, bounce ? bounce.lightViewProj : IDENTITY);
    gl.uniformMatrix4fv(u.occInvLight, false, bounce ? mat4Invert(bounce.lightViewProj, INV_LIGHT) : IDENTITY);
    gl.uniform4fv(u.occSun, bounce ? bounce.sun : [0, 0, 0, 0]);
    gl.uniform4fv(u.occBounce, bounce ? [bounceSettings.radius, bounceSettings.radius / (2 * bounce.size), bounceSettings.strength, 1] : [0, 0, 0, 0]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // depth-aware blur
    gl.bindFramebuffer(gl.FRAMEBUFFER, set.blurFbo);
    gl.useProgram(ao.blur.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, set.raw);
    gl.uniform1i(u.blurDepth, 0);
    gl.uniform1i(u.blurSource, 1);
    gl.uniformMatrix4fv(u.blurInv, false, INV_SCRATCH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);

    for (const unit of [1, 2, 3, 4]) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, null); }

    gl.activeTexture(gl.TEXTURE0);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);

    return set.blurred;
  }

  // turn ambient occlusion on, off (false) or retune it ({ radius, strength })
  function setAmbientOcclusion(value) {
    aoSettings = aoSettingsOf(value);
    if (!aoSettings && !bounceSettings && ao && !lost) freeAoTargets();
  }

  // turn sun bounce light on, off (false) or retune it ({ radius, strength })
  function setBounceLight(value) {
    bounceSettings = bounceSettingsOf(value);
    if (!aoSettings && !bounceSettings && ao && !lost) freeAoTargets();
  }

  // draw one frame: the shadow map, ambient occlusion, then the lit pass
  function render(drawList, camera, lights, options = {}) {
    if (lost) return { drawCalls: 0, triangles: 0 };
    const target = resolveTarget(options.target);
    const items = [...(drawList ?? [])];

    // validate modes and handles up front (before any GL state mutation)
    for (const item of items) {
      const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
      if (!mat || mat.disposed) throw new Error("material not found or disposed");

      const m = item.mode ?? mat.mode ?? "lit";
      if (!VALID_MODES.has(m)) throw new Error("invalid mode: " + m);

      const entry = item.mesh?.id != null ? meshes.get(item.mesh.id) : null;
      if (!entry || entry.record.disposed) throw new Error("mesh not found or disposed");

      const texHandle = item.texture !== undefined ? item.texture : mat.texture;
      const texEntry = texHandle == null ? textures.get(0) : (texHandle.id != null ? textures.get(texHandle.id) : null);
      if (!texEntry || texEntry.record.disposed) throw new Error("texture not found or disposed");

      const maskHandle = item.mask !== undefined ? item.mask : (mat.mask ?? null);
      const maskEntry = maskHandle == null ? null : (maskHandle.id != null ? textures.get(maskHandle.id) : null);
      if (maskHandle != null && (!maskEntry || maskEntry.record.disposed)) throw new Error("mask texture not found or disposed");

      resolveInstances(item);

      if (target && (texHandle?.id === target.textureId || maskHandle?.id === target.textureId)) throw new Error("a render target cannot sample itself");
    }

    const L = lights || DEFAULT_LIGHTS;
    const sh = L.shadow;
    const shadowEnabled = !!(sh && sh.enabled) && SHADOW_SIZE > 0;
    const casters = Array.isArray(options.casters) ? options.casters : (L.shadowDrawList && Array.isArray(L.shadowDrawList)) ? L.shadowDrawList : items;

    let lightViewProj = IDENTITY;

    if (shadowEnabled && shadowTexture && shadowFbo && shadowProgram) {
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
      mat4Multiply(SHADOW_PROJ, SHADOW_VIEW, SHADOW_LVP);

      lightViewProj = SHADOW_LVP;

      // shadow pass
      gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo);

      if (typeof gl.depthMask === "function") gl.depthMask(true);
      if (typeof gl.viewport === "function") gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);

      gl.clearDepth(1);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(shadowProgram);
      gl.uniformMatrix4fv(uShadowLVP, false, lightViewProj);
      gl.uniform1i(uShadowTexture, 0);
      gl.uniform1i(uShadowMask, 2);
      gl.uniform1i(uShadowJoints, 3);

      for (const item of casters) {
        const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
        if (!mat || mat.disposed || mat.castShadow === false || item.castShadow === false) continue;

        const mode = item.mode ?? mat.mode ?? "lit";
        if (mode === "skybox" || mode === "wireframe" || mode === "sprite") continue;
        if ((mat.alphaMode ?? "opaque") === "blend") continue;

        const entry = item.mesh?.id != null ? meshes.get(item.mesh.id) : null;
        if (!entry || entry.record.disposed) continue;

        const instances = resolveInstances(item);
        if (instances.count === 0) continue;

        gl.uniformMatrix4fv(uShadowModel, false, item.modelMatrix ?? IDENTITY);
        gl.uniform4fv(uShadowColor, rgbaOf(item.color ?? mat.color));
        gl.uniform1i(uShadowAlphaMode, mat.alphaMode === "mask" ? 1 : 0);
        gl.uniform1f(uShadowAlphaCutoff, mat.alphaCutoff ?? 0.5);

        const texHandle = item.texture !== undefined ? item.texture : (mat.texture ?? null);

        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, glTextureOf(item.mask !== undefined ? item.mask : (mat.mask ?? null)));
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glTextureOf(texHandle));

        if (mat.doubleSided) gl.disable(gl.CULL_FACE); else gl.enable(gl.CULL_FACE);

        const rec = entry.record;
        gl.bindVertexArray(rec.vao);
        bindInstanceAttributes(instances.buffer);

        if (!rec.hasUvs) gl.vertexAttrib2f(2, 0, 0);
        if (!rec.skinned) { gl.vertexAttrib4f(10, 0, 0, 0, 0); gl.vertexAttrib4f(11, 1, 0, 0, 0); }

        gl.uniform1i(uShadowSkinned, bindSkin(rec, item.skin) ? 1 : 0);
        issueDraw(rec, false, instances.count);
      }

      gl.bindVertexArray(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    const surfaceWidth = target ? target.width : canvas.width, surfaceHeight = target ? target.height : canvas.height;
    const aoOn = !!aoSettings && options.ambientOcclusion !== false;

    // bounce light needs the sun's shadow box and some sun to bounce
    const sunColor = L.directional ? L.directional.subarray(4, 8) : null, sunIntensity = L.directional ? L.directional[3] : 0;
    const bounceOn = !!bounceSettings && options.bounceLight !== false && lightViewProj !== IDENTITY && sunIntensity > 0;
    const bounce = bounceOn
      ? { casters, lightViewProj, size: sh.size ?? 25, sun: [sunColor[0] * sunIntensity, sunColor[1] * sunIntensity, sunColor[2] * sunIntensity, 0] } : null;
    const indirect = camera && (aoOn || bounceOn) && surfaceWidth > 0
      && surfaceHeight > 0 ? renderIndirect(items, camera, surfaceWidth, surfaceHeight, aoOn, bounce) : null;

    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? (target.msFbo ?? target.fbo) : null);
    gl.viewport(0, 0, surfaceWidth, surfaceHeight);
    const cc = options.clearColor ?? [0, 0, 0, 1];
    gl.clearColor(cc[0], cc[1], cc[2], cc[3] ?? 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(program);

    if (camera) {
      setCamera(camera.projectionMatrix, camera.renderViewMatrix ?? camera.viewMatrix);
      if (typeof gl.uniform3fv === "function" && camera.position) gl.uniform3fv(uCameraPos, camera.renderPosition || camera.position);
    } else {
      setCamera(IDENTITY, IDENTITY);
      if (typeof gl.uniform3fv === "function") gl.uniform3fv(uCameraPos, [0, 0, 0]);
    }

    // shadow uniforms
    gl.uniformMatrix4fv(uLightViewProj, false, shadowEnabled ? lightViewProj : IDENTITY);
    gl.activeTexture(gl.TEXTURE1);

    if (shadowEnabled && shadowTexture) gl.bindTexture(gl.TEXTURE_2D, shadowTexture);
    else if (fallbackDepth) gl.bindTexture(gl.TEXTURE_2D, fallbackDepth);

    gl.uniform1i(uShadowMap, 1);
    gl.uniform1i(uHasShadow, (shadowEnabled && shadowTexture && shadowFbo && shadowProgram) ? 1 : 0);
    gl.uniform1i(uTexture, 0);
    gl.uniform1i(uMask, 2);
    gl.uniform1i(uJoints, 3);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, indirect ?? neutralIndirect);
    gl.uniform1i(uAO, 4);
    gl.uniform2f(uScreenTexel, 1 / Math.max(1, surfaceWidth), 1 / Math.max(1, surfaceHeight));
    gl.activeTexture(gl.TEXTURE0);

    // upload ambient
    gl.uniform4fv(uAmbient, L.ambient || DEFAULT_LIGHTS.ambient);

    // upload directional
    gl.uniform4fv(uDirDir, L.directional ? L.directional.subarray(0, 4) : DEFAULT_LIGHTS.directional.subarray(0, 4));
    gl.uniform4fv(uDirColor, L.directional ? L.directional.subarray(4, 8) : DEFAULT_LIGHTS.directional.subarray(4, 8));

    // upload point lights
    const pc = Math.min(L.pointCount ?? 0, 16);
    gl.uniform1i(uPointCount, pc);

    if (pc > 0 && L.points) {
      for (let i = 0; i < pc; i++) {
        const src = i * 8;
        const dst = i * 4;
        pointPosRange[dst] = L.points[src];
        pointPosRange[dst + 1] = L.points[src + 1];
        pointPosRange[dst + 2] = L.points[src + 2];
        pointPosRange[dst + 3] = L.points[src + 3];
        pointColorInt[dst] = L.points[src + 4];
        pointColorInt[dst + 1] = L.points[src + 5];
        pointColorInt[dst + 2] = L.points[src + 6];
        pointColorInt[dst + 3] = L.points[src + 7];
      }

      gl.uniform4fv(uPointPosRange, pointPosRange.subarray(0, pc * 4));
      gl.uniform4fv(uPointColorInt, pointColorInt.subarray(0, pc * 4));
    }

    // upload spot lights
    const sc = Math.min(L.spotCount ?? 0, 16);
    gl.uniform1i(uSpotCount, sc);

    if (sc > 0 && L.spots) {
      for (let i = 0; i < sc; i++) {
        const src = i * 16;
        const dst = i * 4;
        spotPosRange[dst] = L.spots[src];
        spotPosRange[dst + 1] = L.spots[src + 1];
        spotPosRange[dst + 2] = L.spots[src + 2];
        spotPosRange[dst + 3] = L.spots[src + 3];
        spotDirInner[dst] = L.spots[src + 4];
        spotDirInner[dst + 1] = L.spots[src + 5];
        spotDirInner[dst + 2] = L.spots[src + 6];
        spotDirInner[dst + 3] = L.spots[src + 7];
        spotColorInt[dst] = L.spots[src + 8];
        spotColorInt[dst + 1] = L.spots[src + 9];
        spotColorInt[dst + 2] = L.spots[src + 10];
        spotColorInt[dst + 3] = L.spots[src + 11];
        spotOuter[dst] = L.spots[src + 12];
        spotOuter[dst + 1] = L.spots[src + 13];
        spotOuter[dst + 2] = L.spots[src + 14];
        spotOuter[dst + 3] = L.spots[src + 15];
      }

      gl.uniform4fv(uSpotPosRange, spotPosRange.subarray(0, sc * 4));
      gl.uniform4fv(uSpotDirInner, spotDirInner.subarray(0, sc * 4));
      gl.uniform4fv(uSpotColorInt, spotColorInt.subarray(0, sc * 4));
      gl.uniform4fv(uSpotOuter, spotOuter.subarray(0, sc * 4));
    }

    // default render state
    gl.enable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.depthFunc(gl.LESS);

    let drawCalls = 0;
    let triangles = 0;

    for (const item of items) {
      const mat = item.material == null ? materials.get(0) : materials.get(item.material.id);
      const mode = item.mode ?? mat?.mode ?? "lit";
      const alphaMode = mat?.alphaMode ?? "opaque";

      if (mat?.doubleSided || mode === "wireframe" || mode === "skybox" || mode === "sprite") gl.disable(gl.CULL_FACE);
      else gl.enable(gl.CULL_FACE);
      if (mode === "skybox" || alphaMode === "blend") gl.depthMask(false);
      if (mode === "skybox") gl.depthFunc(gl.LEQUAL);

      if (alphaMode === "blend") {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      } else {
        gl.disable(gl.BLEND);
      }

      const drawn = drawMesh(item, mat, mode);

      gl.enable(gl.CULL_FACE);
      gl.depthMask(true);
      gl.depthFunc(gl.LESS);
      gl.disable(gl.BLEND);

      if (drawn === 0) continue;

      drawCalls++;
      triangles += ((item.mesh.count / 3) | 0) * drawn;
    }

    // a multisampled target resolves into its texture
    if (target?.msFbo) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.msFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.fbo);
      gl.blitFramebuffer(0, 0, target.width, target.height, 0, 0, target.width, target.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }

    if (target) gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    return { drawCalls, triangles };
  }

  // release GPU resources
  function dispose() {
    // stop listening
    if (typeof canvas.removeEventListener === "function") {
      canvas.removeEventListener("webglcontextlost", onContextLost);
    }

    // meshes, targets, instances and effects
    for (const entry of meshes.values()) {
      entry.handle.dispose();
    }

    meshes.clear();

    for (const id of [...targets.keys()]) textures.get(targets.get(id).textureId)?.handle.dispose();
    for (const set of instanceSets.values()) gl.deleteBuffer(set.buffer);

    instanceSets.clear();

    for (const fx of effects.values()) { gl.deleteProgram(fx.prog); gl.deleteShader(fx.vsh); gl.deleteShader(fx.fsh); }

    effects.clear();
    gl.deleteBuffer(defaultInstanceBuf);
    gl.deleteTexture(jointTexture);
    gl.deleteVertexArray(effectVao);

    // materials, textures and the main program
    for (const mat of materials.values()) if (mat && typeof mat.dispose === "function" && mat.id !== 0) mat.dispose();

    materials.clear();

    for (const entry of textures.values()) if (!entry.record.isDefault) entry.handle.dispose();

    gl.deleteTexture(defaultTexture);
    textures.clear();
    gl.deleteProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    // shadows
    if (typeof gl.deleteProgram === "function") gl.deleteProgram(shadowProgram);
    if (typeof gl.deleteShader === "function") { gl.deleteShader(shadowVs); gl.deleteShader(shadowFs); }
    if (typeof gl.deleteTexture === "function") { if (shadowTexture) gl.deleteTexture(shadowTexture); if (fallbackDepth) gl.deleteTexture(fallbackDepth); }
    if (typeof gl.deleteFramebuffer === "function" && shadowFbo) gl.deleteFramebuffer(shadowFbo);

    // occlusion and bounce light
    if (ao) {
      freeAoTargets();
      for (const prog of ao.programs) { gl.deleteProgram(prog.p); gl.deleteShader(prog.v); gl.deleteShader(prog.f); }
      for (const t of [ao.rsmAlbedo, ao.rsmNormal, ao.rsmDepth]) gl.deleteTexture(t);
      gl.deleteFramebuffer(ao.rsmFbo);
      ao = null;
    }

    gl.deleteTexture(neutralIndirect);

    // and the context itself
    const ext = gl.getExtension("WEBGL_lose_context");

    if (ext) ext.loseContext();
  }

  // resize the shadow map; 0 turns shadows off
  function setShadowMapSize(size) {
    const next = shadowSizeOf(size);
    if (next === SHADOW_SIZE) return;
    SHADOW_SIZE = next;
    if (lost || !shadowTexture) return;
    gl.bindTexture(gl.TEXTURE_2D, shadowTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, Math.max(1, SHADOW_SIZE), Math.max(1, SHADOW_SIZE), 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
  }

  // stop listening and go inert without touching the context, so a restored context can be rebuilt by a fresh backend
  function detach() {
    if (typeof canvas.removeEventListener === "function") canvas.removeEventListener("webglcontextlost", onContextLost);
    lost = true;
  }

  // resize the drawing buffer and viewport
  function resize(width, height, ratio) {
    if (typeof gl.viewport === "function") gl.viewport(0, 0, width, height);
  }

  const api = {
    clear,                        // clear the color and depth buffers
    createMesh,                   // upload a mesh and return a handle
    createTexture,                // upload a texture and return a handle
    createMaterial,               // create a material handle
    render,                       // draw one frame
    textureReady,                 // report texture handle readiness
    abandon,                      // stop using the context after boot failure
    detach,                       // go inert after loss without touching the context
    setShadowMapSize,             // resize the shadow map, 0 for none
    setAmbientOcclusion,          // turn ambient occlusion on, off or retune it
    setBounceLight,               // turn sun bounce light on, off or retune it
    createInstances,              // allocate a per-instance buffer for instanced draws
    createRenderTarget,           // allocate an offscreen color and depth target
    createEffect,                 // compile a fullscreen post effect
    runEffect,                    // draw an effect from a texture into a target or the canvas
    readPixels,                   // read the drawing buffer or a target back as rgba
    dispose,                      // release GPU resources
    resize,                       // update the GL viewport

    stats: () => ({               // return backend metrics
      backend: "webgl2",
      meshes: meshes.size,
      textures: textures.size,
      materials: materials.size,
      instances: instanceSets.size,
      targets: targets.size,
      effects: effects.size,
      lost, software,
      shadowMapSize: SHADOW_SIZE,
      ambientOcclusion: aoSettings ? { ...aoSettings } : false,
      bounceLight: bounceSettings ? { ...bounceSettings } : false,
      occlusionSizes: ao ? ao.sets.size : 0
    }),

    ready: Promise.resolve(true), // webgl2 is usable synchronously
  };

  return api;

}