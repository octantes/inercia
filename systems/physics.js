// physics is the small rigid-body solver: spheres, boxes and capsules, sequential impulses, friction, sleep
// owns body state, contacts against bodies and the collision service's meshes and boxes, and syncing onto entities

// CONTRACT: createPhysics(options) -> { id, phase, order, tick, step, createBody, removeBody, getBody, bodies, raycast,
//   contacts, stats, dispose }

// RETURNS: createBody({ shape, type?, mass?, position?, rotation?, velocity?, angularVelocity?, restitution?, friction?,
//   rollingFriction?, linearDamping?, angularDamping?, entity?, follow?, canSleep? }) -> body

// INVARIANTS
// physics advances only through tick(ctx) or step(dt) with the fixed dt it is given; it never reads a clock
// bodies are stepped in creation order with no randomness, so the same inputs give the same motion
// dynamic bodies integrate gravity and forces; static ones never move; kinematic ones move by follow or setPosition
// kinematic bodies push dynamic ones with infinite mass
// penetration is fixed by split impulses: pseudo velocities that move positions this step, then are discarded
// so resting bodies carry no correction velocity
// contacts are matched across steps by pair and quantized local point and warm-started with last step's impulses
// a bounce rebounds from the speed at the surface, so a lively ball loses height each bounce and sleeps
// contact normals point from b toward a; a capsule cap past a triangle's plane is pushed back to the body's side
// impulses never pull (accumulated normal impulse >= 0), and friction stays inside the coulomb cone
// rollingFriction slows spin by coefficient * m * g * radius while touching, so balls and capsules roll to a stop
// a sleeping body is infinite mass to the solver until it wakes;
// a body below the sleep thresholds for sleepTime sleeps; contact with a moving body, an impulse or set* wakes it
// the world (mesh colliders and scene boxes) is static to physics; entities that carry a body are never world boxes
// a body writes its position and rotation into entity.local after every step, so scene interpolation applies as is
// bodies live in world space; a parented entity's pose is written through the inverse of its parent's world
// so the parent's offset is never applied twice
// createBody refuses what would poison the solver: non-positive or non-finite sizes, bad friction or damping,
// restitution outside 0..1, a non-finite pose or velocity
// capsules stand along their local y axis; height is the full height including both caps
// a dynamic body moving over half its inner radius in a step first sweeps that sphere against the static world
// it stops at the hit and bounces by its restitution, so thrown bodies never tunnel through thin walls
// the sweep uses collision when given, else the scene's boxes, so CCD never depends on an optional capability
// it then sweeps against every other body along their relative motion; at first touch both stop short and bounce
// so a fast body never passes through another

import { defineFactory, finishApi, vec3Arg } from "../control/factory.js";
import { closestPointTriangle, closestSegmentSegment, triangleNormal } from "../services/physcs/trimath.js";
import { mat4Invert } from "../services/maths/matrix.js";

const SHAPES = new Set(["sphere", "box", "capsule"]);
const TYPES = new Set(["dynamic", "static", "kinematic"]);

// dot product
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// cross product into a new array
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// rotate a vector by a unit quaternion
function rotate(q, v) {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}

// the three local axes of a rotation as world vectors
function axesOf(q) {
  return [rotate(q, [1, 0, 0]), rotate(q, [0, 1, 0]), rotate(q, [0, 0, 1])];
}

// an orthonormal pair perpendicular to n
function tangents(n) {
  const t1 = Math.abs(n[0]) > 0.57 ? [n[1], -n[0], 0] : [0, n[2], -n[1]];
  const len = Math.hypot(t1[0], t1[1], t1[2]);
  t1[0] /= len; t1[1] /= len; t1[2] /= len;
  return [t1, cross(n, t1)];
}

// world proxy of a body or a static box: centre, axes, extents and segment
function proxyOf(body) {
  const shape = body.shape;
  const c = body.position;
  if (shape.type === "sphere") return { kind: "sphere", c, r: shape.radius, p: c, q: c };

  if (shape.type === "capsule") {
    const up = rotate(body.rotation, [0, shape.half, 0]);
    return { kind: "capsule", c, r: shape.radius, p: [c[0] - up[0], c[1] - up[1], c[2] - up[2]], q: [c[0] + up[0], c[1] + up[1], c[2] + up[2]] };
  }

  return { kind: "box", c, axes: axesOf(body.rotation), h: shape.halfExtents };
}

// the eight corners of a box proxy
function boxCorners(box) {
  const out = [];

  for (let i = 0; i < 8; i += 1) {
    const sx = i & 1 ? 1 : -1, sy = i & 2 ? 1 : -1, sz = i & 4 ? 1 : -1;
    const v = [box.c[0], box.c[1], box.c[2]];

    for (let k = 0; k < 3; k += 1) {
      const s = [sx, sy, sz][k] * box.h[k];
      v[0] += box.axes[k][0] * s; v[1] += box.axes[k][1] * s; v[2] += box.axes[k][2] * s;
    }

    out.push(v);
  }

  return out;
}

// closest point on a box proxy to p, and whether p was inside
function closestOnBox(box, p) {
  const d = [p[0] - box.c[0], p[1] - box.c[1], p[2] - box.c[2]];
  const out = [box.c[0], box.c[1], box.c[2]];

  let inside = true;

  for (let k = 0; k < 3; k += 1) {
    let t = dot(d, box.axes[k]);
    if (t > box.h[k]) { t = box.h[k]; inside = false; }
    else if (t < -box.h[k]) { t = -box.h[k]; inside = false; }
    out[0] += box.axes[k][0] * t; out[1] += box.axes[k][1] * t; out[2] += box.axes[k][2] * t;
  }

  return { point: out, inside };
}

// contact of a sphere (centre, radius) against a box proxy; normal points from box to sphere
function sphereBox(c, r, box) {
  const { point, inside } = closestOnBox(box, c);

  if (!inside) {
    const d = [c[0] - point[0], c[1] - point[1], c[2] - point[2]];
    const dist = Math.hypot(d[0], d[1], d[2]);
    if (dist >= r || dist < 1e-9) return null;
    return { normal: [d[0] / dist, d[1] / dist, d[2] / dist], point, depth: r - dist };
  }

  const local = [0, 1, 2].map((k) => dot([c[0] - box.c[0], c[1] - box.c[1], c[2] - box.c[2]], box.axes[k]));

  let axis = 0, best = Infinity, sign = 1;

  for (let k = 0; k < 3; k += 1) {
    const gap = box.h[k] - Math.abs(local[k]);
    if (gap < best) { best = gap; axis = k; sign = local[k] >= 0 ? 1 : -1; }
  }

  const n = box.axes[axis].map((v) => v * sign);

  return { normal: n, point: [c[0] - n[0] * best, c[1] - n[1] * best, c[2] - n[2] * best], depth: best + r };
}

// closest point on segment pq to point x
function closestOnSegment(p, q, x) {
  const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  const len2 = dot(d, d);
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, dot([x[0] - p[0], x[1] - p[1], x[2] - p[2]], d) / len2)) : 0;
  return [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t];
}

// contacts of a round proxy (sphere or capsule) against a box proxy; normals point from box to round
function roundBox(round, box) {
  const out = [];

  if (round.kind === "sphere") {
    const c = sphereBox(round.c, round.r, box);
    if (c) out.push(c);
    return out;
  }

  for (const end of [round.p, round.q]) {
    const c = sphereBox(end, round.r, box);
    if (c) out.push(c);
  }

  if (out.length === 0) {
    let x = closestOnSegment(round.p, round.q, box.c);
    for (let i = 0; i < 4; i += 1) x = closestOnSegment(round.p, round.q, closestOnBox(box, x).point);
    const c = sphereBox(x, round.r, box);
    if (c) out.push(c);
  }

  return out;
}

// contacts between two round proxies; normals point from b to a
function roundRound(a, b) {
  const pa = [0, 0, 0], pb = [0, 0, 0];
  const out = [];

  // add a sphere-sphere contact between two points
  const add = (x, y) => {
    const d = [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
    const dist = Math.hypot(d[0], d[1], d[2]);
    if (dist >= a.r + b.r) return;
    const n = dist > 1e-9 ? [d[0] / dist, d[1] / dist, d[2] / dist] : [0, 1, 0];
    out.push({ normal: n, point: [y[0] + n[0] * b.r, y[1] + n[1] * b.r, y[2] + n[2] * b.r], depth: a.r + b.r - dist });
  };

  closestSegmentSegment(a.p, a.q, b.p, b.q, pa, pb);
  add(pa, pb);

  if (a.kind === "capsule" && b.kind === "capsule") {
    const da = [a.q[0] - a.p[0], a.q[1] - a.p[1], a.q[2] - a.p[2]];
    const db = [b.q[0] - b.p[0], b.q[1] - b.p[1], b.q[2] - b.p[2]];
    const cosine = Math.abs(dot(da, db)) / (Math.hypot(...da) * Math.hypot(...db) || 1);

    if (cosine > 0.95) {
      out.length = 0;
      for (const end of [a.p, a.q]) add(end, closestOnSegment(b.p, b.q, end));
      if (out.length === 0) add(pa, pb);
    }
  }

  return out;
}

// separating-axis contacts between two box proxies; normals point from b to a
function boxBox(a, b) {

  const T = [a.c[0] - b.c[0], a.c[1] - b.c[1], a.c[2] - b.c[2]];

  let best = Infinity, bestAxis = null, bestKind = null, bestI = -1, bestJ = -1;

  // test one candidate axis and keep it when it overlaps least
  const test = (axis, kind, i, j, bias) => {
    const len = Math.hypot(axis[0], axis[1], axis[2]);
    if (len < 1e-6) return true;

    const L = [axis[0] / len, axis[1] / len, axis[2] / len];
    const ra = a.h[0] * Math.abs(dot(a.axes[0], L)) + a.h[1] * Math.abs(dot(a.axes[1], L)) + a.h[2] * Math.abs(dot(a.axes[2], L));
    const rb = b.h[0] * Math.abs(dot(b.axes[0], L)) + b.h[1] * Math.abs(dot(b.axes[1], L)) + b.h[2] * Math.abs(dot(b.axes[2], L));
    const overlap = ra + rb - Math.abs(dot(T, L));
    if (overlap < 0) return false;

    if (overlap * bias < best) {
      best = overlap * bias;
      bestAxis = dot(T, L) >= 0 ? L : [-L[0], -L[1], -L[2]];
      bestKind = kind; bestI = i; bestJ = j;
    }

    return true;
  };

  for (let i = 0; i < 3; i += 1) if (!test(a.axes[i], "a", i, -1, 1)) return [];
  for (let j = 0; j < 3; j += 1) if (!test(b.axes[j], "b", -1, j, 1)) return [];
  for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) if (!test(cross(a.axes[i], b.axes[j]), "edge", i, j, 1.05)) return [];

  const n = bestAxis;
  const out = [];

  if (bestKind === "a" || bestKind === "b") {
    const ref = bestKind === "a" ? a : b;
    const inc = bestKind === "a" ? b : a;
    const axis = bestKind === "a" ? bestI : bestJ;

    // the reference face faces the incident box: its outward normal is -n for a, +n for b
    const faceN = bestKind === "a" ? [-n[0], -n[1], -n[2]] : n;

    for (const v of clipIncidentFace(ref, inc, axis, faceN)) {
      const depth = ref.h[axis] - dot([v[0] - ref.c[0], v[1] - ref.c[1], v[2] - ref.c[2]], faceN);
      if (depth <= 0) continue;
      const point = [v[0] + faceN[0] * depth * 0.5, v[1] + faceN[1] * depth * 0.5, v[2] + faceN[2] * depth * 0.5];
      out.push({ normal: n, point, depth });
    }
  }

  if (out.length === 0) {
    // the box corner furthest along dir, ignoring the axis the edge runs along
    const support = (box, dir, skip) => {
      const p = [box.c[0], box.c[1], box.c[2]];

      for (let k = 0; k < 3; k += 1) {
        if (k === skip) continue;
        const s = dot(box.axes[k], dir) >= 0 ? box.h[k] : -box.h[k];
        p[0] += box.axes[k][0] * s; p[1] += box.axes[k][1] * s; p[2] += box.axes[k][2] * s;
      }

      return p;
    };
    const ia = bestI >= 0 ? bestI : 0, jb = bestJ >= 0 ? bestJ : 0;
    const ca = support(a, [-n[0], -n[1], -n[2]], ia), cb = support(b, n, jb);
    const ea = a.axes[ia].map((x) => x * a.h[ia]), eb = b.axes[jb].map((x) => x * b.h[jb]);
    const pa = [0, 0, 0], pb = [0, 0, 0];
    closestSegmentSegment([ca[0] - ea[0], ca[1] - ea[1], ca[2] - ea[2]], [ca[0] + ea[0], ca[1] + ea[1], ca[2] + ea[2]],
      [cb[0] - eb[0], cb[1] - eb[1], cb[2] - eb[2]], [cb[0] + eb[0], cb[1] + eb[1], cb[2] + eb[2]], pa, pb);
    out.push({ normal: n, point: [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2], depth: best });
  }

  return out;

}

// the incident box face most opposed to the reference face, clipped to the reference face's side planes
function clipIncidentFace(ref, inc, axis, faceN) {

  // the incident face: the one most against the reference normal
  let k = 0, best = -Infinity;

  for (let i = 0; i < 3; i += 1) {
    const d = Math.abs(dot(inc.axes[i], faceN));
    if (d > best) { best = d; k = i; }
  }

  const sign = dot(inc.axes[k], faceN) > 0 ? -1 : 1;
  const [u, w] = [0, 1, 2].filter((i) => i !== k);
  const centre = inc.axes[k].map((x, i) => inc.c[i] + x * sign * inc.h[k]);

  // its corners, clipped by the reference face's side planes
  let poly = [[1, 1], [-1, 1], [-1, -1],
    [1, -1]].map(([su, sw]) => [0, 1, 2].map((i) => centre[i] + inc.axes[u][i] * su * inc.h[u] + inc.axes[w][i] * sw * inc.h[w]));

  for (const j of [0, 1, 2]) {
    if (j === axis) continue;
    for (const side of [1, -1]) {
      // signed distance inside the side plane (positive is inside)
      const inside = (p) => ref.h[j] - side * dot([p[0] - ref.c[0], p[1] - ref.c[1], p[2] - ref.c[2]], ref.axes[j]);
      const input = poly;

      poly = [];

      for (let i = 0; i < input.length; i += 1) {
        const p = input[i], q = input[(i + 1) % input.length];
        const dp = inside(p), dq = inside(q);

        if (dp >= 0) poly.push(p);

        if ((dp >= 0) !== (dq >= 0)) {
          const t = dp / (dp - dq);
          poly.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t]);
        }
      }

      if (poly.length === 0) return poly;
    }
  }

  return poly;

}

// contacts of any proxy against one world triangle; normals point from the triangle to the proxy
function proxyTriangle(proxy, a, b, c) {

  const out = [];
  const face = triangleNormal(a, b, c, [0, 0, 0]);
  if (face[0] === 0 && face[1] === 0 && face[2] === 0) return out;
  const side = dot([proxy.c[0] - a[0], proxy.c[1] - a[1], proxy.c[2] - a[2]], face) >= 0 ? 1 : -1;
  const n = [face[0] * side, face[1] * side, face[2] * side];
  const cp = [0, 0, 0];

  // add a sphere contact against the triangle at centre x
  const sphereAt = (x, r) => {
    // a cap centre that crossed the plane, seen from the body centre, is pushed back along the face, never out through it
    const behind = (x[0] - a[0]) * n[0] + (x[1] - a[1]) * n[1] + (x[2] - a[2]) * n[2];

    if (behind < 0 && behind > -r * 4) {
      const onPlane = [x[0] - n[0] * behind, x[1] - n[1] * behind, x[2] - n[2] * behind];
      closestPointTriangle(onPlane, a, b, c, cp);

      if (Math.hypot(onPlane[0] - cp[0], onPlane[1] - cp[1], onPlane[2] - cp[2]) < 1e-6) {
        out.push({ normal: n, point: onPlane, depth: r - behind });
        return true;
      }
    }

    closestPointTriangle(x, a, b, c, cp);

    const d = [x[0] - cp[0], x[1] - cp[1], x[2] - cp[2]];
    const dist = Math.hypot(d[0], d[1], d[2]);
    if (dist >= r) return false;

    const normal = dist > 1e-9 ? [d[0] / dist, d[1] / dist, d[2] / dist] : n;
    out.push({ normal, point: [cp[0], cp[1], cp[2]], depth: r - dist });

    return true;
  };
  if (proxy.kind === "sphere") { sphereAt(proxy.c, proxy.r); return out; }

  if (proxy.kind === "capsule") {
    const hitP = sphereAt(proxy.p, proxy.r), hitQ = sphereAt(proxy.q, proxy.r);

    if (!hitP && !hitQ) {
      const sp = [0, 0, 0], tp = [0, 0, 0];

      // closest point of the axis segment to the triangle as a sphere centre
      let x = closestOnSegment(proxy.p, proxy.q, closestPointTriangle(proxy.c, a, b, c, tp));
      for (let i = 0; i < 3; i += 1) x = closestOnSegment(proxy.p, proxy.q, closestPointTriangle(x, a, b, c, sp));
      sphereAt(x, proxy.r);
    }

    return out;
  }

  const maxDepth = Math.min(proxy.h[0], proxy.h[1], proxy.h[2]) * 2;

  for (const v of boxCorners(proxy)) {
    const dist = dot([v[0] - a[0], v[1] - a[1], v[2] - a[2]], n);
    if (dist >= 0 || dist < -maxDepth) continue;
    const onPlane = [v[0] - n[0] * dist, v[1] - n[1] * dist, v[2] - n[2] * dist];
    closestPointTriangle(onPlane, a, b, c, cp);
    if (Math.hypot(onPlane[0] - cp[0], onPlane[1] - cp[1], onPlane[2] - cp[2]) > 1e-6) continue;
    out.push({ normal: n, point: onPlane, depth: -dist });
  }

  for (const v of [a, b, c]) {
    const hit = closestOnBox(proxy, v);
    if (!hit.inside) continue;

    const local = [0, 1, 2].map((k) => dot([v[0] - proxy.c[0], v[1] - proxy.c[1], v[2] - proxy.c[2]], proxy.axes[k]));

    let axis = 0, gap = Infinity, sign = 1;

    for (let k = 0; k < 3; k += 1) {
      const g = proxy.h[k] - Math.abs(local[k]);
      if (g < gap) { gap = g; axis = k; sign = local[k] >= 0 ? -1 : 1; }
    }

    out.push({ normal: proxy.axes[axis].map((x) => x * sign), point: [v[0], v[1], v[2]], depth: gap });
  }

  // a triangle edge crossing the box with no corner or vertex inside (a ramp lip): one contact at the middle of the crossing
  if (out.length === 0) {
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      const lp = [0, 1, 2].map((k) => dot([p[0] - proxy.c[0], p[1] - proxy.c[1], p[2] - proxy.c[2]], proxy.axes[k]));
      const lq = [0, 1, 2].map((k) => dot([q[0] - proxy.c[0], q[1] - proxy.c[1], q[2] - proxy.c[2]], proxy.axes[k]));

      let t0 = 0, t1 = 1;

      for (let k = 0; k < 3 && t0 <= t1; k += 1) {
        const d = lq[k] - lp[k];
        if (Math.abs(d) < 1e-12) { if (Math.abs(lp[k]) > proxy.h[k]) t1 = -1; continue; }
        let ta = (-proxy.h[k] - lp[k]) / d, tb = (proxy.h[k] - lp[k]) / d;
        if (ta > tb) [ta, tb] = [tb, ta];
        t0 = Math.max(t0, ta);
        t1 = Math.min(t1, tb);
      }

      if (!(t1 > t0)) continue;

      const t = (t0 + t1) / 2;
      const local = [0, 1, 2].map((k) => lp[k] + (lq[k] - lp[k]) * t);

      let axis = 0, gap = Infinity, sign = 1;

      for (let k = 0; k < 3; k += 1) {
        const g = proxy.h[k] - Math.abs(local[k]);
        if (g < gap) { gap = g; axis = k; sign = local[k] >= 0 ? -1 : 1; }
      }

      const point = [0, 1, 2].map((i) => p[i] + (q[i] - p[i]) * t);
      out.push({ normal: proxy.axes[axis].map((x) => x * sign), point, depth: gap });
    }
  }

  return out;

}

// contacts between two proxies; normals point from b to a
function proxyContacts(a, b) {
  if (a.kind !== "box" && b.kind !== "box") return roundRound(a, b);
  if (a.kind !== "box") return roundBox(a, b);
  if (b.kind !== "box") return roundBox(b, a).map((c) => ({ normal: [-c.normal[0], -c.normal[1], -c.normal[2]], point: c.point, depth: c.depth }));
  return boxBox(a, b);
}

// world aabb of a proxy
function proxyBounds(proxy) {
  if (proxy.kind === "box") {
    const e = [0, 1, 2].map((i) => proxy.h[0] * Math.abs(proxy.axes[0][i]) + proxy.h[1] * Math.abs(proxy.axes[1][i]) + proxy.h[2] * Math.abs(proxy.axes[2][i]));
    return { min: [proxy.c[0] - e[0], proxy.c[1] - e[1], proxy.c[2] - e[2]], max: [proxy.c[0] + e[0], proxy.c[1] + e[1], proxy.c[2] + e[2]] };
  }
  return {
    min: [Math.min(proxy.p[0], proxy.q[0]) - proxy.r, Math.min(proxy.p[1], proxy.q[1]) - proxy.r, Math.min(proxy.p[2], proxy.q[2]) - proxy.r],
    max: [Math.max(proxy.p[0], proxy.q[0]) + proxy.r, Math.max(proxy.p[1], proxy.q[1]) + proxy.r, Math.max(proxy.p[2], proxy.q[2]) + proxy.r],
  };
}

// whether two aabbs overlap with a margin
function boundsOverlap(a, b, m = 0) {
  return a.min[0] <= b.max[0] + m && a.max[0] >= b.min[0] - m && a.min[1] <= b.max[1] + m
    && a.max[1] >= b.min[1] - m && a.min[2] <= b.max[2] + m && a.max[2] >= b.min[2] - m;
}

// ray hit distance against a proxy, or Infinity
function rayProxy(o, d, proxy) {

  // ray against a sphere at centre c
  const sphere = (c, r) => {
    const m = [o[0] - c[0], o[1] - c[1], o[2] - c[2]];
    const b = dot(m, d), cc = dot(m, m) - r * r;
    if (cc > 0 && b > 0) return Infinity;
    const disc = b * b - cc;
    if (disc < 0) return Infinity;
    return Math.max(0, -b - Math.sqrt(disc));
  };
  if (proxy.kind === "sphere") return sphere(proxy.c, proxy.r);

  if (proxy.kind === "box") {
    let t0 = 0, t1 = Infinity;

    const rel = [o[0] - proxy.c[0], o[1] - proxy.c[1], o[2] - proxy.c[2]];

    for (let k = 0; k < 3; k += 1) {
      const e = dot(proxy.axes[k], rel), f = dot(proxy.axes[k], d);
      if (Math.abs(f) < 1e-12) { if (Math.abs(e) > proxy.h[k]) return Infinity; continue; }
      let a = (-proxy.h[k] - e) / f, b = (proxy.h[k] - e) / f;
      if (a > b) { const s = a; a = b; b = s; }
      t0 = Math.max(t0, a); t1 = Math.min(t1, b);
      if (t0 > t1) return Infinity;
    }

    return t0;
  }

  let best = Math.min(sphere(proxy.p, proxy.r), sphere(proxy.q, proxy.r));

  const axis = [proxy.q[0] - proxy.p[0], proxy.q[1] - proxy.p[1], proxy.q[2] - proxy.p[2]];
  const len = Math.hypot(axis[0], axis[1], axis[2]);

  if (len > 1e-9) {
    const u = axis.map((x) => x / len);
    const m = [o[0] - proxy.p[0], o[1] - proxy.p[1], o[2] - proxy.p[2]];
    const dp = [d[0] - u[0] * dot(d, u), d[1] - u[1] * dot(d, u), d[2] - u[2] * dot(d, u)];
    const mp = [m[0] - u[0] * dot(m, u), m[1] - u[1] * dot(m, u), m[2] - u[2] * dot(m, u)];
    const qa = dot(dp, dp), qb = 2 * dot(dp, mp), qc = dot(mp, mp) - proxy.r * proxy.r;
    const disc = qb * qb - 4 * qa * qc;

    if (qa > 1e-12 && disc >= 0) {
      const t = (-qb - Math.sqrt(disc)) / (2 * qa);
      const s = dot(m, u) + t * dot(d, u);
      if (t >= 0 && s >= 0 && s <= len) best = Math.min(best, t);
    }
  }

  return best;

}

// create the rigid-body solver
export function createPhysics(options) {

  options ??= {};

  // what the bodies collide with
  const collision = options.collision ?? null;
  const scene = options.scene ?? null;
  const onContact = typeof options.onContact === "function" ? options.onContact : null;

  // the solver
  const gravity = [...(options.gravity ?? [0, -9.81, 0])];
  const iterations = options.iterations ?? 10;
  const slop = options.slop ?? 0.005;                        // penetration left uncorrected, so contacts stay stable
  const baumgarte = options.baumgarte ?? 0.2;                // share of the penetration corrected per step
  const bounceThreshold = options.bounceThreshold ?? 1;      // closing speed below which nothing bounces
  const warmFactor = options.warmStart === false ? 0 : 0.85; // share of last step's impulses to start from

  // sleep
  const sleepEnabled = options.sleep !== false;
  const sleepTime = options.sleepTime ?? 0.5;
  const sleepLinear = options.sleepLinear ?? 0.05;
  const sleepAngular = options.sleepAngular ?? 0.05;

  // bodies
  const bodies = [];
  const byId = new Map();

  let serial = 0;

  // step state
  const parentInverse = new Float32Array(16);                // scratch for writing a parented body into its entity

  let lastContacts = [];
  let steps = 0;
  let ccdHits = 0;                                           // fast-body sweeps that stopped at a surface or another body
  let warm = new Map();                                      // contact key -> impulses from the previous step

  // build a body record from a description -> body
  function createBody(desc = {}) {
    desc ??= {};

    // shape and type, checked
    const shapeIn = desc.shape ?? {};
    if (!SHAPES.has(shapeIn.type)) throw new TypeError("shape.type must be sphere, box or capsule");

    checkBody(desc, shapeIn);

    const type = desc.type ?? "dynamic";
    if (!TYPES.has(type)) throw new TypeError("type must be dynamic, static or kinematic");

    // the shape
    const shape = { type: shapeIn.type };

    if (shape.type === "sphere") shape.radius = shapeIn.radius ?? 0.5;
    if (shape.type === "box") shape.halfExtents = [...(shapeIn.halfExtents ?? [0.5, 0.5, 0.5])];

    if (shape.type === "capsule") {
      shape.radius = shapeIn.radius ?? 0.3;
      shape.height = Math.max(shape.radius * 2, shapeIn.height ?? 1.8);
      shape.half = shape.height / 2 - shape.radius;
    }

    // id and mass
    const id = desc.id ?? "body_" + ++serial;
    if (byId.has(id)) throw new Error("body already exists: " + id);

    const mass = type === "dynamic" ? (desc.mass ?? 1) : 0;
    if (type === "dynamic" && !(mass > 0)) throw new TypeError("dynamic bodies need mass > 0");

    // inertia of a solid sphere, box or capsule
    let inertia = [0, 0, 0];

    if (type === "dynamic") {
      if (shape.type === "sphere") inertia = [0.4 * mass * shape.radius ** 2, 0.4 * mass * shape.radius ** 2, 0.4 * mass * shape.radius ** 2];
      else if (shape.type === "box") {
        const [x, y, z] = shape.halfExtents.map((h) => 2 * h);
        inertia = [mass * (y * y + z * z) / 12, mass * (x * x + z * z) / 12, mass * (x * x + y * y) / 12];
      } else {
        const r = shape.radius, h = shape.height;
        inertia = [mass * (3 * r * r + h * h) / 12, 0.5 * mass * r * r, mass * (3 * r * r + h * h) / 12];
      }
    }

    // the body
    const entity = typeof desc.entity === "string" ? scene?.getEntity?.(desc.entity) ?? null : desc.entity ?? null;
    const body = {
      id,
      type,
      shape,
      mass,
      invMass: mass > 0 ? 1 / mass : 0,
      invInertia: inertia.map((i) => (i > 0 ? 1 / i : 0)),
      position: [...(desc.position ?? [0, 0, 0])],
      rotation: [...(desc.rotation ?? [0, 0, 0, 1])],
      velocity: [...(desc.velocity ?? [0, 0, 0])],
      angularVelocity: [...(desc.angularVelocity ?? [0, 0, 0])],
      force: [0, 0, 0],
      torque: [0, 0, 0],
      biasVelocity: [0, 0, 0],
      biasAngular: [0, 0, 0],
      restitution: desc.restitution ?? 0.2,
      friction: desc.friction ?? 0.5,
      linearDamping: desc.linearDamping ?? 0.01,
      angularDamping: desc.angularDamping ?? 0.05,
      rollingFriction: desc.rollingFriction ?? 0.05,
      touching: false,
      canSleep: desc.canSleep !== false,
      sleeping: false,
      sleepTimer: 0,
      entity,
      follow: typeof desc.follow === "function" ? desc.follow : null,

      // push by an impulse, optionally at a world point
      applyImpulse(impulse, point) {
        if (body.type !== "dynamic") return;

        wake(body);

        for (let k = 0; k < 3; k += 1) body.velocity[k] += impulse[k] * body.invMass;

        if (point) {
          const r = [point[0] - body.position[0], point[1] - body.position[1], point[2] - body.position[2]];
          const dw = applyInvInertia(body, cross(r, impulse));
          for (let k = 0; k < 3; k += 1) body.angularVelocity[k] += dw[k];
        }
      },

      // accumulate a force, optionally at a world point, for the next step
      applyForce(force, point) {
        if (body.type !== "dynamic") return;

        wake(body);

        for (let k = 0; k < 3; k += 1) body.force[k] += force[k];

        if (point) {
          const t = cross([point[0] - body.position[0], point[1] - body.position[1], point[2] - body.position[2]], force);
          for (let k = 0; k < 3; k += 1) body.torque[k] += t[k];
        }
      },

      // place the body and wake it
      setPosition(p) { vec3Arg(p, "position"); body.position[0] = p[0]; body.position[1] = p[1]; body.position[2] = p[2]; wake(body); sync(body); },

      // replace the linear velocity and wake the body
      setVelocity(v) { body.velocity[0] = v[0]; body.velocity[1] = v[1]; body.velocity[2] = v[2]; wake(body); },

      // replace the rotation quaternion and wake the body
      setRotation(q) { body.rotation[0] = q[0]; body.rotation[1] = q[1]; body.rotation[2] = q[2]; body.rotation[3] = q[3]; wake(body); sync(body); },

      // wake the body
      wake() { wake(body); },
    };

    // registered, and synced to its entity
    if (entity) entity.physics = body;

    bodies.push(body);
    byId.set(id, body);
    sync(body);

    return body;
  }

  // remove a body by id or handle -> boolean
  function removeBody(idOrBody) {
    const body = typeof idOrBody === "string" ? byId.get(idOrBody) : idOrBody;
    if (!body || byId.get(body.id) !== body) return false;
    byId.delete(body.id);
    bodies.splice(bodies.indexOf(body), 1);
    if (body.entity && body.entity.physics === body) delete body.entity.physics;
    return true;
  }

  // look a body up by id -> body | null
  function getBody(id) {
    return byId.get(id) ?? null;
  }

  // wake a sleeping body
  function wake(body) {
    body.sleeping = false;
    body.sleepTimer = 0;
  }

  // inverse mass as the solver sees it: sleeping bodies hold still like static ones
  function invMassOf(body) {
    return body.sleeping ? 0 : body.invMass;
  }

  // world inverse inertia applied to a vector
  function applyInvInertia(body, v) {
    if (invMassOf(body) === 0) return [0, 0, 0];
    const q = body.rotation;
    const inv = [-q[0], -q[1], -q[2], q[3]];
    const local = rotate(inv, v);
    return rotate(q, [local[0] * body.invInertia[0], local[1] * body.invInertia[1], local[2] * body.invInertia[2]]);
  }

  // velocity of a body at a world point
  function pointVelocity(body, r) {
    const w = cross(body.angularVelocity, r);
    return [body.velocity[0] + w[0], body.velocity[1] + w[1], body.velocity[2] + w[2]];
  }

  // write a body's pose into its entity's local transform
  function sync(body) {
    const entity = body.entity;
    if (!entity || !entity.local) return;

    const parent = entity.parent != null ? scene?.getEntity?.(entity.parent) : null;
    const p = body.position, q = body.rotation, lp = entity.local.position, lq = entity.local.rotation;
    const inv = parent?.world ? mat4Invert(parent.world, parentInverse) : null;

    if (!inv) {
      lp[0] = p[0]; lp[1] = p[1]; lp[2] = p[2];
      lq[0] = q[0]; lq[1] = q[1]; lq[2] = q[2]; lq[3] = q[3];
      return;
    }

    lp[0] = inv[0] * p[0] + inv[4] * p[1] + inv[8] * p[2] + inv[12];
    lp[1] = inv[1] * p[0] + inv[5] * p[1] + inv[9] * p[2] + inv[13];
    lp[2] = inv[2] * p[0] + inv[6] * p[1] + inv[10] * p[2] + inv[14];

    const r = rotationOf(parent.world);

    // local = conjugate(parent) * world
    const ax = -r[0], ay = -r[1], az = -r[2], aw = r[3];
    lq[0] = aw * q[0] + ax * q[3] + ay * q[2] - az * q[1];
    lq[1] = aw * q[1] - ax * q[2] + ay * q[3] + az * q[0];
    lq[2] = aw * q[2] + ax * q[1] - ay * q[0] + az * q[3];
    lq[3] = aw * q[3] - ax * q[0] - ay * q[1] - az * q[2];
  }

  // static world boxes from scene entities that carry no body
  function worldBoxes(bounds) {
    if (!scene || typeof scene.all !== "function") return [];

    const out = [];

    for (const entity of scene.all()) {
      if (entity.physics || entity.visible === false || entity.collidable === false) continue;
      if (entity.collider === "mesh" || entity.collider === "none") continue;
      if (entity.material?.mode === "skybox") continue;

      const b = entity.mesh?.bounds;
      if (!b || !entity.world) continue;

      const m = entity.world;
      const c = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
      const e = [(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2];
      const wc = [m[0] * c[0] + m[4] * c[1] + m[8] * c[2] + m[12],
        m[1] * c[0] + m[5] * c[1] + m[9] * c[2] + m[13], m[2] * c[0] + m[6] * c[1] + m[10] * c[2] + m[14]];
      const we = [0, 1, 2].map((i) => Math.abs(m[i]) * e[0] + Math.abs(m[4 + i]) * e[1] + Math.abs(m[8 + i]) * e[2]);
      const box = { kind: "box", c: wc, axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], h: we, entity };

      if (boundsOverlap(proxyBounds(box), bounds, 0.05)) out.push(box);
    }

    return out;
  }

  // the radius of the largest sphere centred in a body's shape
  function innerRadius(body) {
    const s = body.shape;
    return s.type === "box" ? Math.min(...s.halfExtents) : s.radius;
  }

  // the first scene box a moving sphere would enter, as { t, normal }, or null; boxes grow by r, so it stops early
  function sweepSceneBoxes(p, r, move) {
    // the boxes the move passes
    const end = [p[0] + move[0], p[1] + move[1], p[2] + move[2]];
    const bounds = { min: [0, 1, 2].map((i) => Math.min(p[i], end[i]) - r), max: [0, 1, 2].map((i) => Math.max(p[i], end[i]) + r) };

    let best = null;

    // the earliest entry into each box grown by the radius
    for (const box of worldBoxes(bounds)) {
      let tEnter = -Infinity, tExit = Infinity, axis = -1;

      for (let i = 0; i < 3; i += 1) {
        const lo = box.c[i] - box.h[i] - r, hi = box.c[i] + box.h[i] + r;
        if (Math.abs(move[i]) < 1e-12) { if (p[i] < lo || p[i] > hi) { tEnter = Infinity; break; } continue; }
        let t0 = (lo - p[i]) / move[i], t1 = (hi - p[i]) / move[i];
        if (t0 > t1) [t0, t1] = [t1, t0];
        if (t0 > tEnter) { tEnter = t0; axis = i; }
        if (t1 < tExit) tExit = t1;
      }

      // starting inside (tEnter <= 0) is the discrete contacts' job
      if (axis < 0 || !(tEnter > 0) || tEnter > tExit || tEnter >= 1) continue;

      if (!best || tEnter < best.t) {
        const normal = [0, 0, 0];
        normal[axis] = move[axis] > 0 ? -1 : 1;
        best = { t: tEnter, normal };
      }
    }

    return best;
  }

  // clip a fast body's step motion at the first static surface its inner sphere would cross, bouncing its velocity
  function sweepWorld(body, move) {
    const sweeps = collision && typeof collision.sweepSphere === "function";
    if (!sweeps && !scene) return;

    const inner = innerRadius(body) * 0.9;
    if (Math.hypot(move[0], move[1], move[2]) <= inner * 0.5) return;

    const hit = sweeps ? collision.sweepSphere(body.position, inner, move, (entity) => !entity?.physics) : sweepSceneBoxes(body.position, inner, move);
    if (!hit || !(hit.t > 0) || hit.t >= 1) return;

    const n = hit.normal;
    const sign = dot(n, move) > 0 ? -1 : 1;

    for (let k = 0; k < 3; k += 1) move[k] = move[k] * hit.t + n[k] * sign * 1e-3;

    const vn = (body.velocity[0] * n[0] + body.velocity[1] * n[1] + body.velocity[2] * n[2]) * sign;

    if (vn < 0) for (let k = 0; k < 3; k += 1) body.velocity[k] -= (1 + body.restitution) * vn * n[k] * sign;

    ccdHits += 1;
  }

  // when in (0, 1) two spheres p apart, closing by d, first touch at distance r; null if never or already touching
  function sphereTime(p, d, r) {
    const a = dot(d, d);
    if (a < 1e-12) return null;

    const b = dot(p, d);
    const c = dot(p, p) - r * r;
    if (c <= 0 || b >= 0) return null;

    const disc = b * b - a * c;
    if (disc < 0) return null;

    const t = (-b - Math.sqrt(disc)) / a;

    return t > 0 && t < 1 ? t : null;
  }

  // clip fast bodies at the first other body their inner sphere would cross this step, and bounce the pair by restitution
  function sweepBodies(moves) {
    for (const [body, move] of moves) {
      // a body moving more than half its size this step
      const ra = innerRadius(body) * 0.9;
      if (Math.hypot(move[0], move[1], move[2]) <= ra * 0.5) continue;

      // the earliest touch with another body
      let best = null;

      for (const other of bodies) {
        if (other === body) continue;

        const rb = innerRadius(other) * 0.9;
        const om = moves.get(other) ?? [0, 0, 0];
        const p = [body.position[0] - other.position[0], body.position[1] - other.position[1], body.position[2] - other.position[2]];
        const d = [move[0] - om[0], move[1] - om[1], move[2] - om[2]];
        const t = sphereTime(p, d, ra + rb);

        if (t !== null && (!best || t < best.t)) best = { other, t, om, d };
      }

      if (!best) continue;

      // both stop short, and the closing speed bounces
      const { other, t, om, d } = best;

      // stop both just short of touching, so the next step's contacts take over
      const keep = Math.max(0, t - 1e-3 / Math.hypot(d[0], d[1], d[2]));
      const n = [0, 1, 2].map((k) => (body.position[k] + move[k] * t) - (other.position[k] + om[k] * t));
      const len = Math.hypot(n[0], n[1], n[2]) || 1;

      for (let k = 0; k < 3; k += 1) { n[k] /= len; move[k] *= keep; }
      if (moves.has(other)) for (let k = 0; k < 3; k += 1) om[k] *= keep;

      const invA = body.invMass;
      const invB = other.type === "dynamic" ? other.invMass : 0;
      const vn = (body.velocity[0] - other.velocity[0]) * n[0] + (body.velocity[1] - other.velocity[1]) * n[1] + (body.velocity[2] - other.velocity[2]) * n[2];

      if (vn < 0 && invA + invB > 0) {
        const j = -(1 + Math.max(body.restitution, other.restitution)) * vn / (invA + invB);
        for (let k = 0; k < 3; k += 1) {
          body.velocity[k] += j * invA * n[k];
          if (invB > 0) other.velocity[k] -= j * invB * n[k];
        }
      }

      if (other.type === "dynamic" && other.sleeping) wake(other);

      ccdHits += 1;
    }
  }

  // contacts of one body against the static world
  function worldContacts(body, proxy, out) {
    // scene boxes
    const bounds = proxyBounds(proxy);

    for (const box of worldBoxes(bounds)) {
      for (const c of proxyContacts(proxy, box)) out.push({ a: body, b: null, entity: box.entity, ...c });
    }

    // mesh colliders, without twin corners on shared edges
    if (!collision || !Array.isArray(collision.colliders)) return;

    const min = [bounds.min[0] - 0.05, bounds.min[1] - 0.05, bounds.min[2] - 0.05];
    const max = [bounds.max[0] + 0.05, bounds.max[1] + 0.05, bounds.max[2] + 0.05];
    const found = [];

    for (const collider of collision.colliders) {
      if (collider.entity && collider.entity.collidable === false) continue;
      collider.bvh.queryBox(min, max, (t) => {
        const [a, b, c] = collider.bvh.triangle(t, [0, 0, 0], [0, 0, 0], [0, 0, 0]);
        for (const k of proxyTriangle(proxy, a, b, c)) {
          // a corner on an edge shared by two triangles is one contact, not two
          const twin = found.some((f) => Math.abs(f.point[0] - k.point[0]) < 1e-5
            && Math.abs(f.point[1] - k.point[1]) < 1e-5 && Math.abs(f.point[2] - k.point[2]) < 1e-5 && dot(f.normal, k.normal) > 0.999);
          if (twin) continue;
          found.push(k);
          out.push({ a: body, b: null, entity: collider.entity, collider, ...k });
        }
      });
    }
  }

  // find every contact for this step
  function detect() {
    // body pairs, swept and pruned along x
    const contacts = [];
    const proxies = bodies.map((body) => proxyOf(body));
    const bounds = proxies.map(proxyBounds);
    const order = bodies.map((_, i) => i).sort((i, j) => bounds[i].min[0] - bounds[j].min[0] || i - j);

    for (let oi = 0; oi < order.length; oi += 1) {
      const i = order[oi];
      for (let oj = oi + 1; oj < order.length; oj += 1) {
        const j = order[oj];
        if (bounds[j].min[0] > bounds[i].max[0] + 0.05) break;

        const a = bodies[i], b = bodies[j];
        if (a.invMass === 0 && b.invMass === 0) continue;

        const aActive = a.type === "dynamic" ? !a.sleeping : a.type === "kinematic";
        const bActive = b.type === "dynamic" ? !b.sleeping : b.type === "kinematic";
        if (!aActive && !bActive) continue;
        if (!boundsOverlap(bounds[i], bounds[j], 0.05)) continue;

        const found = proxyContacts(proxies[i], proxies[j]);
        if (found.length === 0) continue;
        if (a.sleeping && bActive && b.wasMoving) wake(a);
        if (b.sleeping && aActive && a.wasMoving) wake(b);
        for (const c of found) contacts.push({ a, b, ...c });
      }
    }

    // then each awake body against the world
    bodies.forEach((body, i) => {
      if (body.type !== "dynamic" || body.sleeping) return;
      worldContacts(body, proxies[i], contacts);
    });

    return contacts;
  }

  // whether a body moves fast enough to wake what it touches; read before this step's forces are added
  function moving(body) {
    return dot(body.velocity, body.velocity) > sleepLinear * sleepLinear * 4 || dot(body.angularVelocity, body.angularVelocity) > sleepAngular * sleepAngular * 4;
  }

  // precompute the solver rows of a contact
  function prepare(contact, dt) {
    const { a, b, normal: n, point } = contact;
    const ra = [point[0] - a.position[0], point[1] - a.position[1], point[2] - a.position[2]];
    const rb = b ? [point[0] - b.position[0], point[1] - b.position[1], point[2] - b.position[2]] : [0, 0, 0];

    // effective mass along a direction
    const massAlong = (d) => {
      let k = invMassOf(a) + dot(cross(applyInvInertia(a, cross(ra, d)), ra), d);
      if (b) k += invMassOf(b) + dot(cross(applyInvInertia(b, cross(rb, d)), rb), d);
      return k > 1e-12 ? 1 / k : 0;
    };
    const [t1, t2] = tangents(n);
    const rel = relativeVelocity(a, b, ra, rb);
    const vn = dot(rel, n);
    const restitution = Math.max(a.restitution, b ? b.restitution : 0.2);

    // rebound from the speed at the surface: against the static world, gravity added speed over the penetration depth
    let impact = -vn;

    if (!b || invMassOf(b) === 0) {
      const into = -dot(gravity, n);
      if (into > 0) impact = Math.sqrt(Math.max(0, impact * impact - 2 * into * Math.max(0, contact.depth)));
    }

    const bounce = vn < -bounceThreshold ? restitution * impact : 0;
    const bias = (baumgarte / dt) * Math.max(0, contact.depth - slop);

    contact.ra = ra; contact.rb = rb; contact.t1 = t1; contact.t2 = t2;
    contact.mn = massAlong(n); contact.m1 = massAlong(t1); contact.m2 = massAlong(t2);
    contact.target = bounce;
    contact.bias = Math.min(bias, 5);
    contact.jb = 0;
    contact.mu = Math.sqrt(a.friction * (b ? b.friction : 0.6));
    contact.jn = 0; contact.j1 = 0; contact.j2 = 0;
    contact.key = contactKey(contact);

    const prior = warm.get(contact.key);

    if (prior && dot(prior.normal, n) > 0.95) {
      // cap the carried impulse so an unsolvable crush between infinite masses cannot ramp up step after step
      const cap = contact.mn * 2;
      contact.jn = Math.min(prior.jn * warmFactor, cap);
      contact.j1 = Math.max(-cap, Math.min(cap, prior.j1 * warmFactor));
      contact.j2 = Math.max(-cap, Math.min(cap, prior.j2 * warmFactor));
      push(contact, n, contact.jn);
      push(contact, t1, contact.j1);
      push(contact, t2, contact.j2);
    }
  }

  // a key that names the same contact across steps: the pair and the contact point in a's frame, quantized
  function contactKey(contact) {
    const { a, b, point } = contact;
    const q = a.rotation;
    const local = rotate([-q[0], -q[1], -q[2], q[3]], [point[0] - a.position[0], point[1] - a.position[1], point[2] - a.position[2]]);
    const other = b ? b.id : (contact.collider?.id ?? contact.entity?.id ?? "world");
    return a.id + "|" + other + "|" + local.map((v) => Math.round(v / 0.05)).join(",");
  }

  // relative velocity of a over b at the contact
  function relativeVelocity(a, b, ra, rb) {
    const va = pointVelocity(a, ra);
    if (!b) return va;
    const vb = pointVelocity(b, rb);
    return [va[0] - vb[0], va[1] - vb[1], va[2] - vb[2]];
  }

  // apply an impulse pair along a direction
  function push(contact, d, j) {
    const { a, b, ra, rb } = contact;
    const impulse = [d[0] * j, d[1] * j, d[2] * j];

    if (invMassOf(a) > 0) {
      for (let k = 0; k < 3; k += 1) a.velocity[k] += impulse[k] * a.invMass;
      const dw = applyInvInertia(a, cross(ra, impulse));
      for (let k = 0; k < 3; k += 1) a.angularVelocity[k] += dw[k];
    }

    if (b && invMassOf(b) > 0) {
      for (let k = 0; k < 3; k += 1) b.velocity[k] -= impulse[k] * b.invMass;
      const dw = applyInvInertia(b, cross(rb, impulse));
      for (let k = 0; k < 3; k += 1) b.angularVelocity[k] -= dw[k];
    }
  }

  // apply a position-correction impulse to the pseudo velocities only
  function pushBias(contact, j) {
    const { a, b, ra, rb, normal: n } = contact;
    const impulse = [n[0] * j, n[1] * j, n[2] * j];

    if (invMassOf(a) > 0) {
      for (let k = 0; k < 3; k += 1) a.biasVelocity[k] += impulse[k] * a.invMass;
      const dw = applyInvInertia(a, cross(ra, impulse));
      for (let k = 0; k < 3; k += 1) a.biasAngular[k] += dw[k];
    }

    if (b && invMassOf(b) > 0) {
      for (let k = 0; k < 3; k += 1) b.biasVelocity[k] -= impulse[k] * b.invMass;
      const dw = applyInvInertia(b, cross(rb, impulse));
      for (let k = 0; k < 3; k += 1) b.biasAngular[k] -= dw[k];
    }
  }

  // one split-impulse pass: push penetration apart through pseudo velocities that never become real motion
  function solveBias(contact) {
    if (contact.bias <= 0) return;
    const { a, b, ra, rb, normal: n } = contact;

    // pseudo velocity of a body at an offset
    const at = (body, r) => {
      const w = cross(body.biasAngular, r);
      return [body.biasVelocity[0] + w[0], body.biasVelocity[1] + w[1], body.biasVelocity[2] + w[2]];
    };
    const va = at(a, ra);
    const vb = b ? at(b, rb) : [0, 0, 0];
    const vn = (va[0] - vb[0]) * n[0] + (va[1] - vb[1]) * n[1] + (va[2] - vb[2]) * n[2];
    const old = contact.jb;
    contact.jb = Math.max(0, old + contact.mn * (contact.bias - vn));
    pushBias(contact, contact.jb - old);
  }

  // one sequential-impulse pass over a contact
  function solve(contact) {
    const rel = relativeVelocity(contact.a, contact.b, contact.ra, contact.rb);
    const vn = dot(rel, contact.normal);
    const jn = contact.mn * (contact.target - vn);
    const old = contact.jn;
    contact.jn = Math.max(0, old + jn);
    push(contact, contact.normal, contact.jn - old);

    const limit = contact.mu * contact.jn;

    for (const [t, key, mass] of [[contact.t1, "j1", contact.m1], [contact.t2, "j2", contact.m2]]) {
      const rel2 = relativeVelocity(contact.a, contact.b, contact.ra, contact.rb);
      const jt = -mass * dot(rel2, t);
      const prev = contact[key];
      contact[key] = Math.max(-limit, Math.min(limit, prev + jt));
      push(contact, t, contact[key] - prev);
    }
  }

  // advance the simulation by one fixed step
  function step(dt) {
    if (!(dt > 0)) return;

    steps += 1;

    for (const body of bodies) body.wasMoving = moving(body);

    for (const body of bodies) {
      if (body.type === "kinematic" && body.follow) {
        const next = body.follow();
        if (next) {
          for (let k = 0; k < 3; k += 1) {
            body.velocity[k] = (next[k] - body.position[k]) / dt;
            body.position[k] = next[k];
          }
        }
      }

      if (body.type !== "dynamic" || body.sleeping) continue;
      for (let k = 0; k < 3; k += 1) body.velocity[k] += (gravity[k] + body.force[k] * body.invMass) * dt;

      const dw = applyInvInertia(body, body.torque);

      for (let k = 0; k < 3; k += 1) body.angularVelocity[k] += dw[k] * dt;

      const ld = Math.max(0, 1 - body.linearDamping * dt), ad = Math.max(0, 1 - body.angularDamping * dt);

      for (let k = 0; k < 3; k += 1) { body.velocity[k] *= ld; body.angularVelocity[k] *= ad; }
    }

    const contacts = detect();

    for (const body of bodies) body.touching = false;
    for (const c of contacts) { c.a.touching = true; if (c.b) c.b.touching = true; }

    const g = Math.hypot(gravity[0], gravity[1], gravity[2]);

    for (const body of bodies) {
      if (body.type !== "dynamic" || body.sleeping || !body.touching || body.rollingFriction <= 0) continue;
      const spin = Math.hypot(body.angularVelocity[0], body.angularVelocity[1], body.angularVelocity[2]);
      if (spin < 1e-9) continue;
      const radius = body.shape.radius ?? Math.min(...body.shape.halfExtents);

      // resistance torque c m g r over the mean inertia, as angular deceleration
      const invI = (body.invInertia[0] + body.invInertia[1] + body.invInertia[2]) / 3;
      const keep = Math.max(0, spin - body.rollingFriction * body.mass * g * radius * invI * dt) / spin;
      for (let k = 0; k < 3; k += 1) body.angularVelocity[k] *= keep;
    }

    for (const c of contacts) prepare(c, dt);
    for (let i = 0; i < iterations; i += 1) for (const c of contacts) solve(c);
    for (let i = 0; i < iterations; i += 1) for (const c of contacts) solveBias(c);

    warm = new Map();

    for (const c of contacts) warm.set(c.key, { jn: c.jn, j1: c.j1, j2: c.j2, normal: c.normal });

    // every awake body's motion this step, swept against the world and then against each other
    const moves = new Map();

    for (const body of bodies) {
      if (body.type !== "dynamic" || body.sleeping) continue;
      const move = [0, 1, 2].map((k) => (body.velocity[k] + body.biasVelocity[k]) * dt);
      sweepWorld(body, move);
      moves.set(body, move);
    }

    sweepBodies(moves);

    for (const body of bodies) {
      body.force[0] = body.force[1] = body.force[2] = 0;
      body.torque[0] = body.torque[1] = body.torque[2] = 0;

      // a body woken by a sweep this step starts moving next step
      if (body.type !== "dynamic" || body.sleeping || !moves.has(body)) { if (body.type !== "dynamic") sync(body); continue; }

      const move = moves.get(body);

      for (let k = 0; k < 3; k += 1) body.position[k] += move[k];

      const wx = body.angularVelocity[0] + body.biasAngular[0];
      const wy = body.angularVelocity[1] + body.biasAngular[1];
      const wz = body.angularVelocity[2] + body.biasAngular[2];

      body.biasVelocity[0] = body.biasVelocity[1] = body.biasVelocity[2] = 0;
      body.biasAngular[0] = body.biasAngular[1] = body.biasAngular[2] = 0;

      const q = body.rotation;
      const dq = [
        0.5 * dt * (wx * q[3] + wy * q[2] - wz * q[1]),
        0.5 * dt * (wy * q[3] + wz * q[0] - wx * q[2]),
        0.5 * dt * (wz * q[3] + wx * q[1] - wy * q[0]),
        0.5 * dt * (-wx * q[0] - wy * q[1] - wz * q[2]),
      ];

      for (let k = 0; k < 4; k += 1) q[k] += dq[k];

      const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;

      for (let k = 0; k < 4; k += 1) q[k] /= len;

      if (sleepEnabled && body.canSleep) {
        const still = dot(body.velocity, body.velocity) < sleepLinear * sleepLinear && dot(body.angularVelocity, body.angularVelocity) < sleepAngular * sleepAngular;
        body.sleepTimer = still ? body.sleepTimer + dt : 0;

        if (body.sleepTimer >= sleepTime) {
          body.sleeping = true;
          body.velocity[0] = body.velocity[1] = body.velocity[2] = 0;
          body.angularVelocity[0] = body.angularVelocity[1] = body.angularVelocity[2] = 0;
        }
      }

      sync(body);
    }

    lastContacts = contacts.map((c) => ({ a: c.a.id, b: c.b ? c.b.id : null,
      entity: c.entity?.id ?? null, point: c.point, normal: c.normal, depth: c.depth, impulse: c.jn }));

    if (onContact) for (const c of lastContacts) onContact(c);
  }

  // nearest body hit by a ray, as { body, distance, point } or null -> { body, distance, point } | null
  function raycast(origin, direction, maxDistance = Infinity, filter) {
    vec3Arg(origin, "origin"); vec3Arg(direction, "direction");

    const len = Math.hypot(direction[0], direction[1], direction[2]) || 1;
    const d = [direction[0] / len, direction[1] / len, direction[2] / len];

    let best = null;

    for (const body of bodies) {
      if (typeof filter === "function" && !filter(body)) continue;
      const t = rayProxy(origin, d, proxyOf(body));
      if (t <= maxDistance && (!best || t < best.distance)) best = { body, distance: t, point: [origin[0] + d[0] * t, origin[1] + d[1] * t, origin[2] + d[2] * t] };
    }

    return best;
  }

  // drop every body
  function dispose() {
    for (const body of [...bodies]) removeBody(body);
    lastContacts = [];
    warm = new Map();
  }

  // report body, sleep and contact counts
  function stats() {
    return { bodies: bodies.length, sleeping: bodies.filter((b) => b.sleeping).length, contacts: lastContacts.length, steps, ccdHits };
  }

  const api = {
    id: options.id ?? "physics",                  // system id
    phase: "update",                              // fixed-step simulation
    order: options.order ?? 8,                    // after the character at 5, before the scene at 10
    tick: (ctx) => step(ctx?.stepTime ?? 1 / 60), // kernel entry: one fixed step
    step,                                         // advance by dt
    createBody,                                   // add a body
    removeBody,                                   // remove a body
    getBody,                                      // body by id
    get bodies() { return [...bodies]; },         // live bodies in step order
    raycast,                                      // nearest body along a ray
    contacts: () => lastContacts,                 // contacts of the last step -> contact[]
    stats,                                        // counts
    dispose,                                      // drop every body
  };

  return finishApi(api, options.signal);

}

// a positive finite number, or a TypeError naming it
function positive(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new TypeError(label + " must be a finite number above 0");
}

// a finite number in a range, or a TypeError naming it
function within(value, label, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min
    || value > max) throw new TypeError(label + " must be a finite number from " + min + " to " + max);
}

// a finite vector of n numbers, or a TypeError naming it
function finiteVec(value, label, n) {
  if (!value || !(value.length >= n)) throw new TypeError(label + " must hold " + n + " numbers");
  for (let i = 0; i < n; i += 1) if (typeof value[i] !== "number" || !Number.isFinite(value[i])) throw new TypeError(label + " must hold " + n + " finite numbers");
}

// refuse a body description that would poison the solver with NaN or an inverted shape
function checkBody(desc, shapeIn) {
  if (shapeIn.type === "sphere" && shapeIn.radius !== undefined) positive(shapeIn.radius, "shape.radius");

  if (shapeIn.type === "capsule") {
    if (shapeIn.radius !== undefined) positive(shapeIn.radius, "shape.radius");
    if (shapeIn.height !== undefined) positive(shapeIn.height, "shape.height");
  }

  if (shapeIn.type === "box" && shapeIn.halfExtents !== undefined) {
    finiteVec(shapeIn.halfExtents, "shape.halfExtents", 3);
    for (let i = 0; i < 3; i += 1) positive(shapeIn.halfExtents[i], "shape.halfExtents");
  }

  if (desc.mass !== undefined) positive(desc.mass, "mass");
  if (desc.friction !== undefined) within(desc.friction, "friction", 0, Infinity);
  if (desc.restitution !== undefined) within(desc.restitution, "restitution", 0, 1);
  for (const k of ["linearDamping", "angularDamping", "rollingFriction"]) if (desc[k] !== undefined) within(desc[k], k, 0, Infinity);
  for (const k of ["position", "velocity", "angularVelocity"]) if (desc[k] !== undefined) finiteVec(desc[k], k, 3);
  if (desc.rotation !== undefined) finiteVec(desc.rotation, "rotation", 4);
}

// the unit rotation of a world matrix (scale removed), as a quaternion [x, y, z, w]
function rotationOf(m) {
  // scale removed
  const sx = Math.hypot(m[0], m[1], m[2]) || 1, sy = Math.hypot(m[4], m[5], m[6]) || 1, sz = Math.hypot(m[8], m[9], m[10]) || 1;
  const m00 = m[0] / sx, m01 = m[4] / sy, m02 = m[8] / sz;
  const m10 = m[1] / sx, m11 = m[5] / sy, m12 = m[9] / sz;
  const m20 = m[2] / sx, m21 = m[6] / sy, m22 = m[10] / sz;
  const trace = m00 + m11 + m22;

  // the quaternion, from the largest diagonal term
  let x, y, z, w;

  if (trace > 0) {
    const t = Math.sqrt(trace + 1) * 2;
    w = t / 4; x = (m21 - m12) / t; y = (m02 - m20) / t; z = (m10 - m01) / t;
  } else if (m00 > m11 && m00 > m22) {
    const t = Math.sqrt(1 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / t; x = t / 4; y = (m01 + m10) / t; z = (m02 + m20) / t;
  } else if (m11 > m22) {
    const t = Math.sqrt(1 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / t; x = (m01 + m10) / t; y = t / 4; z = (m12 + m21) / t;
  } else {
    const t = Math.sqrt(1 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / t; x = (m02 + m20) / t; y = (m12 + m21) / t; z = t / 4;
  }

  const n = Math.hypot(x, y, z, w) || 1;

  return [x / n, y / n, z / n, w / n];
}

defineFactory(createPhysics, {
  name:    "physics",
  tier:    "system",
  summary: "a small rigid-body solver for sphere, box and capsule bodies with friction, restitution and sleeping",
  options: {
    collision: {
      kind: "capability",
      of: "collidr",
      doc: "static mesh colliders bodies rest on; optional"
    },
    scene: {
      kind: "capability",
      of: "scene",
      doc: "entity boxes as static world and entities bodies drive; optional"
    },
    gravity: {
      kind: "value",
      type: "vec3",
      default: [0, -9.81, 0],
      doc: "acceleration m/s2"
    },
    iterations: {
      kind: "value",
      type: "number",
      default: 10,
      doc: "solver passes per step"
    },
    sleep: {
      kind: "value",
      type: "boolean",
      default: true,
      doc: "let resting bodies sleep"
    },
    sleepTime: {
      kind: "value",
      type: "number",
      default: 0.5,
      doc: "seconds still before sleeping"
    },
    sleepLinear: {
      kind: "value",
      type: "number",
      default: 0.05,
      doc: "linear speed below which a body is still"
    },
    sleepAngular: {
      kind: "value",
      type: "number",
      default: 0.05,
      doc: "angular speed below which a body is still"
    },
    slop: {
      kind: "value",
      type: "number",
      default: 0.005,
      doc: "penetration left uncorrected"
    },
    baumgarte: {
      kind: "value",
      type: "number",
      default: 0.2,
      doc: "fraction of penetration corrected per step"
    },
    bounceThreshold: {
      kind: "value",
      type: "number",
      default: 1,
      doc: "closing speed below which nothing bounces"
    },
    warmStart: {
      kind: "value",
      type: "boolean",
      default: true,
      doc: "seed each contact with last step's impulses"
    },
    onContact: {
      kind: "hook",
      doc: "called with each contact after a step"
    },
    id: {
      kind: "value",
      type: "string",
      default: "physics",
      doc: "system id"
    },
    order: {
      kind: "value",
      type: "number",
      default: 8,
      doc: "update order"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "tick",
    "step",
    "createBody",
    "removeBody",
    "getBody",
    "raycast",
    "contacts",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "bodies",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 8
  },
});