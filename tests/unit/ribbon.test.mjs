import test from "node:test";
import assert from "node:assert/strict";
import { lineCorners, screenThickness } from "../../services/render/ribbon.js";

test("lineCorners returns four finite corners", () => {
  const corners = lineCorners([0, 0, 0], [0, 0, -1], 0.2, [0, 0, -1]);
  assert.equal(corners.length, 4);

  for (const c of corners) {
    assert.equal(c.length, 3);
    for (const v of c) assert.ok(Number.isFinite(v));
  }
});

test("lineCorners width matches thickness", () => {
  const corners = lineCorners([0, 0, 0], [0, 0, -1], 0.2, [0, 0, -1]);
  const dx = corners[1][0] - corners[0][0];
  const dy = corners[1][1] - corners[0][1];
  assert.ok(Math.abs(Math.hypot(dx, dy) - 0.2) < 1e-6);
});

test("parallel segment falls back to up axis", () => {
  const a = lineCorners([0, 0, 0], [0, 0, 1], 0.2, [0, 0, 1], [1, 0, 0]);
  const b = lineCorners([0, 0, 0], [0, 0, 1], 0.2, [0, 0, 1], [0, 1, 0]);
  assert.notDeepEqual(a, b);
});

test("zero length segment stays finite", () => {
  const corners = lineCorners([1, 2, 3], [1, 2, 3], 0.1, [0, 0, -1]);
  for (const c of corners) for (const v of c) assert.ok(Number.isFinite(v));
});

test("negative thickness clamps to zero width", () => {
  const corners = lineCorners([0, 0, 0], [1, 0, 0], -1, [0, 0, -1]);
  assert.deepEqual(corners[0], corners[1]);
});

test("inputs are not mutated", () => {
  const a = [0, 0, 0];
  const b = [1, 0, 0];
  const f = [0, 0, -1];
  lineCorners(a, b, 0.1, f);
  assert.deepEqual(a, [0, 0, 0]);
  assert.deepEqual(b, [1, 0, 0]);
  assert.deepEqual(f, [0, 0, -1]);
});

test("screenThickness grows with depth", () => {
  const near = screenThickness([0, 0, -1], [1, 0, -1], [0, 0, 0], 2, 0.5, 100, [0, 0, -1]);
  const far = screenThickness([0, 0, -10], [1, 0, -10], [0, 0, 0], 2, 0.5, 100, [0, 0, -1]);
  assert.ok(far > near);
});

test("screenThickness is positive before the eye", () => {
  const w = screenThickness([-10, 0, 0], [10, 0, 0], [0, 0, 0], 1.5, 0.5, 800, [0, 0, -1]);
  assert.ok(w > 0);
});

test("screenThickness uses view depth not radial distance", () => {
  const straight = screenThickness([0, 0, -10], [1, 0, -10], [0, 0, 0], 1.5, 0.5, 800, [0, 0, -1]);
  const offAxis = screenThickness([10, 0, -10], [11, 0, -10], [0, 0, 0], 1.5, 0.5, 800, [0, 0, -1]);
  assert.ok(Math.abs(straight - offAxis) < 1e-9);
});