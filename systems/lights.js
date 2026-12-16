// lights is the lighting system; manages light sources and packs render data
// owns light list, attachment state, and pre-allocated render buffers

// CONTRACT: createLighting(options) -> { id, phase, order, tick, setAmbient, setDirectional, createLight, getLight,
//   removeLight, attachLight, detachLight, sampleAt, getRenderData, clear, stats }

// INVARIANTS
// runs in update phase at order 20 (after scene at 10)
// getRenderData returns pre-allocated buffers (zero per-frame allocation)
// attached lights resolve from entity.world in tick(), entity.renderWorld in getRenderData()
// sampleAt returns scalar luminance (no normal needed)
// maxLights caps point and spot light counts
// setAmbient(color, intensity) and setDirectional(direction, color, intensity) set global lights
// createLight({ type, ... }) creates point or spot lights (type defaults to "point")
// a light created with a name is found by it: getLight takes the numeric id or that name
// attachLight mirrors camera attachment: world in tick(), renderWorld in getRenderData()
// renderer integration: renderer.render(drawList, camera, lights) accepts getRenderData() output

// no math imports needed

// smoothstep helper
import { defineFactory, finishApi, vec3Arg } from "../control/factory.js";

// hermite step between two edges, clamped to [0, 1]
function smoothstep(edge0, edge1, x) {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// perceptual luminance (Rec. 709)
function luminance(color) {
  return 0.2126 * (color[0] ?? 0) + 0.7152 * (color[1] ?? 0) + 0.0722 * (color[2] ?? 0);
}

// create lighting system
export function createLighting(options) {

  options ??= {};

  const id = options.id ?? "lighting";
  const order = options.order ?? 20;
  const maxLights = Math.min(16, Math.max(1, options.maxLights ?? 16));

  // ambient light (singleton)
  const ambient = { color: [0.1, 0.1, 0.1], intensity: 1 };

  // directional light (singleton)
  const directional = { direction: [0, -1, 0], color: [1, 1, 1], intensity: 1, castShadow: false, shadowSize: 25, shadowNear: -50, shadowFar: 50 };

  // dynamic lights (point + spot)
  const lights = new Map();                                             // id -> light

  let nextLightId = 0;

  // pre-allocated render data buffers
  const renderData = {
    ambient: new Float32Array(4),
    directional: new Float32Array(8),
    points: new Float32Array(maxLights * 8),
    spots: new Float32Array(maxLights * 16),
    pointCount: 0,
    spotCount: 0,
    shadow: { enabled: false, direction: new Float32Array(3), size: 25, near: -50, far: 50 },
  };

  // ambient
  function setAmbient(color, intensity) {
    ambient.color = color ? [color[0] ?? 0, color[1] ?? 0, color[2] ?? 0] : ambient.color;
    if (intensity !== undefined) ambient.intensity = intensity;
  }

  // directional
  function setDirectional(direction, color, intensity, options) {
    if (direction) {
      const len = Math.sqrt(direction[0] * direction[0] + direction[1] * direction[1] + direction[2] * direction[2]) || 1;
      directional.direction = [direction[0] / len, direction[1] / len, direction[2] / len];
    }

    if (color) directional.color = [color[0] ?? 0, color[1] ?? 0, color[2] ?? 0];
    if (intensity !== undefined) directional.intensity = intensity;

    if (options) {
      if (options.castShadow !== undefined) directional.castShadow = !!options.castShadow;

      if (options.shadowSize !== undefined) {
        directional.shadowSize = options.shadowSize;
        if (options.shadowNear === undefined) directional.shadowNear = -options.shadowSize * 2;
        if (options.shadowFar === undefined) directional.shadowFar = options.shadowSize * 2;
      }

      if (options.shadowNear !== undefined) directional.shadowNear = options.shadowNear;
      if (options.shadowFar !== undefined) directional.shadowFar = options.shadowFar;
    }

    if (directional.shadowNear === undefined) directional.shadowNear = -directional.shadowSize * 2;
    if (directional.shadowFar === undefined) directional.shadowFar = directional.shadowSize * 2;
  }

  // create a light (point or spot) -> light
  function createLight(props = {}) {
    props ??= {};

    const type = props.type ?? "point";
    const lightId = nextLightId++;

    let light;

    if (type === "spot") {
      light = {
        id: lightId,
        type: "spot",
        position: props.position ? [props.position[0] ?? 0, props.position[1] ?? 0, props.position[2] ?? 0] : [0, 0, 0],
        direction: props.direction ? [props.direction[0] ?? 0, props.direction[1] ?? 0, props.direction[2] ?? 0] : [0, 0, -1],
        color: props.color ? [props.color[0] ?? 1, props.color[1] ?? 1, props.color[2] ?? 1] : [1, 1, 1],
        intensity: props.intensity ?? 1,
        range: Math.max(1e-6, props.range ?? 10),
        innerAngle: props.innerAngle ?? Math.PI / 6,
        outerAngle: (props.outerAngle !== undefined && props.outerAngle > (props.innerAngle ?? Math.PI / 6))
          ? props.outerAngle : (props.innerAngle ?? Math.PI / 6) + 1e-6,
        visible: props.visible ?? true,
        name: typeof props.name === "string" && props.name !== "" ? props.name : null,
        parent: null,
        localOffset: null,
      };
    } else {
      light = {
        id: lightId,
        type: "point",
        position: props.position ? [props.position[0] ?? 0, props.position[1] ?? 0, props.position[2] ?? 0] : [0, 0, 0],
        color: props.color ? [props.color[0] ?? 1, props.color[1] ?? 1, props.color[2] ?? 1] : [1, 1, 1],
        intensity: props.intensity ?? 1,
        range: Math.max(1e-6, props.range ?? 10),
        visible: props.visible ?? true,
        name: typeof props.name === "string" && props.name !== "" ? props.name : null,
        parent: null,
        localOffset: null,
      };
    }

    // normalize direction for spot
    if (light.type === "spot") {
      const len = Math.sqrt(light.direction[0] * light.direction[0] + light.direction[1] * light.direction[1] + light.direction[2] * light.direction[2]) || 1;
      light.direction = [light.direction[0] / len, light.direction[1] / len, light.direction[2] / len];
    }

    lights.set(lightId, light);
    return light;
  }

  // get a light by its id, or by the name it was created with -> light | null
  function getLight(lightId) {
    if (typeof lightId !== "string") return lights.get(lightId) ?? null;

    for (const light of lights.values()) if (light.name === lightId) return light;
    return null;
  }

  // remove a light
  function removeLight(lightId) {
    lights.delete(lightId);
  }

  // attach light to entity
  function attachLight(lightId, entity, offset) {
    const light = lights.get(lightId);
    if (!light) throw new Error("light not found: " + lightId);
    if (!entity) throw new Error("entity required for attach");

    light.parent = entity;
    light.localOffset = {
      position: offset?.position ? [offset.position[0] ?? 0, offset.position[1] ?? 0, offset.position[2] ?? 0] : [0, 0, 0],
      direction: offset?.direction
        ? [offset.direction[0] ?? 0, offset.direction[1] ?? 0, offset.direction[2] ?? 0] : (light.type === "spot" ? [...light.direction] : null),
    };
  }

  // detach light from entity
  function detachLight(lightId) {
    const light = lights.get(lightId);
    if (!light) throw new Error("light not found: " + lightId);
    light.parent = null;
    light.localOffset = null;
  }

  // resolve attached light transforms from parent world matrix (mutates light)
  function resolveAttached(light, worldMatrix) {
    if (!light.parent || !worldMatrix || !light.localOffset) return;

    const mat = worldMatrix;
    const off = light.localOffset;
    const lx = off.position[0], ly = off.position[1], lz = off.position[2];
    light.position[0] = mat[12] + (mat[0] * lx + mat[4] * ly + mat[8] * lz);
    light.position[1] = mat[13] + (mat[1] * lx + mat[5] * ly + mat[9] * lz);
    light.position[2] = mat[14] + (mat[2] * lx + mat[6] * ly + mat[10] * lz);

    if (light.type === "spot" && off.direction) {
      const ldx = off.direction[0], ldy = off.direction[1], ldz = off.direction[2];
      const dx = mat[0] * ldx + mat[4] * ldy + mat[8] * ldz;
      const dy = mat[1] * ldx + mat[5] * ldy + mat[9] * ldz;
      const dz = mat[2] * ldx + mat[6] * ldy + mat[10] * ldz;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      light.direction[0] = dx / len;
      light.direction[1] = dy / len;
      light.direction[2] = dz / len;
    }
  }

  // scratch vectors for attached light render pose (zero per-frame allocation)
  const scratchPos = new Float32Array(3);
  const scratchDir = new Float32Array(3);

  // compute attached light render pose without mutating light (for getRenderData)
  // writes into posOut/dirOut; returns true if attached
  function computeAttachedRender(light, worldMatrix, posOut, dirOut) {
    if (!light.parent || !worldMatrix || !light.localOffset) return false;

    const mat = worldMatrix;
    const off = light.localOffset;
    const lx = off.position[0], ly = off.position[1], lz = off.position[2];
    posOut[0] = mat[12] + (mat[0] * lx + mat[4] * ly + mat[8] * lz);
    posOut[1] = mat[13] + (mat[1] * lx + mat[5] * ly + mat[9] * lz);
    posOut[2] = mat[14] + (mat[2] * lx + mat[6] * ly + mat[10] * lz);

    if (light.type === "spot" && off.direction) {
      const ldx = off.direction[0], ldy = off.direction[1], ldz = off.direction[2];
      const dx = mat[0] * ldx + mat[4] * ldy + mat[8] * ldz;
      const dy = mat[1] * ldx + mat[5] * ldy + mat[9] * ldz;
      const dz = mat[2] * ldx + mat[6] * ldy + mat[10] * ldz;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      dirOut[0] = dx / len; dirOut[1] = dy / len; dirOut[2] = dz / len;
    } else {
      dirOut[0] = light.direction[0]; dirOut[1] = light.direction[1]; dirOut[2] = light.direction[2];
    }

    return true;
  }

  // tick: update attached lights from entity.world (for sampleAt queries)
  function tick(ctx, world) {
    for (const light of lights.values()) {
      if (light.parent) {
        resolveAttached(light, light.parent.world ?? light.parent.renderWorld);
      }
    }
  }

  // sampleAt: evaluate unoccluded scalar irradiance at a point -> number
  function sampleAt(point) {
    vec3Arg(point, "point");
    let total = 0;

    // ambient
    total += ambient.intensity * luminance(ambient.color);

    // directional
    total += directional.intensity * luminance(directional.color);

    // point lights
    for (const light of lights.values()) {
      if (!light.visible || light.type !== "point") continue;

      const dx = point[0] - light.position[0];
      const dy = point[1] - light.position[1];
      const dz = point[2] - light.position[2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const range = Math.max(1e-6, light.range ?? 10);
       const atten = 1 / (1 + (dist / range) * (dist / range));

      total += light.intensity * atten * luminance(light.color);
    }

    // spot lights
    for (const light of lights.values()) {
      if (!light.visible || light.type !== "spot") continue;

      const dx = point[0] - light.position[0];
      const dy = point[1] - light.position[1];
      const dz = point[2] - light.position[2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const range = Math.max(1e-6, light.range ?? 10);
       const atten = 1 / (1 + (dist / range) * (dist / range));
      const len = dist || 1;
      const toLightX = dx / len, toLightY = dy / len, toLightZ = dz / len;
      const cosAngle = toLightX * light.direction[0] + toLightY * light.direction[1] + toLightZ * light.direction[2];
      const cosOuter = Math.cos(light.outerAngle);
      const cosInner = Math.cos(light.innerAngle);
      const spotCone = smoothstep(cosOuter, cosInner, cosAngle);
      total += light.intensity * atten * spotCone * luminance(light.color);
    }

    return total;
  }

  // getRenderData: pack lights into pre-allocated buffers -> renderData
  function getRenderData() {
    // ambient
    renderData.ambient[0] = ambient.color[0];
    renderData.ambient[1] = ambient.color[1];
    renderData.ambient[2] = ambient.color[2];
    renderData.ambient[3] = ambient.intensity;

    // directional
    renderData.directional[0] = directional.direction[0];
    renderData.directional[1] = directional.direction[1];
    renderData.directional[2] = directional.direction[2];
    renderData.directional[3] = directional.intensity;
    renderData.directional[4] = directional.color[0];
    renderData.directional[5] = directional.color[1];
    renderData.directional[6] = directional.color[2];
    renderData.directional[7] = 0;

    // points
    let pi = 0;

    for (const light of lights.values()) {
      if (pi >= maxLights) break;
      if (!light.visible || light.type !== "point") continue;

      // resolve attached from renderWorld (non-mutating)
      let pos = light.position;

      if (light.parent && (light.parent.renderWorld || light.parent.world)) {
        const wm = light.parent.renderWorld ?? light.parent.world;
        if (computeAttachedRender(light, wm, scratchPos, scratchDir)) {
          pos = scratchPos;
        }
      }

      const off = pi * 8;
      renderData.points[off + 0] = pos[0];
      renderData.points[off + 1] = pos[1];
      renderData.points[off + 2] = pos[2];
      renderData.points[off + 3] = light.range;
      renderData.points[off + 4] = light.color[0];
      renderData.points[off + 5] = light.color[1];
      renderData.points[off + 6] = light.color[2];
      renderData.points[off + 7] = light.intensity;

      pi++;
    }

    renderData.pointCount = pi;

    // spots
    let si = 0;

    for (const light of lights.values()) {
      if (si >= maxLights) break;
      if (!light.visible || light.type !== "spot") continue;

      let pos = light.position;
      let dir = light.direction;

      if (light.parent && (light.parent.renderWorld || light.parent.world)) {
        const wm = light.parent.renderWorld ?? light.parent.world;
        if (computeAttachedRender(light, wm, scratchPos, scratchDir)) {
          pos = scratchPos; dir = scratchDir;
        }
      }

      const off = si * 16;
      renderData.spots[off + 0] = pos[0];
      renderData.spots[off + 1] = pos[1];
      renderData.spots[off + 2] = pos[2];
      renderData.spots[off + 3] = light.range;
      renderData.spots[off + 4] = dir[0];
      renderData.spots[off + 5] = dir[1];
      renderData.spots[off + 6] = dir[2];
      renderData.spots[off + 7] = Math.cos(light.innerAngle);
      renderData.spots[off + 8] = light.color[0];
      renderData.spots[off + 9] = light.color[1];
      renderData.spots[off + 10] = light.color[2];
      renderData.spots[off + 11] = light.intensity;
      renderData.spots[off + 12] = Math.cos(light.outerAngle);
      renderData.spots[off + 13] = 0;
      renderData.spots[off + 14] = 0;
      renderData.spots[off + 15] = 0;

      si++;
    }

    renderData.spotCount = si;

    renderData.shadow.enabled = directional.castShadow === true;
    renderData.shadow.direction[0] = directional.direction[0];
    renderData.shadow.direction[1] = directional.direction[1];
    renderData.shadow.direction[2] = directional.direction[2];
    renderData.shadow.size = directional.shadowSize;
    renderData.shadow.near = directional.shadowNear;
    renderData.shadow.far = directional.shadowFar;

    return renderData;
  }

  // remove all dynamic lights
  function clear() {
    lights.clear();
  }

  // return lighting metrics
  function stats() {
    let points = 0, spots = 0;

    for (const light of lights.values()) {
      if (light.type === "point") points++;
      else if (light.type === "spot") spots++;
    }

    return { lights: lights.size, points, spots };
  }

  // drop every light
  function dispose() {
    clear();
  }

  const api = {      // public control surface
    id,              // system id
    phase: "update", // phase
    order,           // order within phase
    tick,            // update attached lights
    setAmbient,      // set ambient fill
    setDirectional,  // set directional key light
    createLight,     // create point or spot light
    getLight,        // get a light by id or name
    removeLight,     // remove a light
    attachLight,     // attach light to entity
    detachLight,     // detach from entity
    sampleAt,        // luminance at point
    getRenderData,   // packed light data for renderer
    clear,           // remove all dynamic lights
    stats,           // return lighting metrics
    dispose,         // drop every light
  };

  return finishApi(api, options.signal);

}

defineFactory(createLighting, {
  name:    "lights",
  tier:    "system",
  summary: "ambient, directional, point and spot lights packed for the renderer",
  options: {
    id: {
      kind: "value",
      type: "string",
      doc: "kernel system id"
    },
    order: {
      kind: "value",
      type: "number",
      doc: "order within its phase"
    },
    maxLights: {
      kind: "value",
      type: "number",
      doc: "point and spot capacity"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "tick",
    "setAmbient",
    "setDirectional",
    "createLight",
    "getLight",
    "removeLight",
    "attachLight",
    "detachLight",
    "sampleAt",
    "getRenderData",
    "clear",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 20
  }
});