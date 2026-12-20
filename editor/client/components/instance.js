// CONTRACT: mount({ root, host, emit, signal }) -> void
// instance is the inercia-instance component's logic:
//   one instance file's live options (a character's feel, a rig's framing), tuned while playing the game
// owns the value list and writing the instance file; the game runs in the play tool beside it, never here

// INVARIANTS
// data-x-owner, when a board sets it, is shown after the title: whose the instance is ("own rig", "shared rig · a, b")
// the file is the truth: project/<kind>/<name>.json, from the element's data-x-kind (default characters) and data-x-name
//   (default player); the component only projects it
// the rows are the live options of the factory the kind configures (kinds.js, the manifest's live: true):
//   a number is one row, a vec3 three (x, y, z), so a new live option shows without touching this file
// dragging a value writes the kind's part of the file at once and tells the page the resolved file
//   (session "live" { path, data }); every play tool on the page posts it to its game, which applies it without a reload
// a change to the file, or to any file of the kind (a base in its chain), updates the list and the game the same way
// values come resolved through the file's extends chain:
//   inherited ones are shown with their base, dragging one writes it into this file as its own
// a value neither the file nor its bases set shows the engine's own default, dimmed
// a live option whose default is null (a rig's eyeHeight) reads "auto"
// the manifest's authoring metadata shapes the rows:
//   grouped under their group, a drag moves by the option's step every few pixels and stays within min
//   and max, values show their unit
// the network button opens instance/<kind>/<name>/network, the read-only factory network generated from the same file

import { session } from "editor/session.js";
import * as engine from "inercia";
import { KINDS, resolve } from "editor/kinds.js";

const AXES = ["x", "y", "z"];
const PX_PER_STEP = 4;        // pixels of drag per step of the option

// a value shown short
const show = (v) => (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(3)).replace(/\.?0+$/, "") || "0";

// the value at a row key ("maxSpeed", or "offset3rd.2" for one axis of a vec3) in a part
const at = (part, key) => { const [k, i] = key.split("."); const v = part?.[k]; return i == null ? v : Array.isArray(v) ? v[+i] : undefined; };

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const feel = $("feel"), note = $("note");
  const kind = KINDS.find((k) => k.id === (host.dataset.xKind || "characters"));
  const name = host.dataset.xName || "player";
  const path = kind.id + "/" + name + ".json";
  const file = session.file(path);
  const factory = engine[kind.factory];
  const defaults = factory({}).getOptions();

  // one row per number, three per vec3
  const rows = Object.entries(factory.manifest.options).filter(([, o]) => o.live)
    .flatMap(([k, o]) => (o.type === "vec3" ? AXES.map((a, i) => ({ key: k + "." + i, label: k + " " + a, o })) : [{ key: k, label: k, o }]));
  const groups = [...new Set(rows.map((r) => r.o.group ?? ""))];

  let data = null, resolved = null, from = new Map();
  $("title").textContent = name + " · " + kind.kind;

  // a board may say whose it is (a rig: its own character's, or shared with others)
  if (host.dataset.xOwner) {
    const own = document.createElement("small");
    own.dataset.xOwner = "";
    own.textContent = " " + host.dataset.xOwner;
    $("title").append(own);
  }

  // tell the page's games the file's current state, resolved
  const tell = () => session.broadcast("live", { path, data: resolved ?? data });

  // the rows with the resolved values: own, inherited (dim, with their base), or the engine's default (dimmer)
  const paint = () => {
    feel.replaceChildren(...groups.flatMap((g) => [...(g ? [Object.assign(document.createElement("h4"), { textContent: g })] : []),
      ...rows.filter((r) => (r.o.group ?? "") === g).map(({ key, label, o }) => {
      const row = document.createElement("div");
      row.className = "row"; row.dataset.xKey = key; row.title = o.doc;
      const own = at(data?.[kind.part], key), v = at(resolved?.[kind.part], key) ?? own;
      const base = from.get(key.split(".")[0]);
      if (!Number.isFinite(v)) row.dataset.xOff = "";
      else if (!Number.isFinite(own)) { row.dataset.xInherited = base ?? ""; row.title += " (from " + base + ")"; }
      row.innerHTML = "<b></b><span></span>";
      row.firstChild.textContent = label;
      const d = at(defaults, key);
      const unit = o.unit ? " " + o.unit : "";
      row.lastChild.textContent = Number.isFinite(v) ? show(v) + unit + (Number.isFinite(own) ? "" : " ↑") : Number.isFinite(d) ? show(d) + unit : "auto";
      return row;
    })]));
  };

  // read the file and its chain again, then show it and tell the game
  const refresh = async () => {
    const r = await resolve(kind, name, (p) => session.file(p).text());
    resolved = r.data;
    from = new Map();

    for (const base of r.chain.slice(1).reverse()) {
      const b = await session.file(kind.id + "/" + base + ".json").json(null);
      for (const k of Object.keys(b?.[kind.part] ?? {})) from.set(k, base);
    }

    paint(); tell();
  };

  // drag a row sideways to change its value
  feel.addEventListener("pointerdown", (e) => {
    const row = e.target.closest(".row");
    if (!row) return;

    e.preventDefault(); e.stopPropagation();
    row.setPointerCapture(e.pointerId);

    const key = row.dataset.xKey, x0 = e.clientX, [k, axis] = key.split(".");
    const o = factory.manifest.options[k];
    const current = at(resolved?.[kind.part], key) ?? at(data?.[kind.part], key) ?? at(defaults, key);
    const start = Number.isFinite(current) ? current : (o.min + o.max) / 2;   // an "auto" value starts mid-range
    const decimals = Math.max(0, -Math.floor(Math.log10(o.step)));

    // one move of the drag: write and tell
    const move = (m) => {
      const raw = start + Math.round((m.clientX - x0) / PX_PER_STEP) * o.step;
      const next = +Math.min(o.max, Math.max(o.min, raw)).toFixed(decimals + 1);
      const part = { ...data?.[kind.part] };

      if (axis == null) part[k] = next;
      else { const vec = [...(at(resolved?.[kind.part], k) ?? defaults[k] ?? [0, 0, 0])]; vec[+axis] = next; part[k] = vec; }

      data = { version: 1, kind: kind.kind, ...data, [kind.part]: part };
      resolved = { ...resolved, [kind.part]: { ...resolved?.[kind.part], [k]: part[k] } };
      row.removeAttribute("data-x-off"); row.removeAttribute("data-x-inherited");
      row.lastChild.textContent = show(next) + (o.unit ? " " + o.unit : "");
      file.write(data);
      tell();
    };

    // the drag ended
    const up = () => { row.removeEventListener("pointermove", move); row.removeEventListener("pointerup", up); emit(data); };
    row.addEventListener("pointermove", move);
    row.addEventListener("pointerup", up);
  }, { signal });

  // dive into the network behind this instance: in the studio the board is a frame, so the studio navigates
  $("network").addEventListener("click", () => {
    const hash = "#board/instance/" + kind.id + "/" + encodeURIComponent(name) + "/network";
    if (parent !== window) parent.location.hash = hash; else location.hash = hash;
  }, { signal });

  // the file changed somewhere else
  const off = file.subscribe((text, meta) => {
    if (meta?.origin === session.origin) return; // our own drag, already shown and told
    try { data = text == null ? null : JSON.parse(text); } catch { return; }
    refresh();
  });

  // a base in the chain changed
  const offBase = session.on("change", (c) => { if (c?.path?.startsWith(kind.id + "/") && c.path !== path) refresh(); });
  signal.addEventListener("abort", offBase);
  signal.addEventListener("abort", off);
  file.json(null).then((d) => { data = d; refresh(); if (!d) note.textContent = path + " does not exist yet; drag a value to create it"; });
}