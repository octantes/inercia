// figure is the layered camera-facing standee geometry; turns proportions into billboard planes
// owns parameter sanitization and layer stacking; it never touches a renderer or game content

// CONTRACT: createRig(options?) -> { params, setParams, getParams, layerCount, compute, spine, stats }

// INVARIANTS
// every returned coordinate is finite; bad params fall back to the documented defaults
// layer count is clamped to maxLayers; height and width never drop below 0.5 and 0.1
// layers stack along the camera's forward ray, centred at (x, base + height / 2, z); gap is depth along that ray
// authored anchors replace the generated stack and are clamped the same way
// compute(source?) takes a camera or a plain basis and returns { basis, height, width, layers }, each layer with corners
// rigBasis normalizes given axes and derives a missing right or up, so camera roll survives
// bad params clamp (height >= 0.5, width >= 0.1, layers 1..maxLayers, layerScale 0..1); non-finite ones take defaults

import { defineFactory, finishApi } from "../../control/factory.js";
import { rigBasis } from "./basis.js";

const DEFAULT_PARAMS = Object.freeze({
  height: 1.8,
  width: 0.62,
  gap: 0.14,
  layers: 3,
  x: 0,
  y: 0,
  z: -2.6,
  base: 0.2,
  layerScale: 0.86,
});

// return a finite value or the fallback
const finiteOr = (value, fallback) => (typeof value === "number" && Number.isFinite(value)) ? value : fallback;

// clamp a value into an inclusive range
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

// normalize a scalar parameter with a minimum and fallback
const atLeast = (value, min, fallback) => Math.max(min, finiteOr(value, fallback));

// create the layered standee rig
export function createRig(options) {

  options ??= {};

  const maxLayers = Math.max(1, Math.floor(finiteOr(options.maxLayers, 6)));
  const params = { ...DEFAULT_PARAMS, ...(options.params ?? {}) };
  const authored = Array.isArray(options.anchors) && options.anchors.length
    ? options.anchors.map((anchor) => ({ ...anchor }))
    : null;

  // copy a raw params object into a sanitized value
  function sanitize(source = params) {
    return {
      height: atLeast(source.height, 0.5, DEFAULT_PARAMS.height),
      width: atLeast(source.width, 0.1, DEFAULT_PARAMS.width),
      gap: finiteOr(source.gap, DEFAULT_PARAMS.gap),
      layers: clamp(Math.floor(finiteOr(source.layers, DEFAULT_PARAMS.layers)) || 1, 1, maxLayers),
      x: finiteOr(source.x, DEFAULT_PARAMS.x),
      y: finiteOr(source.y, DEFAULT_PARAMS.y),
      z: finiteOr(source.z, DEFAULT_PARAMS.z),
      base: finiteOr(source.base, DEFAULT_PARAMS.base),
      layerScale: clamp(finiteOr(source.layerScale, DEFAULT_PARAMS.layerScale), 0, 1),
    };
  }

  // merge a patch into the live params and return the sanitized result -> params
  function setParams(patch = {}) {
    Object.assign(params, patch);
    return sanitize();
  }

  // return a plain copy of the live params -> params
  function getParams() {
    return { ...params };
  }

  // report how many layers the current params produce -> number
  function layerCount() {
    if (authored) return clamp(authored.length, 1, maxLayers);
    return sanitize().layers;
  }

  // build one layer record from a center, size, and basis
  function makeLayer(index, center, width, height, offset, basis) {
    const halfW = width / 2;
    const halfH = height / 2;
    const corners = [[-halfW, -halfH], [halfW, -halfH], [halfW, halfH], [-halfW, halfH]]
      .map(([u, v]) => [
        center[0] + basis.right[0] * u + basis.up[0] * v,
        center[1] + basis.right[1] * u + basis.up[1] * v,
        center[2] + basis.right[2] * u + basis.up[2] * v,
      ]);
    return {
      index,
      offset,
      center,
      right: [...basis.right],
      up: [...basis.up],
      width,
      height,
      corners,
    };
  }

  // compute every layer plane for one camera basis -> { basis, height, width, layers }
  function compute(source = null) {
    const basis = rigBasis(source);
    const clean = sanitize();
    const layers = [];

    // authored anchors, or evenly spaced layers
    if (authored) {
      const count = clamp(authored.length, 1, maxLayers);
      for (let index = 0; index < count; index++) {
        const anchor = authored[index] ?? {};
        const offset = finiteOr(anchor.offset, 0);
        const width = atLeast(anchor.width, 0.1, clean.width);
        const height = atLeast(anchor.height, 0.5, clean.height);
        const center = [
          finiteOr(anchor.x, clean.x) + basis.forward[0] * offset,
          finiteOr(anchor.y, clean.base + height / 2) + basis.forward[1] * offset,
          finiteOr(anchor.z, clean.z) + basis.forward[2] * offset,
        ];
        layers.push(makeLayer(index, center, width, height, offset, basis));
      }
    } else {
      const layerHeight = (clean.height / clean.layers) * clean.layerScale;
      for (let index = 0; index < clean.layers; index++) {
        const offset = (index - (clean.layers - 1) / 2) * clean.gap;
        const center = [
          clean.x + basis.forward[0] * offset,
          clean.base + clean.height / 2 + basis.forward[1] * offset,
          clean.z + basis.forward[2] * offset,
        ];
        layers.push(makeLayer(index, center, clean.width, layerHeight, offset, basis));
      }
    }

    return { basis, height: clean.height, width: clean.width, layers };
  }

  // return the vertical spine proving the shared anchor -> { a, b }
  function spine(source = null) {
    const basis = rigBasis(source);
    const clean = sanitize();
    return {
      a: [clean.x, clean.base, clean.z],
      b: [clean.x, clean.base + clean.height, clean.z],
    };
  }

  // return the current rig proportions
  function stats() {
    const clean = sanitize();
    return { layers: layerCount(), height: clean.height, width: clean.width, gap: clean.gap, authored: !!authored };
  }

  // release nothing; geometry holds no resources
  function dispose() {}

  const api = {
    params,     // live, mutable proportion bag
    setParams,  // merge a patch and return the sanitized params
    getParams,  // plain copy of the live params
    layerCount, // number of planes the params produce
    compute,    // layer planes for a camera basis
    spine,      // vertical anchor line
    stats,      // proportions and authored mode
    dispose,    // release nothing
  };

  return finishApi(api, options.signal);

}

defineFactory(createRig, {
  name:    "figure",
  tier:    "service",
  summary: "pure layered standee geometry; proportions in, camera-facing planes out",
  options: {
    params: {
      kind: "value",
      type: "object",
      doc: "{ height, width, gap, layers, layerScale, x, z, base } proportions"
    },
    anchors: {
      kind: "value",
      type: "array",
      doc: "authored planes replacing the generated stack"
    },
    maxLayers: {
      kind: "value",
      type: "number",
      doc: "upper bound on planes",
      default: 6
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "setParams",
    "getParams",
    "layerCount",
    "compute",
    "spine",
    "stats",
    "dispose"
  ],
  values: [
    "params",
    "disposed"
  ]
});