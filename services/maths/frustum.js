// frustum is the six culling planes of a view-projection matrix
// owns extracting and normalizing frustum planes

// CONTRACT: extractFrustumPlanes

// INVARIANTS
// pure functions: inputs are never mutated unless an output array is provided
// output arrays are written in full; no partial updates
// Gribb-Hartmann planes from a column-major view-projection, six Float32Array(4) [a, b, c, d], normals normalized

// extractFrustumPlanes: the six planes of a column-major view-projection matrix, into planes when given -> [a, b, c, d][]
export function extractFrustumPlanes(vp, planes) {
  if (!planes) planes = [new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4), new Float32Array(4)];

  // left
  planes[0][0] = vp[3] + vp[0]; planes[0][1] = vp[7] + vp[4]; planes[0][2] = vp[11] + vp[8]; planes[0][3] = vp[15] + vp[12];

  // right
  planes[1][0] = vp[3] - vp[0]; planes[1][1] = vp[7] - vp[4]; planes[1][2] = vp[11] - vp[8]; planes[1][3] = vp[15] - vp[12];

  // bottom
  planes[2][0] = vp[3] + vp[1]; planes[2][1] = vp[7] + vp[5]; planes[2][2] = vp[11] + vp[9]; planes[2][3] = vp[15] + vp[13];

  // top
  planes[3][0] = vp[3] - vp[1]; planes[3][1] = vp[7] - vp[5]; planes[3][2] = vp[11] - vp[9]; planes[3][3] = vp[15] - vp[13];

  // near
  planes[4][0] = vp[3] + vp[2]; planes[4][1] = vp[7] + vp[6]; planes[4][2] = vp[11] + vp[10]; planes[4][3] = vp[15] + vp[14];

  // far
  planes[5][0] = vp[3] - vp[2]; planes[5][1] = vp[7] - vp[6]; planes[5][2] = vp[11] - vp[10]; planes[5][3] = vp[15] - vp[14];

  for (let i = 0; i < 6; i++) {
    const p = planes[i];
    const len = Math.sqrt(p[0]*p[0] + p[1]*p[1] + p[2]*p[2]) || 1;
    p[0] /= len; p[1] /= len; p[2] /= len; p[3] /= len;
  }

  return planes;
}