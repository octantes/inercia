// surface is the pure floor-plan to triangle-mesh builder behind the level builder
// owns concave polygon triangulation, convex clipping, collinear wall merging, and tiled wall, floor and ceiling mesh data

// CONTRACT: triangulate(points) -> [[a, b, c]]; clipConvex(subject, convex) -> points; mergeWalls(segments,
//   options?) -> [{ a, b, h, y }]; wallMesh(walls, { tile?, doubleSided?, thickness? }?) -> meshData; floorMesh(polygons,
//   options?) -> meshData; joinMeshes(list) -> meshData

// INVARIANTS
// points are [x, z] plan coordinates; meshes come out in world xyz with y up
// triangulate treats a vertex on a candidate diagonal as blocking, so concave rooms never paint outside their outline
// mergeWalls joins collinear segments of equal height that overlap or touch; a door gap between two pieces stays a gap
// wallMesh with thickness > 0 builds closed prisms centred on each wall line, so solids never overlap or gap
// walls meeting at an end are mitred; one ending on another's span stops flush; only free ends get jamb faces
// at thickness 0 walls are double-sided quads; u runs along the wall from a canonical origin, keeping one tile phase
// floorMesh repeat mode uses world uvs (x / tile, z / tile); a region clips tile cells to the polygon and maps them
// meshData is { positions, normals, uvs, indices } with Uint32 indices only when the vertex count needs them

const EPS = 1e-6;

// twice the signed area of triangle abc in the plan
const cross2 = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

// whether p lies on segment ab
const onSegment2 = (a, b, p) => Math.abs(cross2(a, b, p)) <= EPS
  && p[0] >= Math.min(a[0], b[0]) - EPS && p[0] <= Math.max(a[0], b[0]) + EPS
  && p[1] >= Math.min(a[1], b[1]) - EPS && p[1] <= Math.max(a[1], b[1]) + EPS;

// whether p is inside or on triangle abc
function pointInTriangle2(a, b, c, p) {
  const ab = cross2(a, b, p), bc = cross2(b, c, p), ca = cross2(c, a, p);
  const positive = ab > EPS || bc > EPS || ca > EPS;
  const negative = ab < -EPS || bc < -EPS || ca < -EPS;
  if (positive && negative) return false;
  return (ab >= -EPS && bc >= -EPS && ca >= -EPS) || onSegment2(a, b, p) || onSegment2(b, c, p) || onSegment2(c, a, p);
}

// ear-clip a simple polygon into counter-clockwise triangles
export function triangulate(points) {

  // a counter-clockwise copy
  const pts = points.map(([x, z]) => [x, z]);
  if (pts.length < 3) return [];

  let area = 0;

  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    area += a[0] * b[1] - b[0] * a[1];
  }

  if (area < 0) pts.reverse();

  // ear clipping: one ear per pass, guarded against degenerate input
  const indices = pts.map((_, i) => i);
  const triangles = [];

  let guard = pts.length * pts.length;

  while (indices.length > 3 && guard-- > 0) {
    let clipped = false;

    for (let i = 0; i < indices.length; i += 1) {
      const prev = indices[(i - 1 + indices.length) % indices.length];
      const cur = indices[i];
      const next = indices[(i + 1) % indices.length];
      const a = pts[prev], b = pts[cur], c = pts[next];
      if (cross2(a, b, c) <= EPS) continue;

      const blocked = indices.some((idx) => idx !== prev && idx !== cur && idx !== next && pointInTriangle2(a, b, c, pts[idx]));
      if (blocked) continue;

      triangles.push([a, b, c]);
      indices.splice(i, 1);

      clipped = true;

      break;
    }

    if (!clipped) {
      // only collinear remnants are left; drop the flattest vertex and continue
      let flat = -1;

      for (let i = 0; i < indices.length; i += 1) {
        const a = pts[indices[(i - 1 + indices.length) % indices.length]], b = pts[indices[i]], c = pts[indices[(i + 1) % indices.length]];
        if (Math.abs(cross2(a, b, c)) <= EPS) { flat = i; break; }
      }

      if (flat < 0) break;

      indices.splice(flat, 1);
    }
  }

  // the last ear
  if (indices.length === 3) {
    const last = indices.map((index) => pts[index]);
    if (cross2(last[0], last[1], last[2]) > EPS) triangles.push(last);
  }

  return triangles;

}

// clip a polygon against a counter-clockwise convex polygon (sutherland-hodgman)
export function clipConvex(subject, convex) {
  let output = subject;

  // clip against each edge of the convex in turn
  for (let i = 0; i < convex.length; i += 1) {
    const a = convex[i], b = convex[(i + 1) % convex.length];
    const input = output;

    output = [];

    for (let j = 0; j < input.length; j += 1) {
      const p = input[j], q = input[(j + 1) % input.length];
      const cp = cross2(a, b, p), cq = cross2(a, b, q);
      const pin = cp >= -EPS, qin = cq >= -EPS;

      if (pin) output.push(p);

      if (pin !== qin) {
        const t = cp / (cp - cq);
        output.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    }

    if (!output.length) return [];
  }

  // without repeated points
  return output.filter((point, index) => {
    const previous = output[(index - 1 + output.length) % output.length];
    return Math.hypot(point[0] - previous[0], point[1] - previous[1]) > EPS;
  });
}

// a fixed-point key part where values that round to zero never read as "-0.000"
function fixed(value, digits) {
  const text = value.toFixed(digits);
  return Number(text) === 0 ? (0).toFixed(digits) : text;
}

// the canonical line of a segment: unit direction pointing +x (or +z), its normal offset and a grouping key
function wallLine(seg, height, base) {
  const dx = seg.b[0] - seg.a[0], dz = seg.b[1] - seg.a[1];
  const length = Math.hypot(dx, dz);
  if (!(length > EPS)) return null;

  let ux = dx / length, uz = dz / length;

  if (ux < -EPS || (Math.abs(ux) <= EPS && uz < 0)) { ux = -ux; uz = -uz; }

  const offset = -uz * seg.a[0] + ux * seg.a[1];

  return { key: fixed(ux, 4) + "," + fixed(uz, 4) + "|" + fixed(offset, 3) + "|" + fixed(height, 3) + "|" + fixed(base, 3), ux, uz, offset };
}

// merge collinear wall segments of equal height and base that overlap or touch
export function mergeWalls(segments, { height = 3, base = 0 } = {}) {

  // walls on one line, grouped as spans along it
  const groups = new Map();

  for (const seg of segments) {
    const h = Number.isFinite(seg.h) ? seg.h : height;
    const y = Number.isFinite(seg.y) ? seg.y : base;
    const line = wallLine(seg, h, y);
    if (!line) continue;

    const s0 = seg.a[0] * line.ux + seg.a[1] * line.uz;
    const s1 = seg.b[0] * line.ux + seg.b[1] * line.uz;

    if (!groups.has(line.key)) groups.set(line.key, { line, h, y, spans: [] });

    groups.get(line.key).spans.push([Math.min(s0, s1), Math.max(s0, s1)]);
  }

  // overlapping spans merge into one wall
  const out = [];

  for (const { line, h, y, spans } of groups.values()) {
    spans.sort((p, q) => p[0] - q[0]);
    let current = null;

    // emit a merged span as a wall from its line coordinates
    const emit = ([s0, s1]) => {
      const ox = -line.uz * line.offset, oz = line.ux * line.offset;
      out.push({ a: [ox + line.ux * s0, oz + line.uz * s0], b: [ox + line.ux * s1, oz + line.uz * s1], h, y });
    };

    for (const span of spans) {
      if (current && span[0] <= current[1] + 1e-4) current[1] = Math.max(current[1], span[1]);
      else { if (current) emit(current); current = [...span]; }
    }

    if (current) emit(current);
  }

  return out;

}

// a growable mesh accumulator
function builder() {
  const positions = [], normals = [], uvs = [], indices = [];
  return {
    // append one vertex and return its index
    vertex(p, n, uv) {
      positions.push(p[0], p[1], p[2]);
      normals.push(n[0], n[1], n[2]);
      uvs.push(uv[0], uv[1]);
      return positions.length / 3 - 1;
    },

    // append one triangle by vertex indices
    triangle(a, b, c) { indices.push(a, b, c); },

    // freeze into typed arrays
    finish() {
      const count = positions.length / 3;
      return {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        uvs: new Float32Array(uvs),
        indices: count > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
      };
    },
  };
}

// walls as meshes: solid prisms of the given thickness (the default for levels), or double-sided quads at thickness 0
export function wallMesh(walls, meshOptions) {

  // walls with thickness are solids
  const { tile = 1, doubleSided = true, thickness = 0 } = meshOptions ?? {};

  if (!Number.isFinite(thickness) || thickness < 0) throw new TypeError("wall thickness must be a finite number >= 0");
  if (thickness > EPS) return wallSolids(walls, thickness, tile);

  // flat walls: a quad per side, uv in world units
  const mesh = builder();

  for (const wall of walls) {
    const dx = wall.b[0] - wall.a[0], dz = wall.b[1] - wall.a[1];
    const length = Math.hypot(dx, dz);
    if (!(length > EPS)) continue;

    let ux = dx / length, uz = dz / length;

    if (ux < -EPS || (Math.abs(ux) <= EPS && uz < 0)) { ux = -ux; uz = -uz; }

    const s0 = wall.a[0] * ux + wall.a[1] * uz;
    const s1 = wall.b[0] * ux + wall.b[1] * uz;
    const lo = Math.min(s0, s1), hi = Math.max(s0, s1);
    const start = s0 <= s1 ? wall.a : wall.b;
    const end = s0 <= s1 ? wall.b : wall.a;
    const y0 = wall.y ?? 0, y1 = y0 + (wall.h ?? 3);
    const corners = [[start[0], y0, start[1]], [end[0], y0, end[1]], [end[0], y1, end[1]], [start[0], y1, start[1]]];
    const uv = [[lo / tile, y0 / tile], [hi / tile, y0 / tile], [hi / tile, y1 / tile], [lo / tile, y1 / tile]];
    const sides = doubleSided ? [1, -1] : [1];

    for (const side of sides) {
      const n = [-uz * side, 0, ux * side];
      const v = corners.map((c, i) => mesh.vertex(c, n, side === 1 ? uv[i] : [-uv[i][0], uv[i][1]]));
      if (side === 1) { mesh.triangle(v[0], v[1], v[2]); mesh.triangle(v[0], v[2], v[3]); }
      else { mesh.triangle(v[0], v[2], v[1]); mesh.triangle(v[0], v[3], v[2]); }
    }
  }

  return mesh.finish();

}

// plan vector a - b
const sub2 = (a, b) => [a[0] - b[0], a[1] - b[1]];

// plan dot product
const dot2 = (a, b) => a[0] * b[0] + a[1] * b[1];

// plan cross product (z of the 3d cross)
const crossv = (a, b) => a[0] * b[1] - a[1] * b[0];

// a plan point as a map key, to find wall ends that meet
const key2 = (p) => p[0].toFixed(4) + "," + p[1].toFixed(4);

// where lines p + u t and q + v s cross, or null when they are parallel
function meet(p, u, q, v) {
  const d = crossv(u, v);
  if (Math.abs(d) < 1e-9) return null;
  const t = crossv(sub2(q, p), v) / d;
  return [p[0] + u[0] * t, p[1] + u[1] * t];
}

// one quad with a known outward normal; the winding is chosen so the face points along it
function quadFace(mesh, corners, n, uvs) {
  const [p0, p1, p2] = corners;
  const e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
  const c = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const v = corners.map((p, i) => mesh.vertex(p, n, uvs[i]));

  if (c[0] * n[0] + c[1] * n[1] + c[2] * n[2] >= 0) { mesh.triangle(v[0], v[1], v[2]); mesh.triangle(v[0], v[2], v[3]); }
  else { mesh.triangle(v[0], v[2], v[1]); mesh.triangle(v[0], v[3], v[2]); }
}

// solid walls: each wall is a prism of the thickness centred on its line; two walls meeting at an end are mitred,
// a wall ending on another's side is cut flush to it; only an end meeting nothing (a door edge) gets a jamb face
function wallSolids(walls, thickness, tile) {

  const mesh = builder();
  const h = thickness / 2;
  const list = walls.map((w) => {
    const length = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
    if (!(length > EPS)) return null;
    const d = [(w.b[0] - w.a[0]) / length, (w.b[1] - w.a[1]) / length];
    return { w, length, d, n: [-d[1], d[0]], ends: [null, null] };
  }).filter(Boolean);

  // the direction from an end into the wall's body
  const into = (item, end) => (end === 0 ? item.d : [-item.d[0], -item.d[1]]);

  // the plan point of one end
  const pointOf = (item, end) => (end === 0 ? item.w.a : item.w.b);

  // the two corners (left, right of the wall's own a->b normal) of one end, cut against a face line q + v s
  const cutAgainst = (item, end, q, v) => {
    const p = pointOf(item, end);
    const left = meet([p[0] + item.n[0] * h, p[1] + item.n[1] * h], item.d, q, v);
    const right = meet([p[0] - item.n[0] * h, p[1] - item.n[1] * h], item.d, q, v);
    if (!left || !right) return null;
    if (Math.hypot(left[0] - p[0], left[1] - p[1]) > h * 6 || Math.hypot(right[0] - p[0], right[1] - p[1]) > h * 6) return null;
    return { left, right, cap: false };
  };

  // the face line of a wall on the side facing a direction from a point on it
  const faceToward = (item, from, toward) => {
    const s = dot2(item.n, toward) >= 0 ? 1 : -1;
    return [[from[0] + item.n[0] * h * s, from[1] + item.n[1] * h * s], item.d];
  };

  // group wall ends by point
  const atPoint = new Map();

  list.forEach((item) => [0, 1].forEach((end) => {
    const k = key2(pointOf(item, end));
    if (!atPoint.has(k)) atPoint.set(k, []);
    atPoint.get(k).push({ item, end });
  }));

  for (const ends of atPoint.values()) {
    if (ends.length === 2) {
      // a corner: each wall's face toward the other meets that wall's face toward it, and the outer faces meet likewise
      const [A, B] = ends;
      const p = pointOf(A.item, A.end);
      const eA = into(A.item, A.end), eB = into(B.item, B.end);

      // dead straight (a step in height): square ends that butt flush, without jambs; folded back on itself: plain ends
      if (Math.abs(crossv(eA, eB)) < 1e-6) {
        if (dot2(eA, eB) < 0) {
          for (const E of [A, B]) {
            const q = pointOf(E.item, E.end);
            E.item.ends[E.end] = { left: [q[0] + E.item.n[0] * h, q[1] + E.item.n[1] * h], right: [q[0] - E.item.n[0] * h, q[1] - E.item.n[1] * h], cap: false };
          }
        }
        continue;
      }

      const sA = dot2(A.item.n, eB) >= 0 ? 1 : -1, sB = dot2(B.item.n, eA) >= 0 ? 1 : -1;
      const inner = meet([p[0] + A.item.n[0] * h * sA, p[1] + A.item.n[1] * h * sA], A.item.d, [p[0] + B.item.n[0] * h * sB, p[1] + B.item.n[1] * h * sB], B.item.d);
      const outer = meet([p[0] - A.item.n[0] * h * sA, p[1] - A.item.n[1] * h * sA], A.item.d, [p[0] - B.item.n[0] * h * sB, p[1] - B.item.n[1] * h * sB], B.item.d);
      if (!inner || !outer || Math.hypot(inner[0] - p[0], inner[1] - p[1]) > h * 6 || Math.hypot(outer[0] - p[0], outer[1] - p[1]) > h * 6) continue;

      A.item.ends[A.end] = sA > 0 ? { left: inner, right: outer, cap: false } : { left: outer, right: inner, cap: false };
      B.item.ends[B.end] = sB > 0 ? { left: inner, right: outer, cap: false } : { left: outer, right: inner, cap: false };
    } else if (ends.length > 2) {
      // three or more: the longest runs through, extended over the joint; the rest stop flush against its faces
      const through = ends.reduce((m, e) => (e.item.length > m.item.length ? e : m));
      const p = pointOf(through.item, through.end);
      const e = into(through.item, through.end);
      const tip = [p[0] - e[0] * h, p[1] - e[1] * h];
      through.item.ends[through.end] = { left: [tip[0] + through.item.n[0] * h, tip[1] + through.item.n[1] * h],
        right: [tip[0] - through.item.n[0] * h, tip[1] - through.item.n[1] * h], cap: true };

      for (const other of ends) {
        if (other === through) continue;
        const [q, v] = faceToward(through.item, p, into(other.item, other.end));
        other.item.ends[other.end] = cutAgainst(other.item, other.end, q, v);
      }
    }
  }

  // a free end lying on another wall's span is a T: it stops flush against that wall's face
  for (const item of list) {
    for (const end of [0, 1]) {
      if (item.ends[end]) continue;

      const p = pointOf(item, end);
      if ((atPoint.get(key2(p)) ?? []).length > 1) continue;

      for (const other of list) {
        if (other === item) continue;

        const along = dot2(sub2(p, other.w.a), other.d);
        const off = dot2(sub2(p, other.w.a), other.n);
        if (Math.abs(off) > 1e-4 || along <= EPS || along >= other.length - EPS) continue;

        const [q, v] = faceToward(other, p, into(item, end));
        item.ends[end] = cutAgainst(item, end, q, v);

        break;
      }
    }
  }

  for (const item of list) {
    const { w, d, n } = item;

    // an end that meets nothing is square, with a jamb face
    const plain = (end) => {
      const p = pointOf(item, end);
      return { left: [p[0] + n[0] * h, p[1] + n[1] * h], right: [p[0] - n[0] * h, p[1] - n[1] * h], cap: true };
    };

    let a = item.ends[0] ?? plain(0), b = item.ends[1] ?? plain(1);

    // a jog shorter than its own mitres would turn its faces inside out; it keeps square ends instead
    if (dot2(sub2(b.left, a.left), d) <= EPS || dot2(sub2(b.right, a.right), d) <= EPS) { a = plain(0); b = plain(1); }
    const y0 = w.y ?? 0, y1 = y0 + (w.h ?? 3);

    // uvs run along a canonical direction so a shared tile phase survives the wall's own a->b orientation
    const flip = d[0] < -EPS || (Math.abs(d[0]) <= EPS && d[1] < 0);
    const cu = flip ? [-d[0], -d[1]] : d;

    // tile coordinate along the wall line
    const u = (p) => dot2(p, cu) / tile;

    // tile coordinate across the wall line
    const across = (p) => dot2(p, [-cu[1], cu[0]]) / tile;

    // a plan point lifted to height y
    const at = (p, y) => [p[0], y, p[1]];

    // the two long faces
    quadFace(mesh, [at(a.left, y0), at(b.left, y0), at(b.left, y1), at(a.left, y1)], [n[0], 0, n[1]],
      [[u(a.left), y0 / tile], [u(b.left), y0 / tile], [u(b.left), y1 / tile], [u(a.left), y1 / tile]]);
    quadFace(mesh, [at(a.right, y0), at(b.right, y0), at(b.right, y1), at(a.right, y1)], [-n[0], 0, -n[1]],
      [[-u(a.right), y0 / tile], [-u(b.right), y0 / tile], [-u(b.right), y1 / tile], [-u(a.right), y1 / tile]]);

    // the top, and the underside of a wall that does not stand on the floor
    const plan = [a.left, b.left, b.right, a.right];
    quadFace(mesh, plan.map((p) => at(p, y1)), [0, 1, 0], plan.map((p) => [u(p), across(p)]));
    if (y0 > EPS) quadFace(mesh, plan.map((p) => at(p, y0)), [0, -1, 0], plan.map((p) => [u(p), across(p)]));

    // jambs at free ends
    for (const [end, cut] of [[0, a], [1, b]]) {
      if (!cut.cap) continue;
      const out = end === 0 ? [-d[0], 0, -d[1]] : [d[0], 0, d[1]];
      quadFace(mesh, [at(cut.left, y0), at(cut.right, y0), at(cut.right, y1), at(cut.left, y1)], out,
        [[across(cut.left), y0 / tile], [across(cut.right), y0 / tile], [across(cut.right), y1 / tile], [across(cut.left), y1 / tile]]);
    }
  }

  return mesh.finish();

}

// horizontal surfaces for plan polygons at height y, tiled by repeat or clipped into an atlas region
export function floorMesh(polygons, { y = 0, tile = 1, facing = "up", region = null } = {}) {

  const mesh = builder();
  const n = facing === "down" ? [0, -1, 0] : [0, 1, 0];

  // emit one counter-clockwise plan triangle with the winding for the facing
  const emit = (a, b, c, uvOf) => {
    const ia = mesh.vertex([a[0], y, a[1]], n, uvOf(a));
    const ib = mesh.vertex([b[0], y, b[1]], n, uvOf(b));
    const ic = mesh.vertex([c[0], y, c[1]], n, uvOf(c));

    // ccw in (x, z) faces down in a y-up right-handed frame, so up-facing floors flip it
    if (facing === "down") mesh.triangle(ia, ib, ic);
    else mesh.triangle(ia, ic, ib);
  };

  for (const polygon of polygons) {
    const triangles = triangulate(polygon);

    if (!region) {
      for (const [a, b, c] of triangles) emit(a, b, c, (p) => [p[0] / tile, p[1] / tile]);
      continue;
    }

    const xs = polygon.map((p) => p[0]), zs = polygon.map((p) => p[1]);
    const x0 = Math.floor(Math.min(...xs) / tile) * tile, x1 = Math.max(...xs);
    const z0 = Math.floor(Math.min(...zs) / tile) * tile, z1 = Math.max(...zs);
    const [u0, v0, u1, v1] = region;

    for (let cx = x0; cx < x1 - EPS; cx += tile) {
      for (let cz = z0; cz < z1 - EPS; cz += tile) {
        const cell = [[cx, cz], [cx + tile, cz], [cx + tile, cz + tile], [cx, cz + tile]];

        // map a point inside this cell into the atlas region
        const uvOf = (p) => [u0 + ((p[0] - cx) / tile) * (u1 - u0), v0 + ((p[1] - cz) / tile) * (v1 - v0)];

        for (const tri of triangles) {
          const piece = clipConvex(cell, tri);
          for (let k = 1; k + 1 < piece.length; k += 1) emit(piece[0], piece[k], piece[k + 1], uvOf);
        }
      }
    }
  }

  return mesh.finish();

}

// concatenate mesh data into one
export function joinMeshes(list) {
  const mesh = builder();

  for (const data of list) {
    const base = [];

    for (let i = 0; i < data.positions.length / 3; i += 1) {
      base.push(mesh.vertex(
        [data.positions[i * 3], data.positions[i * 3 + 1], data.positions[i * 3 + 2]],
        data.normals ? [data.normals[i * 3], data.normals[i * 3 + 1], data.normals[i * 3 + 2]] : [0, 1, 0],
        data.uvs ? [data.uvs[i * 2], data.uvs[i * 2 + 1]] : [0, 0],
      ));
    }

    for (let i = 0; i < data.indices.length; i += 3) mesh.triangle(base[data.indices[i]], base[data.indices[i + 1]], base[data.indices[i + 2]]);
  }

  return mesh.finish();
}