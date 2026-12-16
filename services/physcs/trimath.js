// trimath is the pure triangle math under collision and physics
// owns ray, closest-point, segment and swept-sphere tests on single triangles; stateless, no hot-path allocation

// CONTRACT: rayTriangle(o, d, a, b, c, maxT?) -> t | -1; closestPointTriangle(p, a, b, c, out) -> out;
//   closestSegmentSegment(p1, q1, p2, q2, outA, outB) -> sqDist; closestSegmentTriangle(p, q, a, b, c, outSeg,
//   outTri) -> sqDist; sweepSphereTriangle(center, radius, disp, a, b, c) -> { t, normal } | null; triangleNormal(a, b, c,
//   out) -> out

// INVARIANTS
// points are any indexable [x, y, z]; outputs are written into caller arrays
// triangles are double-sided everywhere
// rayTriangle returns the smallest t in [0, maxT] or -1
// sweepSphereTriangle returns the earliest t in [0, 1]; an initial overlap reports t 0 with the separating normal
// normals returned by sweeps point from the triangle toward the moving sphere

const EPS = 1e-9;

// dot product of two 3-vectors
function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

// write a - b into out
function sub(a, b, out) {
  out[0] = a[0] - b[0];
  out[1] = a[1] - b[1];
  out[2] = a[2] - b[2];
  return out;
}

// write a x b into out
function cross(a, b, out) {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  out[0] = x; out[1] = y; out[2] = z;
  return out;
}

const E1 = [0, 0, 0], E2 = [0, 0, 0], PV = [0, 0, 0], TV = [0, 0, 0], QV = [0, 0, 0];

// moller-trumbore ray test, double-sided; smallest t in [0, maxT] or -1
export function rayTriangle(o, d, a, b, c, maxT = Infinity) {
  sub(b, a, E1);
  sub(c, a, E2);
  cross(d, E2, PV);

  const det = dot(E1, PV);
  if (det > -EPS && det < EPS) return -1;

  const inv = 1 / det;

  sub(o, a, TV);

  const u = dot(TV, PV) * inv;
  if (u < 0 || u > 1) return -1;

  cross(TV, E1, QV);

  const v = dot(d, QV) * inv;
  if (v < 0 || u + v > 1) return -1;

  const t = dot(E2, QV) * inv;

  return t >= 0 && t <= maxT ? t : -1;
}

// unit face normal of a triangle (zero for degenerate triangles)
export function triangleNormal(a, b, c, out = [0, 0, 0]) {
  sub(b, a, E1);
  sub(c, a, E2);
  cross(E1, E2, out);

  const len = Math.hypot(out[0], out[1], out[2]);
  if (len < EPS) { out[0] = 0; out[1] = 0; out[2] = 0; return out; }

  out[0] /= len; out[1] /= len; out[2] /= len;

  return out;
}

const AB = [0, 0, 0], AC = [0, 0, 0], AP = [0, 0, 0], BP = [0, 0, 0], CP = [0, 0, 0];

// closest point on a triangle to p, by voronoi regions (ericson 5.1.5)
export function closestPointTriangle(p, a, b, c, out = [0, 0, 0]) {

  // vertex a
  sub(b, a, AB); sub(c, a, AC); sub(p, a, AP);

  const d1 = dot(AB, AP), d2 = dot(AC, AP);
  if (d1 <= 0 && d2 <= 0) { out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; return out; }

  // vertex b
  sub(p, b, BP);

  const d3 = dot(AB, BP), d4 = dot(AC, BP);
  if (d3 >= 0 && d4 <= d3) { out[0] = b[0]; out[1] = b[1]; out[2] = b[2]; return out; }

  // edge ab
  const vc = d1 * d4 - d3 * d2;

  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    out[0] = a[0] + AB[0] * v; out[1] = a[1] + AB[1] * v; out[2] = a[2] + AB[2] * v;
    return out;
  }

  // vertex c
  sub(p, c, CP);

  const d5 = dot(AB, CP), d6 = dot(AC, CP);
  if (d6 >= 0 && d5 <= d6) { out[0] = c[0]; out[1] = c[1]; out[2] = c[2]; return out; }

  // edge ac
  const vb = d5 * d2 - d1 * d6;

  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    out[0] = a[0] + AC[0] * w; out[1] = a[1] + AC[1] * w; out[2] = a[2] + AC[2] * w;
    return out;
  }

  // edge bc
  const va = d3 * d6 - d5 * d4;

  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    out[0] = b[0] + (c[0] - b[0]) * w; out[1] = b[1] + (c[1] - b[1]) * w; out[2] = b[2] + (c[2] - b[2]) * w;
    return out;
  }

  // inside the face
  const denom = 1 / (va + vb + vc);
  const v = vb * denom, w = vc * denom;
  out[0] = a[0] + AB[0] * v + AC[0] * w;
  out[1] = a[1] + AB[1] * v + AC[1] * w;
  out[2] = a[2] + AB[2] * v + AC[2] * w;

  return out;

}

const D1 = [0, 0, 0], D2 = [0, 0, 0], R = [0, 0, 0];

// closest points between segments p1q1 and p2q2 (ericson 5.1.9); returns the squared distance
export function closestSegmentSegment(p1, q1, p2, q2, outA = [0, 0, 0], outB = [0, 0, 0]) {

  sub(q1, p1, D1); sub(q2, p2, D2); sub(p1, p2, R);

  const a = dot(D1, D1), e = dot(D2, D2), f = dot(D2, R);

  // the parameter on each segment, clamped to it
  let s = 0, t = 0;

  if (a <= EPS && e <= EPS) {
    s = 0; t = 0;
  } else if (a <= EPS) {
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = dot(D1, R);
    if (e <= EPS) {
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = dot(D1, D2);
      const denom = a * e - b * b;
      s = denom > EPS ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); }
      else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); }
    }
  }

  // the closest points, and their squared distance
  for (let i = 0; i < 3; i += 1) {
    outA[i] = p1[i] + D1[i] * s;
    outB[i] = p2[i] + D2[i] * t;
  }

  const dx = outA[0] - outB[0], dy = outA[1] - outB[1], dz = outA[2] - outB[2];

  return dx * dx + dy * dy + dz * dz;

}

const SEG_D = [0, 0, 0], TMP_A = [0, 0, 0], TMP_B = [0, 0, 0];

// closest points between segment pq and a triangle; returns the squared distance (0 when they cross)
export function closestSegmentTriangle(p, q, a, b, c, outSeg = [0, 0, 0], outTri = [0, 0, 0]) {

  sub(q, p, SEG_D);

  const len = Math.hypot(SEG_D[0], SEG_D[1], SEG_D[2]);

  if (len > EPS) {
    const t = rayTriangle(p, SEG_D, a, b, c, 1);
    if (t >= 0) {
      for (let i = 0; i < 3; i += 1) outSeg[i] = outTri[i] = p[i] + SEG_D[i] * t;
      return 0;
    }
  }

  let best = Infinity;

  // keep the candidate pair when it is closer than the best so far
  const take = (sq, s, tr) => {
    if (sq < best) {
      best = sq;
      outSeg[0] = s[0]; outSeg[1] = s[1]; outSeg[2] = s[2];
      outTri[0] = tr[0]; outTri[1] = tr[1]; outTri[2] = tr[2];
    }
  };

  closestPointTriangle(p, a, b, c, TMP_B);
  take(sqDist(p, TMP_B), p, TMP_B);
  closestPointTriangle(q, a, b, c, TMP_B);
  take(sqDist(q, TMP_B), q, TMP_B);
  take(closestSegmentSegment(p, q, a, b, TMP_A, TMP_B), TMP_A, TMP_B);
  take(closestSegmentSegment(p, q, b, c, TMP_A, TMP_B), TMP_A, TMP_B);
  take(closestSegmentSegment(p, q, c, a, TMP_A, TMP_B), TMP_A, TMP_B);

  return best;

}

// squared distance between two points
function sqDist(a, b) {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

// smallest root of a t^2 + b t + c = 0 inside [0, 1], or -1
function smallestRoot(a, b, c, tol = EPS) {
  if (!(Math.abs(a) > tol)) return -1;

  const disc = b * b - 4 * a * c;
  if (disc < 0) return -1;

  const sq = Math.sqrt(disc);
  const r1 = (-b - sq) / (2 * a);
  const r2 = (-b + sq) / (2 * a);
  const lo = Math.min(r1, r2), hi = Math.max(r1, r2);
  if (lo >= 0 && lo <= 1) return lo;
  if (hi >= 0 && hi <= 1 && lo < 0) return -1; // started inside: handled by the overlap test

  return -1;
}

const N = [0, 0, 0], CPT = [0, 0, 0], HIT = [0, 0, 0], EDGE = [0, 0, 0], W = [0, 0, 0];

// earliest contact of a sphere moving by disp against a triangle, as { t, normal } or null
export function sweepSphereTriangle(center, radius, disp, a, b, c) {

  // already touching: a hit at 0, the normal away from the triangle
  closestPointTriangle(center, a, b, c, CPT);

  const d0 = Math.sqrt(sqDist(center, CPT));

  if (d0 < radius) {
    const normal = [center[0] - CPT[0], center[1] - CPT[1], center[2] - CPT[2]];

    if (d0 > EPS) { normal[0] /= d0; normal[1] /= d0; normal[2] /= d0; }
    else {
      triangleNormal(a, b, c, normal);
      if (dot(normal, disp) > 0) { normal[0] = -normal[0]; normal[1] = -normal[1]; normal[2] = -normal[2]; }
    }

    return { t: 0, normal };
  }

  // the face plane
  let bestT = Infinity;
  let best = null;

  triangleNormal(a, b, c, N);
  sub(center, a, W);

  let dist = dot(W, N);

  if (dist < 0) { N[0] = -N[0]; N[1] = -N[1]; N[2] = -N[2]; dist = -dist; }

  const dn = dot(disp, N);

  if (dn < -EPS) {
    const t = (dist - radius) / -dn;
    if (t >= 0 && t <= 1) {
      for (let i = 0; i < 3; i += 1) HIT[i] = center[i] + disp[i] * t - N[i] * radius;
      closestPointTriangle(HIT, a, b, c, CPT);
      if (sqDist(HIT, CPT) < 1e-10) { bestT = t; best = [N[0], N[1], N[2]]; }
    }
  }

  // missing the face: the vertices, then the edges
  if (!best) {
    const dd = dot(disp, disp);
    const verts = [a, b, c];

    for (const v of verts) {
      sub(center, v, W);
      const t = smallestRoot(dd, 2 * dot(disp, W), dot(W, W) - radius * radius, 1e-12 * dd);

      if (t >= 0 && t < bestT) {
        bestT = t;
        best = [center[0] + disp[0] * t - v[0], center[1] + disp[1] * t - v[1], center[2] + disp[2] * t - v[2]];
      }
    }

    for (let k = 0; k < 3; k += 1) {
      const e0 = verts[k], e1 = verts[(k + 1) % 3];
      sub(e1, e0, EDGE);
      sub(center, e0, W);

      const ee = dot(EDGE, EDGE);
      const de = dot(disp, EDGE);
      const we = dot(W, EDGE);
      const qa = ee * dd - de * de;
      const qb = 2 * (ee * dot(disp, W) - de * we);
      const qc = ee * (dot(W, W) - radius * radius) - we * we;

      // qa is length^4; a tolerance relative to ee*dd keeps short edges and small steps from reading as parallel
      const t = smallestRoot(qa, qb, qc, 1e-12 * ee * dd);
      if (t < 0 || t >= bestT) continue;

      const s = (we + de * t) / ee;
      if (s < 0 || s > 1) continue;

      bestT = t;
      best = [
        center[0] + disp[0] * t - (e0[0] + EDGE[0] * s),
        center[1] + disp[1] * t - (e0[1] + EDGE[1] * s),
        center[2] + disp[2] * t - (e0[2] + EDGE[2] * s),
      ];
    }
  }

  // the earliest hit, with a unit normal
  if (!best) return null;

  const len = Math.hypot(best[0], best[1], best[2]) || 1;

  return { t: bestT, normal: [best[0] / len, best[1] / len, best[2] / len] };

}