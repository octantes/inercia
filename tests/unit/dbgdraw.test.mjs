import test from "node:test";
import assert from "node:assert/strict";
import { createDebugDraw } from "../../services/devtls/dbgdraw.js";

function makeBatch() {
  const calls = { add: [], polyline: [], cleared: 0, disposed: false };
  return {
    calls,
    add(a, b, opts) {
      calls.add.push({ a: [...a], b: [...b], opts });
      return calls.add.length;
    },
    polyline(points, opts) {
      calls.polyline.push({ points: points.map((p) => [...p]), opts });
      return points.length - 1;
    },
    clear() { calls.cleared++; },
    build() { return ["built"]; },
    getDrawList() { return ["list"]; },
    dispose() { calls.disposed = true; },
    stats() { return { segments: 0, groups: 0, draws: 0, triangles: 0 }; },
  };
}

test("box expands to twelve edges and normalizes corners", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  assert.equal(draw.box([1, 1, 1], [-1, -1, -1]), 12);
  assert.equal(batch.calls.add.length, 12);

  for (const call of batch.calls.add) {
    for (const value of [...call.a, ...call.b]) assert.ok(value === -1 || value === 1);
  }
});

test("sphere draws three closed circles", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  const segments = draw.sphere([0, 0, 0], 2, { segments: 8 });
  assert.equal(segments, 24);
  assert.equal(batch.calls.polyline.length, 3);

  for (const loop of batch.calls.polyline) {
    assert.equal(loop.points.length, 9);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(loop.points[0][i] - loop.points[8][i]) < 1e-9);
  }

  const [x, y] = batch.calls.polyline[0].points;
  assert.ok(Math.abs(Math.hypot(x[0] - y[0], x[1] - y[1]) - 2 * Math.sin(Math.PI / 8) * 2) < 1e-9);
});

test("ray returns endpoints and rejects bad input", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  const result = draw.ray([1, 2, 3], [0, 0, 4], 5);
  assert.deepEqual(result.start, [1, 2, 3]);
  assert.deepEqual(result.end, [1, 2, 8]);
  assert.equal(batch.calls.add.length, 1);
  assert.throws(() => draw.ray([0, 0, 0], [0, 0, 0], 1), /zero/);
  assert.throws(() => draw.ray([NaN, 0, 0], [0, 0, 1], 1), /finite/);
  assert.throws(() => draw.ray([0, 0, 0], [0, 0, 1], -1), /range/);
});

test("arrow adds a shaft and two head strokes", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  draw.arrow([0, 0, 0], [0, 0, -1], 10);
  assert.equal(batch.calls.add.length, 3);

  const tip = batch.calls.add[0].b;
  assert.deepEqual(tip, [0, 0, -10]);
  assert.deepEqual(batch.calls.add[1].a, tip);
  assert.deepEqual(batch.calls.add[2].a, tip);
});

test("axes draws one line per basis axis with fixed colors", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  assert.equal(draw.axes([1, 1, 1], { size: 2 }), 3);
  assert.deepEqual(batch.calls.add.map((call) => call.b), [
    [3, 1, 1],
    [1, 3, 1],
    [1, 1, 3],
  ]);
  assert.deepEqual(batch.calls.add.map((call) => call.opts.color), [
    [1, 0.3, 0.3, 1],
    [0.3, 1, 0.3, 1],
    [0.3, 0.5, 1, 1],
  ]);
});

test("grid draws centered lines on the y plane", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  assert.equal(draw.grid({ size: 4, step: 1, y: 2 }), 10);
  assert.equal(batch.calls.add.length, 10);

  for (const call of batch.calls.add) {
    assert.equal(call.a[1], 2);
    assert.equal(call.b[1], 2);
  }

  assert.equal(batch.calls.add[0].a[0], -2);
  assert.equal(batch.calls.add[0].a[2], -2);
  assert.equal(batch.calls.add[0].b[2], 2);
});

test("grid rejects a non-positive step", () => {
  const draw = createDebugDraw({ batch: makeBatch() });
  assert.throws(() => draw.grid({ step: 0 }), /range/);
});

test("normal draws a unit-length segment from a point", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  assert.equal(draw.normal([1, 0, 0], [0, 2, 0], 3), 3);
  assert.deepEqual(batch.calls.add[0].a, [1, 0, 0]);
  assert.deepEqual(batch.calls.add[0].b, [1, 3, 0]);
});

test("inputs are never mutated", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  const min = [1, 2, 3];
  const max = [4, 5, 6];
  draw.box(min, max);
  assert.deepEqual(min, [1, 2, 3]);
  assert.deepEqual(max, [4, 5, 6]);

  const center = [0, 0, 0];
  draw.sphere(center, 1);
  assert.deepEqual(center, [0, 0, 0]);
});

test("build and draw list delegate to the batch", () => {
  const draw = createDebugDraw({ batch: makeBatch() });
  assert.deepEqual(draw.build(), ["built"]);
  assert.deepEqual(draw.getDrawList(), ["list"]);
});

test("clear resets counters and delegates", () => {
  const batch = makeBatch();
  const draw = createDebugDraw({ batch });
  draw.box([0, 0, 0], [1, 1, 1]);
  assert.equal(draw.stats().primitives, 1, "a box is one primitive of twelve segments");
  draw.clear();
  assert.equal(batch.calls.cleared, 1);
  assert.equal(draw.stats().primitives, 0);
  assert.equal(draw.stats().segments, 0);
});

test("stats report primitives and segments", () => {
  const draw = createDebugDraw({ batch: makeBatch() });
  draw.ray([0, 0, 0], [0, 0, 1], 1);
  draw.axes([0, 0, 0]);
  draw.sphere([0, 0, 0], 1, { segments: 4 });

  const stats = draw.stats();
  assert.equal(stats.primitives, 3, "a line, an axes gizmo and a sphere");
  assert.equal(stats.segments, 1 + 3 + 12);
});

test("dispose delegates to the batch", () => {
  const batch = makeBatch();
  createDebugDraw({ batch }).dispose();
  assert.equal(batch.calls.disposed, true);
});

test("requires a batch or renderer", () => {
  assert.throws(() => createDebugDraw({}), /batch or renderer/);
});