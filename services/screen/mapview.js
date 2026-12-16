// mapview is the top-down map service; draws the same floor plan the world is built from, read from above, onto a 2d canvas
// owns the map transform, the marker list, and drawing; the level data stays the caller's

// CONTRACT: createPlanView(options) -> { setLevel, setMarkers, draw, resize, worldToMap, mapToWorld, level, markers,
//   stats, dispose, disposed }

// INVARIANTS
// the level is a compiled layout { segments, floors }; world x maps right and world z maps down
// draw fits the level into the canvas with margin, or centres on follow (world [x, z]) at a fixed scale
// floors fill first, walls stroke over them, zone labels sit at each floor's centre, markers draw last
// a marker is { x, z, heading?, kind?, label?, color? }; heading is radians from +z towards +x, drawn as a pointer
// worldToMap and mapToWorld invert each other for the transform of the last draw
// colors come from options.colors merged over the defaults; nothing is configured at draw time
// markers are { x, z, heading?, kind?, label?, color? }; non-finite markers are dropped

import { defineFactory, finishApi } from "../../control/factory.js";

const DEFAULT_COLORS = Object.freeze({
  background: "rgba(16,15,15,0.85)",
  floor: "rgba(170,171,172,0.14)",
  wall: "#aaabac",
  label: "#aaabac",
  marker: "#f2f2f2",
  player: "#ffffff",
});

// create a plan view over a 2d canvas
export function createPlanView(options) {

  options ??= {};

  const canvas = options.canvas;
  const context = canvas?.getContext?.("2d");
  if (!context) throw new TypeError("a canvas with a 2d context is required");

  const colors = { ...DEFAULT_COLORS, ...(options.colors ?? {}) };
  const margin = options.margin ?? 12;
  const transform = { scale: 1, ox: 0, oz: 0 };

  let level = null;
  let markers = [];
  let draws = 0;

  // replace the drawn level
  function setLevel(next) {
    if (next && (!Array.isArray(next.segments) || !Array.isArray(next.floors))) throw new TypeError("level needs segments and floors");
    level = next;
  }
  if (options.level) setLevel(options.level);

  // replace the marker list
  function setMarkers(next = []) {
    if (!Array.isArray(next)) throw new TypeError("markers must be an array");
    markers = next.filter((m) => Number.isFinite(m?.x) && Number.isFinite(m?.z));
  }

  // world bounds of the level, or a unit box
  function bounds() {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;

    // grow the box by one point
    const grow = (x, z) => { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); };
    for (const f of level?.floors ?? []) { grow(f.x0, f.z0); grow(f.x1, f.z1); }
    for (const s of level?.segments ?? []) { grow(s.a[0], s.a[1]); grow(s.b[0], s.b[1]); }
    if (!Number.isFinite(x0)) return { x0: -1, z0: -1, x1: 1, z1: 1 };
    return { x0, z0, x1, z1 };
  }

  // fit or follow, writing the transform
  function layout(follow, pixelsPerUnit) {
    const w = canvas.width, h = canvas.height;

    if (follow) {
      transform.scale = pixelsPerUnit;
      transform.ox = w / 2 - follow[0] * pixelsPerUnit;
      transform.oz = h / 2 - follow[1] * pixelsPerUnit;
      return;
    }

    const b = bounds();

    // a canvas smaller than its margins still maps right side up
    const scale = Math.min(Math.max(1, w - margin * 2) / Math.max(b.x1 - b.x0, 1e-6), Math.max(1, h - margin * 2) / Math.max(b.z1 - b.z0, 1e-6));
    transform.scale = scale;
    transform.ox = (w - (b.x1 - b.x0) * scale) / 2 - b.x0 * scale;
    transform.oz = (h - (b.z1 - b.z0) * scale) / 2 - b.z0 * scale;
  }

  // world x, z to canvas pixels -> [px, py]
  function worldToMap(x, z) {
    return [transform.ox + x * transform.scale, transform.oz + z * transform.scale];
  }

  // canvas pixels to world x, z -> [x, z]
  function mapToWorld(px, py) {
    return [(px - transform.ox) / transform.scale, (py - transform.oz) / transform.scale];
  }

  // the outline of a floor as world points
  function outline(f) {
    return Array.isArray(f.points) && f.points.length >= 3 ? f.points : [[f.x0, f.z0], [f.x1, f.z0], [f.x1, f.z1], [f.x0, f.z1]];
  }

  // draw one marker as a dot with an optional heading pointer and label
  function drawMarker(m) {
    const [px, py] = worldToMap(m.x, m.z);
    const r = m.kind === "player" ? 5 : 3.5;

    context.fillStyle = m.color ?? (m.kind === "player" ? colors.player : colors.marker);
    context.strokeStyle = context.fillStyle;
    context.beginPath();
    context.arc(px, py, r, 0, Math.PI * 2);
    context.fill();

    if (Number.isFinite(m.heading)) {
      context.beginPath();
      context.moveTo(px, py);
      context.lineTo(px + Math.sin(m.heading) * r * 3, py + Math.cos(m.heading) * r * 3);
      context.stroke();
    }

    if (m.label) context.fillText(m.label, px + r + 3, py - r);
  }

  // draw the level and markers; follow centres on a world [x, z] -> { scale, markers }
  function draw(drawOptions) {
    const { follow = null, pixelsPerUnit = 12 } = drawOptions ?? {};

    if (!(Number.isFinite(pixelsPerUnit) && pixelsPerUnit > 0)) throw new TypeError("pixelsPerUnit must be a positive number");

    // fit the view and clear to the background
    draws += 1;

    layout(follow, pixelsPerUnit);
    context.setTransform?.(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = colors.background;
    context.fillRect(0, 0, canvas.width, canvas.height);

    // the level: floors, walls, then zone names
    if (level) {
      context.fillStyle = colors.floor;

      for (const f of level.floors) {
        const pts = outline(f);
        context.beginPath();
        pts.forEach((p, i) => { const [x, y] = worldToMap(p[0], p[1]); if (i === 0) context.moveTo(x, y); else context.lineTo(x, y); });
        context.closePath();
        context.fill();
      }

      // walls, in one path
      context.strokeStyle = colors.wall;
      context.lineWidth = options.wallWidth ?? 1.5;
      context.beginPath();

      for (const s of level.segments) {
        const [ax, ay] = worldToMap(s.a[0], s.a[1]);
        const [bx, by] = worldToMap(s.b[0], s.b[1]);
        context.moveTo(ax, ay);
        context.lineTo(bx, by);
      }

      context.stroke();

      // zone names at their floor centres
      context.fillStyle = colors.label;
      context.textAlign = "center";
      context.font = options.font ?? "10px monospace";

      for (const f of level.floors) {
        if (!f.zone) continue;
        const [x, y] = worldToMap((f.x0 + f.x1) / 2, (f.z0 + f.z1) / 2);
        context.fillText(String(f.zone), x, y);
      }

      context.textAlign = "left";
    }

    // markers on top
    for (const m of markers) drawMarker(m);

    return { scale: transform.scale, markers: markers.length };
  }

  // resize the backing canvas
  function resize(width, height) {
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
  }

  // report what is drawn
  function stats() {
    return { floors: level?.floors.length ?? 0, segments: level?.segments.length ?? 0, markers: markers.length, draws, scale: transform.scale };
  }

  // forget the level and markers
  function dispose() {
    level = null;
    markers = [];
  }

  const api = {
    setLevel,                          // replace the drawn level
    setMarkers,                        // replace the markers
    draw,                              // draw the map
    resize,                            // resize the canvas
    worldToMap,                        // world to canvas pixels
    mapToWorld,                        // canvas pixels to world
    get level() { return level; },     // the drawn level
    get markers() { return markers; }, // the drawn markers
    stats,                             // draw report
    dispose,                           // forget level and markers
  };

  return finishApi(api, options.signal);

}

defineFactory(createPlanView, {
  name:    "mapview",
  tier:    "service",
  summary: "draws the floor plan and markers top-down onto a 2d canvas",
  options: {
    canvas: {
      kind: "value",
      type: "HTMLCanvasElement",
      doc: "the map canvas"
    },
    level: {
      kind: "value",
      type: "object",
      doc: "compiled layout { segments, floors }"
    },
    colors: {
      kind: "value",
      type: "object",
      doc: "background, floor, wall, label, marker, player"
    },
    margin: {
      kind: "value",
      type: "number",
      default: 12,
      doc: "fit margin in pixels"
    },
    wallWidth: {
      kind: "value",
      type: "number",
      default: 1.5,
      doc: "wall stroke in pixels"
    },
    font: {
      kind: "value",
      type: "string",
      default: "10px monospace",
      doc: "zone label font"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "setLevel",
    "setMarkers",
    "draw",
    "resize",
    "worldToMap",
    "mapToWorld",
    "stats",
    "dispose"
  ],
  values: [
    "level",
    "markers",
    "disposed"
  ],
});