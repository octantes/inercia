// matrix is the 4x4 matrix math transforms, views and projections are written in
// owns building, multiplying, inverting and projecting 4x4 matrices

// CONTRACT: mat4Identity, mat4Multiply, mat4LookAt, mat4Translation, mat4RotateY, mat4RotateX, mat4Scale, mat4Compose,
//   mat4Determinant, mat4Invert, mat4Orthographic, mat4Perspective

// INVARIANTS
// pure functions: inputs are never mutated unless an output array is provided
// output arrays are written in full; no partial updates
// matrices are Float32Array(16), column-major, matching WebGL/WebGPU conventions
// a singular matrix inverts to the identity; mat4Determinant says when that happened

// mat4Identity: identity matrix -> Float32Array(16)
export function mat4Identity(out = new Float32Array(16)) {
  out[0]=1; out[1]=0; out[2]=0; out[3]=0;
  out[4]=0; out[5]=1; out[6]=0; out[7]=0;
  out[8]=0; out[9]=0; out[10]=1; out[11]=0;
  out[12]=0; out[13]=0; out[14]=0; out[15]=1;
  return out;
}

// mat4Multiply: multiply two matrices -> Float32Array(16)
export function mat4Multiply(a, b, out = new Float32Array(16)) {

  // read inputs into locals first (alias-safe: out may equal a or b)
  const a00=a[0],a01=a[1],a02=a[2],a03=a[3];
  const a04=a[4],a05=a[5],a06=a[6],a07=a[7];
  const a08=a[8],a09=a[9],a10=a[10],a11=a[11];
  const a12=a[12],a13=a[13],a14=a[14],a15=a[15];
  const b00=b[0],b01=b[1],b02=b[2],b03=b[3];
  const b04=b[4],b05=b[5],b06=b[6],b07=b[7];
  const b08=b[8],b09=b[9],b10=b[10],b11=b[11];
  const b12=b[12],b13=b[13],b14=b[14],b15=b[15];
  out[0]  = a00*b00 + a04*b01 + a08*b02 + a12*b03;
  out[1]  = a01*b00 + a05*b01 + a09*b02 + a13*b03;
  out[2]  = a02*b00 + a06*b01 + a10*b02 + a14*b03;
  out[3]  = a03*b00 + a07*b01 + a11*b02 + a15*b03;
  out[4]  = a00*b04 + a04*b05 + a08*b06 + a12*b07;
  out[5]  = a01*b04 + a05*b05 + a09*b06 + a13*b07;
  out[6]  = a02*b04 + a06*b05 + a10*b06 + a14*b07;
  out[7]  = a03*b04 + a07*b05 + a11*b06 + a15*b07;
  out[8]  = a00*b08 + a04*b09 + a08*b10 + a12*b11;
  out[9]  = a01*b08 + a05*b09 + a09*b10 + a13*b11;
  out[10] = a02*b08 + a06*b09 + a10*b10 + a14*b11;
  out[11] = a03*b08 + a07*b09 + a11*b10 + a15*b11;
  out[12] = a00*b12 + a04*b13 + a08*b14 + a12*b15;
  out[13] = a01*b12 + a05*b13 + a09*b14 + a13*b15;
  out[14] = a02*b12 + a06*b13 + a10*b14 + a14*b15;
  out[15] = a03*b12 + a07*b13 + a11*b14 + a15*b15;

  return out;

}

// mat4LookAt: view matrix from eye/target/up -> Float32Array(16)
export function mat4LookAt(eye, target, up, out = new Float32Array(16)) {

  const zx = eye[0] - target[0];
  const zy = eye[1] - target[1];
  const zz = eye[2] - target[2];
  const zlen = Math.sqrt(zx*zx + zy*zy + zz*zz) || 1;
  const zxN = zx / zlen, zyN = zy / zlen, zzN = zz / zlen;

  const ux = up[0], uy = up[1], uz = up[2];
  const xx = uy * zzN - uz * zyN;
  const xy = uz * zxN - ux * zzN;
  const xz = ux * zyN - uy * zxN;
  const xlen = Math.sqrt(xx*xx + xy*xy + xz*xz) || 1;
  const xxN = xx / xlen, xyN = xy / xlen, xzN = xz / xlen;

  const yx = zyN * xzN - zzN * xyN;
  const yy = zzN * xxN - zxN * xzN;
  const yz = zxN * xyN - zyN * xxN;

  out[0] = xxN; out[1] = yx; out[2] = zxN; out[3] = 0;
  out[4] = xyN; out[5] = yy; out[6] = zyN; out[7] = 0;
  out[8] = xzN; out[9] = yz; out[10] = zzN; out[11] = 0;
  out[12] = -(xxN * eye[0] + xyN * eye[1] + xzN * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zxN * eye[0] + zyN * eye[1] + zzN * eye[2]);
  out[15] = 1;

  return out;

}

// mat4Translation: translation matrix -> Float32Array(16)
export function mat4Translation(x, y, z, out = new Float32Array(16)) {
  out[0]=1; out[1]=0; out[2]=0; out[3]=0;
  out[4]=0; out[5]=1; out[6]=0; out[7]=0;
  out[8]=0; out[9]=0; out[10]=1; out[11]=0;
  out[12]=x; out[13]=y; out[14]=z; out[15]=1;
  return out;
}

// mat4RotateY: rotation around Y axis (right-handed) -> Float32Array(16)
export function mat4RotateY(angle, out = new Float32Array(16)) {
  const c = Math.cos(angle), s = Math.sin(angle);
  out[0]=c; out[1]=0; out[2]=-s; out[3]=0;
  out[4]=0; out[5]=1; out[6]=0; out[7]=0;
  out[8]=s; out[9]=0; out[10]=c; out[11]=0;
  out[12]=0; out[13]=0; out[14]=0; out[15]=1;
  return out;
}

// mat4RotateX: rotation around X axis (right-handed) -> Float32Array(16)
export function mat4RotateX(angle, out = new Float32Array(16)) {
  const c = Math.cos(angle), s = Math.sin(angle);
  out[0]=1; out[1]=0; out[2]=0; out[3]=0;
  out[4]=0; out[5]=c; out[6]=s; out[7]=0;
  out[8]=0; out[9]=-s; out[10]=c; out[11]=0;
  out[12]=0; out[13]=0; out[14]=0; out[15]=1;
  return out;
}

// mat4Scale: scale matrix -> Float32Array(16)
export function mat4Scale(x, y, z, out = new Float32Array(16)) {
  out[0]=x; out[1]=0; out[2]=0; out[3]=0;
  out[4]=0; out[5]=y; out[6]=0; out[7]=0;
  out[8]=0; out[9]=0; out[10]=z; out[11]=0;
  out[12]=0; out[13]=0; out[14]=0; out[15]=1;
  return out;
}

// mat4Compose: TRS matrix (position, rotation quaternion, scale) -> Float32Array(16)
export function mat4Compose(position, rotation, scale, out = new Float32Array(16)) {
  const x = rotation[0], y = rotation[1], z = rotation[2], w = rotation[3];
  const sx = scale[0], sy = scale[1], sz = scale[2];
  const px = position[0], py = position[1], pz = position[2];

  // rotation matrix
  const xx = x*x, yy = y*y, zz = z*z;
  const xy = x*y, xz = x*z, yz = y*z;
  const wx = w*x, wy = w*y, wz = w*z;
  out[0] = (1 - 2*(yy+zz)) * sx;
  out[1] = (2*(xy+wz)) * sx;
  out[2] = (2*(xz-wy)) * sx;
  out[3] = 0;
  out[4] = (2*(xy-wz)) * sy;
  out[5] = (1 - 2*(xx+zz)) * sy;
  out[6] = (2*(yz+wx)) * sy;
  out[7] = 0;
  out[8] = (2*(xz+wy)) * sz;
  out[9] = (2*(yz-wx)) * sz;
  out[10] = (1 - 2*(xx+yy)) * sz;
  out[11] = 0;
  out[12] = px;
  out[13] = py;
  out[14] = pz;
  out[15] = 1;

  return out;
}

// mat4Determinant: the determinant of a 4x4 matrix; 0 means it has no inverse -> number
export function mat4Determinant(m) {
  const a = m[0], b = m[4], c = m[8], d = m[12];
  const e = m[1], f = m[5], g = m[9], h = m[13];
  const i = m[2], j = m[6], k = m[10], l = m[14];
  const mm = m[3], n = m[7], o = m[11], p = m[15];

  return a * (f * (k * p - l * o) - g * (j * p - l * n) + h * (j * o - k * n))
       - b * (e * (k * p - l * o) - g * (i * p - l * mm) + h * (i * o - k * mm))
       + c * (e * (j * p - l * n) - f * (i * p - l * mm) + h * (i * n - j * mm))
       - d * (e * (j * o - k * n) - f * (i * o - k * mm) + g * (i * n - j * mm));
}

// mat4Invert: invert a 4x4 matrix; a singular one inverts to the identity (check mat4Determinant first) -> Float32Array(16)
export function mat4Invert(m, out = new Float32Array(16)) {

  const a = m[0], b = m[4], c = m[8], d = m[12];
  const e = m[1], f = m[5], g = m[9], h = m[13];
  const i = m[2], j = m[6], k = m[10], l = m[14];
  const mm = m[3], n = m[7], o = m[11], p = m[15];

  const det = a * (f * (k * p - l * o) - g * (j * p - l * n) + h * (j * o - k * n))
            - b * (e * (k * p - l * o) - g * (i * p - l * mm) + h * (i * o - k * mm))
            + c * (e * (j * p - l * n) - f * (i * p - l * mm) + h * (i * n - j * mm))
            - d * (e * (j * o - k * n) - f * (i * o - k * mm) + g * (i * n - j * mm));

  if (det === 0) {
    mat4Identity(out);
    return out;
  }

  const invDet = 1 / det;

  out[0] = (f * (k * p - l * o) - g * (j * p - l * n) + h * (j * o - k * n)) * invDet;
  out[1] = -(e * (k * p - l * o) - g * (i * p - l * mm) + h * (i * o - k * mm)) * invDet;
  out[2] = (e * (j * p - l * n) - f * (i * p - l * mm) + h * (i * n - j * mm)) * invDet;
  out[3] = -(e * (j * o - k * n) - f * (i * o - k * mm) + g * (i * n - j * mm)) * invDet;
  out[4] = -(b * (k * p - l * o) - c * (j * p - l * n) + d * (j * o - k * n)) * invDet;
  out[5] = (a * (k * p - l * o) - c * (i * p - l * mm) + d * (i * o - k * mm)) * invDet;
  out[6] = -(a * (j * p - l * n) - b * (i * p - l * mm) + d * (i * n - j * mm)) * invDet;
  out[7] = (a * (j * o - k * n) - b * (i * o - k * mm) + c * (i * n - j * mm)) * invDet;
  out[8] = (b * (g * p - h * o) - c * (f * p - h * n) + d * (f * o - g * n)) * invDet;
  out[9] = -(a * (g * p - h * o) - c * (e * p - h * mm) + d * (e * o - g * mm)) * invDet;
  out[10] = (a * (f * p - h * n) - b * (e * p - h * mm) + d * (e * n - f * mm)) * invDet;
  out[11] = -(a * (f * o - g * n) - b * (e * o - g * mm) + c * (e * n - f * mm)) * invDet;
  out[12] = -(b * (g * l - h * k) - c * (f * l - h * j) + d * (f * k - g * j)) * invDet;
  out[13] = (a * (g * l - h * k) - c * (e * l - h * i) + d * (e * k - g * i)) * invDet;
  out[14] = -(a * (f * l - h * j) - b * (e * l - h * i) + d * (e * j - f * i)) * invDet;
  out[15] = (a * (f * k - g * j) - b * (e * k - g * i) + c * (e * j - f * i)) * invDet;

  return out;

}

// mat4Orthographic: orthographic projection matrix -> Float32Array(16)
export function mat4Orthographic(left, right, bottom, top, near, far, out = new Float32Array(16)) {
  const rl = 1 / (right - left);
  const tb = 1 / (top - bottom);
  const fn = 1 / (far - near);
  out[0] = 2 * rl; out[1] = 0; out[2] = 0; out[3] = 0;
  out[4] = 0; out[5] = 2 * tb; out[6] = 0; out[7] = 0;
  out[8] = 0; out[9] = 0; out[10] = -2 * fn; out[11] = 0;
  out[12] = -(right + left) * rl; out[13] = -(top + bottom) * tb; out[14] = -(far + near) * fn; out[15] = 1;

  return out;
}

// mat4Perspective: perspective projection matrix -> Float32Array(16)
export function mat4Perspective(fovy, aspect, near, far, out = new Float32Array(16)) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  out[0] = f / aspect; out[1] = 0; out[2] = 0; out[3] = 0;
  out[4] = 0; out[5] = f; out[6] = 0; out[7] = 0;
  out[8] = 0; out[9] = 0; out[10] = (far + near) * nf; out[11] = -1;
  out[12] = 0; out[13] = 0; out[14] = (2 * far * near) * nf; out[15] = 0;

  return out;
}