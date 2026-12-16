import test from "node:test";
import assert from "node:assert/strict";
import {
  cutGaps,
  validateRooms,
  compileRooms,
  segmentOnEdge,
  sanitizeLevel,
} from "../../services/world/layout.js";

const square = [[0, 0], [4, 0], [4, 4], [0, 4]];

test("cutGaps returns the whole edge without gaps", () => {
  const pieces = cutGaps([0, 0], [10, 0], []);
  assert.equal(pieces.length, 1);
  assert.deepEqual(pieces[0].a, [0, 0]);
  assert.deepEqual(pieces[0].b, [10, 0]);
});

test("cutGaps splits an edge around one door", () => {
  const pieces = cutGaps([0, 0], [10, 0], [{ t: 0.5, width: 2 }]);
  assert.equal(pieces.length, 2);
  assert.deepEqual(pieces[0].a, [0, 0]);
  assert.deepEqual(pieces[0].b, [4, 0]);
  assert.deepEqual(pieces[1].a, [6, 0]);
  assert.deepEqual(pieces[1].b, [10, 0]);
});

test("cutGaps merges overlapping doors and clamps to the edge", () => {
  const pieces = cutGaps([0, 0], [10, 0], [
    { t: 0.5, width: 4 },
    { t: 0.6, width: 4 },
    { t: 1.4, width: 2 },
    { t: -1, width: 2 },
  ]);
  assert.equal(pieces.length, 2);
  assert.deepEqual(pieces[0].a, [1, 0]);
  assert.deepEqual(pieces[0].b, [3, 0]);
  assert.deepEqual(pieces[1].a, [8, 0]);
  assert.deepEqual(pieces[1].b, [9, 0]);
});

test("cutGaps ignores invalid and zero-width doors", () => {
  const pieces = cutGaps([0, 0], [10, 0], [
    null,
    { t: 0.5, width: 0 },
    { t: "x", width: 2 },
    { t: 0.5 },
  ]);
  assert.equal(pieces.length, 1);
});

test("validateRooms accepts a closed square and copies coordinates", () => {
  const result = validateRooms([{ points: square, doors: [{ edge: 0, t: 0.5, width: 1 }], zone: " hall " }]);
  assert.deepEqual(result.errors, []);
  assert.equal(result.rooms.length, 1);
  assert.deepEqual(result.rooms[0].points, square);
  assert.equal(result.rooms[0].zone, "hall");
  assert.notEqual(result.rooms[0].points, square);
});

test("validateRooms rejects duplicates, zero-area, and self-intersections", () => {
  const result = validateRooms([
    { points: [[0, 0], [0, 0], [1, 1]] },
    { points: [[0, 0], [1, 0], [2, 0]] },
    { points: [[0, 0], [4, 4], [4, 0], [0, 5]] },
    { points: [[0, 0], [1, 0]] },
    null,
  ]);
  assert.equal(result.rooms.length, 0);
  assert.equal(result.errors.length, 5);
  assert.match(result.errors[0], /duplicate points/);
  assert.match(result.errors[1], /zero-area/);
  assert.match(result.errors[2], /self-intersecting/);
});

test("validateRooms drops bad doors but keeps the room", () => {
  const result = validateRooms([{
    points: square,
    doors: [
      { edge: 0, t: 0.5, width: 1 },
      { edge: 9, t: 0.5, width: 1 },
      { edge: 0, t: 1.5, width: 1 },
      { edge: 0, t: 0.5, width: 0 },
    ],
  }]);
  assert.equal(result.rooms.length, 1);
  assert.equal(result.rooms[0].doors.length, 1);
  assert.equal(result.errors.length, 3);
});

test("compileRooms builds walls, a floor, and a ceiling", () => {
  const { level, errors } = compileRooms([{ points: square, doors: [{ edge: 0, t: 0.5, width: 1 }] }]);
  assert.deepEqual(errors, []);
  assert.equal(level.rooms.length, 1);
  assert.equal(level.segments.length, 5);
  assert.deepEqual(level.floors[0], { x0: 0, x1: 4, z0: 0, z1: 4, zone: null, points: square });
  assert.deepEqual(level.ceilings[0], level.floors[0]);
});

test("compileRooms drops a room with no walls after doors", () => {
  const doors = square.map((_, edge) => ({ edge, t: 0.5, width: 100 }));
  const { level, errors } = compileRooms([{ points: square, doors }]);
  assert.equal(level.rooms.length, 0);
  assert.match(errors[0], /no walls remain/);
});

test("compileRooms enforces per-call budgets", () => {
  const { level, errors } = compileRooms([{ points: square }, { points: square.map(([x, z]) => [x + 10, z]) }], {
    maxSegments: 4,
  });
  assert.equal(level.rooms.length, 1);
  assert.match(errors[0], /exceeds segment\/floor budget/);
});

test("compileRooms handles diagonal rooms and diagonal edges", () => {
  const diamond = [[2, 0], [4, 2], [2, 4], [0, 2]];
  const { level, errors } = compileRooms([{ points: diamond }]);
  assert.deepEqual(errors, []);
  assert.equal(level.segments.length, 4);
  assert.equal(level.rooms[0].points.length, 4);
});

test("segmentOnEdge matches collinear pieces inside the edge", () => {
  assert.equal(segmentOnEdge({ a: [1, 0], b: [3, 0] }, [0, 0], [4, 0]), true);
  assert.equal(segmentOnEdge({ a: [1, 1], b: [3, 1] }, [0, 0], [4, 0]), false);
  assert.equal(segmentOnEdge({ a: [-1, 0], b: [5, 0] }, [0, 0], [4, 0]), false);
  assert.equal(segmentOnEdge({ a: [0, 0], b: [0, 0] }, [0, 0], [4, 0]), false);
});

test("sanitizeLevel returns a compiled-like level for valid data", () => {
  const level = sanitizeLevel({
    segments: [
      { a: [0, 0], b: [4, 0] },
      { a: [4, 0], b: [4, 4] },
      { a: [4, 4], b: [0, 4] },
      { a: [0, 4], b: [0, 0] },
    ],
    rooms: [{ bounds: { x0: 0, x1: 4, z0: 0, z1: 4 }, points: square, zone: "hall" }],
  });
  assert.ok(level);
  assert.equal(level.segments.length, 4);
  assert.equal(level.floors.length, 1);
  assert.equal(level.floors[0].zone, "hall");
  assert.deepEqual(level.ceilings[0], level.floors[0]);
});

test("sanitizeLevel supports legacy bounds-only rooms", () => {
  const level = sanitizeLevel({
    segments: [
      { a: [0, 0], b: [4, 0] },
      { a: [4, 0], b: [4, 4] },
      { a: [4, 4], b: [0, 4] },
      { a: [0, 4], b: [0, 0] },
    ],
    rooms: [{ bounds: { x0: 0, x1: 4, z0: 0, z1: 4 } }],
  });
  assert.ok(level);
  assert.equal(level.rooms.length, 1);
  assert.equal(level.floors.length, 1);
  assert.equal(level.floors[0].points, undefined);
});

test("sanitizeLevel rejects a room whose walls were capped away", () => {
  const segments = [
    { a: [0, 0], b: [4, 0] },
    { a: [4, 0], b: [4, 4] },
    { a: [4, 4], b: [0, 4] },
  ];
  const level = sanitizeLevel({
    segments,
    rooms: [{ bounds: { x0: 0, x1: 4, z0: 0, z1: 4 }, points: square }],
  }, { maxSegments: 2 });
  assert.equal(level, null);
});

test("sanitizeLevel falls back to loose floors when no rooms exist", () => {
  const level = sanitizeLevel({
    segments: [{ a: [0, 0], b: [4, 0] }],
    floors: [{ x0: 0, x1: 4, z0: 0, z1: 4 }],
  });
  assert.ok(level);
  assert.equal(level.rooms.length, 0);
  assert.equal(level.floors.length, 1);
});

test("sanitizeLevel returns null without walls or floors", () => {
  assert.equal(sanitizeLevel(null), null);
  assert.equal(sanitizeLevel({}), null);
  assert.equal(sanitizeLevel({ segments: [], floors: [{ x0: 0, x1: 1, z0: 0, z1: 1 }] }), null);
  assert.equal(sanitizeLevel({ segments: [{ a: [0, 0], b: [4, 0] }], floors: [] }), null);
});

test("sanitizeLevel clamps default wall height and rebuilds ceilings like floors", () => {
  const level = sanitizeLevel({
    segments: [{ a: [0, 0], b: [4, 0], h: 5 }],
    floors: [{ x0: 0, x1: 4, z0: 0, z1: 4 }],
    ceilings: [{ x0: 0, x1: 4, z0: 0, z1: 4, extra: true }, { x0: 9, x1: 12, z0: 0, z1: 4 }],
  });
  assert.equal(level.segments[0].h, 5);
  assert.deepEqual(level.ceilings, [{ x0: 0, x1: 4, z0: 0, z1: 4, zone: null }], "unknown fields dropped, a ceiling over no floor dropped");

  const open = sanitizeLevel({ segments: [{ a: [0, 0], b: [4, 0] }], floors: [{ x0: 0, x1: 4, z0: 0, z1: 4 }], ceilings: [] });
  assert.deepEqual(open.ceilings, [], "an open-sky level stays open");

  const defaults = sanitizeLevel({ segments: [{ a: [0, 0], b: [4, 0] }], floors: [{ x0: 0, x1: 4, z0: 0, z1: 4 }] });
  assert.equal(defaults.segments[0].h, 3);
});

test("a room with ceiling false is open to the sky", () => {
  const { level } = compileRooms([
    { points: [[0, 0], [4, 0], [4, 4], [0, 4]], zone: "inside" },
    { points: [[4, 0], [8, 0], [8, 4], [4, 4]], zone: "yard", ceiling: false },
  ]);
  assert.equal(level.floors.length, 2);
  assert.deepEqual(level.ceilings.map((c) => c.zone), ["inside"]);
});