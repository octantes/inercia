// quatern is the quaternion math rotations are written in
// owns quaternion creation, composition, normalization, euler conversion, rotating vectors and slerp

// CONTRACT: quat, quatIdentity, quatMultiply, quatNormalize, quatFromEuler, quatRotateVec3, quatSlerp

// INVARIANTS
// pure functions: inputs are never mutated unless an output array is provided
// output arrays are written in full; no partial updates
// quaternions are Float32Array(4) as [x, y, z, w]
// quaternions are normalized on output where applicable
// euler angles are yaw, pitch, roll applied in YXZ order

// quat: create a quaternion -> [x, y, z, w]
export function quat(x = 0, y = 0, z = 0, w = 1) {
  return new Float32Array([x, y, z, w]);
}

// quatIdentity: identity quaternion -> [x, y, z, w]
export function quatIdentity(out = new Float32Array(4)) {
  out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
  return out;
}

// quatMultiply: multiply two quaternions -> [x, y, z, w]
export function quatMultiply(a, b, out = new Float32Array(4)) {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;

  return out;
}

// quatNormalize: normalize a quaternion -> [x, y, z, w]
export function quatNormalize(q, out = new Float32Array(4)) {
  const len = Math.sqrt(q[0]*q[0] + q[1]*q[1] + q[2]*q[2] + q[3]*q[3]);
  if (len === 0) { out[0]=0; out[1]=0; out[2]=0; out[3]=1; return out; }
  out[0] = q[0]/len; out[1] = q[1]/len; out[2] = q[2]/len; out[3] = q[3]/len;
  return out;
}

// quatFromEuler: quaternion from yaw/pitch/roll (YXZ) -> [x, y, z, w]
export function quatFromEuler(yaw, pitch, roll, out = new Float32Array(4)) {
  // YXZ intrinsic order (yaw Y, pitch X, roll Z)
  const c1 = Math.cos(yaw * 0.5), s1 = Math.sin(yaw * 0.5);
  const c2 = Math.cos(pitch * 0.5), s2 = Math.sin(pitch * 0.5);
  const c3 = Math.cos(roll * 0.5), s3 = Math.sin(roll * 0.5);
  out[0] = s2 * c1 * c3 + c2 * s1 * s3;                         // x (pitch)
  out[1] = c2 * s1 * c3 - s2 * c1 * s3;                         // y (yaw)
  out[2] = c2 * c1 * s3 - s2 * s1 * c3;                         // z (roll)
  out[3] = c2 * c1 * c3 + s2 * s1 * s3;                         // w

  return out;
}

// quatRotateVec3: rotate a vector by a quaternion -> [x, y, z]
export function quatRotateVec3(q, v, out = new Float32Array(3)) {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const vx = v[0], vy = v[1], vz = v[2];

  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);

  // result = v + qw * t + cross(q.xyz, t)
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

// quatSlerp: spherical linear interpolation between quaternions -> [x, y, z, w]
export function quatSlerp(a, b, t, out = new Float32Array(4)) {
  let dot = a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3];

  // the short way round
  const bx = dot < 0 ? -b[0] : b[0];
  const by = dot < 0 ? -b[1] : b[1];
  const bz = dot < 0 ? -b[2] : b[2];
  const bw = dot < 0 ? -b[3] : b[3];

  if (dot < 0) dot = -dot;

  // nearly parallel: lerp and normalize
  if (dot > 0.9995) {
    out[0] = a[0] + (bx - a[0]) * t;
    out[1] = a[1] + (by - a[1]) * t;
    out[2] = a[2] + (bz - a[2]) * t;
    out[3] = a[3] + (bw - a[3]) * t;
    return quatNormalize(out, out);
  }

  // spherical interpolation
  const theta0 = Math.acos(dot);
  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.cos(theta) - dot * sinTheta / sinTheta0;
  const s1 = sinTheta / sinTheta0;
  out[0] = a[0] * s0 + bx * s1;
  out[1] = a[1] * s0 + by * s1;
  out[2] = a[2] * s0 + bz * s1;
  out[3] = a[3] * s0 + bw * s1;

  return out;
}