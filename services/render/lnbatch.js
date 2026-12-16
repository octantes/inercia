// lnbatch is a dynamic thick-line batch service; groups segments by material and color
// owns segment buffers, per-group meshes, and ribbon corner generation

// CONTRACT: createLineBatch({ renderer, material?, color?, thickness?, pixelWidth? }) -> { add, polyline, clear, build,
//   getDrawList, dispose, stats }

// INVARIANTS
// renderer is required and must expose createMesh
// segments group by material and colour, one mesh per group; vertex colours wait until draw counts say they matter
// a screen-space batch rebuilds geometry every build call because thickness depends on camera
// a world-space batch rebuilds only when segments change
// empty groups dispose their mesh and are dropped
// build(camera, viewport?) returns a draw list and never mutates camera state
// inputs are never mutated; bad input throws before any mesh is touched
// dispose is idempotent and releases every group mesh
// corner math (lineCorners, screenThickness) lives in services/render/ribbon.js and is shared, not a renderer
// pixelWidth > 0 makes thickness camera-relative and rebuilds every build(); otherwise only when segments change
// stats() returns { segments, groups, draws, triangles }

import { lineCorners, screenThickness } from "./ribbon.js";
import { defineFactory, finishApi } from "../../control/factory.js";

// read the camera forward axis without assuming a specific camera implementation
function forwardOf(camera, out) {
  if (camera && typeof camera.getForward === "function") {
    const v = camera.getForward(out);
    return v ?? out;
  }

  out[0] = 0; out[1] = 0; out[2] = -1;
  return out;
}

// read the camera up axis without assuming a specific camera implementation
function upOf(camera, out) {
  if (camera && typeof camera.getUp === "function") {
    const v = camera.getUp(out);
    return v ?? out;
  }

  out[0] = 0; out[1] = 1; out[2] = 0;
  return out;
}

// read the vertical field of view in degrees from any camera-like object
function fovOf(camera) {
  if (camera && typeof camera.stats === "function") {
    const s = camera.stats();
    if (s && Number.isFinite(s.fov) && s.fov > 0) return s.fov;
  }

  if (camera && Number.isFinite(camera.fov) && camera.fov > 0) return camera.fov;
  return 75;
}

// validate a vec3-like input and copy it into a plain tuple
function vec3Of(value, label) {
  if (!value || value.length < 3) throw new Error(label + " must be a vec3");
  const x = value[0], y = value[1], z = value[2];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error(label + " must contain finite numbers");
  }
  return [x, y, z];
}

// create the line batching service
export function createLineBatch(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createMesh !== "function") {
    throw new TypeError("renderer is required");
  }

  // defaults for segments that give no style
  const defaultColor = options.color ?? [1, 1, 1, 1];
  const defaultMaterial = options.material ?? null;
  const defaultThickness = options.thickness ?? 0.02;
  const defaultPixelWidth = options.pixelWidth ?? 0;

  // segments, grouped into one mesh per material and colour
  const segments = [];
  const groups = new Map();
  const metrics = { segments: 0, groups: 0, draws: 0, triangles: 0 };

  let drawList = [];
  let dirty = true;

  // resolve and validate a per-segment style
  function styleOf(opts = {}) {
    opts ??= {};

    const color = opts.color ?? defaultColor;
    if (!color || color.length < 3) throw new Error("line color must be rgba");

    const material = opts.material ?? defaultMaterial;
    const thickness = opts.thickness ?? defaultThickness;
    const pixelWidth = opts.pixelWidth ?? defaultPixelWidth;

    if (!(thickness >= 0)) throw new Error("thickness must be >= 0");
    if (!(pixelWidth >= 0)) throw new Error("pixelWidth must be >= 0");

    return {
      color: [color[0], color[1], color[2], color[3] ?? 1],
      material,
      thickness,
      pixelWidth,
    };
  }

  // group key from material identity and color
  function keyOf(style) {
    const materialId = style.material?.id ?? "none";
    return materialId + "|" + style.color.join(",");
  }

  // add one thick line segment -> number
  function add(a, b, opts) {
    const style = styleOf(opts);
    const start = vec3Of(a, "a");
    const end = vec3Of(b, "b");
    segments.push({ start, end, style });
    dirty = true;
    return segments.length;
  }

  // add a connected strip of segments -> number
  function polyline(points, opts) {
    if (!points || points.length < 2) return 0;
    if (!Array.isArray(points)) throw new TypeError("points must be an array of vec3");

    // validate every point first so a bad one adds nothing
    const style = styleOf(opts);
    const verts = points.map((p, i) => vec3Of(p, "points[" + i + "]"));
    for (let i = 1; i < verts.length; i++) segments.push({ start: verts[i - 1], end: verts[i], style });
    dirty = true;
    return verts.length - 1;
  }

  // collect current segments into per-group vertex and index buffers
  function collect(forward, up, eye, halfFovTan, viewportHeight) {
    const buckets = new Map();

    for (const segment of segments) {
      const key = keyOf(segment.style);

      let bucket = buckets.get(key);

      if (!bucket) {
        bucket = { style: segment.style, positions: [], indices: [], count: 0 };
        buckets.set(key, bucket);
      }

      // screen-space width when asked, world width otherwise
      const thickness = segment.style.pixelWidth > 0
        ? screenThickness(segment.start, segment.end, eye, segment.style.pixelWidth, halfFovTan, viewportHeight, forward)
        : segment.style.thickness;
      const corners = lineCorners(segment.start, segment.end, thickness, forward, up);
      const base = bucket.count * 4;

      for (const c of corners) bucket.positions.push(c[0], c[1], c[2]);

      bucket.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      bucket.count++;
    }

    return buckets;
  }

  // rebuild one group mesh from plain arrays
  function rebuildGroup(key, bucket, previous) {
    let mesh = null;

    const vertices = bucket.positions.length / 3;

    if (vertices > 0) {
      const positions = new Float32Array(bucket.positions);
      const indices = vertices > 65535
        ? new Uint32Array(bucket.indices)
        : new Uint16Array(bucket.indices);
      mesh = renderer.createMesh({ positions, indices });
    }

    if (previous?.mesh) previous.mesh.dispose();

    const group = {
      style: bucket.style,
      mesh,
      segments: bucket.count,
    };
    groups.set(key, group);

    return group;
  }

  // rebuild geometry and return the draw list for this camera -> drawItem[]
  function build(camera, viewport) {
    // the camera's frame and the viewport height
    const forward = forwardOf(camera, new Float32Array(3));
    const up = upOf(camera, new Float32Array(3));
    const eye = camera?.renderPosition ?? camera?.position ?? [0, 0, 0];
    const fov = fovOf(camera);
    const halfFovTan = Math.tan((fov * Math.PI) / 360);
    const stats = typeof renderer.stats === "function" ? renderer.stats() : {};
    const viewportHeight = typeof viewport === "number"
      ? viewport
      : (viewport?.height ?? stats.height ?? 1);
    const screenSpace = segments.some((s) => s.style.pixelWidth > 0);

    // rebuilt when changed, or every frame for screen-space widths
    if (dirty || screenSpace) {
      const buckets = collect(forward, up, eye, halfFovTan, viewportHeight);
      const next = [];

      for (const [key, bucket] of buckets) {
        const group = rebuildGroup(key, bucket, groups.get(key));
        if (group.mesh) next.push({ mesh: group.mesh, material: group.style.material, color: group.style.color });
      }

      for (const [key, group] of groups) {
        if (!buckets.has(key)) {
          group.mesh?.dispose();
          groups.delete(key);
        }
      }

      drawList = next;
      dirty = false;
    }

    // metrics
    metrics.segments = segments.length;
    metrics.groups = groups.size;
    metrics.draws = drawList.length;
    metrics.triangles = drawList.reduce((sum, item) => sum + (item.mesh.count / 3 | 0), 0);
    return drawList;
  }

  // return the most recently built draw list -> drawItem[]
  function getDrawList() {
    return drawList;
  }

  // remove every segment and release group meshes
  function clear() {
    segments.length = 0;
    for (const group of groups.values()) group.mesh?.dispose();
    groups.clear();
    drawList = [];
    dirty = true;
    metrics.segments = metrics.groups = metrics.draws = metrics.triangles = 0;
  }

  // release all meshes (idempotent)
  function dispose() {
    clear();
  }

  // return current counters
  function stats() {
    return { ...metrics };
  }

  const api = {
    add,         // add one segment
    polyline,    // add a connected strip
    clear,       // drop every segment
    build,       // rebuild geometry and return a draw list
    getDrawList, // return the last draw list
    dispose,     // release every group mesh
    stats,       // return counters
  };

  return finishApi(api, options.signal);

}

defineFactory(createLineBatch, {
  name:    "lnbatch",
  tier:    "service",
  summary: "camera-facing line ribbons batched into meshes per material and color",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "creates the meshes"
    },
    material: {
      kind: "value",
      type: "Material",
      doc: "default material"
    },
    color: {
      kind: "value",
      type: "vec4",
      doc: "default color"
    },
    thickness: {
      kind: "value",
      type: "number",
      doc: "world thickness"
    },
    pixelWidth: {
      kind: "value",
      type: "number",
      doc: "screen width, camera-relative"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "add",
    "polyline",
    "clear",
    "build",
    "getDrawList",
    "dispose",
    "stats"
  ],
  values: [
    "disposed"
  ]
});