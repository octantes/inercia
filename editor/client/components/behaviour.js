// CONTRACT: mount({ root, host, emit, signal }) -> void
// behaviour is the inercia-behaviour component's logic: the bar over a behaviour board, keeping the board and its file one
// owns reading the board's nodes and wires back into behaviours/<name>.json, the ids new nodes get, a file changed
// elsewhere redrawn on the board, the board's menu kept to behaviour nodes, and whether the game runs it

// INVARIANTS
// the file is the truth: the page is generated from it, and the board is redrawn whenever someone else changes it
// every change on the board (a node placed, moved, retyped, wired or removed) writes the file once it settles, 250 ms;
// changes made before the engine has loaded are held and written once it has; if none were made and the file changed
// between the page being generated and the component reading it, the board is redrawn from the file
// a node whose text does not read is listed as a problem and nothing is written until it reads, so a typo never loses
// a node; a node that is not a behaviour node is listed and never saved
// a new node gets its id written onto it (data-x-node) the moment it is read, so the next read keeps it
// the board's right-click menu offers only behaviour nodes, the mode switch and the saves the studio needs
// the bar names what runs it: every character and level whose behaviours list holds it; a behaviour nothing runs is a draft
// clicking the title renames it (client/rename.js): the file moves, every file naming it follows, and the board reopens
// the component emits the number of problems whenever it changes
// the project's other behaviours are its library: what use nodes run and what the check knows; loaded with the engine,
// and each one taken again when its file changes
// while a game on this page runs, it is asked for its traces on every boot; a node that fired glows for 300 ms, and a
// use node glows when anything inside it fired; a copy attached to a character ("<name>@<character>") glows it the same
// double-clicking a use node opens the board of the behaviour it runs

import { session } from "editor/session.js";
import { checkBehaviour, nodeTypes, boardNodes, fromBoard } from "editor/behaviours.js";
import { applyRename } from "editor/rename.js";

const SETTLE = 250;
const GLOW = 300;

// how a node that fired shows, once per page; an editor head part, never saved
const STYLE = "scv-logic[data-x-fired] { filter: drop-shadow(0 0 5px #986C98) drop-shadow(0 0 2px #986C98); }";

// the board's nodes as records fromBoard reads
function recordsOf(pb) {
  // a wiring attribute's tokens as [channel, port]
  const tokens = (el, k) => (el.getAttribute(k) || "").split(/\s+/).filter(Boolean).map((t) => [t.split("@")[0], t.split("@")[1] ?? ""]);
  return [...pb.querySelectorAll(":scope > scv-logic")].map((el) => ({
    el,
    node: el.dataset.xNode ?? "",
    type: el.dataset.type ?? el.getAttribute("data-type") ?? "",
    value: el.getAttribute("value") ?? "",
    left: parseFloat(el.style.left) || 0,
    top: parseFloat(el.style.top) || 0,
    emits: tokens(el, "data-scv-emits"),
    receives: tokens(el, "data-scv-receives"),
  }));
}

// whether two graphs hold the same nodes and wires, wherever the nodes sit
function same(a, b) {
  // a graph as comparable text
  const key = (g) => JSON.stringify([
    (g?.nodes ?? []).map((n) => [n.id, n.type, n.values ?? {}]),
    (g?.wires ?? []).map((w) => JSON.stringify(w)).sort(),
  ]);
  return key(a) === key(b);
}

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const note = $("note"), list = $("problems"), users = $("users"), title = $("title");
  const name = (host.dataset.xName || "").replace(/[^\w-]/g, "");
  const path = "behaviours/" + name + ".json";
  const file = session.file(path);

  // the patchbay holding this bar, looked up each time:
  //   loading a board may move the bar into a new patchbay without a remount
  const board = () => host.closest("scv-patchbay");
  const doc = host.ownerDocument;

  let types = null, engine = null, written = null, timer = 0, drawing = false, shown = -1, early = false;

  const library = new Map();                 // id -> behaviour file, every behaviour but this one
  const glows = new Map();                   // element -> timer
  title.textContent = name + " · behaviour";

  // show what is wrong, file problems and board problems together
  const show = (problems) => {
    list.replaceChildren(...problems.map((p) => {
      const li = document.createElement("li");
      li.textContent = p.text ?? p;
      li.dataset.xLevel = p.level ?? "error";
      return li;
    }));
    if (problems.length !== shown) { shown = problems.length; emit(problems.length); }
  };

  // read the board back and write the file when it reads
  const save = async () => {
    timer = 0;
    if (drawing) return;
    if (!types) { early = true; return; }

    const pb = board();
    if (!pb) return;
    const records = recordsOf(pb);
    const { data, ids, problems } = fromBoard(records, types, Object.fromEntries(library));
    for (const [i, id] of ids) records[i]?.el.setAttribute("data-x-node", id);

    const blocking = problems.filter((p) => !/is not a behaviour node/.test(p));
    const checked = checkBehaviour(path, { version: 1, kind: "behaviour", ...data }, engine, { behaviours: library }).filter((p) => p.level === "error");
    show([...problems.map((text) => ({ level: blocking.includes(text) ? "error" : "warning", text })), ...checked]);

    if (blocking.length) { note.textContent = "not saved: a node does not read"; return; }

    const text = JSON.stringify({ version: 1, kind: "behaviour", ...data }, null, 2) + "\n";
    written = text;
    await file.write(text);
    note.textContent = data.nodes.length + " nodes, " + data.wires.length + " wires, saved";
  };

  // read the board soon, once it settles
  const later = () => { if (!drawing) { clearTimeout(timer); timer = setTimeout(save, SETTLE); } };

  // draw the file on the board, replacing every behaviour node on it
  const draw = async (text) => {
    let data = null;
    try { data = text == null ? { nodes: [], wires: [] } : JSON.parse(text); } catch { note.textContent = path + " is not json"; return; }

    const pb = board();
    if (!pb) return;

    drawing = true;

    try {
      for (const el of pb.querySelectorAll(":scope > scv-logic")) el.remove();

      for (const attrs of boardNodes(data)) {
        const el = document.createElement("scv-logic");
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        pb.append(el);
      }

      pb.invalidate?.();
    } finally {
      setTimeout(() => { drawing = false; }, 0);
    }

    show(checkBehaviour(path, data, engine, { behaviours: library }));
    note.textContent = (data.nodes?.length ?? 0) + " nodes, " + (data.wires?.length ?? 0) + " wires";
  };

  // the menu: behaviour nodes, the mode switch, the saves
  doc.addEventListener("scv-menu", (e) => {
    if (e.target !== board()) return;
    const items = e.detail.items;

    for (let i = items.length - 1; i >= 0; i--) {
      const id = items[i].id ?? "";
      if (!(id.startsWith("node:bh-") || id === "mode" || id === "cycle" || id.startsWith("save:"))) items.splice(i, 1);
    }
  }, { signal, capture: true });

  // every change to a behaviour node, or to which nodes there are
  const watch = new MutationObserver((changes) => {
    const pb = board();
    if (changes.some((c) => (c.type === "childList" && c.target === pb && [...c.addedNodes, ...c.removedNodes].some((n) => n.localName === "scv-logic"))
      || (c.type === "attributes" && c.target.localName === "scv-logic" && c.target.parentElement === pb))) later();
  });

  watch.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "value", "data-scv-emits", "data-scv-receives", "data-type"] });
  signal.addEventListener("abort", () => { watch.disconnect(); clearTimeout(timer); });

  // every other behaviour of the project, read through the session
  const loadLibrary = async () => {
    const res = await fetch("/api/files", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ files: [] }));
    const ids = (res.files ?? []).map((f) => f.path ?? f).map((p) => /^behaviours\/([\w-]+)\.json$/.exec(p)?.[1]).filter((id) => id && id !== name);
    await Promise.all(ids.map(async (id) => { library.set(id, await session.file("behaviours/" + id + ".json").json(null)); }));
  };
  const offChange = session.on("change", async (c) => {
    const id = /^behaviours\/([\w-]+)\.json$/.exec(c?.path ?? "")?.[1];
    if (id && id !== name) library.set(id, await session.file(c.path).json(null));
  });
  signal.addEventListener("abort", offChange);

  // the running game's traces: asked for on every boot, shown as glows on the nodes that fired
  if (!doc.head.querySelector("style[data-x-behaviour-glow]")) {
    const style = Object.assign(doc.createElement("style"), { textContent: STYLE });
    style.setAttribute("data-x-editor", "");
    style.setAttribute("data-x-behaviour-glow", "");
    doc.head.append(style);
  }

  // light one node up for a moment
  const glow = (el) => {
    clearTimeout(glows.get(el));
    el.setAttribute("data-x-fired", "");
    glows.set(el, setTimeout(() => { el.removeAttribute("data-x-fired"); glows.delete(el); }, GLOW));
  };

  addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.editorProbe !== 1 || e.origin !== new URL(document.baseURI).origin) return;
    if (m.kind === "boot") { try { e.source.postMessage({ editor: "trace", on: true }, "/"); } catch {} return; }
    if (m.kind !== "trace" || !Array.isArray(m.data)) return;

    const pb = board();
    if (!pb) return;

    for (const entry of m.data) {
      // its own run, or any copy of it attached to a character ("<name>@<character>")
      if (entry.graph !== name && !String(entry.graph).startsWith(name + "@")) continue;
      for (const id of new Set(entry.nodes.map((n) => String(n).split("/")[0]))) {
        const el = pb.querySelector(`:scope > scv-logic[data-x-node="${CSS.escape(id)}"]`);
        if (el) glow(el);
      }
    }
  }, { signal });
  signal.addEventListener("abort", () => { for (const t of glows.values()) clearTimeout(t); });

  // into the behaviour a use node runs
  doc.addEventListener("dblclick", (e) => {
    const el = e.target?.closest?.("scv-logic");
    const graph = el?.parentElement === board() && /^bh-use--([\w-]+)$/.exec(el.dataset.type ?? "")?.[1];
    if (!graph) return;
    e.stopPropagation();
    const hash = "#board/instance/behaviours/" + encodeURIComponent(graph);
    if (parent !== window) parent.location.hash = hash; else location.hash = hash;
  }, { signal, capture: true });

  Promise.all([import("inercia"), loadLibrary()]).then(([m]) => {
    if (signal.aborted) return;

    engine = m;
    types = nodeTypes(m);
    if (early) later();

    // the file, now and whenever someone else changes it
    const off = file.subscribe((text, meta) => {
      if (meta.origin === "load") {
        written = text;
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { note.textContent = path + " is not json"; return; }

        // the page was generated from the file a moment ago; if it changed since, the board catches up
        if (!early && data && board() && !same(fromBoard(recordsOf(board()), types, Object.fromEntries(library)).data, data)) draw(text);
        else show(data ? checkBehaviour(path, data, engine, { behaviours: library }) : []);
        return;
      }
      if (text !== written) { written = text; draw(text); }
    });
    signal.addEventListener("abort", off);
  }).catch((e) => { note.textContent = "cannot edit: " + e.message; console.warn("[inercia] behaviour", e); });

  // what runs it: every character and level listing it
  const whoRuns = async () => {
    const res = await fetch("/api/files", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ files: [] }));
    const paths = (res.files ?? []).map((f) => f.path ?? f).filter((p) => /^(characters|levels)\/[\w-]+\.json$/.test(p));
    const lists = await Promise.all(paths.map((p) => session.file(p).json(null)));
    const by = paths.filter((p, i) => Array.isArray(lists[i]?.behaviours) && lists[i].behaviours.includes(name)).map((p) => p.slice(0, -5));
    users.textContent = by.length ? "run by " + by.map((p) => p.replace("characters/", "").replace("levels/", "level ")).join(", ") : "a draft: nothing runs it";
    users.dataset.xBy = by.join(" ");
  };
  whoRuns();

  const offUsers = session.on("change", (c) => { if (/^(characters|levels)\//.test(c?.path ?? "")) whoRuns(); });
  signal.addEventListener("abort", offUsers);

  // rename from the title: enter or leaving it renames, escape keeps the name
  title.addEventListener("click", () => {
    if (title.querySelector("input")) return;
    const input = Object.assign(document.createElement("input"), { value: name, spellcheck: false });
    title.replaceChildren(input);
    input.focus(); input.select();
    let done = false;

    // leave the field, renaming when the name changed
    const finish = async (keep) => {
      if (done) return;

      done = true;

      const to = input.value.trim();

      title.textContent = name + " · behaviour";

      if (keep || to === name) return;

      try {
        await session.flush();
        await applyRename("behaviours", name, to);
        const hash = "#board/instance/behaviours/" + encodeURIComponent(to);
        if (parent !== window) parent.location.hash = hash; else location.hash = hash;
      } catch (e) { note.textContent = "not renamed: " + e.message; }
    };
    input.addEventListener("keydown", (k) => { k.stopPropagation(); if (k.key === "Enter") finish(false); if (k.key === "Escape") finish(true); });
    input.addEventListener("pointerdown", (p) => p.stopPropagation());
    input.addEventListener("blur", () => finish(false));
  }, { signal });
}