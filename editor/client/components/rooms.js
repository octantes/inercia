// rooms is the logic of the rooms component: a top-down plan editor whose only state is a level file
// owns plan drawing, the select and draw tools, vertex and room drags, doors, room properties and its own undo

// CONTRACT: mount({ root, host, emit, signal }) -> void; snap(v, step?) -> number; levelOf(json) -> level;
//   roomAt(rooms, p) -> index | -1

// INVARIANTS
// the level file is the truth: every finished gesture writes it whole through the session
// data-x-level, set by a level board, picks levels/<level>.json over the slot's value
// a drag shows live but writes once, on release
// an outside change replaces the plan unless a drag is under way
// a level is { version: 1, wallHeight, rooms: [{ id, zone, points, doors, ceiling }] }
// ids are stable and never reused, so other files may point at a room
// points snap to a 0.25 m grid
// rooms pass inercia's validateRooms; an invalid one is drawn red, with the reason below
// the plan is x right, z down, in metres; the wheel zooms about the pointer, a middle or right drag pans
// plain clicks and drags on the plan are the tool's, never the patchbay's; ctrl drags still move the item
// undo (ctrl+z, ctrl+shift+z with the plan focused) steps through this tool's own writes
// every write emits { path, rooms } out of the component

import { session } from "editor/session.js";
import { tones } from "editor/plan.js";

const GRID = 0.25;

// the plan direction each arrow key moves a room: x right, z down
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const HIT = 8;
const DOOR = 1;

// snap a coordinate to the grid -> number
export const snap = (v, step = GRID) => Math.round(v / step) * step;

// a level from parsed json, filling what is missing -> level
export function levelOf(json) {
  const level = json && typeof json === "object" ? json : {};
  return {
    version: 1,
    wallHeight: Number.isFinite(level.wallHeight) ? level.wallHeight : 3,
    ...level,
    rooms: Array.isArray(level.rooms)
      ? level.rooms.map((r,
      i) => ({ id: r.id ?? "room-" + (i + 1), zone: r.zone ?? null, points: r.points ?? [], doors: r.doors ?? [], ceiling: r.ceiling !== false })) : [],
  };
}

// whether a point lies inside a polygon
function inside(points, [x, z]) {
  let hit = false;

  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, zi] = points[i], [xj, zj] = points[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) hit = !hit;
  }

  return hit;
}

// the topmost room containing a point, or -1 -> index | -1
export function roomAt(rooms, p) {
  for (let i = rooms.length - 1; i >= 0; i--) if (rooms[i].points.length >= 3 && inside(rooms[i].points, p)) return i;
  return -1;
}

// a fresh id no room uses
const freshId = (rooms) => {
  const used = new Set(rooms.map((r) => r.id));
  for (let n = rooms.length + 1; ; n++) if (!used.has("room-" + n)) return "room-" + n;
};

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const canvas = $("plan"), foot = $("foot"), props = $("props"), zone = $("zone"), ceiling = $("ceiling");
  const fileInput = root.querySelector('[data-scv-slot="file"]');

  // a level board names its level on the element
  if (/^[\w-]+$/.test(host.dataset.xLevel ?? "")) fileInput.value = "levels/" + host.dataset.xLevel + ".json";
  const ctx = canvas.getContext("2d");
  const view = { x: 0, z: 0, scale: 32 }; // the plan point at the canvas centre and pixels per metre

  let level = levelOf(null), file = null, unsubscribe = null, errors = new Map(), framed = false;
  let tool = "select", selected = -1, drag = null, draft = null, hover = null, undo = [], redo = [];

  // each invalid room's reason by index; empty until inercia has loaded
  let validate = () => new Map();
  let written = null;                     // the text this editor last wrote

  import("inercia").then(({ validateRooms }) => {
    // the reason each room is refused, by index
    validate = (rooms) => {
      const out = new Map();
      rooms.forEach((r, i) => { const e = validateRooms([r]).errors[0]; if (e) out.set(i, e.replace(/^room 0: /, "")); });
      return out;
    };
    errors = validate(level.rooms);

    paint();
  });

  // plan coordinates of a pointer event
  const toPlan = (e) => {
    const r = canvas.getBoundingClientRect();
    const sx = ((e.clientX - r.left) / r.width) * canvas.width, sy = ((e.clientY - r.top) / r.height) * canvas.height;
    return [view.x + (sx - canvas.width / 2) / view.scale, view.z + (sy - canvas.height / 2) / view.scale];
  };

  // canvas pixels of a plan point
  const toPx = ([x, z]) => [canvas.width / 2 + (x - view.x) * view.scale, canvas.height / 2 + (z - view.z) * view.scale];

  // distance in pixels between two plan points
  const pxDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) * view.scale;

  // what lies under a plan point: a vertex, an edge (with t), a room, or nothing
  const pick = (p) => {
    const order = selected >= 0 ? [selected, ...level.rooms.keys()] : [...level.rooms.keys()];

    for (const i of order) {
      const pts = level.rooms[i].points;
      for (let v = 0; v < pts.length; v++) if (pxDist(pts[v], p) < HIT) return { kind: "vertex", room: i, index: v };
    }

    for (const i of order) {
      const pts = level.rooms[i].points;
      for (let v = 0; v < pts.length; v++) {
        const a = pts[v], b = pts[(v + 1) % pts.length], dx = b[0] - a[0], dz = b[1] - a[1], len2 = dx * dx + dz * dz;
        if (!len2) continue;
        const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len2));
        if (pxDist([a[0] + dx * t, a[1] + dz * t], p) < HIT * 0.75) return { kind: "edge", room: i, index: v, t, length: Math.sqrt(len2) };
      }
    }

    const room = roomAt(level.rooms, p);

    return room >= 0 ? { kind: "room", room } : null;
  };

  // write the level, keeping the editor's undo
  const commit = (next, { record = true } = {}) => {
    if (record) { undo.push(JSON.stringify(level)); if (undo.length > 100) undo.shift(); redo = []; }

    level = next;
    errors = validate(level.rooms);
    written = JSON.stringify(level, null, 2) + "\n";
    file?.write(level);
    emit({ path: file?.path, rooms: level.rooms.length });
    paint();
  };

  // a deep copy of the level to edit
  const draftOf = () => JSON.parse(JSON.stringify(level));

  // fit the view around every room
  const frame = () => {
    const pts = level.rooms.flatMap((r) => r.points);
    if (!pts.length) return;

    const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...zs) - Math.min(...zs);

    view.x = (Math.max(...xs) + Math.min(...xs)) / 2;
    view.z = (Math.max(...zs) + Math.min(...zs)) / 2;
    view.scale = Math.max(4, Math.min(120, Math.min(canvas.width / (w + 4), canvas.height / (h + 4))));
  };

  // draw the plan
  const paint = () => {
    const tone = tones(host), { ink, input: accent, bad: danger, output: out } = tone;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // grid: metres faint, every 5 m stronger
    const [x0, z0] = toPlan({ clientX: canvas.getBoundingClientRect().left, clientY: canvas.getBoundingClientRect().top });

    for (let m = Math.floor(x0); m <= x0 + canvas.width / view.scale; m++) {
      ctx.fillStyle = m % 5 ? tone.alpha(tone.line, 0.2) : tone.alpha(tone.line, 0.6);
      ctx.fillRect(Math.round(toPx([m, 0])[0]), 0, 1, canvas.height);
    }

    for (let m = Math.floor(z0); m <= z0 + canvas.height / view.scale; m++) {
      ctx.fillStyle = m % 5 ? tone.alpha(tone.line, 0.2) : tone.alpha(tone.line, 0.6);
      ctx.fillRect(0, Math.round(toPx([0, m])[1]), canvas.width, 1);
    }

    level.rooms.forEach((room, i) => {
      const bad = errors.has(i), sel = i === selected, pts = room.points.map(toPx);
      if (pts.length < 2) return;

      ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.fillStyle = bad ? tone.alpha(danger, 0.18) : room.ceiling ? tone.alpha(ink, 0.1) : tone.alpha(accent, 0.07);
      ctx.fill();
      ctx.lineWidth = sel ? 3 : 2;
      ctx.strokeStyle = bad ? danger : sel ? accent : ink;
      ctx.stroke();

      // doors cut the wall: drawn as gaps in the ground colour
      for (const d of room.doors) {
        const a = room.points[d.edge], b = room.points[(d.edge + 1) % room.points.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, half = d.width / 2 / len;
        const p0 = toPx([a[0] + (b[0] - a[0]) * Math.max(0, d.t - half), a[1] + (b[1] - a[1]) * Math.max(0, d.t - half)]);
        const p1 = toPx([a[0] + (b[0] - a[0]) * Math.min(1, d.t + half), a[1] + (b[1] - a[1]) * Math.min(1, d.t + half)]);
        ctx.beginPath(); ctx.moveTo(...p0); ctx.lineTo(...p1);
        ctx.lineWidth = 5; ctx.strokeStyle = out; ctx.stroke();
      }

      if (sel) for (const [x, y] of pts) { ctx.fillStyle = accent; ctx.fillRect(x - 3, y - 3, 6, 6); }

      const c = room.points.reduce((s, p) => [s[0] + p[0] / room.points.length, s[1] + p[1] / room.points.length], [0, 0]);

      ctx.fillStyle = bad ? danger : tone.alpha(ink, 0.6);
      ctx.font = tone.font;
      ctx.textAlign = "center";
      ctx.fillText(room.zone || room.id, ...toPx(c));
    });

    if (hover?.kind === "edge" && tool === "select") {
      const r = level.rooms[hover.room], a = r.points[hover.index], b = r.points[(hover.index + 1) % r.points.length];
      ctx.beginPath(); ctx.moveTo(...toPx(a)); ctx.lineTo(...toPx(b));
      ctx.lineWidth = 4; ctx.strokeStyle = tone.alpha(accent, 0.5); ctx.stroke();
    }

    if (draft) {
      const pts = [...draft.points, draft.cursor].map(toPx);
      ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.lineWidth = 2; ctx.strokeStyle = accent; ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([]);
      for (const [x, y] of pts) { ctx.fillStyle = accent; ctx.fillRect(x - 3, y - 3, 6, 6); }
    }

    // the footer and the selected room's properties
    const sel = level.rooms[selected];
    props.hidden = !sel;

    if (sel && root.activeElement !== zone) zone.value = sel.zone ?? "";
    if (sel) ceiling.checked = sel.ceiling;

    const bad = errors.get(selected) ?? (errors.size ? `${errors.size} room${errors.size > 1 ? "s" : ""} invalid: ${[...errors.values()][0]}` : "");
    foot.classList.toggle("bad", !!bad);
    foot.textContent = !file ? "no file" : bad || (tool === "draw"
      ? (draft ? "click to add corners, click the first corner or press enter to close, esc cancels" : "click to start a room")
      : `${level.rooms.length} room${level.rooms.length === 1 ? ""
        : "s"} in ${file.path} - drag corners or rooms, shift-click a wall for a door, double-click a wall for a corner`);
  };

  // switch tools
  const setTool = (t) => {
    tool = t;
    draft = null;
    root.querySelectorAll("[data-x-tool]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.xTool === t)));
    paint();
  };

  // close the draft into a room
  const closeDraft = () => {
    if (!draft || draft.points.length < 3) { draft = null; paint(); return; }

    const next = draftOf();
    next.rooms.push({ id: freshId(next.rooms), zone: null, points: draft.points, doors: [], ceiling: true });

    draft = null;
    selected = next.rooms.length - 1;

    commit(next);
    setTool("select");
  };

  // follow the file the slot names
  const bind = () => {
    const path = fileInput.value.trim() || "levels/main.json";
    if (file?.path === path) return;

    unsubscribe?.();

    file = session.file(path);
    framed = false;
    undo = []; redo = [];
    unsubscribe = file.subscribe((text, meta) => {
      if (drag) return;
      let json = null;
      try { json = text == null ? null : JSON.parse(text); } catch { foot.textContent = path + " is not json"; return; }

      // our own write coming back; another tool on this page shares the origin, so compare the text
      if (text === written) return;
      level = levelOf(json);
      if (selected >= level.rooms.length) selected = -1;
      errors = validate(level.rooms);
      if (!framed) { frame(); framed = true; }
      paint();
    });
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (e.ctrlKey || e.metaKey) return; // the patchbay's move

    e.stopPropagation();
    e.preventDefault();
    canvas.focus();
    canvas.setPointerCapture(e.pointerId);

    const p = toPlan(e);

    if (e.button === 1 || e.button === 2) { drag = { kind: "pan", from: [e.clientX, e.clientY], view: { ...view } }; return; }

    if (tool === "draw") {
      const at = [snap(p[0]), snap(p[1])];
      if (!draft) draft = { points: [at], cursor: at };
      else if (draft.points.length >= 3 && pxDist(draft.points[0], at) < HIT * 1.5) closeDraft();
      else if (!draft.points.some((q) => q[0] === at[0] && q[1] === at[1])) draft.points.push(at);
      paint();
      return;
    }

    const hit = pick(p);
    if (!hit) { selected = -1; paint(); return; }

    selected = hit.room;

    if (hit.kind === "edge" && e.shiftKey) {
      const next = draftOf(), room = next.rooms[hit.room];
      const existing = room.doors.findIndex((d) => d.edge === hit.index && Math.abs(d.t - hit.t) * hit.length < DOOR);
      if (existing >= 0) room.doors.splice(existing, 1);
      else room.doors.push({ edge: hit.index, t: Math.round(hit.t * 1000) / 1000, width: Math.min(DOOR, hit.length * 0.8) });
      commit(next);
      return;
    }

    if (hit.kind === "vertex") drag = { kind: "vertex", room: hit.room, index: hit.index, before: JSON.stringify(level) };
    else drag = { kind: "room", room: hit.room, from: p, points: level.rooms[hit.room].points.map((q) => [...q]), before: JSON.stringify(level) };

    paint();
  }, { signal });

  canvas.addEventListener("pointermove", (e) => {
    const p = toPlan(e);

    if (drag?.kind === "pan") {
      view.x = drag.view.x - (e.clientX - drag.from[0]) / view.scale;
      view.z = drag.view.z - (e.clientY - drag.from[1]) / view.scale;
    } else if (drag?.kind === "vertex") {
      level.rooms[drag.room].points[drag.index] = [snap(p[0]), snap(p[1])];
      errors = validate(level.rooms);
    } else if (drag?.kind === "room") {
      const dx = snap(p[0] - drag.from[0]), dz = snap(p[1] - drag.from[1]);
      level.rooms[drag.room].points = drag.points.map(([x, z]) => [x + dx, z + dz]);
      errors = validate(level.rooms);
    } else if (draft) {
      draft.cursor = [snap(p[0]), snap(p[1])];
    } else {
      hover = tool === "select" ? pick(p) : null;
    }

    paint();
  }, { signal });

  // finish a gesture: a moved shape is written once
  const release = () => {
    const d = drag;

    drag = null;

    if (!d || d.kind === "pan") return;
    if (JSON.stringify(level) === d.before) return;

    const after = level;

    level = JSON.parse(d.before);

    commit(after);
  };
  canvas.addEventListener("pointerup", release, { signal });
  canvas.addEventListener("pointercancel", release, { signal });
  canvas.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); }, { signal });

  canvas.addEventListener("dblclick", (e) => {
    if (tool !== "select") return;

    e.stopPropagation();

    const hit = pick(toPlan(e));
    if (hit?.kind !== "edge") return;

    const next = draftOf(), room = next.rooms[hit.room], r = level.rooms[hit.room];
    const a = r.points[hit.index], b = r.points[(hit.index + 1) % r.points.length];
    room.points.splice(hit.index + 1, 0, [snap(a[0] + (b[0] - a[0]) * hit.t), snap(a[1] + (b[1] - a[1]) * hit.t)]);

    // doors after the split edge move one edge on; doors on it keep their place on whichever half holds them
    room.doors = room.doors.map((d) => d.edge > hit.index ? { ...d, edge: d.edge + 1 }
      : d.edge === hit.index ? (d.t <= hit.t ? { ...d, t: d.t / hit.t } : { ...d, edge: d.edge + 1, t: (d.t - hit.t) / (1 - hit.t) }) : d);
    commit(next);
  }, { signal });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    e.stopPropagation();

    const before = toPlan(e);

    view.scale = Math.max(4, Math.min(160, view.scale * Math.exp(-e.deltaY * 0.0015)));

    const after = toPlan(e);
    view.x += before[0] - after[0];
    view.z += before[1] - after[1];

    paint();
  }, { signal, passive: false });

  canvas.addEventListener("keydown", (e) => {
    e.stopPropagation(); // the plan's keys are its own, not the patchbay's

    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      const [from, to] = e.shiftKey ? [redo, undo] : [undo, redo];
      if (!from.length) return;
      to.push(JSON.stringify(level));
      commit(levelOf(JSON.parse(from.pop())), { record: false });
    } else if (e.key === "Escape") {
      draft = null; selected = -1; paint();
    } else if (e.key === "Enter" && draft) {
      closeDraft();
    } else if ((e.key === "Delete" || e.key === "Backspace") && selected >= 0 && !draft) {
      $("delete").click();
    } else if ((e.key === "[" || e.key === "]") && level.rooms.length && !draft) {
      selected = (selected + (e.key === "]" ? 1 : level.rooms.length)) % level.rooms.length;
      paint();
    } else if (ARROWS[e.key] && level.rooms[selected] && !draft) {
      // the keyboard's drag: the whole room a grid step, a metre with shift
      e.preventDefault();
      const next = draftOf(), [dx, dz] = ARROWS[e.key], step = e.shiftKey ? 1 : GRID;
      next.rooms[selected].points = next.rooms[selected].points.map(([x, z]) => [snap(x + dx * step), snap(z + dz * step)]);
      commit(next);
    } else if (e.key === "d") setTool("draw");
    else if (e.key === "s" || e.key === "v") setTool("select");
  }, { signal });

  root.querySelectorAll("[data-x-tool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.xTool), { signal }));
  $("delete").addEventListener("click", () => {
    if (selected < 0) return;
    const next = draftOf();
    next.rooms.splice(selected, 1);
    selected = -1;
    commit(next);
  }, { signal });
  zone.addEventListener("keydown", (e) => e.stopPropagation(), { signal });
  zone.addEventListener("change", () => {
    if (selected < 0) return;
    const next = draftOf();
    next.rooms[selected].zone = zone.value.trim() || null;
    commit(next);
  }, { signal });
  ceiling.addEventListener("change", () => {
    if (selected < 0) return;
    const next = draftOf();
    next.rooms[selected].ceiling = ceiling.checked;
    commit(next);
  }, { signal });
  fileInput.addEventListener("keydown", (e) => e.stopPropagation(), { signal });
  fileInput.addEventListener("change", bind, { signal });
  signal.addEventListener("abort", () => unsubscribe?.());
  bind();
  paint();
}