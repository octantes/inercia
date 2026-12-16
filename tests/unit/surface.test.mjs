import test from "node:test";
import assert from "node:assert/strict";
import { triangulate, clipConvex, mergeWalls, wallMesh, floorMesh, joinMeshes } from "../../services/world/surface.js";
import { triangleNormal } from "../../services/physcs/trimath.js";

// summed plan area of triangles
function area(triangles) {
  return triangles.reduce((sum, [a, b, c]) => sum + Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2, 0);
}

// every triangle's geometric normal in a mesh must agree with its stored vertex normal
function windingAgrees(mesh) {
  const p = mesh.positions, n = mesh.normals;

  for (let i = 0; i < mesh.indices.length; i += 3) {
    const [ia, ib, ic] = [mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]];
    const v = (k) => [p[k * 3], p[k * 3 + 1], p[k * 3 + 2]];
    const g = triangleNormal(v(ia), v(ib), v(ic));
    const stored = [n[ia * 3], n[ia * 3 + 1], n[ia * 3 + 2]];
    if (g[0] * stored[0] + g[1] * stored[1] + g[2] * stored[2] < 0.99) return false;
  }

  return true;
}

test("triangulate covers concave and collinear polygons exactly", () => {
  const L = [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]];
  assert.ok(Math.abs(area(triangulate(L)) - 7) < 1e-9);
  assert.ok(Math.abs(area(triangulate([...L].reverse())) - 7) < 1e-9);

  const withCollinear = [[0, 0], [2, 0], [4, 0], [4, 4], [0, 4]];
  assert.ok(Math.abs(area(triangulate(withCollinear)) - 16) < 1e-9);

  const diamond = [[2, 0], [4, 2], [2, 4], [0, 2]];
  assert.ok(Math.abs(area(triangulate(diamond)) - 8) < 1e-9);
  assert.deepEqual(triangulate([[0, 0], [1, 1]]), []);
});

test("clipConvex trims a cell to a triangle", () => {
  const piece = clipConvex([[0, 0], [2, 0], [2, 2], [0, 2]], [[0, 0], [2, 0], [0, 2]]);
  assert.ok(Math.abs(area([[piece[0], piece[1], piece[2]]]) - 2) < 1e-9);
  assert.deepEqual(clipConvex([[5, 5], [6, 5], [6, 6]], [[0, 0], [1, 0], [0, 1]]), []);
});

test("mergeWalls joins shared and touching walls but keeps door gaps", () => {
  const walls = mergeWalls([
    { a: [0, 0], b: [2, 0] },
    { a: [4, 0], b: [2, 0] },       // touches, reversed
    { a: [1, 0], b: [3, 0] },       // overlaps (the neighbour's side)
    { a: [5, 0], b: [6, 0] },       // after a door gap
    { a: [0, 0], b: [0, 3] },       // another line
    { a: [0, 0], b: [2, 0], h: 1 }, // different height stays separate
  ]);
  const onX = walls.filter((w) => Math.abs(w.a[1]) < 1e-9 && Math.abs(w.b[1]) < 1e-9
    && w.h === 3).map((w) => [Math.min(w.a[0], w.b[0]), Math.max(w.a[0], w.b[0])]).sort((p, q) => p[0] - q[0]);
  assert.deepEqual(onX.map((s) => s.map((v) => +v.toFixed(6))), [[0, 4], [5, 6]]);
  assert.equal(walls.length, 4);
});

test("wall and floor meshes are wound to their normals and tile by world position", () => {
  const walls = wallMesh([{ a: [0, 0], b: [4, 0], h: 3 }, { a: [0, 0], b: [0, 2], h: 3 }], { tile: 2 });
  assert.equal(walls.indices.length, 2 * 2 * 2 * 3);
  assert.ok(windingAgrees(walls));
  assert.ok(Math.max(...walls.uvs) === 2 && walls.uvs.includes(1.5));

  const floor = floorMesh([[[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]]], { tile: 1 });
  assert.ok(windingAgrees(floor));

  for (let i = 1; i < floor.normals.length; i += 3) assert.equal(floor.normals[i], 1);

  const ceiling = floorMesh([[[0, 0], [2, 0], [2, 2], [0, 2]]], { y: 3, facing: "down" });
  assert.ok(windingAgrees(ceiling));
  assert.equal(ceiling.positions[1], 3);
});

test("region tiling clips cells to the polygon and keeps uvs inside the region", () => {
  const diamond = [[[2, 0], [4, 2], [2, 4], [0, 2]]];
  const mesh = floorMesh(diamond, { tile: 1, region: [0.25, 0.5, 0.5, 0.75] });

  let total = 0;

  for (let i = 0; i < mesh.indices.length; i += 3) {
    const v = (k) => [mesh.positions[k * 3], mesh.positions[k * 3 + 2]];
    total += area([[v(mesh.indices[i]), v(mesh.indices[i + 1]), v(mesh.indices[i + 2])]]);
  }

  assert.ok(Math.abs(total - 8) < 1e-6, "clipped cells must cover exactly the polygon: " + total);

  for (let i = 0; i < mesh.uvs.length; i += 2) {
    assert.ok(mesh.uvs[i] >= 0.25 - 1e-9 && mesh.uvs[i] <= 0.5 + 1e-9);
    assert.ok(mesh.uvs[i + 1] >= 0.5 - 1e-9 && mesh.uvs[i + 1] <= 0.75 + 1e-9);
  }

  assert.ok(windingAgrees(mesh));
});

test("joinMeshes concatenates and reindexes", () => {
  const a = floorMesh([[[0, 0], [1, 0], [1, 1], [0, 1]]]);
  const b = wallMesh([{ a: [0, 0], b: [1, 0] }]);
  const joined = joinMeshes([a, b]);
  assert.equal(joined.positions.length, a.positions.length + b.positions.length);
  assert.equal(joined.indices.length, a.indices.length + b.indices.length);
  assert.ok(windingAgrees(joined));
});