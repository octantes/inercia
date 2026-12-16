// ribbon is camera-facing line geometry shared by every line renderer
// owns the corner math for a thick line; the caller owns upload and draw

// CONTRACT: lineCorners(a, b, thickness, forward, up?) -> [vec3, vec3, vec3, vec3]; screenThickness(a, b, eye, pixelWidth,
//   halfFovTan, viewportHeight, forward?) -> number

// INVARIANTS
// lineCorners always returns four corners in quad order (a-left, a-right, b-right, b-left)
// thickness <= 0 yields a degenerate but valid quad
// a zero-length segment is treated as one unit long so corners stay finite
// a segment parallel to the view falls back to the supplied up vector
// screenThickness is positive for any segment; depth is clamped before the eye
// inputs are never mutated

// cross product of two plain vec3 tuples
function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// length of a plain vec3 tuple
function length(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

// build the four camera-facing corners of one line segment
export function lineCorners(a, b, thickness, forward, up = [0, 1, 0]) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  const dir = [dx / len, dy / len, dz / len];

  let side = cross(dir, forward);

  const sideLen = length(side);

  // a line parallel to the view has no cross product; use the supplied up axis
  if (sideLen < 1e-5) side = [up[0], up[1], up[2]];
  else side = [side[0] / sideLen, side[1] / sideLen, side[2] / sideLen];

  const h = Math.max(0, thickness) * 0.5;

  return [
    [a[0] - side[0] * h, a[1] - side[1] * h, a[2] - side[2] * h],
    [a[0] + side[0] * h, a[1] + side[1] * h, a[2] + side[2] * h],
    [b[0] + side[0] * h, b[1] + side[1] * h, b[2] + side[2] * h],
    [b[0] - side[0] * h, b[1] - side[1] * h, b[2] - side[2] * h],
  ];
}

// convert a constant pixel width into world thickness at the segment midpoint
export function screenThickness(a, b, eye, pixelWidth, halfFovTan, viewportHeight, forward = [0, 0, -1]) {
  const mx = (a[0] + b[0]) * 0.5;
  const my = (a[1] + b[1]) * 0.5;
  const mz = (a[2] + b[2]) * 0.5;
  const height = viewportHeight > 0 ? viewportHeight : 1;

  // constant pixel width follows view-space depth, not radial distance
  const depth = Math.max(1e-4,
    (mx - eye[0]) * forward[0] + (my - eye[1]) * forward[1] + (mz - eye[2]) * forward[2]);
  return pixelWidth * 2 * halfFovTan * depth / height;
}