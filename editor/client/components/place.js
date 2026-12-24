// place is the logic of every placement tool: things with a position in a level, edited on the plan
// owns the kind table, picking, adding, moving, aiming, the generated inspector and the tool's own undo

// CONTRACT: mount({ root, host, emit, signal }, kind) -> void; facing(yawDegrees) -> [dx, dz] on the plan;
//   KINDS -> { lights, cameras, props, triggers, characters }: each { file, key, prefix, defaults(at), fields, aims,
//   draw, footprint? }

// INVARIANTS
// the file is the truth, one per kind beside the level: { version: 1, <key>: [{ id, ... }] }
// data-x-level, set by a level board, picks levels/<level>.<kind>.json over the slot's value
// every finished gesture writes the file whole
// a new thing takes the first free <prefix>-<n>; a rename to a taken id is refused
// a placed character is { id, character, position, yaw }; its behaviours read the id as {self}
// yaw is in degrees: 0 faces -z, positive turns left; on the plan -z is up
// colours are "#rrggbb", so files read and diff well by hand
// the rooms of the same level are drawn underneath and never edited here
// an outside change replaces what is shown unless a drag is under way
// the tool knows its own writes by their text
// double-click adds, drag moves in 0.25 m steps, the aim handle turns in 15 degree steps (shift for free)
// selecting emits the thing; the cameras tool also broadcasts "look" for the play tool

import { session } from "editor/session.js";
import { createPlan, snap, hex, GRID } from "editor/plan.js";

// the plan direction each arrow key moves a thing: x right, z down
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

// the plan direction a yaw faces -> [dx, dz]
export const facing = (yaw) => [-Math.sin((yaw * Math.PI) / 180), -Math.cos((yaw * Math.PI) / 180)];

// one inspector field
const field = (path, label, type = "number", extra = {}) => ({ path, label, type, ...extra });

// the project's characters, for the characters kind's picker; read when a characters tool mounts
let projectCharacters = [];

export const KINDS = {
  lights: {
    file: "levels/main.lights.json", key: "lights", prefix: "light", aims: (e) => e.type === "spot",

    // a new light at a plan point
    defaults: ([x, z]) => ({ type: "point", position: [x, 2.6, z], color: "#ffe2b8", intensity: 3, range: 6, yaw: 0, pitch: -70, angle: 35 }),
    fields: [
      field("type", "type", "select", { options: ["point", "spot"] }),
      field("position.1", "height", "number", { step: 0.1 }),
      field("color", "colour", "color"),
      field("intensity", "intensity", "number", { step: 0.1, min: 0 }),
      field("range", "range", "number", { step: 0.5, min: 0.1 }),
      field("yaw", "yaw", "number", { step: 15, when: (e) => e.type === "spot" }),
      field("pitch", "pitch", "number", { step: 5, min: -90, max: 90, when: (e) => e.type === "spot" }),
      field("angle", "cone", "number", { step: 5, min: 1, max: 89, when: (e) => e.type === "spot" }),
    ],

    // a light: its reach as a dashed ring, a spot's cone as a wedge
    draw(p, e, c, sel) {
      const [x, y] = p.toPx([e.position[0], e.position[2]]), ctx = p.ctx, r = e.range * p.view.scale;
      ctx.strokeStyle = hex(e.color) + "66"; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
      ctx.beginPath();

      if (e.type === "spot") {
        const [dx, dz] = facing(e.yaw), a = Math.atan2(dz, dx), half = (e.angle * Math.PI) / 180;
        ctx.moveTo(x, y); ctx.arc(x, y, r * Math.max(0.2, Math.cos((e.pitch * Math.PI) / 180)), a - half, a + half); ctx.closePath();
      } else ctx.arc(x, y, r, 0, Math.PI * 2);

      ctx.stroke(); ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.fillStyle = hex(e.color); ctx.fill();
      ctx.lineWidth = sel ? 3 : 1.5; ctx.strokeStyle = sel ? c.input : c.ground; ctx.stroke();
    },
  },
  cameras: {
    file: "levels/main.cameras.json", key: "cameras", prefix: "camera", aims: () => true,

    // a new camera at a plan point
    defaults: ([x, z]) => ({ position: [x, 1.62, z], yaw: 0, pitch: 0, fov: 60 }),
    fields: [
      field("position.1", "height", "number", { step: 0.1 }),
      field("yaw", "yaw", "number", { step: 15 }),
      field("pitch", "pitch", "number", { step: 5, min: -89, max: 89 }),
      field("fov", "fov", "number", { step: 5, min: 10, max: 120 }),
    ],

    // a camera: its field of view as a wedge; the player start is drawn in the output colour
    draw(p, e, c, sel) {
      const [x, y] = p.toPx([e.position[0], e.position[2]]), ctx = p.ctx;
      const [dx, dz] = facing(e.yaw), a = Math.atan2(dz, dx), half = (e.fov * Math.PI) / 360, colour = e.id === "player" ? c.output : c.input;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, 46, a - half, a + half); ctx.closePath();
      ctx.fillStyle = colour + "22"; ctx.fill(); ctx.strokeStyle = colour + "88"; ctx.lineWidth = 1; ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fillStyle = colour; ctx.fill();
      if (sel) { ctx.lineWidth = 3; ctx.strokeStyle = c.ink; ctx.stroke(); }
    },
  },
  props: {
    file: "levels/main.props.json", key: "props", prefix: "prop", aims: () => true, footprint: true,

    // a new prop at a plan point
    defaults: ([x, z]) => ({ shape: "box", position: [x, 0, z], size: [1, 1, 1], yaw: 0, color: "#8a7f72", roughness: 0.8, collide: true }),
    fields: [
      field("size.0", "width", "number", { step: 0.25, min: 0.05 }),
      field("size.1", "height", "number", { step: 0.25, min: 0.05 }),
      field("size.2", "depth", "number", { step: 0.25, min: 0.05 }),
      field("position.1", "lift", "number", { step: 0.25 }),
      field("yaw", "yaw", "number", { step: 15 }),
      field("color", "colour", "color"),
      field("roughness", "rough", "number", { step: 0.1, min: 0, max: 1 }),
      field("collide", "solid", "check"),
    ],

    // a prop: its footprint, turned by its yaw
    draw(p, e, c, sel) {
      // never under 8 px a side
      const ctx = p.ctx, [x, y] = p.toPx([e.position[0], e.position[2]]), s = Math.max(p.view.scale, 8 / Math.max(0.05, Math.min(e.size[0], e.size[2])));
      ctx.save(); ctx.translate(x, y); ctx.rotate((-e.yaw * Math.PI) / 180);
      ctx.fillStyle = hex(e.color) + "cc"; ctx.fillRect((-e.size[0] / 2) * s, (-e.size[2] / 2) * s, e.size[0] * s, e.size[2] * s);
      ctx.lineWidth = sel ? 3 : 1; ctx.strokeStyle = sel ? c.input : c.alpha(c.ground, 0.6);
      ctx.strokeRect((-e.size[0] / 2) * s, (-e.size[2] / 2) * s, e.size[0] * s, e.size[2] * s);
      ctx.restore();
    },
  },
  characters: {
    file: "levels/main.characters.json", key: "characters", prefix: "placed", aims: () => true,

    // a character placed at a plan point, standing on the floor
    defaults: ([x, z]) => ({ character: projectCharacters.find((n) => n !== "player") ?? projectCharacters[0] ?? "player", position: [x, 0, z], yaw: 0 }),
    fields: [
      field("character", "character", "select", { options: (now) => [...new Set([...projectCharacters, now].filter(Boolean))] }),
      field("yaw", "yaw", "number", { step: 15 }),
    ],

    // a placed character: its body as a disc, where it faces, and its id (what its behaviours call {self})
    draw(p, e, c, sel) {
      const [x, y] = p.toPx([e.position[0], e.position[2]]), ctx = p.ctx, [dx, dz] = facing(e.yaw ?? 0);
      const r = Math.max(6, 0.3 * p.view.scale);
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = c.alpha(c.output, 0.65); ctx.fill();
      ctx.lineWidth = sel ? 3 : 1.5; ctx.strokeStyle = sel ? c.input : c.ground; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + dx * r * 1.8, y + dz * r * 1.8); ctx.strokeStyle = c.output; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = c.ink; ctx.font = c.font; ctx.fillText(e.id, x + r + 4, y - r);
    },
  },
  triggers: {
    file: "levels/main.triggers.json", key: "triggers", prefix: "trigger", aims: () => false, footprint: true,

    // a new trigger at a plan point: a box from the floor to above head height, its position at the centre
    defaults: ([x, z]) => ({ position: [x, 1, z], size: [1.5, 2, 1.5] }),
    fields: [
      field("size.0", "width", "number", { step: 0.25, min: 0.25 }),
      field("size.1", "height", "number", { step: 0.25, min: 0.25 }),
      field("size.2", "depth", "number", { step: 0.25, min: 0.25 }),
      field("position.1", "centre", "number", { step: 0.25 }),
    ],

    // a trigger: its footprint as a zone, never turned, since the engine tests it as an axis-aligned box
    draw(p, e, c, sel) {
      const ctx = p.ctx, [x, y] = p.toPx([e.position[0], e.position[2]]), s = p.view.scale;
      ctx.save(); ctx.setLineDash([5, 4]);
      ctx.fillStyle = c.alpha(c.input, 0.14); ctx.fillRect(x - (e.size[0] / 2) * s, y - (e.size[2] / 2) * s, e.size[0] * s, e.size[2] * s);
      ctx.lineWidth = sel ? 2.5 : 1.25; ctx.strokeStyle = sel ? c.output : c.input;
      ctx.strokeRect(x - (e.size[0] / 2) * s, y - (e.size[2] / 2) * s, e.size[0] * s, e.size[2] * s);
      ctx.restore();
    },
  },
};

// read a dotted path
const getAt = (o, path) => path.split(".").reduce((v, k) => v?.[k], o);

// write a dotted path in place
const setAt = (o, path, value) => { const keys = path.split("."), last = keys.pop(); keys.reduce((v, k) => v[k], o)[last] = value; };

// wire a placement tool's shadow for one kind
export function mount({ root, host, emit, signal }, kindName) {
  const kind = KINDS[kindName];

  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const canvas = $("plan"), foot = $("foot"), inspector = $("inspector"), fileInput = root.querySelector('[data-scv-slot="file"]');

  // a level board names its level on the element: this kind's file beside it
  if (/^[\w-]+$/.test(host.dataset.xLevel ?? "")) fileInput.value = kind.file.replace("levels/main.", "levels/" + host.dataset.xLevel + ".");
  const plan = createPlan(canvas, host);

  // the characters kind picks from the project's characters
  if (kindName === "characters") {
    fetch("/api/files", { cache: "no-store" }).then((r) => r.json()).then((res) => {
      projectCharacters = (res.files ?? []).map((f) => f.path ?? f).map((p) => /^characters\/([\w-]+)\.json$/.exec(p)?.[1]).filter(Boolean).sort();
      inspect();
    }).catch(() => {});
  }

  let items = [], rooms = [], file = null, roomsFile = null, offs = [], written = null, framed = false;
  let selected = -1, drag = null, undo = [], redo = [];

  // the level file this kind's file sits beside
  const roomsPathOf = (path) => path.replace(/\.[a-z]+\.json$/, ".json");

  // a fresh id
  const freshId = () => { const used = new Set(items.map((e) => e.id)); for (let n = 1; ; n++) if (!used.has(kind.prefix + "-" + n)) return kind.prefix + "-" + n; };

  // the file's json
  const docOf = (list) => ({ version: 1, [kind.key]: list });

  // write the list, keeping undo
  const commit = (next, { record = true } = {}) => {
    if (record) { undo.push(JSON.stringify(items)); if (undo.length > 100) undo.shift(); redo = []; }

    items = next;
    written = JSON.stringify(docOf(items), null, 2) + "\n";
    file?.write(docOf(items));
    emit({ path: file?.path, count: items.length });
    paint();
    inspect();
  };

  // a deep copy of the list
  const copy = () => JSON.parse(JSON.stringify(items));

  // the aim handle's plan point for a thing that aims
  const handleOf = (e) => { const [dx, dz] = facing(e.yaw ?? 0), d = 34 / plan.view.scale; return [e.position[0] + dx * d, e.position[2] + dz * d]; };

  // what lies under a plan point: the selected thing's aim handle, then the nearest thing
  const pick = (p) => {
    const sel = items[selected];
    if (sel && kind.aims(sel) && plan.pxDist(handleOf(sel), p) < 8) return { kind: "aim", index: selected };

    let best = -1, bestD = Infinity;

    items.forEach((e, i) => {
      const at = [e.position[0], e.position[2]];

      let d = plan.pxDist(at, p);

      if (kind.footprint) {
        const [fx, fz] = facing(e.yaw ?? 0), rx = -fz, rz = fx, ox = p[0] - at[0], oz = p[1] - at[1];
        const along = Math.abs(ox * rx + oz * rz) <= e.size[0] / 2, across = Math.abs(ox * fx + oz * fz) <= e.size[2] / 2;
        if (along && across) d = 0;
      }

      if (d < 12 && d < bestD) { best = i; bestD = d; }
    });

    return best >= 0 ? { kind: "thing", index: best } : null;
  };

  // draw everything
  const paint = () => {
    const c = plan.colors();

    plan.clear(); plan.grid(); plan.rooms(rooms);
    items.forEach((e, i) => { if (i !== selected) kind.draw(plan, e, c, false); });

    const sel = items[selected];

    if (sel) {
      kind.draw(plan, sel, c, true);
      if (kind.aims(sel)) {
        const [hx, hy] = plan.toPx(handleOf(sel)), [x, y] = plan.toPx([sel.position[0], sel.position[2]]);
        plan.ctx.beginPath(); plan.ctx.moveTo(x, y); plan.ctx.lineTo(hx, hy); plan.ctx.strokeStyle = c.input; plan.ctx.lineWidth = 1.5; plan.ctx.stroke();
        plan.ctx.beginPath(); plan.ctx.arc(hx, hy, 4.5, 0, Math.PI * 2); plan.ctx.fillStyle = c.input; plan.ctx.fill();
      }
    }

    plan.ctx.font = c.font; plan.ctx.textAlign = "center"; plan.ctx.fillStyle = c.alpha(c.ink, 0.75);

    for (const e of items) { const [x, y] = plan.toPx([e.position[0], e.position[2]]); plan.ctx.fillText(e.id, x, y - 12); }

    foot.textContent = !file ? "no file"
      : `${items.length} ${kind.key} in ${file.path} - double-click to add, drag to move${kind.footprint ? "" : ", drag the handle to aim"}`;
  };

  // build the inspector for the selected thing
  const inspect = () => {
    const e = items[selected];
    if (!e) { inspector.replaceChildren(Object.assign(document.createElement("span"), { className: "dim", textContent: "nothing selected" })); return; }
    const rows = [];

    // one labelled control
    const row = (label, input) => {
      const l = document.createElement("label");
      l.append(Object.assign(document.createElement("span"), { textContent: label }), input);
      rows.push(l);
      return input;
    };
    const id = row("id", Object.assign(document.createElement("input"), { type: "text", value: e.id }));
    id.addEventListener("change", () => {
      const v = id.value.trim();
      if (!v || items.some((o, i) => i !== selected && o.id === v)) { id.value = e.id; foot.textContent = "that id is taken"; return; }
      const next = copy(); next[selected].id = v; commit(next);
    });

    for (const f of kind.fields) {
      if (f.when && !f.when(e)) continue;

      const value = getAt(e, f.path);

      let input;

      if (f.type === "select") {
        input = document.createElement("select");
        for (const o of typeof f.options === "function" ? f.options(value)
          : f.options) input.append(Object.assign(document.createElement("option"), { value: o, textContent: o, selected: o === value }));
      } else if (f.type === "check") input = Object.assign(document.createElement("input"), { type: "checkbox", checked: !!value });
      else if (f.type === "color") input = Object.assign(document.createElement("input"), { type: "color", value: hex(value) });
      else input = Object.assign(document.createElement("input"),
        { type: "number", value: String(Math.round(value * 1000) / 1000), step: f.step ?? 0.1, ...(f.min != null && { min: f.min }),
        ...(f.max != null && { max: f.max }) });

      row(f.label, input);
      input.addEventListener("change", () => {
        let v = f.type === "check" ? input.checked : f.type === "number" ? Number(input.value) : input.value;
        if (f.type === "number") { if (!Number.isFinite(v)) return; if (f.min != null) v = Math.max(f.min, v); if (f.max != null) v = Math.min(f.max, v); }
        const next = copy(); setAt(next[selected], f.path, v); commit(next);
      });
    }

    if (kindName === "cameras") {
      const look = Object.assign(document.createElement("button"), { textContent: "play from here" });
      look.addEventListener("click", () => { session.broadcast("look", { camera: e.id }); emit({ camera: e.id }); });
      rows.push(look);
    }

    const del = Object.assign(document.createElement("button"), { textContent: "delete" });
    del.addEventListener("click", remove);
    rows.push(del);

    for (const r of rows) r.addEventListener("keydown", (ev) => ev.stopPropagation());

    inspector.replaceChildren(...rows);
  };

  // remove the selected thing
  function remove() {
    if (selected < 0) return;
    const next = copy(); next.splice(selected, 1); selected = -1; commit(next);
  }

  // select a thing and tell the board
  const select = (i) => {
    selected = i;
    if (items[i]) emit(items[i]);
    paint(); inspect();
  };

  // follow the file the slot names, and the rooms beside it
  const bind = () => {
    const path = fileInput.value.trim() || kind.file;
    if (file?.path === path) return;
    offs.forEach((off) => off());
    file = session.file(path);
    roomsFile = session.file(roomsPathOf(path));
    framed = false; undo = []; redo = []; selected = -1;

    // frame the view once both files have spoken
    const frameOnce = () => {
      const pts = [...rooms.flatMap((r) => r.points ?? []), ...items.map((e) => [e.position[0], e.position[2]])];
      if (!framed && pts.length) { plan.frame(pts); framed = true; }
    };

    offs = [
      file.subscribe((text) => {
        if (drag || text === written) return;
        let json = null;
        try { json = text == null ? null : JSON.parse(text); } catch { foot.textContent = path + " is not json"; return; }
        items = Array.isArray(json?.[kind.key]) ? json[kind.key].map((e, i) => ({ ...kind.defaults([0, 0]), ...e, id: e.id ?? kind.prefix + "-" + (i + 1) })) : [];
        if (selected >= items.length) selected = -1;
        frameOnce(); paint(); inspect();
      }),
      roomsFile.subscribe((text) => {
        try { rooms = (text && JSON.parse(text).rooms) || []; } catch { rooms = []; }
        frameOnce(); paint();
      }),
    ];
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (e.ctrlKey || e.metaKey) return; // the patchbay's move

    e.stopPropagation(); e.preventDefault();
    canvas.focus();
    canvas.setPointerCapture(e.pointerId);

    if (e.button === 1 || e.button === 2) { drag = { kind: "pan", x: e.clientX, y: e.clientY }; return; }

    const p = plan.toPlan(e), hit = pick(p);
    if (!hit) { select(-1); return; }
    if (hit.index !== selected) select(hit.index);

    drag = { kind: hit.kind, from: p, start: [...items[hit.index].position], before: JSON.stringify(items) };
  }, { signal });

  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    if (drag.kind === "pan") { plan.panBy(e.clientX - drag.x, e.clientY - drag.y); drag.x = e.clientX; drag.y = e.clientY; paint(); return; }

    const p = plan.toPlan(e), thing = items[selected];

    if (drag.kind === "thing") {
      thing.position[0] = snap(drag.start[0] + p[0] - drag.from[0]);
      thing.position[2] = snap(drag.start[2] + p[1] - drag.from[1]);
    } else {
      const yaw = (Math.atan2(-(p[0] - thing.position[0]), -(p[1] - thing.position[2])) * 180) / Math.PI;
      thing.yaw = e.shiftKey ? Math.round(yaw) : Math.round(yaw / 15) * 15;
    }

    paint();
  }, { signal });

  // finish a gesture: a change is written once
  const release = () => {
    const d = drag;
    drag = null;
    if (!d || d.kind === "pan" || JSON.stringify(items) === d.before) return;
    const after = items;
    items = JSON.parse(d.before);
    commit(after);
  };
  canvas.addEventListener("pointerup", release, { signal });
  canvas.addEventListener("pointercancel", release, { signal });
  canvas.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); }, { signal });
  canvas.addEventListener("dblclick", (e) => {
    e.stopPropagation();

    const p = plan.toPlan(e);
    if (pick(p)) return;

    const next = copy();
    next.push({ id: freshId(), ...kind.defaults([snap(p[0]), snap(p[1])]) });
    selected = next.length - 1;
    commit(next);
  }, { signal });
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); e.stopPropagation(); plan.zoomAt(e); paint(); }, { signal, passive: false });
  canvas.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      const [from, to] = e.shiftKey ? [redo, undo] : [undo, redo];
      if (!from.length) return;
      to.push(JSON.stringify(items));
      selected = -1;
      commit(JSON.parse(from.pop()), { record: false });
    } else if (e.key === "Delete" || e.key === "Backspace") remove();
    else if (e.key === "Escape") select(-1);
    else if ((e.key === "[" || e.key === "]") && items.length) select((selected + (e.key === "]" ? 1 : items.length)) % items.length);
    else if (ARROWS[e.key] && items[selected]) {
      // the keyboard's drag: a grid step, a metre with shift
      e.preventDefault();
      const next = copy(), [dx, dz] = ARROWS[e.key], step = e.shiftKey ? 1 : GRID;
      next[selected].position[0] = snap(next[selected].position[0] + dx * step);
      next[selected].position[2] = snap(next[selected].position[2] + dz * step);
      commit(next);
    } else if ((e.key === "q" || e.key === "e") && items[selected] && kind.aims(items[selected])) {
      // the keyboard's aim: fifteen degrees a press, q to the left
      const next = copy();
      next[selected].yaw = ((next[selected].yaw ?? 0) + (e.key === "q" ? 15 : -15) + 540) % 360 - 180;
      commit(next);
    }
  }, { signal });

  fileInput.addEventListener("keydown", (e) => e.stopPropagation(), { signal });
  fileInput.addEventListener("change", bind, { signal });
  signal.addEventListener("abort", () => offs.forEach((off) => off()));
  bind();
  paint();
  inspect();
}