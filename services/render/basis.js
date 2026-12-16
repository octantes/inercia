// basis is the camera frame a standee rig faces: an orthonormal forward, right and up from whatever the caller has
// owns reading vectors from a camera, a plain basis, or nothing, and completing the axes it was not given

// CONTRACT: rigBasis(source?) -> { origin, forward, right, up }

// INVARIANTS
// rigBasis returns unit forward/right/up and copies the source position into origin
// a source may give vectors as arrays or as getters; the first finite one under each name wins
// with nothing given it is the identity frame looking down -z
// a supplied right/up pair is kept as given (normalized), so roll survives

// return the length of a 3D vector
const length = (v) => Math.hypot(v[0], v[1], v[2]);

// return a normalized copy of a vector, or the fallback when it is degenerate
function normalize(v, fallback) {
  const len = length(v);
  if (!Number.isFinite(len) || len < 1e-9) return [...fallback];
  return [v[0] / len + 0, v[1] / len + 0, v[2] / len + 0];
}

// return the cross product of two 3D vectors
function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// read the first finite 3D array from a value or getter, else the fallback
function readVector(source, names, fallback) {
  if (source && typeof source === "object") {
    for (const name of names) {
      const value = source[name];
      const raw = typeof value === "function" ? value() : value;
      if (raw && raw.length >= 3 && Number.isFinite(raw[0]) && Number.isFinite(raw[1]) && Number.isFinite(raw[2])) {
        return [raw[0], raw[1], raw[2]];
      }
    }
  }
  return fallback;
}

// build an orthonormal camera basis from a camera, a plain basis, or nothing
export function rigBasis(source = null) {
  const origin = readVector(source, ["origin", "position"], [0, 0, 0]);
  const forward = normalize(readVector(source, ["forward", "getForward", "forwardVector"], [0, 0, -1]), [0, 0, -1]);
  const upHint = normalize(readVector(source, ["up", "getUp", "upVector"], [0, 1, 0]), [0, 1, 0]);

  let right = readVector(source, ["right", "getRight"], null);
  let up = readVector(source, ["up", "getUp", "upVector"], null);

  // derive whichever axis the caller did not supply, keeping a supplied pair as-is for roll
  if (!right) right = normalize(cross(forward, upHint), [1, 0, 0]);
  else right = normalize(right, [1, 0, 0]);
  if (!up) up = normalize(cross(right, forward), [0, 1, 0]);
  else up = normalize(up, [0, 1, 0]);
  return { origin, forward, right, up };
}