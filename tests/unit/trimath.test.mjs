import test from "node:test";
import assert from "node:assert/strict";
import { rayTriangle, closestPointTriangle, closestSegmentSegment, closestSegmentTriangle,
  sweepSphereTriangle, triangleNormal
} from "../../services/physcs/trimath.js";
import { buildBVH } from "../../services/physcs/bvhtree.js";
import { createRandom } from "../../control/random.js";

const A = [0, 0, 0], B = [2, 0, 0], C = [0, 0, 2];           // a floor triangle in y=0

// assert two vectors match within tolerance
function near(actual, expected, eps = 1e-6) {
  for (let i = 0; i < expected.length; i += 1) assert.ok(Math.abs(actual[i] - expected[i]) < eps, JSON.stringify({ actual, expected }));
}

test("rayTriangle hits from both sides and misses outside or past maxT", () => {
  assert.equal(rayTriangle([0.5, 1, 0.5], [0, -1, 0], A, B, C), 1);
  assert.equal(rayTriangle([0.5, -2, 0.5], [0, 1, 0], A, B, C), 2);
  assert.equal(rayTriangle([1.5, 1, 1.5], [0, -1, 0], A, B, C), -1);
  assert.equal(rayTriangle([0.5, 1, 0.5], [0, -1, 0], A, B, C, 0.5), -1);
  assert.equal(rayTriangle([0.5, 1, 0.5], [1, 0, 0], A, B, C), -1);
});

test("closestPointTriangle covers face, edge and vertex regions", () => {
  near(closestPointTriangle([0.5, 3, 0.5], A, B, C), [0.5, 0, 0.5]);
  near(closestPointTriangle([-1, 1, -1], A, B, C), [0, 0, 0]);
  near(closestPointTriangle([1, 1, -1], A, B, C), [1, 0, 0]);
  near(closestPointTriangle([2, 0, 2], A, B, C), [1, 0, 1]);
  near(triangleNormal(A, C, B), [0, 1, 0]);
});

test("segment queries find crossings, parallels and skew closest points", () => {
  const a = [0, 0, 0], b = [0, 0, 0];
  assert.equal(closestSegmentSegment([0, 0, 0], [2, 0, 0], [1, -1, 1], [1, 1, 1], a, b), 1);
  near(a, [1, 0, 0]); near(b, [1, 0, 1]);
  assert.equal(closestSegmentTriangle([0.5, -1, 0.5], [0.5, 1, 0.5], A, B, C, a, b), 0);
  near(a, [0.5, 0, 0.5]);

  const sq = closestSegmentTriangle([0.5, 0.3, 0.5], [0.5, 2, 0.5], A, B, C, a, b);
  assert.ok(Math.abs(sq - 0.09) < 1e-9);
  near(b, [0.5, 0, 0.5]);
});

test("sweepSphereTriangle finds face, edge and vertex contacts and initial overlap", () => {
  const face = sweepSphereTriangle([0.5, 2, 0.5], 0.5, [0, -4, 0], A, B, C);
  assert.ok(Math.abs(face.t - 0.375) < 1e-9);
  near(face.normal, [0, 1, 0]);

  const edge = sweepSphereTriangle([1, 2, -0.3], 0.5, [0, -4, 0], A, B, C);
  assert.ok(edge && edge.t > 0.375 && edge.t < 0.5, JSON.stringify(edge));
  assert.ok(edge.normal[2] < 0 && edge.normal[1] > 0);

  const vertex = sweepSphereTriangle([-0.3, 2, -0.3], 0.5, [0, -4, 0], A, B, C);
  assert.ok(vertex && vertex.normal[0] < 0 && vertex.normal[2] < 0);
  assert.equal(sweepSphereTriangle([5, 2, 5], 0.5, [0, -4, 0], A, B, C), null);
  assert.equal(sweepSphereTriangle([0.5, 2, 0.5], 0.5, [0, 4, 0], A, B, C), null);

  const inside = sweepSphereTriangle([0.5, 0.2, 0.5], 0.5, [1, 0, 0], A, B, C);
  assert.equal(inside.t, 0);
  near(inside.normal, [0, 1, 0]);
});

test("a fast sphere never passes a thin triangle between frames", () => {
  const hit = sweepSphereTriangle([0.5, 100, 0.5], 0.1, [0, -1000, 0], A, B, C);
  assert.ok(hit && hit.t > 0 && hit.t < 0.1);
});

// a random soup of small triangles
function soup(n, seed) {
  const r = createRandom(seed);
  const positions = [];

  for (let i = 0; i < n; i += 1) {
    const cx = r.range(-10, 10), cy = r.range(-10, 10), cz = r.range(-10, 10);
    for (let k = 0; k < 3; k += 1) positions.push(cx + r.range(-1, 1), cy + r.range(-1, 1), cz + r.range(-1, 1));
  }

  return new Float32Array(positions);
}

test("bvh raycast agrees with brute force on a random soup", () => {
  const positions = soup(400, 5);
  const bvh = buildBVH({ positions });
  assert.equal(bvh.count, 400);

  const r = createRandom(9);
  const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0];

  for (let q = 0; q < 200; q += 1) {
    const o = [r.range(-15, 15), r.range(-15, 15), r.range(-15, 15)];
    const d = [r.range(-1, 1), r.range(-1, 1), r.range(-1, 1)];

    let best = Infinity;

    for (let t = 0; t < bvh.count; t += 1) {
      bvh.triangle(t, a, b, c);
      const hit = rayTriangle(o, d, a, b, c);
      if (hit >= 0 && hit < best) best = hit;
    }

    const got = bvh.raycast(o, d);

    if (best === Infinity) assert.equal(got, null);
    else {
      assert.ok(Math.abs(got.t - best) < 1e-5, q + ": " + got?.t + " vs " + best);
      assert.ok(got.normal[0] * d[0] + got.normal[1] * d[1] + got.normal[2] * d[2] <= 0);
    }
  }
});

test("bvh queryBox visits exactly the overlapping triangles, once each", () => {
  const positions = soup(300, 6);
  const bvh = buildBVH({ positions });
  const min = [-3, -3, -3], max = [3, 3, 3];
  const seen = [];
  bvh.queryBox(min, max, (t) => seen.push(t));
  assert.equal(new Set(seen).size, seen.length);

  const expected = [];

  for (let t = 0; t < bvh.count; t += 1) {
    const box = bvh.triangleBounds(t);
    if (box[0] <= 3 && box[3] >= -3 && box[1] <= 3 && box[4] >= -3 && box[2] <= 3 && box[5] >= -3) expected.push(t);
  }

  assert.deepEqual(seen.sort((x, y) => x - y), expected);
});

test("bvh bakes a matrix and indexed meshes", () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 2, 1, 1, 2, 3]);
  const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 2, 0, 1];
  const bvh = buildBVH({ positions, indices, matrix });
  assert.equal(bvh.count, 2);
  near(bvh.bounds.min, [5, 2, 0]);

  const hit = bvh.raycast([5.5, 10, 0.5], [0, -1, 0]);
  assert.ok(Math.abs(hit.t - 8) < 1e-6);
  near(hit.normal, [0, 1, 0]);
  assert.equal(buildBVH({ positions: new Float32Array(0) }).raycast([0, 0, 0], [0, 1, 0]), null);
  assert.throws(() => buildBVH({ positions: [1, 2] }), TypeError);
});