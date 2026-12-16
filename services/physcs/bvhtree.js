// bvhtree is the static triangle tree under mesh colliders
// owns world-space triangle copies, a median-split node tree in flat typed arrays, and box and ray traversal

// CONTRACT: buildBVH({ positions, indices?, matrix?, leafSize? }) -> { count, bounds, raycast, queryBox, triangle,
//   triangleBounds, centroidOf }

// INVARIANTS
// triangles are baked into world space at build; a moved mesh is rebuilt, never refit
// every node box contains every triangle under it
// raycast returns the nearest { t, tri, normal } within maxT or null; normals face the ray origin
// queryBox visits each triangle whose box overlaps the query box exactly once
// degenerate triangles are kept for indexing but never hit

import { rayTriangle, triangleNormal } from "./trimath.js";

// build a bvh over a triangle mesh, optionally transformed by a column-major matrix
export function buildBVH(desc) {

  const { positions, indices = null, matrix = null, leafSize = 4 } = desc ?? {};
  const leaf = Math.max(1, Math.floor(leafSize) || 4); // a leaf below one triangle would split forever

  if (!positions || positions.length % 3 !== 0) throw new TypeError("positions must be a flat xyz array");

  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(positions.length / 9);
  const verts = new Float32Array(triCount * 9);

  for (let t = 0; t < triCount; t += 1) {
    for (let k = 0; k < 3; k += 1) {
      const vi = indices ? indices[t * 3 + k] : t * 3 + k;
      if (!(vi >= 0 && vi * 3 + 2 < positions.length)) throw new RangeError("triangle " + t + " indexes vertex " + vi + " past the positions");

      let x = positions[vi * 3], y = positions[vi * 3 + 1], z = positions[vi * 3 + 2];

      if (matrix) {
        const m = matrix;
        const nx = m[0] * x + m[4] * y + m[8] * z + m[12];
        const ny = m[1] * x + m[5] * y + m[9] * z + m[13];
        const nz = m[2] * x + m[6] * y + m[10] * z + m[14];
        x = nx; y = ny; z = nz;
      }

      verts[t * 9 + k * 3] = x;
      verts[t * 9 + k * 3 + 1] = y;
      verts[t * 9 + k * 3 + 2] = z;
    }
  }

  const triBox = new Float32Array(triCount * 6);
  const centroid = new Float32Array(triCount * 3);

  for (let t = 0; t < triCount; t += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      const a = verts[t * 9 + axis], b = verts[t * 9 + 3 + axis], c = verts[t * 9 + 6 + axis];
      triBox[t * 6 + axis] = Math.min(a, b, c);
      triBox[t * 6 + 3 + axis] = Math.max(a, b, c);
      centroid[t * 3 + axis] = (a + b + c) / 3;
    }
  }

  const order = new Uint32Array(triCount);

  for (let i = 0; i < triCount; i += 1) order[i] = i;

  const maxNodes = Math.max(1, triCount * 2);
  const nodeBox = new Float32Array(maxNodes * 6);
  const nodeLeft = new Int32Array(maxNodes);      // left child index, or -1 for leaves
  const nodeRight = new Int32Array(maxNodes);     // right child index
  const nodeStart = new Uint32Array(maxNodes);
  const nodeCount = new Uint32Array(maxNodes);

  let nodes = 0;

  // grow a node box over a range of ordered triangles
  function fitNode(node, start, count) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;

    for (let i = start; i < start + count; i += 1) {
      const o = order[i] * 6;

      if (triBox[o] < x0) x0 = triBox[o];
      if (triBox[o + 1] < y0) y0 = triBox[o + 1];
      if (triBox[o + 2] < z0) z0 = triBox[o + 2];
      if (triBox[o + 3] > x1) x1 = triBox[o + 3];
      if (triBox[o + 4] > y1) y1 = triBox[o + 4];
      if (triBox[o + 5] > z1) z1 = triBox[o + 5];
    }

    const b = node * 6;
    nodeBox[b] = x0; nodeBox[b + 1] = y0; nodeBox[b + 2] = z0;
    nodeBox[b + 3] = x1; nodeBox[b + 4] = y1; nodeBox[b + 5] = z1;
  }

  // split ranges at the centroid median of the longest axis until leaves are small
  function build(start, count) {
    const node = nodes++;
    fitNode(node, start, count);
    nodeStart[node] = start;
    nodeCount[node] = count;
    nodeLeft[node] = -1;

    if (count <= leaf) return node;

    const b = node * 6;
    const ex = nodeBox[b + 3] - nodeBox[b], ey = nodeBox[b + 4] - nodeBox[b + 1], ez = nodeBox[b + 5] - nodeBox[b + 2];
    const axis = ex >= ey && ex >= ez ? 0 : (ey >= ez ? 1 : 2);
    const slice = Array.from(order.subarray(start, start + count));
    slice.sort((p, q) => centroid[p * 3 + axis] - centroid[q * 3 + axis]);
    order.set(slice, start);

    const half = count >> 1;
    nodeLeft[node] = build(start, half);
    nodeRight[node] = build(start + half, count - half);

    return node;
  }

  if (triCount > 0) build(0, triCount);

  const A = [0, 0, 0], B = [0, 0, 0], C = [0, 0, 0];

  // copy triangle t's corners into a, b, c (fresh arrays when not given)
  function triangle(t, a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0]) {
    const o = t * 9;
    a[0] = verts[o]; a[1] = verts[o + 1]; a[2] = verts[o + 2];
    b[0] = verts[o + 3]; b[1] = verts[o + 4]; b[2] = verts[o + 5];
    c[0] = verts[o + 6]; c[1] = verts[o + 7]; c[2] = verts[o + 8];
    return [a, b, c];
  }

  // whether node box overlaps a query box
  function boxOverlaps(base, arr, min, max) {
    return arr[base] <= max[0] && arr[base + 3] >= min[0]
      && arr[base + 1] <= max[1] && arr[base + 4] >= min[1]
      && arr[base + 2] <= max[2] && arr[base + 5] >= min[2];
  }

  // visit every triangle whose box overlaps [min, max]
  function queryBox(min, max, visit) {
    if (triCount === 0) return;

    const stack = [0];

    while (stack.length) {
      const node = stack.pop();
      if (!boxOverlaps(node * 6, nodeBox, min, max)) continue;

      const left = nodeLeft[node];

      if (left < 0) {
        const start = nodeStart[node], end = start + nodeCount[node];
        for (let i = start; i < end; i += 1) {
          const t = order[i];
          if (boxOverlaps(t * 6, triBox, min, max)) visit(t);
        }
      } else {
        stack.push(left, nodeRight[node]);
      }
    }
  }

  // slab test of a ray against node box; entry distance or Infinity
  function rayBox(base, o, inv, maxT) {
    let t0 = 0, t1 = maxT;

    for (let axis = 0; axis < 3; axis += 1) {
      let near = (nodeBox[base + axis] - o[axis]) * inv[axis];
      let far = (nodeBox[base + 3 + axis] - o[axis]) * inv[axis];

      if (near > far) { const s = near; near = far; far = s; }
      if (Number.isNaN(near)) near = -Infinity;
      if (Number.isNaN(far)) far = Infinity;
      if (near > t0) t0 = near;
      if (far < t1) t1 = far;
      if (t0 > t1) return Infinity;
    }

    return t0;
  }

  // nearest ray hit as { t, tri, normal } or null; dir need not be unit and t is in dir units
  function raycast(origin, dir, maxT = Infinity) {
    if (triCount === 0) return null;

    // walk the tree, skipping boxes past the best hit so far
    const inv = [1 / dir[0], 1 / dir[1], 1 / dir[2]];
    const stack = [0];

    let bestT = maxT, bestTri = -1;

    while (stack.length) {
      const node = stack.pop();
      if (rayBox(node * 6, origin, inv, bestT) === Infinity) continue;

      const left = nodeLeft[node];

      if (left < 0) {
        const start = nodeStart[node], end = start + nodeCount[node];
        for (let i = start; i < end; i += 1) {
          const t = order[i];
          triangle(t, A, B, C);
          const hit = rayTriangle(origin, dir, A, B, C, bestT);
          if (hit >= 0 && (hit < bestT || bestTri < 0)) { bestT = hit; bestTri = t; }
        }
      } else {
        stack.push(left, nodeRight[node]);
      }
    }

    // the hit, its normal facing the ray
    if (bestTri < 0) return null;

    triangle(bestTri, A, B, C);

    const normal = triangleNormal(A, B, C, [0, 0, 0]);

    if (normal[0] * dir[0] + normal[1] * dir[1] + normal[2] * dir[2] > 0) { normal[0] = -normal[0]; normal[1] = -normal[1]; normal[2] = -normal[2]; }

    return { t: bestT, tri: bestTri, normal };
  }

  // the box of triangle t as [minx, miny, minz, maxx, maxy, maxz]
  function triangleBounds(t) {
    return Array.from(triBox.subarray(t * 6, t * 6 + 6));
  }

  // the centroid of triangle t
  function centroidOf(t) {
    return Array.from(centroid.subarray(t * 3, t * 3 + 3));
  }

  const bounds = triCount > 0
    ? { min: [nodeBox[0], nodeBox[1], nodeBox[2]], max: [nodeBox[3], nodeBox[4], nodeBox[5]] }
    : { min: [0, 0, 0], max: [0, 0, 0] };

  return { count: triCount, nodes, bounds, raycast, queryBox, triangle, triangleBounds, centroidOf };

}