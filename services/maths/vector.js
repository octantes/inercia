// vector is the 3d vector math everything is written in
// owns vec3 creation, arithmetic, length, interpolation, and reflection and refraction about a surface normal

// CONTRACT: vec3, vec3Add, vec3Sub, vec3Scale, vec3Dot, vec3Cross, vec3Length, vec3Normalize, vec3Lerp, vec3Reflect,
//   vec3Refract(d, n, eta, out?) -> [x, y, z] | null

// INVARIANTS
// pure functions: inputs are never mutated unless an output array is provided
// output arrays are written in full; no partial updates
// vectors are Float32Array(3); every function writes into out when given one, else into a fresh array
// reflect and refract take a unit direction d and a unit normal n facing against it (dot(d, n) <= 0)
// eta is the ratio n1 / n2 of the refractive indices; refract returns null on total internal reflection, out untouched

// vec3: create a 3D vector -> [x, y, z]
export function vec3(x = 0, y = 0, z = 0) {
  return new Float32Array([x, y, z]);
}

// vec3Add: add two vectors -> [x, y, z]
export function vec3Add(a, b, out = new Float32Array(3)) {
  out[0] = a[0] + b[0];
  out[1] = a[1] + b[1];
  out[2] = a[2] + b[2];
  return out;
}

// vec3Sub: subtract two vectors -> [x, y, z]
export function vec3Sub(a, b, out = new Float32Array(3)) {
  out[0] = a[0] - b[0];
  out[1] = a[1] - b[1];
  out[2] = a[2] - b[2];
  return out;
}

// vec3Scale: scale a vector by a scalar -> [x, y, z]
export function vec3Scale(a, s, out = new Float32Array(3)) {
  out[0] = a[0] * s;
  out[1] = a[1] * s;
  out[2] = a[2] * s;
  return out;
}

// vec3Dot: dot product of two vectors -> number
export function vec3Dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

// vec3Cross: cross product of two vectors -> [x, y, z]
export function vec3Cross(a, b, out = new Float32Array(3)) {
  const ax = a[0], ay = a[1], az = a[2];
  const bx = b[0], by = b[1], bz = b[2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
  return out;
}

// vec3Length: length of a vector -> number
export function vec3Length(a) {
  return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
}

// vec3Normalize: normalize a vector -> [x, y, z]
export function vec3Normalize(a, out = new Float32Array(3)) {
  const len = vec3Length(a);
  if (len === 0) { out[0] = 0; out[1] = 0; out[2] = 0; return out; }
  out[0] = a[0] / len;
  out[1] = a[1] / len;
  out[2] = a[2] / len;
  return out;
}

// vec3Lerp: linear interpolation between two vectors -> [x, y, z]
export function vec3Lerp(a, b, t, out = new Float32Array(3)) {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

// vec3Reflect: mirror a direction about a surface normal -> [x, y, z]
export function vec3Reflect(d, n, out = new Float32Array(3)) {
  const k = 2 * vec3Dot(d, n);
  out[0] = d[0] - k * n[0];
  out[1] = d[1] - k * n[1];
  out[2] = d[2] - k * n[2];
  return out;
}

// vec3Refract: bend a direction through a surface by snell's law, null on total internal reflection -> [x, y, z] | null
export function vec3Refract(d, n, eta, out = new Float32Array(3)) {
  const cos = -vec3Dot(d, n);
  const k = 1 - eta * eta * (1 - cos * cos);
  if (k < 0) return null;

  const m = eta * cos - Math.sqrt(k);
  out[0] = eta * d[0] + m * n[0];
  out[1] = eta * d[1] + m * n[1];
  out[2] = eta * d[2] + m * n[2];

  return out;
}