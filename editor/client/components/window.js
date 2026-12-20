// CONTRACT: mount({ root, host, emit, pulse, isPulse, signal }) -> void
// window is the inercia-window component's logic: a board of its own, floating on this one as a window,
//   like a subnetwork you can see into
// owns the window's child board (making it once), its size, title and fold, moving it by its bar,
//   diving into it, and its ports

// INVARIANTS
// the window's state is the component element's data-x-* attributes,
//   so it lives in this board's document and scavenger never touches it:
// data-x-board (the child board's id, made once and kept), data-x-title, data-x-size ("w h" in canvas px), data-x-folded
// the child board is a separate project file (boards/<parent>--child-<n>.html) running in its own frame,
//   with its own runtime, focus, undo and autosave; this board only holds the window
// moving goes through pb.move (one undo step per drag)
// moving and resizing work in canvas units, so they track the pointer at any zoom
// the bar and grip keep their pointer events from the patchbay
// a loading child never takes the keyboard: focus moves into the window only when you click into it
// ports: a window-in or window-out node in the child (its value names it) is a port on the window
// the port is a light-dom child of this element (<span slot="in|out" data-x-port="in:name">), so it is board dom:
//   saved as written, wired like any element, never lost to a shadow rebuild
// values cross through scavenger's frozen frame protocol only:
//   a value reaching an in port is routed into the channels its window-in node emits on
//   the window listens on the channels each window-out node receives, and emits what arrives from the out port
// renaming a port node renames its port in place, wiring kept - unless another node still holds the old name
//   (the old port stays live) or the new name is already a port (the node joins it)
// a port whose node is gone is dropped if unwired, and kept marked data-x-missing if wired,
//   so outer wiring is never lost to an edit inside
// the child keeps running when folded
// removing the window leaves the child file in the project (undo brings the window back to it)

import { session } from "editor/session.js";

const PARENT = document.querySelector('meta[name="editor-board"]')?.content || "main";
const MIN = [220, 120];

// the json of an editor api call, or its error thrown
async function api(url, opts) {
  const res = await fetch(url, Object.assign({ cache: "no-store" }, opts));
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || res.statusText);
  return out;
}

// a new child board of this board, its id returned
async function makeChild(title) {
  const used = new Set((await api("/api/boards")).boards.map((b) => b.id));

  let n = 1;
  while (used.has(PARENT + "--child-" + n)) n++;

  const id = PARENT + "--child-" + n;
  await api("/api/boards/" + id, { method: "PUT", headers: { "x-editor-origin": session.origin }, body: JSON.stringify({ title, parent: PARENT }) });
  return id;
}

// wire the component's shadow
export function mount({ root, host, emit, pulse, isPulse, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const win = $("win"), bar = $("bar"), title = $("title"), note = $("note"), frame = $("frame"), grip = $("grip"), fold = $("fold"), dive = $("dive");
  const item = host.closest("scv-item"), pb = host.closest("scv-patchbay");

  // the window's size from its attribute
  const size = () => { const [w, h] = (host.dataset.xSize || "640 420").split(" ").map(Number); return [Math.max(MIN[0], w || 640), Math.max(MIN[1], h || 420)]; };

  // draw size, title and fold from the attributes
  const paint = () => {
    const [w, h] = size();
    win.style.width = w + "px";
    win.style.height = host.hasAttribute("data-x-folded") ? "auto" : h + "px";
    win.classList.toggle("folded", host.hasAttribute("data-x-folded"));
    fold.textContent = host.hasAttribute("data-x-folded") ? "+" : "–";
    if (!title.querySelector("input")) title.textContent = host.dataset.xTitle || "window";
  };

  // point the frame at the child board
  const open = (id) => {
    note.textContent = "";
    if (frame.dataset.board !== id) { frame.dataset.board = id; frame.src = "/board/" + encodeURIComponent(id); }
  };

  // a child board takes focus as it boots (scavenger focuses a board alone in its page)
  // give it back unless the window was clicked into
  let touched = false;

  // hand the keyboard back to this board
  const giveBack = () => { if (!touched && root.activeElement === frame) pb?.focus({ preventScroll: true }); };

  // a child page that loaded: watch for clicks into it, and give the keyboard back
  const focusLoaded = () => {
    touched = false;
    try { frame.contentWindow.addEventListener("pointerdown", () => { touched = true; }, true); } catch {}
    giveBack(); setTimeout(giveBack, 300); setTimeout(giveBack, 1500);
  };
  frame.addEventListener("load", focusLoaded, { signal });

  // ports: the child's window-in and window-out nodes, as wireable elements of this window
  const channels = new Map(); // port key > channels

  let listening = new Set(), watching = null;

  const strip = $("ports");

  // the channels of a wiring attribute (tokens are channel@port)
  const chans = (attr) => [...new Set(String(attr ?? "").split(/\s+/).filter(Boolean).map((t) => t.split("@")[0]))];

  // tell the child, through the frame protocol
  // "/" is this page's own origin, which a srcdoc board (location.origin "null") can't name
  const tell = (m) => { try { frame.contentWindow?.postMessage(m, "/"); } catch (e) { console.warn("[inercia] window port", e); } };

  // a port key from a node and a name
  const keyOf = (n, name) => { const dir = n.dataset.type === "window-in" ? "in" : "out"; return dir + ":" + ((name ?? "").trim() || dir); };

  // the renames in a batch of child mutations: a port node whose name changed
  const renamesIn = (records) => records.filter((r) => r.type === "attributes" && r.attributeName === "value"
    && /^window-(in|out)$/.test(r.target.dataset?.type ?? ""))
    .map((r) => ({ from: keyOf(r.target, r.oldValue), to: keyOf(r.target, r.target.getAttribute("value")) })).filter((r) => r.from !== r.to);

  // read the child's port nodes and bring this window's ports in line
  const sync = (records = []) => {
    const cpb = frame.contentDocument?.querySelector("scv-patchbay");
    if (!cpb) return;

    const want = new Map();

    for (const n of cpb.querySelectorAll('scv-logic[data-type="window-in"], scv-logic[data-type="window-out"]')) {
      if (n.parentElement?.closest("scv-patchbay") !== cpb) continue;
      const dir = n.dataset.type === "window-in" ? "in" : "out", name = (n.getAttribute("value") || "").trim() || dir;
      const key = dir + ":" + name, got = want.get(key) ?? { dir, name, chans: new Set() };
      chans(n.getAttribute(dir === "in" ? "data-scv-emits" : "data-scv-receives")).forEach((c) => got.chans.add(c));
      want.set(key, got);
    }

    channels.clear();

    // a renamed node takes its port along, when nothing else claims either name
    for (const { from, to } of renamesIn(records)) {
      const el = [...host.children].find((c) => c.dataset.xPort === from);
      if (!el || want.has(from) || !want.has(to) || [...host.children].some((c) => c.dataset.xPort === to)) continue;
      el.dataset.xPort = to; el.textContent = want.get(to).name;
    }

    for (const [key, p] of want) {
      let el = [...host.children].find((c) => c.dataset.xPort === key);
      if (!el) { el = document.createElement("span"); el.slot = p.dir; el.dataset.xPort = key; el.textContent = p.name; host.append(el); }
      el.removeAttribute("data-x-missing");
      channels.set(key, [...p.chans]);
    }

    for (const el of [...host.children].filter((c) => c.dataset.xPort && !want.has(c.dataset.xPort))) {
      if (el.hasAttribute("data-scv-emits") || el.hasAttribute("data-scv-receives")) el.setAttribute("data-x-missing", "");
      else el.remove();
    }

    strip.hidden = ![...host.children].some((c) => c.dataset.xPort);

    // listen on exactly the channels out ports need
    const need = new Set([...channels].filter(([k]) => k.startsWith("out:")).flatMap(([, c]) => c));
    for (const c of need) if (!listening.has(c)) tell({ scv: "listen", channel: c });
    for (const c of listening) if (!need.has(c)) tell({ scv: "unlisten", channel: c });
    listening = need;
  };

  // a value wired into an in port goes into the child
  host.addEventListener("scv-receive", (e) => {
    const key = e.target?.dataset?.xPort;
    if (!key?.startsWith("in:")) return;
    const v = isPulse(e.detail) ? { scv: "pulse", t: Date.now() } : e.detail;
    for (const c of channels.get(key) ?? []) tell({ scv: "route", channel: c, value: v });
  }, { signal });

  // a value from the child leaves the matching out ports
  addEventListener("message", (e) => {
    if (e.source !== frame.contentWindow || e.data?.scv !== "receive") return;

    const v = e.data.value?.scv === "pulse" ? pulse() : e.data.value;

    for (const [key, list] of channels) {
      if (!key.startsWith("out:") || !list.includes(e.data.channel)) continue;
      const el = [...host.children].find((c) => c.dataset.xPort === key);
      if (el) emit(v, el);
    }
  }, { signal });

  let generation = 0;

  // a child page that loaded: watch its port nodes
  const portsLoaded = () => {
    listening = new Set();     // a fresh child page knows no listens
    watching?.disconnect();
    const mine = ++generation;

    // watch once the child's patchbay is there
    const attach = () => {
      if (mine !== generation || signal.aborted) return;

      const cpb = frame.contentDocument?.querySelector("scv-patchbay");
      if (!cpb) return void setTimeout(attach, 100);

      watching = new MutationObserver(sync);
      watching.observe(cpb,
        { childList: true, subtree: true, attributes: true, attributeOldValue: true,
        attributeFilter: ["value", "data-type", "data-scv-emits", "data-scv-receives"] });
      sync();
    };
    attach();
  };
  frame.addEventListener("load", portsLoaded, { signal });

  // a saved window's frame starts loading with the page, so it may have loaded before this ran
  if (frame.getAttribute("src") && frame.contentDocument?.readyState === "complete" && frame.contentDocument.querySelector("scv-patchbay")) {
    focusLoaded();
    portsLoaded();
  }

  signal.addEventListener("abort", () => watching?.disconnect());
  strip.hidden = ![...host.children].some((c) => c.dataset.xPort);

  new MutationObserver(paint).observe(host, { attributes: true, attributeFilter: ["data-x-size", "data-x-title", "data-x-folded"] });
  paint();

  if (host.dataset.xBoard) open(host.dataset.xBoard);
  else {
    note.textContent = "making its board";
    makeChild(host.dataset.xTitle || "window").then((id) => { host.dataset.xBoard = id; open(id); }, (e) => { note.textContent = "no board: " + e.message; });
  }

  // a drag in canvas units: fn gets the pointer's travel since the press
  const drag = (e, fn, done) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey) return; // ctrl-drag stays the patchbay's
    e.stopPropagation(); e.preventDefault();
    const zoom = pb?.zoom || 1, x0 = e.clientX, y0 = e.clientY, el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    frame.style.pointerEvents = "none"; // the frame would swallow the pointer mid-drag

    // follow the pointer
    const move = (m) => fn((m.clientX - x0) / zoom, (m.clientY - y0) / zoom);

    // let go
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      frame.style.pointerEvents = "";
      done?.();
    };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
  };

  bar.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, input") || !item) return;

    // through the patchbay's own move, so the whole drag is one undo step
    const gesture = "window " + Date.now(), done = [0, 0];

    drag(e, (dx, dy) => {
      const step = [Math.round(dx) - done[0], Math.round(dy) - done[1]];
      if (!step[0] && !step[1]) return;
      pb.move(item, step[0], step[1], gesture);
      done[0] += step[0]; done[1] += step[1];
    });
  }, { signal });
  grip.addEventListener("pointerdown", (e) => {
    const [w, h] = size();
    drag(e, (dx, dy) => { host.dataset.xSize = Math.round(Math.max(MIN[0], w + dx)) + " " + Math.round(Math.max(MIN[1], h + dy)); });
  }, { signal });
  fold.addEventListener("click", (e) => { e.stopPropagation(); host.toggleAttribute("data-x-folded"); }, { signal });

  // rename on double-click: the window's title is also its board's title
  title.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    const input = document.createElement("input");
    input.value = host.dataset.xTitle || "window";
    title.replaceChildren(input); input.focus(); input.select();

    // close the field, keeping the name or not
    const done = (keep) => {
      if (!input.isConnected) return;

      const name = input.value.trim();

      title.replaceChildren();

      if (keep && name) {
        host.dataset.xTitle = name;

        const id = host.dataset.xBoard;

        if (id) api("/api/boards/" + id).then((b) => {
          delete b.html;
          b.title = name;
          return api("/api/boards/" + id, { method: "PUT", body: JSON.stringify(b) });
        }).catch((err) => console.warn("[inercia] window title", err));
      }

      paint();
    };
    input.addEventListener("keydown", (k) => { k.stopPropagation(); if (k.key === "Enter") done(true); if (k.key === "Escape") done(false); });
    input.addEventListener("blur", () => done(true));
  }, { signal });

  // dive: the studio opens the child board; a board alone in a tab opens it there
  dive.addEventListener("click", (e) => {
    e.stopPropagation();
    const id = host.dataset.xBoard;
    if (!id) return;
    const studio = top !== window && top.document?.getElementById?.("board-view");
    if (studio) top.location.hash = "#board/" + encodeURIComponent(id); else location.href = "/board/" + encodeURIComponent(id);
  }, { signal });
}