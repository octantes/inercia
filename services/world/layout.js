// layout is the 2D floor-plan validator and compiler; turns authored polygons into walls and floors
// owns polygon checks, door cutting, segment budgets, and level sanitization

// CONTRACT: cutGaps(a, b, gaps) -> [{ a, b }]; validateRooms(rooms) -> { rooms, errors }; compileRooms(rooms,
//   options?) -> { level, errors }; segmentOnEdge(seg, a, b) -> boolean; sanitizeLevel(data, options?) -> level | null

// INVARIANTS
// every coordinate is finite; invalid rooms are reported in errors, never silently kept
// a room must be a simple polygon: no duplicate points, no crossing walls, and no corner lying on a wall it does not end
// compileRooms builds each room in isolation and drops it whole when it cannot fit
// door ranges clamp to the edge and overlapping doors merge; segmentOnEdge matches split wall pieces
// budgets are per compile call and never exceed the configured segment/floor caps
// sanitizeLevel returns null when no walls or floors survive; it never invents geometry
// a room with ceiling: false is open to the sky; every other room gets a ceiling over its floor
// pure 2D floor-plan math: validates authored room polygons, cuts door gaps, and compiles walls, floors, and ceilings
// validateRooms rejects duplicate points, zero area, self-intersections, touching rooms and malformed doors
// validation reports one error per problem and keeps valid rooms; a valid room triangulates to exactly its area
// compileRooms builds each room alone; one with no walls left or over the segment or floor budget is dropped whole

const DEFAULT_MAX_SEGMENTS = 1024;
const DEFAULT_MAX_FLOORS = 256;
const DEFAULT_WALL_HEIGHT = 3;
const WALL_EPS = 0.02;

// report whether a value is a finite number
const finite = (value) => typeof value === "number" && Number.isFinite(value);

// report whether a value is a finite 2D point
const point = (value) => Array.isArray(value) && value.length >= 2 && finite(value[0]) && finite(value[1]);

// report whether a value is a finite, non-empty AABB
const floor = (value) => value && typeof value === "object"
  && finite(value.x0) && finite(value.x1) && finite(value.z0) && finite(value.z1)
  && value.x1 > value.x0 && value.z1 > value.z0;

// report whether a value is a valid polygon point list
const polygon = (value) => Array.isArray(value) && value.length >= 3 && value.every(point);

// return the signed area term for three 2D points
const orient = (a, b, c) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

// report whether two segments cross strictly between their endpoints
function crosses(a, b, c, d) {
  const o1 = orient(a, b, c), o2 = orient(a, b, d);
  const o3 = orient(c, d, a), o4 = orient(c, d, b);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) &&
    ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}

// report whether p lies within 1e-6 of segment ab
function nearSegment(p, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len2 = dx * dx + dz * dz;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dz * t)) < 1e-6;
}

// return the first polygon error, or null when the polygon is usable
function polygonError(points) {
  // no repeated point
  if (points.some((p, i) => points.some((q, j) =>
    j > i && Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6))) return "duplicate points";

  // some area
  let area = 0;

  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    area += a[0] * b[1] - b[0] * a[1];
  }

  if (Math.abs(area) < 1e-6) return "zero-area room";

  // no edge crosses another
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      if (crosses(a, b, points[j], points[(j + 1) % points.length])) return "self-intersecting room";
    }
  }

  // no corner lies on another wall
  for (let k = 0; k < points.length; k++) {
    for (let i = 0; i < points.length; i++) {
      const j = (i + 1) % points.length;
      if (i === k || j === k) continue;
      if (nearSegment(points[k], points[i], points[j])) return "touching room: a corner lies on another wall";
    }
  }

  return null;
}

// split one edge into solid segments around zero or more door gaps
export function cutGaps(a, b, gaps) {
  // point at parameter t along the edge
  const lerp = (t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const ranges = (Array.isArray(gaps) ? gaps : [])
    .filter((gap) => gap && finite(gap.t) && finite(gap.width) && gap.width > 0)
    .map((gap) => {
      const t = Math.max(0, Math.min(1, gap.t));
      return [
        Math.max(0, t - gap.width / (2 * length)),
        Math.min(1, t + gap.width / (2 * length)),
      ];
    })
    .filter(([t0, t1]) => t1 > t0)
    .sort((p, q) => p[0] - q[0]);
  const segments = [];

  let cursor = 0;

  for (const [t0, t1] of ranges) {
    if (t0 > cursor) segments.push({ a: lerp(cursor), b: lerp(t0) });
    cursor = Math.max(cursor, t1);
  }

  if (cursor < 1) segments.push({ a: lerp(cursor), b });

  return segments;
}

// validate and normalize authored rooms, reporting one error per bad room or door
export function validateRooms(rooms) {

  if (!Array.isArray(rooms)) return { rooms: [], errors: ["rooms is not an array"] };

  // each room: three finite points, a simple polygon, valid doors
  const errors = [];
  const clean = [];

  rooms.forEach((room, index) => {
    if (!room || !Array.isArray(room.points) || room.points.length < 3 || !room.points.every(point)) {
      errors.push(`room ${index}: needs three finite points`);
      return;
    }

    const geometry = polygonError(room.points);

    if (geometry) {
      errors.push(`room ${index}: ${geometry}`);
      return;
    }

    // doors on a real edge with a finite position and width
    const doors = [];
    const rawDoors = Array.isArray(room.doors) ? room.doors : [];

    for (const door of rawDoors) {
      if (!door || !Number.isInteger(door.edge) || door.edge < 0 || door.edge >= room.points.length
          || !finite(door.t) || door.t < 0 || door.t > 1 || !finite(door.width) || door.width <= 0) {
        errors.push(`room ${index}: invalid door`);
        continue;
      }
      doors.push({ edge: door.edge, t: door.t, width: door.width });
    }

    // the room, copied clean
    clean.push({
      points: room.points.map((p) => [p[0], p[1]]),
      doors,
      zone: typeof room.zone === "string" && room.zone.trim() ? room.zone.trim() : null,
      ceiling: room.ceiling !== false,
    });
  });

  return { rooms: clean, errors };

}

// compile validated rooms into wall segments, floors, ceilings, and room bounds
export function compileRooms(rooms, options = {}) {

  const maxSegments = options.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const maxFloors = options.maxFloors ?? DEFAULT_MAX_FLOORS;

  // validated rooms, and what compiling them yields
  const checked = validateRooms(rooms);
  const errors = [...checked.errors];
  const segments = [];
  const floors = [];
  const ceilings = [];
  const outRooms = [];

  for (const room of checked.rooms) {
    const pieces = [];

    for (let i = 0; i < room.points.length; i++) {
      const a = room.points[i];
      const b = room.points[(i + 1) % room.points.length];

      for (const piece of cutGaps(a, b, room.doors.filter((door) => door.edge === i))) {
        if (Math.hypot(piece.b[0] - piece.a[0], piece.b[1] - piece.a[1]) > 1e-6) pieces.push(piece);
      }
    }

    if (!pieces.length) {
      errors.push(`room ${outRooms.length}: no walls remain after doors`);
      continue;
    }

    if (segments.length + pieces.length > maxSegments || floors.length >= maxFloors) {
      errors.push(`room ${outRooms.length}: layout exceeds segment/floor budget`);
      continue;
    }

    segments.push(...pieces);

    const xs = room.points.map((p) => p[0]);
    const zs = room.points.map((p) => p[1]);
    const bounds = { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
    const points = room.points.map((p) => [p[0], p[1]]);
    floors.push({ ...bounds, zone: room.zone || null, points });

    if (room.ceiling) ceilings.push({ ...bounds, zone: room.zone || null, points: points.map((p) => [p[0], p[1]]) });

    outRooms.push({ bounds, zone: room.zone || null, points: points.map((p) => [p[0], p[1]]) });
  }

  return {
    level: {
      rooms: outRooms,
      segments,
      floors,
      ceilings,
    },
    errors,
  };

}

// report whether a compiled segment lies on one authored polygon edge
export function segmentOnEdge(seg, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const length2 = dx * dx + dz * dz;
  if (length2 < 1e-12) return false;
  if (Math.hypot(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]) < 1e-12) return false;

  const length = Math.sqrt(length2);
  const across = (dx * (seg.a[1] - a[1]) - dz * (seg.a[0] - a[0])) / length;
  if (Math.abs(across) > WALL_EPS) return false;

  // projected distance of a point along the edge
  const along = (p) => ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / length2;
  const aT = along(seg.a), bT = along(seg.b);
  const slack = WALL_EPS / length;
  return aT >= -slack && aT <= 1 + slack && bT >= -slack && bT <= 1 + slack;
}

// report whether a segment lies on the bounding box of a legacy room
function wallOnBounds(seg, bounds) {
  const minX = Math.min(seg.a[0], seg.b[0]);
  const maxX = Math.max(seg.a[0], seg.b[0]);
  const minZ = Math.min(seg.a[1], seg.b[1]);
  const maxZ = Math.max(seg.a[1], seg.b[1]);
  const horizontal = Math.abs(seg.a[1] - seg.b[1]) < WALL_EPS &&
    (Math.abs(seg.a[1] - bounds.z0) < WALL_EPS || Math.abs(seg.a[1] - bounds.z1) < WALL_EPS) &&
    minX >= bounds.x0 - WALL_EPS && maxX <= bounds.x1 + WALL_EPS;
  const vertical = Math.abs(seg.a[0] - seg.b[0]) < WALL_EPS &&
    (Math.abs(seg.a[0] - bounds.x0) < WALL_EPS || Math.abs(seg.a[0] - bounds.x1) < WALL_EPS) &&
    minZ >= bounds.z0 - WALL_EPS && maxZ <= bounds.z1 + WALL_EPS;
  return horizontal || vertical;
}

// report whether a segment lies on any edge of a room polygon
function wallOnRoom(seg, room) {
  const points = room.points;

  if (Array.isArray(points) && points.length >= 3 && points.every(point)) {
    for (let i = 0; i < points.length; i++) {
      if (segmentOnEdge(seg, points[i], points[(i + 1) % points.length])) return true;
    }
    return false;
  }

  return wallOnBounds(seg, room.bounds);
}

// collect the authored wall indices a room depends on
function wallIndices(allSegments, room) {
  return allSegments.reduce((indices, seg, index) => {
    if (wallOnRoom(seg, room)) indices.push(index);
    return indices;
  }, []);
}

// attach optional polygon points to a bounds record
function withPoints(bounds, zone, points) {
  return {
    ...bounds,
    zone,
    ...(polygon(points) ? { points: points.map((p) => [p[0], p[1]]) } : {}),
  };
}

// sanitize a serialized level, keeping only rooms whose walls survive the cap
export function sanitizeLevel(data, options = {}) {

  const maxSegments = options.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const maxFloors = options.maxFloors ?? DEFAULT_MAX_FLOORS;
  const wallHeight = options.wallHeight ?? DEFAULT_WALL_HEIGHT;

  if (!data || typeof data !== "object") return null;

  const allSegments = Array.isArray(data.segments)
    ? data.segments.filter((seg) => seg && point(seg.a) && point(seg.b)
      && Math.hypot(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]) > 1e-6)
      .map((seg) => ({ a: [seg.a[0], seg.a[1]], b: [seg.b[0], seg.b[1]], h: finite(seg.h) ? seg.h : wallHeight }))
    : [];
  const segments = allSegments.slice(0, maxSegments);

  // the authored zone name of a floor, or null
  const floorZone = (f) => typeof f.zone === "string" && f.zone.trim() ? f.zone.trim() : null;
  const rawRooms = Array.isArray(data.rooms)
    ? data.rooms.filter((room) => room && floor(room.bounds))
      .slice(0, maxFloors)
      .map((room) => ({
        bounds: { ...room.bounds },
        points: polygon(room.points) ? room.points.map((p) => [p[0], p[1]]) : null,
        zone: floorZone(room),
      }))
    : [];
  const rooms = [];
  const usedSegments = new Set();

  for (const room of rawRooms) {
    const authored = wallIndices(allSegments, room);
    if (!authored.length || authored.some((index) => index >= segments.length)) break;
    authored.forEach((index) => usedSegments.add(index));
    if (usedSegments.size > maxSegments) break;
    rooms.push(room);
  }

  const floors = rawRooms.length
    ? rooms.map((room) => withPoints(room.bounds, room.zone, room.points))
    : Array.isArray(data.floors)
      ? data.floors.filter(floor).slice(0, maxFloors)
        .map((f) => withPoints(
          { x0: f.x0, x1: f.x1, z0: f.z0, z1: f.z1 }, floorZone(f), f.points))
      : [];
  if (!segments.length || !floors.length) return null;

  // an authored ceilings list, even empty, is kept (over surviving floors); without one, each floor gets a roof
  const sameBounds = (a, b) => a.x0 === b.x0 && a.x1 === b.x1 && a.z0 === b.z0 && a.z1 === b.z1;
  const ceilings = Array.isArray(data.ceilings)
    ? data.ceilings.filter((c) => floor(c) && floors.some((f) => sameBounds(f, c)))
      .map((c) => withPoints({ x0: c.x0, x1: c.x1, z0: c.z0, z1: c.z1 }, floorZone(c), c.points))
    : floors.map((entry) => withPoints({ x0: entry.x0, x1: entry.x1, z0: entry.z0, z1: entry.z1 }, entry.zone, entry.points));
  return { rooms, segments, floors, ceilings };

}