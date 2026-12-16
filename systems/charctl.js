// charctl is the first-person movement feel controller; accel, friction, jump, gravity, steps, slopes, head bob
// owns a body (position, velocity, yaw, ground state); never mutates the camera

// CONTRACT: createCharacterController(options) -> { body, update, setPosition, getPosition, setYaw, teleport, setOptions,
//   getOptions, onReport, reports, dispose, stats, id, phase, order, tick }

// INVARIANTS
// the controller owns exactly one body; the camera rig reads it, never the reverse
// update(dt) mutates only body state and the collision service's output
// facing comes from body.yaw or options.getBasis; no camera lookup by default
// gravity applies only while airborne; jump only while grounded
// one snapshot's jump press makes at most one jump, however many fixed steps read that snapshot
// collision is continuous and may zero a velocity component on contact
// a capsule keeps body.position at the feet and uses moveCapsule; a sphere uses moveCharacter, position at the centre
// without moveCapsule the controller falls back to moveCharacter, then to free motion
// body.position is a stable array identity (setPosition copies into it)
// head bob is reported as body.bobOffset, not applied to the camera
// horizontal velocity eases to the wish velocity at accel while held, to rest at friction when released, never both
// the bob advances with distance walked and scales with speed, so it keeps step with the feet and settles smoothly
// the defaults are a walk tuned by hand: 4.4 m/s, accel 10, friction 7, a 3.5 cm bob
// dt <= 0 is a no-op
// setOptions takes the live feel while running: finite numbers only, anything else reported, so tuning never breaks it
// owns one body (position, velocity, yaw, size, ground state, bob); never touches a camera
// a capsule (default) keeps body.position at the feet, as the rig's eye height assumes; a sphere keeps its centre
// moves go through collision.moveCapsule, or moveCharacter for a sphere; ground state and normal copy to the body
// a jump press counts once per input snapshot, even when its frame runs several fixed steps

import { defineFactory, finishApi, reporter, vec3Arg } from "../control/factory.js";

// create the kinematic character controller
export function createCharacterController(options) {

  options ??= {};

  const report = reporter("charctl");
  const input = options.input ?? null;
  const collision = options.collision ?? null;
  const radius = options.radius ?? 0.3;
  const height = options.height ?? 1.75;
  const keys = {
    forward: options.keys?.forward ?? "KeyW",
    back: options.keys?.back ?? "KeyS",
    left: options.keys?.left ?? "KeyA",
    right: options.keys?.right ?? "KeyD",
    jump: options.keys?.jump ?? "Space",
  };

  const body = {
    position: new Float32Array(options.position ?? [0, 0, 0]),
    velocity: new Float32Array(options.velocity ?? [0, 0, 0]),
    yaw: options.yaw ?? 0,
    radius,
    height,
    grounded: false,
    groundNormal: null,
    bobPhase: 0,
    bobOffset: 0,
  };

  const tuning = {
    bobAmount: options.bobAmount ?? 0.035,
    bobStride: options.bobStride ?? 2.3,
    accel: options.accel ?? 10,
    friction: options.friction ?? 7,
    maxSpeed: options.maxSpeed ?? 4.4,
    jumpSpeed: options.jumpSpeed ?? 6,
    gravity: options.gravity ?? 20,
    stepHeight: options.stepHeight ?? 0.35,
    slopeLimit: options.slopeLimit ?? 50,
    snapDistance: options.snapDistance ?? 0.2,
  };
  const shape = options.shape ?? "capsule";

  let jumpedOn = null;                      // the input snapshot whose jump press was already used

  if (shape !== "capsule" && shape !== "sphere") throw new TypeError("shape must be capsule or sphere");

  // resolve the movement basis from yaw or a supplied provider
  function basisOf() {
    if (typeof options.getBasis === "function") {
      const b = options.getBasis(body);
      if (b && b.forward && b.right) {
        return { fx: b.forward[0], fz: b.forward[2], rx: b.right[0], rz: b.right[2] };
      }
    }

    const yaw = body.yaw;
    const sy = Math.sin(yaw);
    const cy = Math.cos(yaw);

    // yaw 0 faces -z; right is +x
    return { fx: -sy, fz: -cy, rx: cy, rz: -sy };
  }

  // advance the body by one fixed step -> body
  function update(dt) {
    if (!(dt > 0)) return body;
    const snap = input && typeof input.snapshot === "function" ? input.snapshot() : null;
    const held = snap?.held ?? [];
    const pressed = snap?.pressed ?? [];

    let moveForward = 0;
    let moveRight = 0;
    if (held.includes(keys.forward)) moveForward += 1;
    if (held.includes(keys.back)) moveForward -= 1;
    if (held.includes(keys.left)) moveRight -= 1;
    if (held.includes(keys.right)) moveRight += 1;

    const inputLen = Math.hypot(moveForward, moveRight);

    if (inputLen > 0) {
      moveForward /= inputLen;
      moveRight /= inputLen;
    }

    const basis = basisOf();
    const wishX = (moveRight * basis.rx + moveForward * basis.fx) * tuning.maxSpeed;
    const wishZ = (moveRight * basis.rz + moveForward * basis.fz) * tuning.maxSpeed;

    // ease toward the wish velocity: accel while moving, friction while coming to rest
    const k = Math.min(1, (inputLen > 0 ? tuning.accel : tuning.friction) * dt);
    body.velocity[0] += (wishX - body.velocity[0]) * k;
    body.velocity[2] += (wishZ - body.velocity[2]) * k;

    // gravity only while airborne
    if (!body.grounded) body.velocity[1] -= tuning.gravity * dt;

    // jump edge is consumed by the simulation step that sees it
    if (body.grounded && pressed.includes(keys.jump) && snap !== jumpedOn) {
      jumpedOn = snap;
      body.velocity[1] = tuning.jumpSpeed;
      body.grounded = false;
    }

    if (collision && shape === "capsule" && typeof collision.moveCapsule === "function") {
      const result = collision.moveCapsule(body.position, body.velocity, dt, {
        radius: body.radius,
        height: body.height,
        stepHeight: tuning.stepHeight,
        slopeLimit: tuning.slopeLimit,
        snapDistance: tuning.snapDistance,
        grounded: body.grounded,
        filter: options.filter,
      });
      body.grounded = result.grounded;
      body.groundNormal = result.groundNormal;
    } else if (collision && typeof collision.moveCharacter === "function") {
      const result = collision.moveCharacter(body.position, body.velocity, body.radius, dt, options.filter);
      body.grounded = result.grounded;
    } else {
      body.position[0] += body.velocity[0] * dt;
      body.position[1] += body.velocity[1] * dt;
      body.position[2] += body.velocity[2] * dt;
    }

    // head bob is presentation data owned by the body
    const speed = Math.hypot(body.velocity[0], body.velocity[2]);

    if (body.grounded) {
      body.bobPhase += speed * dt * tuning.bobStride;
      body.bobOffset = Math.sin(body.bobPhase) * tuning.bobAmount * Math.min(1, speed / 3);
    } else {
      body.bobOffset *= 1 - Math.min(1, 10 * dt);
    }

    return body;
  }

  // copy a new position into the body without replacing the array
  function setPosition(position) {
    vec3Arg(position, "position");
    body.position[0] = position[0] ?? 0;
    body.position[1] = position[1] ?? 0;
    body.position[2] = position[2] ?? 0;
  }

  // return the live body position array -> [x, y, z]
  function getPosition() {
    return body.position;
  }

  // set facing in radians; yaw 0 faces -z
  function setYaw(yaw) {
    if (Number.isFinite(yaw)) body.yaw = yaw;
  }

  // stop all motion and move the body to a new position
  function teleport(position) {
    vec3Arg(position, "position");
    setPosition(position);

    body.velocity[0] = 0;
    body.velocity[1] = 0;
    body.velocity[2] = 0;
    body.grounded = false;
    body.bobPhase = 0;
    body.bobOffset = 0;
  }

  const LIVE = ["maxSpeed", "accel", "friction", "jumpSpeed", "gravity", "bobAmount", "bobStride", "stepHeight", "slopeLimit", "snapDistance", "radius", "height"];

  // change the feel while running; returns the keys taken -> string[]
  function setOptions(partial) {
    const taken = [];

    for (const key of LIVE) {
      const v = partial?.[key];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isFinite(v)) { report.warning("option", key + " ignored: not a finite number", { key, value: String(v) }); continue; }
      if (key === "radius" || key === "height") body[key] = v; else tuning[key] = v;
      taken.push(key);
    }

    return taken;
  }

  // the current feel, as setOptions takes it -> options
  function getOptions() {
    return { ...tuning, radius: body.radius, height: body.height };
  }

  // release controller references; the controller owns no resources
  function dispose() {}

  // report body motion and ground state
  function stats() {
    return {
      position: [...body.position],
      velocity: [...body.velocity],
      yaw: body.yaw,
      grounded: body.grounded,
      bobOffset: body.bobOffset,
    };
  }

  const api = {
    id: options.id ?? "character",                    // kernel system id
    phase: "update",                                  // update phase
    order: options.order ?? 5,                        // before camera rig at 15
    tick: (ctx) => update(ctx?.stepTime ?? (1 / 60)), // kernel tick entry
    body,                                             // owned body read by the camera rig
    update,                                           // advance one fixed step
    setPosition,                                      // copy a position into the body
    getPosition,                                      // return the live position array
    setYaw,                                           // set facing in radians
    teleport,                                         // move and clear motion
    setOptions,                                       // change the live feel
    getOptions,                                       // read the live feel
    dispose,                                          // release resources
    stats,                                            // return a body snapshot
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createCharacterController, {
  name:    "charctl",
  tier:    "system",
  summary: "kinematic character body tuned as a walk: eased start and stop, gravity, jump, a stride-linked head bob",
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
    input: {
      kind: "capability",
      of: "input",
      doc: "movement keys"
    },
    collision: {
      kind: "capability",
      of: "collidr",
      doc: "resolves movement"
    },
    position: {
      kind: "value",
      type: "vec3",
      doc: "start position"
    },
    velocity: {
      kind: "value",
      type: "vec3",
      doc: "start velocity"
    },
    yaw: {
      kind: "value",
      type: "number",
      doc: "start facing"
    },
    radius: {
      kind: "value",
      live: true,
      min: 0.05,
      max: 2,
      step: 0.05,
      unit: "m",
      group: "body",
      type: "number",
      doc: "body radius"
    },
    height: {
      kind: "value",
      live: true,
      min: 0.2,
      max: 4,
      step: 0.05,
      unit: "m",
      group: "body",
      type: "number",
      doc: "body height"
    },
    keys: {
      kind: "value",
      type: "object",
      doc: "key codes for movement and jump"
    },
    maxSpeed: {
      kind: "value",
      live: true,
      min: 0,
      max: 20,
      step: 0.1,
      unit: "m/s",
      group: "walk",
      type: "number",
      doc: "top speed m/s",
      default: 4.4
    },
    accel: {
      kind: "value",
      live: true,
      min: 0,
      max: 60,
      step: 0.5,
      unit: "1/s",
      group: "walk",
      type: "number",
      doc: "rate the walk eases toward full speed while keys are held",
      default: 10
    },
    friction: {
      kind: "value",
      live: true,
      min: 0,
      max: 60,
      step: 0.5,
      unit: "1/s",
      group: "walk",
      type: "number",
      doc: "rate the walk eases to rest once keys are released",
      default: 7
    },
    bobAmount: {
      kind: "value",
      live: true,
      min: 0,
      max: 0.2,
      step: 0.005,
      unit: "m",
      group: "bob",
      type: "number",
      doc: "head bob height in metres at full walking speed",
      default: 0.035
    },
    bobStride: {
      kind: "value",
      live: true,
      min: 0,
      max: 10,
      step: 0.1,
      unit: "rad/m",
      group: "bob",
      type: "number",
      doc: "head bob radians per metre walked",
      default: 2.3
    },
    gravity: {
      kind: "value",
      live: true,
      min: 0,
      max: 60,
      step: 0.5,
      unit: "m/s²",
      group: "jump",
      type: "number",
      doc: "gravity m/s2"
    },
    shape: {
      kind: "value",
      type: "string",
      doc: "capsule (feet position) or sphere (centre position)",
      default: "capsule"
    },
    stepHeight: {
      kind: "value",
      live: true,
      min: 0,
      max: 1,
      step: 0.05,
      unit: "m",
      group: "body",
      type: "number",
      doc: "tallest ledge climbed while grounded",
      default: 0.35
    },
    slopeLimit: {
      kind: "value",
      live: true,
      min: 0,
      max: 89,
      step: 1,
      unit: "°",
      group: "body",
      type: "number",
      doc: "steepest walkable slope in degrees",
      default: 50
    },
    snapDistance: {
      kind: "value",
      live: true,
      min: 0,
      max: 1,
      step: 0.05,
      unit: "m",
      group: "body",
      type: "number",
      doc: "how far down the body snaps to stay on ground",
      default: 0.2
    },
    jumpSpeed: {
      kind: "value",
      live: true,
      min: 0,
      max: 20,
      step: 0.1,
      unit: "m/s",
      group: "jump",
      type: "number",
      doc: "jump launch speed"
    },
    getBasis: {
      kind: "hook",
      doc: "returns movement axes from the body"
    },
    filter: {
      kind: "hook",
      doc: "collision filter"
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
    "setPosition",
    "getPosition",
    "setYaw",
    "teleport",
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
    "body",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 5
  },
  reports: [
    "option"
  ]
});