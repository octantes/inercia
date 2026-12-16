// common is the backend support module; keeps GPU enums, modes, and defaults in one place
// owns backend-agnostic defaults only

// CONTRACT: shared constants and matrix re-exports for renderer backends

// INVARIANTS
// GPU enums fall back to numeric constants when the platform lacks them
// VALID_BACKENDS and VALID_MODES are the single source of truth for adapter validation
// IDENTITY and DEFAULT_LIGHTS are stable, backend-agnostic values
// an instance is INSTANCE_FLOATS floats: a column-major model matrix, an rgba tint, a uv rect and a mask rect
// skins are four joint indices and four weights per vertex; weights renormalize, a weightless vertex binds joint 0

// shared constants for renderer backends
import { mat4Multiply, mat4Orthographic, mat4LookAt, mat4Invert } from "../maths/matrix.js";

export { mat4Multiply, mat4Orthographic, mat4LookAt, mat4Invert };

export const GPUShaderStage = (typeof globalThis !== "undefined" && globalThis.GPUShaderStage) || { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
export const GPUBufferUsage = (typeof globalThis !== "undefined" && globalThis.GPUBufferUsage)
  || { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
export const GPUTextureUsage = (typeof globalThis !== "undefined" && globalThis.GPUTextureUsage)
  || { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

export const VALID_BACKENDS = ["webgl2", "webgpu", "2d"];
export const VALID_MODES = new Set(["lit", "unlit", "wireframe", "skybox", "sprite"]);
export const INSTANCE_FLOATS = 28;
export const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
export const DEFAULT_INSTANCE = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1]);
export const MAX_JOINTS = 256;

// pack instance arrays into interleaved floats; returns the instance count
export function packInstances(desc, capacity, out) {
  const matrices = desc?.matrices ?? null;
  const count = desc?.count ?? (matrices ? Math.floor(matrices.length / 16) : 0);
  if (!Number.isInteger(count) || count < 0) throw new Error("instance count must be a non-negative integer");
  if (count > capacity) throw new Error("instance count " + count + " exceeds capacity " + capacity);
  if (matrices && matrices.length < count * 16) throw new Error("matrices must hold 16 floats per instance");

  for (const [key, size] of [["colors", 4], ["uvRects", 4], ["maskRects", 4]]) {
    if (desc?.[key] && desc[key].length < count * size) throw new Error(key + " must hold " + size + " floats per instance");
  }

  for (let i = 0; i < count; i += 1) {
    const o = i * INSTANCE_FLOATS;
    out.set(DEFAULT_INSTANCE, o);
    if (matrices) for (let k = 0; k < 16; k += 1) out[o + k] = matrices[i * 16 + k];
    if (desc.colors) for (let k = 0; k < 4; k += 1) out[o + 16 + k] = desc.colors[i * 4 + k];
    if (desc.uvRects) for (let k = 0; k < 4; k += 1) out[o + 20 + k] = desc.uvRects[i * 4 + k];
    if (desc.maskRects) for (let k = 0; k < 4; k += 1) out[o + 24 + k] = desc.maskRects[i * 4 + k];
  }

  return count;
}

// validate skin attributes and return float joints and normalized weights, or null when the mesh is not skinned
export function skinAttributes(joints, weights, vertexCount) {
  if (!joints && !weights) return null;
  if (!joints || !weights) throw new Error("skinned meshes need both joints and weights");
  if (joints.length !== vertexCount * 4) throw new Error("joints length mismatch");
  if (weights.length !== vertexCount * 4) throw new Error("weights length mismatch");

  const j = new Float32Array(joints.length);
  const w = new Float32Array(weights.length);

  for (let v = 0; v < vertexCount; v += 1) {
    let sum = 0;

    for (let k = 0; k < 4; k += 1) {
      const index = joints[v * 4 + k];
      if (!(index >= 0 && index < MAX_JOINTS) || !Number.isInteger(Number(index))) throw new Error("joint index out of range at vertex " + v);
      j[v * 4 + k] = index;
      sum += Math.max(0, weights[v * 4 + k]);
    }

    for (let k = 0; k < 4; k += 1) w[v * 4 + k] = sum > 0 ? Math.max(0, weights[v * 4 + k]) / sum : (k === 0 ? 1 : 0);
  }

  return { joints: j, weights: w };
}

export const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
export const DEFAULT_LIGHTS = {
  ambient: new Float32Array([0.25, 0.25, 0.25, 1]),
  directional: new Float32Array([-0.408, -0.816, -0.408, 0.75, 1, 1, 1, 0]),
  points: null,
  spots: null,
  pointCount: 0,
  spotCount: 0,
};

// a shadow map size: 0 for none, otherwise a power of two from 256 to 4096
export function shadowSizeOf(size) {
  if (size === 0 || size === false) return 0;
  if (!Number.isFinite(size) || size < 0) throw new TypeError("shadowMapSize must be 0 or a positive number");
  return Math.min(4096, Math.max(256, 2 ** Math.round(Math.log2(size))));
}

// the shadow box centre: half a box ahead of the camera, so the box covers what is seen, not what is behind
// the view direction comes from the view matrix (third row, negated); without one the box centres on the camera
export function shadowAnchor(camera, camPos, size, out) {
  if (!camPos) { out[0] = out[1] = out[2] = 0; return out; }

  const v = camera?.renderViewMatrix ?? camera?.viewMatrix;

  let fx = 0, fy = 0, fz = 0;

  if (v && v.length >= 16) { fx = -v[2]; fy = -v[6]; fz = -v[10]; }

  const len = Math.hypot(fx, fy, fz);
  const reach = len > 1e-6 ? (size * 0.5) / len : 0;
  out[0] = camPos[0] + fx * reach;
  out[1] = camPos[1] + fy * reach;
  out[2] = camPos[2] + fz * reach;

  return out;
}

// occlusion settings from an option: false or 0 is off, true or nothing the defaults, an object overrides them
export function aoSettingsOf(value) {
  if (value === false || value === 0) return null;
  const o = value && typeof value === "object" ? value : {};
  const radius = o.radius ?? 0.5, strength = o.strength ?? 1.4;
  if (!(radius > 0) || !Number.isFinite(radius)) throw new TypeError("ambientOcclusion.radius must be a positive number");
  if (!(strength > 0) || !Number.isFinite(strength)) throw new TypeError("ambientOcclusion.strength must be a positive number");
  return { radius, strength };
}

// sun bounce settings from an option: false or 0 turns it off, true or nothing gives the defaults, an object overrides them
// radius is how far in metres light bounces, strength scales the physical one-bounce estimate
export function bounceSettingsOf(value) {
  if (value === false || value === 0) return null;
  const o = value && typeof value === "object" ? value : {};
  const radius = o.radius ?? 2, strength = o.strength ?? 1;
  if (!(radius > 0) || !Number.isFinite(radius)) throw new TypeError("bounceLight.radius must be a positive number");
  if (!(strength >= 0) || !Number.isFinite(strength)) throw new TypeError("bounceLight.strength must be a non-negative number");
  return { radius, strength };
}

// sixteen fixed hemisphere samples around +z, packed closer to the centre so near creases weigh most
export const AO_KERNEL = (() => {
  const out = new Float32Array(48);

  for (let i = 0; i < 16; i += 1) {
    // a golden-angle spiral over the hemisphere, deterministic so every frame and backend agrees
    const z = 0.15 + 0.85 * ((i + 0.5) / 16);
    const r = Math.sqrt(1 - z * z), a = i * 2.399963;
    const scale = 0.1 + 0.9 * ((i + 1) / 16) ** 2;
    out[i * 3] = Math.cos(a) * r * scale;
    out[i * 3 + 1] = Math.sin(a) * r * scale;
    out[i * 3 + 2] = z * scale;
  }

  return out;
})();

// a color as four floats: rgb gets alpha 1, nothing gets opaque white
export function rgbaOf(color) {
  if (color == null) return [1, 1, 1, 1];
  if (color.length >= 4) return color;
  return [color[0] ?? 1, color[1] ?? 1, color[2] ?? 1, 1];
}