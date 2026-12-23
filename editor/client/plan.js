// plan is the shared top-down view every placement tool draws on: x right, z down, in metres
// owns view math (centre, scale, pointer mapping through the board's zoom), the grid and the room backdrop

// CONTRACT: createPlan(canvas, host) -> { view, toPlan(e), toPx(p), pxDist(a, b), frame(points), zoomAt(e), panBy(dx, dy),
//   clear(), grid(), rooms(list, { faint? }), colors() }; snap(v, step?) -> number; hex(color) -> "#rrggbb";
//   rgb(hex) -> [r, g, b] in 0..1; tones(host) -> { ink, dim, line, ground, input, output, good, bad, font, alpha }

// INVARIANTS
// pointer mapping goes through the canvas's on-screen rect, so it stays right at any board zoom or item scale
// the view never scales below 4 or above 160 pixels per metre
// colours come from the editor's role tokens (editor/roles.css), read at draw time, with system colours as fallbacks

export const GRID = 0.25;

// the role colours a canvas draws with, read from the host's tokens at draw time, and a colour at an alpha -> tones
export function tones(host) {
  const css = getComputedStyle(host);

  // one role with a system colour behind it
  const v = (name, fallback) => css.getPropertyValue(name).trim() || fallback;

  // a #rrggbb colour at an alpha; anything else is given back whole
  const alpha = (colour, a) => (/^#[0-9a-f]{6}$/i.test(colour) ? colour + Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, "0") : colour);

  return { ink: v("--pure-ink", "CanvasText"), dim: v("--pure-dim", "GrayText"), line: v("--pure-line", "GrayText"), ground: v("--pure-ground", "Canvas"),
    input: v("--pure-input", "Highlight"), output: v("--pure-output", "Mark"), good: v("--pure-good", "CanvasText"), bad: v("--pure-bad", "Mark"),
    font: "11px " + v("--pure-font-data", "monospace"), alpha };
}

// snap a coordinate to the grid -> number
export const snap = (v, step = GRID) => Math.round(v / step) * step;

// a colour as #rrggbb from #rgb, #rrggbb or an [r, g, b] in 0..1 -> "#rrggbb"
export function hex(color) {
  if (Array.isArray(color)) return "#" + color.slice(0, 3).map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, "0")).join("");
  const s = String(color ?? "#ffffff").trim();
  if (/^#[0-9a-f]{3}$/i.test(s)) return "#" + [...s.slice(1)].map((c) => c + c).join("").toLowerCase();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : "#ffffff";
}

// a #rrggbb colour as [r, g, b] in 0..1 -> [r, g, b]
export function rgb(color) {
  const h = hex(color);
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
}

// a plan over a canvas inside a component host -> plan
export function createPlan(canvas, host) {
  const ctx = canvas.getContext("2d");
  const view = { x: 0, z: 0, scale: 32 };

  // plan coordinates of a pointer event
  const toPlan = (e) => {
    const r = canvas.getBoundingClientRect();
    const sx = ((e.clientX - r.left) / r.width) * canvas.width, sy = ((e.clientY - r.top) / r.height) * canvas.height;
    return [view.x + (sx - canvas.width / 2) / view.scale, view.z + (sy - canvas.height / 2) / view.scale];
  };

  // canvas pixels of a plan point
  const toPx = (p) => [canvas.width / 2 + (p[0] - view.x) * view.scale, canvas.height / 2 + (p[1] - view.z) * view.scale];

  // distance in canvas pixels between two plan points
  const pxDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) * view.scale;

  // fit the view around points
  const frame = (points) => {
    if (!points.length) return;
    const xs = points.map((p) => p[0]), zs = points.map((p) => p[1]);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...zs) - Math.min(...zs);
    view.x = (Math.max(...xs) + Math.min(...xs)) / 2;
    view.z = (Math.max(...zs) + Math.min(...zs)) / 2;
    view.scale = Math.max(4, Math.min(120, Math.min(canvas.width / (w + 4), canvas.height / (h + 4))));
  };

  // zoom about the pointer for a wheel event
  const zoomAt = (e) => {
    const before = toPlan(e);
    view.scale = Math.max(4, Math.min(160, view.scale * Math.exp(-e.deltaY * 0.0015)));
    const after = toPlan(e);
    view.x += before[0] - after[0];
    view.z += before[1] - after[1];
  };

  // pan by screen pixels
  const panBy = (dx, dy) => { view.x -= dx / view.scale; view.z -= dy / view.scale; };

  // the role colours
  const colors = () => tones(host);

  // wipe the canvas
  const clear = () => ctx.clearRect(0, 0, canvas.width, canvas.height);

  // metre lines, every fifth stronger
  const grid = () => {
    const c = colors();
    const x0 = view.x - canvas.width / 2 / view.scale, z0 = view.z - canvas.height / 2 / view.scale;

    for (let m = Math.floor(x0); m <= x0 + canvas.width / view.scale; m++) {
      ctx.fillStyle = m % 5 ? c.alpha(c.line, 0.2) : c.alpha(c.line, 0.6);
      ctx.fillRect(Math.round(toPx([m, 0])[0]), 0, 1, canvas.height);
    }

    for (let m = Math.floor(z0); m <= z0 + canvas.height / view.scale; m++) {
      ctx.fillStyle = m % 5 ? c.alpha(c.line, 0.2) : c.alpha(c.line, 0.6);
      ctx.fillRect(0, Math.round(toPx([0, m])[1]), canvas.width, 1);
    }
  };

  // room outlines as a backdrop for placing things
  const rooms = (list, { faint = true } = {}) => {
    const c = colors();
    for (const room of list ?? []) {
      const pts = (room.points ?? []).map(toPx);
      if (pts.length < 3) continue;

      ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.fillStyle = room.ceiling === false ? c.alpha(c.input, 0.06) : c.alpha(c.ink, 0.07);
      ctx.fill();
      ctx.lineWidth = faint ? 1.5 : 2;
      ctx.strokeStyle = faint ? c.alpha(c.ink, 0.45) : c.ink;
      ctx.stroke();
    }
  };

  return { canvas, ctx, view, toPlan, toPx, pxDist, frame, zoomAt, panBy, clear, grid, rooms, colors };
}