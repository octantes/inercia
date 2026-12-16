// dbgdraw is the developer wireframe layer; boxes, spheres, rays, axes, and grids over a line batch
// owns primitive expansion only; it never touches the GPU or game state directly

// CONTRACT: createDebugDraw({ batch?, renderer?, color?, thickness?, pixelWidth? }) -> { line, polyline, box, sphere, ray,
//   arrow, axes, grid, normal, clear, build, getDrawList, dispose, stats }

// INVARIANTS
// every primitive expands to segments on the supplied batch and never mutates its inputs
// a batch is used when supplied, otherwise one is created from renderer; neither throws
// radius, size, length, and segments are validated before any segment is added
// grid step must be positive and produces centered lines on the chosen y plane
// clear/build/getDrawList/dispose delegate to the batch unchanged
// stats add a primitive count to the batch counters
// developer wireframes over a line batch, given one or made from a renderer; never game content
// box draws the twelve AABB edges, reversed corners normalized; sphere draws three great circles
// ray and arrow return { start, end }; the arrow head is two strokes sized by headLength and headWidth
// bad vectors, zero directions, non-positive sizes and non-finite lengths throw before any segment is added

import { createLineBatch } from "../render/lnbatch.js";
import { defineFactory, finishApi } from "../../control/factory.js";

// validate a vec3-like input and copy it into a finite tuple
function vec3Of(value, label) {
  if (!value || value.length < 3) throw new Error(label + " must be a vec3");
  const x = value[0], y = value[1], z = value[2];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error(label + " must contain finite numbers");
  }
  return [x, y, z];
}

// validate a finite scalar with a minimum and optional maximum
function scalarOf(value, label, min = -Infinity, max = Infinity) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(label + " must be a finite number");
  if (value < min || value > max) throw new Error(label + " is out of range");
  return value;
}

// return a unit copy of a vector
function unitOf(value, label) {
  const v = vec3Of(value, label);
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-9) throw new Error(label + " must not be zero");
  return [v[0] / len, v[1] / len, v[2] / len];
}

// create the debug wireframe service
export function createDebugDraw(options) {

  options ??= {};

  if (!options.batch && !options.renderer) throw new TypeError("debugdraw needs a line batch or renderer");

  const batch = options.batch ?? createLineBatch(options);
  if (!batch || typeof batch.add !== "function" || typeof batch.polyline !== "function") {
    throw new TypeError("debugdraw needs a line batch or renderer");
  }

  const baseThickness = options.thickness ?? 0.01;
  const baseColor = options.color ?? [0.2, 1, 0.4, 1];
  const metrics = { primitives: 0, segments: 0 };

  // add one segment to the batch without counting a primitive; shapes count themselves once
  function edge(a, b, opts) {
    const added = batch.add(a, b, { thickness: baseThickness, color: baseColor, ...opts });
    metrics.segments += 1;
    return added;
  }

  // add one segment and record the primitive -> number
  function line(a, b, opts = {}) {
    metrics.primitives++;
    return edge(a, b, opts);
  }

  // add a connected strip and record one primitive -> number
  function polyline(points, opts = {}) {
    opts ??= {};

    if (!points || points.length < 2) return 0;
    if (!Array.isArray(points)) throw new TypeError("points must be an array of vec3");

    const added = batch.polyline(points, { thickness: baseThickness, color: baseColor, ...opts });

    metrics.primitives++;
    metrics.segments += added;

    return added;
  }

  // draw the twelve edges of an axis-aligned box -> number
  function box(min, max, opts = {}) {
    const a = vec3Of(min, "min");
    const b = vec3Of(max, "max");
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]);
    const y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
    const z0 = Math.min(a[2], b[2]), z1 = Math.max(a[2], b[2]);
    const corners = [
      [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
      [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ];
    const edges = [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ];

    for (const [i, j] of edges) edge(corners[i], corners[j], opts);

    metrics.primitives++;

    return 12;
  }

  // draw three great circles around a center -> number
  function sphere(center, radius, opts = {}) {
    opts ??= {};

    // center, radius and ring segments, checked
    const c = vec3Of(center, "center");
    const r = scalarOf(radius, "radius", 1e-6);
    const segments = Math.max(3, Math.floor(scalarOf(opts.segments ?? 16, "segments", 3)));

    let added = 0;

    // one ring around each axis
    for (let axis = 0; axis < 3; axis++) {
      const points = [];

      for (let i = 0; i <= segments; i++) {
        const angle = (i / segments) * Math.PI * 2;
        const u = Math.cos(angle) * r;
        const v = Math.sin(angle) * r;
        points.push(axis === 0 ? [c[0] + u, c[1] + v, c[2]]
          : axis === 1 ? [c[0] + u, c[1], c[2] + v]
            : [c[0], c[1] + u, c[2] + v]);
      }

      added += batch.polyline(points, { thickness: baseThickness, color: baseColor, ...opts });
    }

    // counted as one primitive
    metrics.primitives++;
    metrics.segments += added;

    return added;
  }

  // draw a ray from an origin along a direction -> { start, end }
  function ray(origin, direction, length, opts = {}) {
    const o = vec3Of(origin, "origin");
    const d = unitOf(direction, "direction");
    const len = scalarOf(length, "length", 0);
    const end = [o[0] + d[0] * len, o[1] + d[1] * len, o[2] + d[2] * len];
    line(o, end, opts);
    return { start: o, end };
  }

  // draw a ray with a two-stroke arrow head -> { start, end }
  function arrow(origin, direction, length, opts = {}) {
    opts ??= {};

    const o = vec3Of(origin, "origin");
    const d = unitOf(direction, "direction");
    const len = scalarOf(length, "length", 0);
    const end = [o[0] + d[0] * len, o[1] + d[1] * len, o[2] + d[2] * len];
    const headLength = scalarOf(opts.headLength ?? len * 0.2, "headLength", 0);
    const headWidth = scalarOf(opts.headWidth ?? len * 0.1, "headWidth", 0);
    const helper = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const side = [
      d[1] * helper[2] - d[2] * helper[1],
      d[2] * helper[0] - d[0] * helper[2],
      d[0] * helper[1] - d[1] * helper[0],
    ];
    const sideLen = Math.hypot(side[0], side[1], side[2]) || 1;
    const sx = side[0] / sideLen, sy = side[1] / sideLen, sz = side[2] / sideLen;
    const base = [end[0] - d[0] * headLength, end[1] - d[1] * headLength, end[2] - d[2] * headLength];
    edge(o, end, opts);
    edge(end, [base[0] + sx * headWidth, base[1] + sy * headWidth, base[2] + sz * headWidth], opts);
    edge(end, [base[0] - sx * headWidth, base[1] - sy * headWidth, base[2] - sz * headWidth], opts);

    metrics.primitives++;

    return { start: o, end };
  }

  // draw red/green/blue axis lines from one origin -> number
  function axes(origin, opts = {}) {
    opts ??= {};

    const o = vec3Of(origin, "origin");
    const size = scalarOf(opts.size ?? 1, "size", 0);
    edge(o, [o[0] + size, o[1], o[2]], { ...opts, color: opts.xColor ?? [1, 0.3, 0.3, 1] });
    edge(o, [o[0], o[1] + size, o[2]], { ...opts, color: opts.yColor ?? [0.3, 1, 0.3, 1] });
    edge(o, [o[0], o[1], o[2] + size], { ...opts, color: opts.zColor ?? [0.3, 0.5, 1, 1] });

    metrics.primitives++;

    return 3;
  }

  // draw a centered ground grid on a y plane -> number
  function grid(opts = {}) {
    opts ??= {};

    // size, spacing and corners, checked
    const size = scalarOf(opts.size ?? 10, "size", 0);
    const step = scalarOf(opts.step ?? 1, "step", 1e-6);
    const y = scalarOf(opts.y ?? 0, "y");
    const x0 = scalarOf(opts.x ?? 0, "x") - size / 2;
    const z0 = scalarOf(opts.z ?? 0, "z") - size / 2;
    const x1 = x0 + size;
    const z1 = z0 + size;

    let lines = 0;

    // lines along z, then along x
    for (let x = x0; x <= x1 + 1e-9; x += step) {
      edge([x, y, z0], [x, y, z1], opts);
      lines++;
    }

    for (let z = z0; z <= z1 + 1e-9; z += step) {
      edge([x0, y, z], [x1, y, z], opts);
      lines++;
    }

    // counted as one primitive
    metrics.primitives++;

    return lines;
  }

  // draw a surface normal as a short segment from a point -> number
  function normal(point, direction, length = 1, opts = {}) {
    const p = vec3Of(point, "point");
    const d = unitOf(direction, "direction");
    const len = scalarOf(length, "length", 0);
    line(p, [p[0] + d[0] * len, p[1] + d[1] * len, p[2] + d[2] * len], opts);
    return len;
  }

  // clear every primitive and the batch
  function clear() {
    metrics.primitives = 0;
    metrics.segments = 0;
    batch.clear();
  }

  // return the current counters plus the batch counters
  function stats() {
    return { ...batch.stats(), primitives: metrics.primitives, segments: metrics.segments };
  }

  const api = {
    line,                           // one segment
    polyline,                       // connected strip
    box,                            // twelve-edge AABB
    sphere,                         // three great circles
    ray,                            // origin plus direction
    arrow,                          // ray with a head
    axes,                           // red/green/blue basis lines
    grid,                           // centered ground grid
    normal,                         // short surface normal
    clear,                          // drop every primitive
    build: batch.build,             // delegate geometry build -> drawItem[]
    getDrawList: batch.getDrawList, // delegate draw list access -> drawItem[]
    dispose: batch.dispose,         // release batch meshes
    stats,                          // counters for primitives and segments
  };

  return finishApi(api, options.signal);

}

defineFactory(createDebugDraw, {
  name:    "dbgdraw",
  tier:    "service",
  summary: "developer wireframe shapes over a line batch",
  options: {
    batch: {
      kind: "capability",
      of: "lnbatch",
      doc: "batch to draw into"
    },
    renderer: {
      kind: "capability",
      of: "render",
      doc: "creates a batch when none is given"
    },
    color: {
      kind: "value",
      type: "vec4",
      doc: "default color"
    },
    thickness: {
      kind: "value",
      type: "number",
      doc: "world line thickness"
    },
    pixelWidth: {
      kind: "value",
      type: "number",
      doc: "screen line width, camera-relative"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "line",
    "polyline",
    "box",
    "sphere",
    "ray",
    "arrow",
    "axes",
    "grid",
    "normal",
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