// camera is the camera system; owns transform and produces view/projection matrices
// owns transform, view/projection matrices, and interpolation

// CONTRACT: createCamera(options) -> { id, phase, order, interpolateOrder, tick, beginFrame, update, interpolate,
//   viewMatrix, projectionMatrix, renderViewMatrix, position, rotation, lookRotation, previousPosition, previousRotation,
//   setTarget, look, lookDisplay, lookAt, setAspect, setFov, setProjection, setFromMatrix, attachTo, detach, getForward,
//   getRight, getUp, screenToRay, stats }

// INVARIANTS
// viewMatrix and projectionMatrix are always valid (never null/NaN)
// previous and current are distinct arrays
// interpolate(blend) does not mutate current or previous
// fov > 0, near > 0, far > near, size > 0
// projection is "perspective" (fov) or "orthographic" (size is the half-height in world units; width follows aspect)
// beginFrame must be called before mutating position/rotation
// attachTo(entity, offset?) parents the camera, composing the parent's world and renderWorld with the offset
// an offset is { position?, rotation? } or a bare vec3 position
// screenToRay returns null for an empty viewport, a singular view-projection, or a point at infinity
// lookAt along the up axis keeps the current right axis instead of refusing
// multiple cameras are independent instances
// update() syncs renderViewMatrix, so rendering works without interpolation; interpolate(blend) overrides it
// interpolateOrder (default 1000, after scene at 10) orders presentation apart from the update order
// look() sets the simulated rotation, which interpolates; lookDisplay() adds a display-rate offset on top, unblended
// lookDisplay() must run in presentation before interpolateOrder, or its look is dropped until the next frame
// look(yaw, pitch, roll) sets rotation from euler angles (YXZ)
// lookAt(target, up?) aims at a 3D point using orthonormal basis (no Euler gimbal lock)
// screenToRay(screenX, screenY, width, height, outOrigin, outDirection) unprojects screen coords to world ray
// default order is 20 (after scene at 10) so attached cameras read up-to-date parent world
// camera and character are decoupled: the rig places the camera from a body and never writes look rotation

import { quatFromEuler, quatSlerp, quatRotateVec3, quatMultiply } from "../services/maths/quatern.js";
import { mat4LookAt, mat4Perspective, mat4Orthographic, mat4Compose, mat4Multiply, mat4Invert,
  mat4Determinant
} from "../services/maths/matrix.js";
import { vec3Lerp, vec3Normalize } from "../services/maths/vector.js";
import { extractFrustumPlanes } from "../services/maths/frustum.js";
import { defineFactory, finishApi, vec3Arg } from "../control/factory.js";

// an attach offset as { position?, rotation? }; a bare vec3 is a position
function offsetOf(offset) {
  if (offset == null) return {};
  if (typeof offset === "object" && typeof offset.length === "number") return { position: vec3Arg(offset, "offset") };
  return offset;
}

// create camera system with transform and matrices
export function createCamera(options) {

  options ??= {};

  // camera parameters
  let fov = options.fov ?? 75;
  let aspect = options.aspect ?? (16 / 9);
  let projection = options.projection ?? "perspective";
  let size = options.size ?? 5;

  const near = options.near ?? 0.1;
  const far = options.far ?? 1000;

  // validate camera parameters
  if (!(fov > 0)) throw new Error("fov must be > 0");
  if (!(aspect > 0) || !Number.isFinite(aspect)) throw new Error("aspect must be > 0");
  if (!(near > 0)) throw new Error("near must be > 0");
  if (!(far > near)) throw new Error("far must be > near");
  if (projection !== "perspective" && projection !== "orthographic") throw new Error("projection must be perspective or orthographic");
  if (!(size > 0)) throw new Error("size must be > 0");

  // transform state
  const position = new Float32Array(options.position ?? [0, 0, 0]);
  const renderPosition = new Float32Array(position);                   // interpolated render pose position
  const rotation = new Float32Array(options.rotation ?? [0, 0, 0, 1]); // sim rotation (fixed timestep)
  const lookRotation = new Float32Array([0, 0, 0, 1]);                 // display-rate look offset
  const previousPosition = new Float32Array(position);
  const previousRotation = new Float32Array(rotation);

  // attachment state (optional parent entity)
  let parent = null;

  const localOffset = {
    position: new Float32Array(offsetOf(options.offset).position ?? [0, 0, 0]),
    rotation: new Float32Array(offsetOf(options.offset).rotation ?? [0, 0, 0, 1]),
  };

  // matrices
  const viewMatrix = new Float32Array(16);
  const projectionMatrix = new Float32Array(16);
  const renderViewMatrix = new Float32Array(16);

  // rebuild the projection matrix from the current kind and parameters
  function project() {
    if (projection === "orthographic") mat4Orthographic(-size * aspect, size * aspect, -size, size, near, far, projectionMatrix);
    else mat4Perspective(fov * Math.PI / 180, aspect, near, far, projectionMatrix);
  }
  project();

  // scratch buffers (hoisted to avoid per-frame allocation)
  const UNIT_SCALE = new Float32Array([1, 1, 1]);
  const scratchMat = new Float32Array(16);
  const scratchVP = new Float32Array(16);
  const frustumPlanes = [new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4)];
  const scratchLocal = new Float32Array(16);
  const scratchPos = new Float32Array(3);
  const scratchRot = new Float32Array(4);
  const scratchSimRot = new Float32Array(4);
  const scratchComposedRot = new Float32Array(4);
  const scratchForward = new Float32Array(3);
  const scratchUp = new Float32Array(3);
  const scratchTarget = new Float32Array(3);

  // initialize matrices
  beginFrame();
  tick({});
  renderViewMatrix.set(viewMatrix);

  // snapshot previous state before mutation
  function beginFrame() {
    previousPosition.set(position);
    previousRotation.set(rotation);
  }

  // extract position and rotation from a 4x4 matrix into provided arrays
  function extractTransform(mat, posOut, rotOut) {
    posOut[0] = mat[12];
    posOut[1] = mat[13];
    posOut[2] = mat[14];

    // normalize basis columns to handle non-uniform scale
    const c0l = Math.sqrt(mat[0]*mat[0] + mat[1]*mat[1] + mat[2]*mat[2]) || 1;
    const c1l = Math.sqrt(mat[4]*mat[4] + mat[5]*mat[5] + mat[6]*mat[6]) || 1;
    const c2l = Math.sqrt(mat[8]*mat[8] + mat[9]*mat[9] + mat[10]*mat[10]) || 1;
    const m00 = mat[0]/c0l, m01 = mat[4]/c1l, m02 = mat[8]/c2l;
    const m10 = mat[1]/c0l, m11 = mat[5]/c1l, m12 = mat[9]/c2l;
    const m20 = mat[2]/c0l, m21 = mat[6]/c1l, m22 = mat[10]/c2l;
    const trace = m00 + m11 + m22;

    if (trace > 0) {
      const s = Math.sqrt(trace + 1) * 2;
      rotOut[3] = 0.25 * s;
      rotOut[0] = (m21 - m12) / s;
      rotOut[1] = (m02 - m20) / s;
      rotOut[2] = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
      rotOut[3] = (m21 - m12) / s;
      rotOut[0] = 0.25 * s;
      rotOut[1] = (m01 + m10) / s;
      rotOut[2] = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
      rotOut[3] = (m02 - m20) / s;
      rotOut[0] = (m01 + m10) / s;
      rotOut[1] = 0.25 * s;
      rotOut[2] = (m12 + m21) / s;
    } else {
      const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
      rotOut[3] = (m10 - m01) / s;
      rotOut[0] = (m02 + m20) / s;
      rotOut[1] = (m12 + m21) / s;
      rotOut[2] = 0.25 * s;
    }

    const len = Math.sqrt(rotOut[0] * rotOut[0] + rotOut[1] * rotOut[1] + rotOut[2] * rotOut[2] + rotOut[3] * rotOut[3]);

    if (len > 0) {
      rotOut[0] /= len; rotOut[1] /= len; rotOut[2] /= len; rotOut[3] /= len;
    }
  }

  // extract position and rotation from a 4x4 matrix (writes to position and rotation)
  function setFromMatrix(mat) {
    if (!mat || !(mat.length >= 16)) throw new TypeError("setFromMatrix needs a 16-entry matrix");
    extractTransform(mat, position, rotation);
  }

  // compute view matrix from current state
  function update() {
    // if attached to a parent, compose parent world with local offset
    if (parent && parent.world) {
      mat4Compose(localOffset.position, localOffset.rotation, UNIT_SCALE, scratchLocal);
      mat4Multiply(parent.world, scratchLocal, scratchMat);
      setFromMatrix(scratchMat);
    }

    const rot = scratchComposedRot;
    quatMultiply(rotation, lookRotation, rot);
    quatRotateVec3(rot, [0, 0, -1], scratchForward);
    quatRotateVec3(rot, [0, 1, 0], scratchUp);

    scratchTarget[0] = position[0] + scratchForward[0];
    scratchTarget[1] = position[1] + scratchForward[1];
    scratchTarget[2] = position[2] + scratchForward[2];
    mat4LookAt(position, scratchTarget, scratchUp, viewMatrix);
    renderViewMatrix.set(viewMatrix);
    renderPosition.set(position);
  }

  // compute view matrix from current state
  function tick(ctx) {
    update();
  }

  // blend previous and current into render matrix
  function interpolate(blend) {
    const t = Number.isFinite(blend) ? blend : 0;
    const parentMat = parent?.renderWorld ?? parent?.world;

    // attached to a parent, or blended on its own
    if (parent && parentMat) {
      // attached: compose parent's interpolated world with local offset
      mat4Compose(localOffset.position, localOffset.rotation, UNIT_SCALE, scratchLocal);
      mat4Multiply(parentMat, scratchLocal, scratchMat);
      extractTransform(scratchMat, scratchPos, scratchRot);
      const pos = scratchPos;
      renderPosition.set(pos);
      const simRot = scratchRot;

      // apply display-rate look rotation on top
      const rot = scratchComposedRot;
      quatMultiply(simRot, lookRotation, rot);
      quatRotateVec3(rot, [0, 0, -1], scratchForward);
      quatRotateVec3(rot, [0, 1, 0], scratchUp);

      scratchTarget[0] = pos[0] + scratchForward[0];
      scratchTarget[1] = pos[1] + scratchForward[1];
      scratchTarget[2] = pos[2] + scratchForward[2];
      mat4LookAt(pos, scratchTarget, scratchUp, renderViewMatrix);
    } else {
      vec3Lerp(previousPosition, position, t, scratchPos);
      renderPosition.set(scratchPos);

      // blend sim rotation (fixed timestep)
      quatSlerp(previousRotation, rotation, t, scratchRot);

      // apply display-rate look rotation in camera local space (not blended)
      const rot = scratchComposedRot;
      quatMultiply(scratchRot, lookRotation, rot);

      const pos = scratchPos;

      quatRotateVec3(rot, [0, 0, -1], scratchForward);
      quatRotateVec3(rot, [0, 1, 0], scratchUp);

      scratchTarget[0] = pos[0] + scratchForward[0];
      scratchTarget[1] = pos[1] + scratchForward[1];
      scratchTarget[2] = pos[2] + scratchForward[2];
      mat4LookAt(pos, scratchTarget, scratchUp, renderViewMatrix);
    }
  }

  // set camera position
  function setTarget(pos) {
    vec3Arg(pos, "position");
    position.set(pos);
  }

  // set rotation from euler angles (sim rotation, fixed timestep)
  function look(yaw, pitch, roll = 0) {
    quatFromEuler(yaw, pitch, roll, rotation);
  }

  // set display-rate look offset (presentation phase, not blended by sim blend)
  function lookDisplay(yaw, pitch, roll = 0) {
    quatFromEuler(yaw, pitch, roll, lookRotation);
  }

  // aim camera at a 3D point
  function lookAt(target, up = [0, 1, 0]) {
    vec3Arg(target, "target"); vec3Arg(up ?? [0, 1, 0], "up"); up ??= [0, 1, 0];
    const fx = target[0] - position[0];
    const fy = target[1] - position[1];
    const fz = target[2] - position[2];
    const flen = Math.sqrt(fx * fx + fy * fy + fz * fz);
    if (flen < 1e-6) return;

    // forward (where -Z points)
    const fwd = [fx / flen, fy / flen, fz / flen];

    // right = normalize(cross(up, forward)) ... actually cross(forward, up) for camera right
    // z = -forward (camera +Z points backward)
    const zx = -fwd[0], zy = -fwd[1], zz = -fwd[2];

    // x = normalize(cross(up, z))
    let cx = up[1] * zz - up[2] * zy;
    let cy = up[2] * zx - up[0] * zz;
    let cz = up[0] * zy - up[1] * zx;
    let clen = Math.sqrt(cx * cx + cy * cy + cz * cz);

    if (clen < 1e-6) {
      // looking straight along up: keep the current right axis so the view tilts without spinning
      const keep = quatRotateVec3(rotation, [1, 0, 0]);
      for (const axis of [keep, [1, 0, 0], [0, 0, 1]]) {
        const d = axis[0] * zx + axis[1] * zy + axis[2] * zz;
        cx = axis[0] - d * zx; cy = axis[1] - d * zy; cz = axis[2] - d * zz;
        clen = Math.sqrt(cx * cx + cy * cy + cz * cz);
        if (clen > 1e-3) break;
      }
    }

    const rx = cx / clen, ry = cy / clen, rz = cz / clen;

    // y = cross(z, x)
    const ux = zy * rz - zz * ry;
    const uy = zz * rx - zx * rz;
    const uz = zx * ry - zy * rx;

    // rotation matrix (column-major): columns are right, up, -forward (z)
    // R = [rx ux zx; ry uy zy; rz uz zz]
    const m00 = rx, m01 = ux, m02 = zx;
    const m10 = ry, m11 = uy, m12 = zy;
    const m20 = rz, m21 = uz, m22 = zz;
    const trace = m00 + m11 + m22;

    if (trace > 0) {
      const s = Math.sqrt(trace + 1) * 2;
      rotation[3] = 0.25 * s;
      rotation[0] = (m21 - m12) / s;
      rotation[1] = (m02 - m20) / s;
      rotation[2] = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
      rotation[3] = (m21 - m12) / s;
      rotation[0] = 0.25 * s;
      rotation[1] = (m01 + m10) / s;
      rotation[2] = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
      rotation[3] = (m02 - m20) / s;
      rotation[0] = (m01 + m10) / s;
      rotation[1] = 0.25 * s;
      rotation[2] = (m12 + m21) / s;
    } else {
      const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
      rotation[3] = (m10 - m01) / s;
      rotation[0] = (m02 + m20) / s;
      rotation[1] = (m12 + m21) / s;
      rotation[2] = 0.25 * s;
    }

    const len = Math.sqrt(rotation[0] * rotation[0] + rotation[1] * rotation[1] + rotation[2] * rotation[2] + rotation[3] * rotation[3]);

    if (len > 0) {
      rotation[0] /= len; rotation[1] /= len; rotation[2] /= len; rotation[3] /= len;
    }
  }

  // update projection aspect
  function setAspect(nextAspect) {
    if (!(nextAspect > 0) || !Number.isFinite(nextAspect)) throw new Error("aspect must be > 0");
    aspect = nextAspect;
    project();
  }

  // update projection fov (for ADS zoom, sprint kick, etc.)
  function setFov(nextFov) {
    if (!(nextFov > 0)) throw new Error("fov must be > 0");
    fov = nextFov;
    project();
  }

  // switch between perspective and orthographic, optionally with a new ortho half-height
  function setProjection(kind, nextSize = size) {
    if (kind !== "perspective" && kind !== "orthographic") throw new Error("projection must be perspective or orthographic");
    if (!(nextSize > 0)) throw new Error("size must be > 0");
    projection = kind;
    size = nextSize;
    project();
  }

  // attach to a parent entity (camera follows parent's world transform + local offset)
  function attachTo(entity, offset = {}) {
    offset = offsetOf(offset);
    parent = entity;
    if (offset.position) localOffset.position.set(offset.position);
    if (offset.rotation) localOffset.rotation.set(offset.rotation);
  }

  // detach from parent entity
  function detach() {
    parent = null;
  }

  // set position and rotation from a 4x4 matrix
  // (already defined above as setFromMatrix)

  // sim rotation for this camera (attached: derive from parent renderWorld/world)
  function simRotation(out) {
    if (parent && (parent.renderWorld || parent.world)) {
      const worldMat = parent.renderWorld ?? parent.world;
      mat4Compose(localOffset.position, localOffset.rotation, UNIT_SCALE, scratchLocal);
      mat4Multiply(worldMat, scratchLocal, scratchMat);
      extractTransform(scratchMat, scratchPos, out);
      return out;
    }

    out.set(rotation);

    return out;
  }

  // compose sim + look rotation (sim first, look applied in local space)
  function composedRotation(out) {
    simRotation(scratchSimRot);
    quatMultiply(scratchSimRot, lookRotation, out);
    return out;
  }

  // basis vectors from composed orientation (sim + look) -> [x, y, z]
  function getForward(out = new Float32Array(3)) {
    vec3Arg(out, "getForward out");
    const rot = scratchComposedRot;
    composedRotation(rot);
    return quatRotateVec3(rot, [0, 0, -1], out);
  }

  // write the camera's right basis vector -> [x, y, z]
  function getRight(out = new Float32Array(3)) {
    vec3Arg(out, "getRight out");
    const rot = scratchComposedRot;
    composedRotation(rot);
    return quatRotateVec3(rot, [1, 0, 0], out);
  }

  // write the camera's up basis vector -> [x, y, z]
  function getUp(out = new Float32Array(3)) {
    vec3Arg(out, "getUp out");
    const rot = scratchComposedRot;
    composedRotation(rot);
    return quatRotateVec3(rot, [0, 1, 0], out);
  }

  // unproject screen coordinates to a world-space ray -> { origin, direction } | null
  function screenToRay(screenX, screenY, width, height, outOrigin, outDirection) {
    if (!(width > 0) || !(height > 0)) return null;
    if (!outOrigin) outOrigin = new Float32Array(3);
    if (!outDirection) outDirection = new Float32Array(3);
    const ndcX = (2 * screenX / width) - 1;
    const ndcY = 1 - (2 * screenY / height);

    // near/far in clip space (OpenGL: z in [-1, 1])
    const nearClip = [ndcX, ndcY, -1, 1];
    const farClip = [ndcX, ndcY, 1, 1];

    // view-projection matrix (projection * view) — use renderViewMatrix for rendered pose
    const view = renderViewMatrix ?? viewMatrix;
    const vp = new Float32Array(16);
    mat4Multiply(projectionMatrix, view, vp);

    // a singular view-projection has no rays; mat4Invert would hand back the identity
    const det = mat4Determinant(vp);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-20) return null;
    const invVP = mat4Invert(vp);

    // unproject near
    const n0 = invVP[0]*nearClip[0] + invVP[4]*nearClip[1] + invVP[8]*nearClip[2] + invVP[12]*nearClip[3];
    const n1 = invVP[1]*nearClip[0] + invVP[5]*nearClip[1] + invVP[9]*nearClip[2] + invVP[13]*nearClip[3];
    const n2 = invVP[2]*nearClip[0] + invVP[6]*nearClip[1] + invVP[10]*nearClip[2] + invVP[14]*nearClip[3];
    const n3 = invVP[3]*nearClip[0] + invVP[7]*nearClip[1] + invVP[11]*nearClip[2] + invVP[15]*nearClip[3];

    // unproject far
    const f0 = invVP[0]*farClip[0] + invVP[4]*farClip[1] + invVP[8]*farClip[2] + invVP[12]*farClip[3];
    const f1 = invVP[1]*farClip[0] + invVP[5]*farClip[1] + invVP[9]*farClip[2] + invVP[13]*farClip[3];
    const f2 = invVP[2]*farClip[0] + invVP[6]*farClip[1] + invVP[10]*farClip[2] + invVP[14]*farClip[3];
    const f3 = invVP[3]*farClip[0] + invVP[7]*farClip[1] + invVP[11]*farClip[2] + invVP[15]*farClip[3];

    // perspective divide; a point at infinity has no position
    if (!(Math.abs(n3) > 1e-12) || !(Math.abs(f3) > 1e-12)) return null;

    const nearX = n0 / n3, nearY = n1 / n3, nearZ = n2 / n3;
    const farX = f0 / f3, farY = f1 / f3, farZ = f2 / f3;
    outOrigin[0] = nearX; outOrigin[1] = nearY; outOrigin[2] = nearZ;
    outDirection[0] = farX - nearX;
    outDirection[1] = farY - nearY;
    outDirection[2] = farZ - nearZ;

    if (!(Math.hypot(outDirection[0], outDirection[1], outDirection[2]) > 0) || !Number.isFinite(nearX + nearY + nearZ)) return null;

    vec3Normalize(outDirection, outDirection);

    return { origin: outOrigin, direction: outDirection };
  }

  // extract frustum planes from current projection * view (pre-allocated) -> [a, b, c, d][]
  function getFrustumPlanes() {
    const view = renderViewMatrix ?? viewMatrix;
    mat4Multiply(projectionMatrix, view, scratchVP);
    return extractFrustumPlanes(scratchVP, frustumPlanes);
  }

  // return camera parameters
  function stats() {
    return { projection, fov, size, aspect, near, far };
  }

  // detach from any parent; the camera holds no other resources
  function dispose() {
    detach();
  }

  const api = {                                         // public control surface
    id: options.id ?? "camera",                         // system id
    phase: "update",                                    // phase
    order: options.order ?? 20,                         // order within phase (after scene at 10)
    interpolateOrder: options.interpolateOrder ?? 1000, // presentation order for interpolate() (late, after scene at 10)
    tick,                                               // commit frame snapshot
    beginFrame,                                         // snapshot previous state
    update,                                             // compute view matrix
    interpolate,                                        // blend for render
    viewMatrix,                                         // current view matrix
    projectionMatrix,                                   // projection matrix
    renderViewMatrix,                                   // interpolated view matrix
    position,                                           // current position
    renderPosition,                                     // interpolated render position
    rotation,                                           // current rotation
    lookRotation,                                       // display-rate look offset
    previousPosition,                                   // previous position
    previousRotation,                                   // previous rotation
    setTarget,                                          // set camera position
    look,                                               // set sim rotation from euler
    lookDisplay,                                        // set display-rate look offset
    lookAt,                                             // aim at 3D point
    setAspect,                                          // update projection aspect
    setFov,                                             // update projection fov
    setProjection,                                      // switch perspective/orthographic and ortho size
    setFromMatrix,                                      // extract transform from matrix
    attachTo,                                           // attach to parent entity
    detach,                                             // detach from parent
    getForward,                                         // forward basis vector
    getRight,                                           // right basis vector
    getUp,                                              // up basis vector
    getFrustumPlanes,                                   // extract frustum planes (pre-allocated)
    screenToRay,                                        // unproject screen coords to world ray
    stats,                                              // return camera parameters
    dispose,                                            // detach and release
  };

  return finishApi(api, options.signal);

}

defineFactory(createCamera, {
  name:    "camera",
  tier:    "system",
  summary: "owns a camera transform, look rotation and matrices; independent of any player",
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
    interpolateOrder: {
      kind: "value",
      type: "number",
      doc: "presentation order for interpolate()",
      default: 1000
    },
    position: {
      kind: "value",
      type: "vec3",
      doc: "initial position"
    },
    rotation: {
      kind: "value",
      type: "quat",
      doc: "initial rotation"
    },
    fov: {
      kind: "value",
      type: "number",
      doc: "vertical field of view in degrees"
    },
    projection: {
      kind: "value",
      type: "string",
      doc: "perspective or orthographic",
      default: "perspective"
    },
    size: {
      kind: "value",
      type: "number",
      doc: "orthographic half-height in world units",
      default: 5
    },
    aspect: {
      kind: "value",
      type: "number",
      doc: "width over height"
    },
    near: {
      kind: "value",
      type: "number",
      doc: "near plane"
    },
    far: {
      kind: "value",
      type: "number",
      doc: "far plane"
    },
    offset: {
      kind: "value",
      type: "object",
      doc: "local offset when attached: { position?, rotation? }, or a vec3 position"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "tick",
    "beginFrame",
    "update",
    "interpolate",
    "setTarget",
    "look",
    "lookDisplay",
    "lookAt",
    "setAspect",
    "setFov",
    "setProjection",
    "setFromMatrix",
    "attachTo",
    "detach",
    "getForward",
    "getRight",
    "getUp",
    "getFrustumPlanes",
    "screenToRay",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "interpolateOrder",
    "viewMatrix",
    "projectionMatrix",
    "renderViewMatrix",
    "position",
    "renderPosition",
    "rotation",
    "lookRotation",
    "previousPosition",
    "previousRotation",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 20
  }
});