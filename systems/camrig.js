// camrig is the camera placement service; follows a body in first or third person
// owns the follow offset, mode, and collision pullback; never owns look rotation

// CONTRACT: createCameraRig(options) -> { update, setMode, getMode, setTarget, setOptions, getOptions, onReport, reports,
//   dispose, stats, id, phase, order, tick }

// INVARIANTS
// camera position is derived from the target body and the current mode
// the rig never writes camera rotation; look is a separate system
// the target is read, never mutated
// third-person pullback shortens the boom when a collidable surface is in the way
// a blocked boom never places the camera behind the surface
// target may be a body, a { position, yaw?, height?, bobOffset? } object, or a function returning one
// update(dt) with no camera or target is a no-op
// setMode only accepts "fpv" or "third"
// the eye sits at eyeHeight (default 92.5% of the body, 1.62 m on the default 1.75 m walker)
// setOptions takes the live framing while running: finite numbers and vec3s only, anything else reported as option
// eyeHeight null goes back to following the body
// a mode switch eases the boom between offsets at blendRate per second; the collision pull still trims every step
// setOptions(partial) reframes while running; it takes only finite numbers and full vec3s and returns the keys it took
// eyeHeight null follows the body again
// mode is "fpv" or "third"; holding holdButton (default KeyC) enters third person while held
// a mode change eases the boom at blendRate (default 10 per second) instead of jumping
// setTarget rebinds the follow target; stats() returns { mode, distance, pulled, hit }

// rotate a camera-local offset by yaw; local +z points behind the body
import { defineFactory, finishApi, reporter } from "../control/factory.js";

// rotate a local offset by yaw into out
function rotateOffset(offset, yaw, out) {
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  out[0] = offset[0] * cy + offset[2] * sy;
  out[1] = offset[1];
  out[2] = -offset[0] * sy + offset[2] * cy;
  return out;
}

// create the camera rig that places a camera from a target body
export function createCameraRig(options) {

  options ??= {};

  const report = reporter("camrig");
  const camera = options.camera;
  const input = options.input ?? null;

  let target = options.target ?? options.player ?? null;

  // framing
  const offsetFPV = [...(options.offsetFPV ?? [0, 0, 0])];
  const offset3rd = [...(options.offset3rd ?? [0, 2, 4])];
  const collision = options.collision ?? null;
  const holdButton = options.holdButton ?? "KeyC";
  const tune = {
    collisionRadius: options.collisionRadius ?? 0.2,
    minDistance: options.minDistance ?? 0,
    blendRate: options.blendRate ?? 10,
    eyeHeight: options.eyeHeight ?? null,            // null follows the body
  };
  const offset = new Float32Array(3);

  let blend = options.mode === "third" ? 1 : 0;                                 // 0 first person, 1 third person

  const filter = options.filter ?? null;

  let mode = options.mode === "third" ? "third" : "fpv";

  const boom = new Float32Array(3);
  const resolved = { position: [0, 0, 0], yaw: 0, height: 1.75, bobOffset: 0 };
  const lastState = { mode: mode === "third" ? "third" : "fpv", distance: 0, pulled: false, hit: null };

  const LIVE_NUM = ["collisionRadius", "minDistance", "blendRate", "eyeHeight"];
  const LIVE_VEC = ["offsetFPV", "offset3rd"];

  // change the framing while running; returns the keys taken -> string[]
  function setOptions(partial) {
    const taken = [];

    for (const key of LIVE_NUM) {
      const v = partial?.[key];
      if (key === "eyeHeight" && v === null) { tune.eyeHeight = null; taken.push(key); continue; }
      if (typeof v === "number" && Number.isFinite(v)) { tune[key] = v; taken.push(key); }
      else if (v !== undefined) report.warning("option", key + " ignored: not a finite number", { key, value: String(v) });
    }

    for (const key of LIVE_VEC) {
      const v = partial?.[key];
      if (v === undefined) continue;
      if (!v || !(v.length >= 3)
        || ![0, 1, 2].every((i) => typeof v[i] === "number" && Number.isFinite(v[i]))) { report.warning("option",
        key + " ignored: not three finite numbers", { key }); continue; }

      const into = key === "offsetFPV" ? offsetFPV : offset3rd;
      into[0] = v[0]; into[1] = v[1]; into[2] = v[2];

      taken.push(key);
    }

    return taken;
  }

  // the current framing, as setOptions takes it -> options
  function getOptions() {
    return { ...tune, offsetFPV: [...offsetFPV], offset3rd: [...offset3rd] };
  }

  // validate a mode string
  function setMode(next) {
    if (next !== "fpv" && next !== "third") throw new Error("mode must be fpv or third");
    mode = next;
  }

  // return the current mode -> string
  function getMode() {
    return mode;
  }

  // replace the follow target
  function setTarget(next) {
    target = next;
  }

  // resolve the target into a plain descriptor without mutating it
  function resolve() {
    const value = typeof target === "function" ? target() : target;
    if (!value) return null;

    if (Array.isArray(value) || value.length >= 3) {
      resolved.position[0] = value[0];
      resolved.position[1] = value[1];
      resolved.position[2] = value[2];
      resolved.yaw = 0;
      resolved.height = 1.75;
      resolved.bobOffset = 0;

      return resolved;
    }

    if (!value.position) return null;

    resolved.position[0] = value.position[0];
    resolved.position[1] = value.position[1];
    resolved.position[2] = value.position[2];
    resolved.yaw = value.yaw ?? 0;
    resolved.height = value.height ?? 1.75;
    resolved.bobOffset = value.bobOffset ?? 0;

    return resolved;
  }

  // place the camera for one fixed step
  function update(dt) {
    if (!camera) return;

    const body = resolve();
    if (!body) return;

    const snap = input && typeof input.snapshot === "function" ? input.snapshot() : null;
    const held = !!(snap && holdButton && snap.held.includes(holdButton));
    const third = mode === "third" || held;
    const eyeHeight = tune.eyeHeight ?? body.height * 0.925;
    const pivotX = body.position[0];
    const pivotY = body.position[1] + eyeHeight + body.bobOffset;
    const pivotZ = body.position[2];

    // no dt means one 60 Hz step; a zero, negative or broken dt means no time passed
    const elapsed = dt === undefined ? 1 / 60 : Number.isFinite(dt) && dt > 0 ? dt : 0;
    blend += ((third ? 1 : 0) - blend) * Math.min(1, tune.blendRate * elapsed);

    if (Math.abs(blend - (third ? 1 : 0)) < 1e-3) blend = third ? 1 : 0;
    for (let i = 0; i < 3; i += 1) offset[i] = offsetFPV[i] + (offset3rd[i] - offsetFPV[i]) * blend;

    rotateOffset(offset, body.yaw, boom);

    let dx = boom[0];
    let dy = boom[1];
    let dz = boom[2];

    const baseDistance = Math.hypot(dx, dy, dz);

    let distance = baseDistance;
    let pulled = false;
    let hit = null;

    if (collision && typeof collision.raycast === "function" && distance > 1e-6) {
      hit = collision.raycast([pivotX, pivotY, pivotZ], [dx / baseDistance, dy / baseDistance, dz / baseDistance], distance, filter);
      if (hit) {
        const allowed = Math.max(0, hit.distance - tune.collisionRadius);
        if (allowed < distance) {
          distance = allowed;
          pulled = true;
        }
      }
    }

    if (!hit && baseDistance > 1e-6 && distance < tune.minDistance) distance = tune.minDistance;

    let cx = pivotX;
    let cy = pivotY;
    let cz = pivotZ;

    if (distance > 1e-6) {
      const len = baseDistance || 1;
      cx += (dx / len) * distance;
      cy += (dy / len) * distance;
      cz += (dz / len) * distance;
    }

    if (typeof camera.setTarget === "function") camera.setTarget([cx, cy, cz]);
    else if (camera.position) camera.position.set([cx, cy, cz]);

    lastState.mode = third ? "third" : "fpv";
    lastState.distance = distance;
    lastState.pulled = pulled;
    lastState.hit = hit ? hit.entity : null;
  }

  // release rig references; the rig owns no resources
  function dispose() {}

  // report the most recent camera placement
  function stats() {
    return { ...lastState };
  }

  const api = {
    id: options.id ?? "camerarig",                  // kernel system id
    phase: "update",                                // update phase
    order: options.order ?? 15,                     // after character at 5
    tick: (ctx) => update(ctx?.stepTime ?? 1 / 60), // kernel tick entry
    update,                                         // place the camera for one step
    setMode,                                        // switch fpv or third
    getMode,                                        // return the current mode
    setTarget,                                      // replace the follow target
    setOptions,                                     // change the live framing
    getOptions,                                     // read the live framing
    dispose,                                        // release resources
    stats,                                          // return the last placement
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createCameraRig, {
  name:    "camrig",
  tier:    "system",
  summary: "places a camera in first or third person from a body, pulled in by collision",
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
    camera: {
      kind: "capability",
      of: "camera",
      doc: "camera to place"
    },
    target: {
      kind: "value",
      type: "object|function",
      doc: "body, pose or function returning one"
    },
    player: {
      kind: "value",
      type: "object",
      doc: "alias of target"
    },
    input: {
      kind: "capability",
      of: "input",
      doc: "reads the hold button"
    },
    collision: {
      kind: "capability",
      of: "collidr",
      doc: "shortens the third person boom"
    },
    mode: {
      kind: "value",
      type: "string",
      doc: "fpv or third",
      default: "fpv"
    },
    holdButton: {
      kind: "value",
      type: "string",
      doc: "key that holds third person",
      default: "KeyC"
    },
    offsetFPV: {
      kind: "value",
      live: true,
      min: -5,
      max: 5,
      step: 0.05,
      unit: "m",
      group: "first person",
      type: "vec3",
      doc: "first person eye offset"
    },
    offset3rd: {
      kind: "value",
      live: true,
      min: -20,
      max: 20,
      step: 0.1,
      unit: "m",
      group: "third person",
      type: "vec3",
      doc: "third person boom offset"
    },
    collisionRadius: {
      kind: "value",
      live: true,
      min: 0,
      max: 2,
      step: 0.05,
      unit: "m",
      group: "boom",
      type: "number",
      doc: "boom probe radius"
    },
    minDistance: {
      kind: "value",
      live: true,
      min: 0,
      max: 20,
      step: 0.1,
      unit: "m",
      group: "boom",
      type: "number",
      doc: "closest boom length"
    },
    eyeHeight: {
      kind: "value",
      live: true,
      min: 0,
      max: 3,
      step: 0.01,
      unit: "m",
      group: "first person",
      type: "number",
      doc: "eye height over the body base; default 92.5% of the body height"
    },
    blendRate: {
      kind: "value",
      live: true,
      min: 0,
      max: 60,
      step: 0.5,
      unit: "1/s",
      group: "boom",
      type: "number",
      doc: "how fast the boom eases between first and third person, per second",
      default: 10
    },
    filter: {
      kind: "hook",
      doc: "collision filter for the boom probe"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "onReport",
    "tick",
    "update",
    "setMode",
    "getMode",
    "setTarget",
    "setOptions",
    "getOptions",
    "dispose",
    "stats"
  ],
  values: [
    "reports",
    "id",
    "phase",
    "order",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 15
  },
  reports: [
    "option"
  ]
});