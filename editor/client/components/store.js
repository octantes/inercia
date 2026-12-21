// store is the logic of the store component: the running game's store, every key and value as it changes
// owns showing the stores the game's probe reports, filtering them, and setting a value in the game from here

// CONTRACT: mount({ root, host, emit, signal }) -> void

// INVARIANTS
// the game is the truth: the list is what the probe last reported, never a copy kept or saved by the editor
// the probe is asked for traces through play on mount and on every boot, and answers with each store's whole state first
// a value set here goes to the game's own store through play and the probe, and comes back as a change like any other
// a key that changed in the last second is marked
// the list is not redrawn while one of its values is being typed; it catches up when the field is left
// a value reads as json when it parses, else as the bare text
// with several stores, each key shows its source
// the component emits each store's state whenever it changes

import { session } from "editor/session.js";
import { valueOf, textOf } from "editor/timelines.js";

const FRESH = 1000;

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const list = $("list"), note = $("note"), filter = $("filter");
  const state = new Map();                                        // source -> Map(key -> { value, at })

  let held = false;

  // the rows, filtered, by key; held while a value is being typed, and drawn once it is left
  const paint = () => {
    if (list.contains(root.activeElement)) { held = true; return; }

    held = false;

    const now = Date.now(), want = filter.value.trim().toLowerCase(), many = state.size > 1;
    const rows = [...state].flatMap(([source, keys]) => [...keys].map(([key, v]) => ({ source, key, ...v })))
      .filter((r) => !want || r.key.toLowerCase().includes(want)).sort((a, b) => a.key.localeCompare(b.key) || a.source.localeCompare(b.source));
    note.textContent = state.size ? rows.length + " keys" : "no game";
    list.replaceChildren(...(rows.length ? rows.map((r) => {
      const li = document.createElement("li");
      if (now - r.at < FRESH) li.dataset.xFresh = "";

      const name = Object.assign(document.createElement("span"), { textContent: r.key, title: r.key });
      if (many) name.append(Object.assign(document.createElement("i"), { textContent: " · " + r.source }));

      const input = Object.assign(document.createElement("input"), { value: textOf(r.value), title: "set it in the running game" });
      input.addEventListener("change", () => session.broadcast("store", { source: r.source, key: r.key, value: valueOf(input.value) }));
      li.append(name, input);

      return li;
    }) : [Object.assign(document.createElement("li"), { className: "empty", textContent: state.size ? "nothing matches" : "press play in the play tool" })]));
    $("keys").replaceChildren(...[...new Set(rows.map((r) => r.key))].map((k) => Object.assign(document.createElement("option"), { value: k })));
  };

  // a report from a game's probe on this page
  addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.editorProbe !== 1 || e.origin !== new URL(document.baseURI).origin) return;
    if (m.kind === "boot") { state.clear(); paint(); session.broadcast("trace", {}); return; }
    if (m.kind !== "store" || !Array.isArray(m.data)) return;

    const at = Date.now();

    for (const s of m.data) {
      if (typeof s?.source !== "string") continue;
      if (s.snapshot) state.set(s.source, new Map(Object.entries(s.snapshot).map(([k, value]) => [k, { value, at: 0 }])));

      const keys = state.get(s.source) ?? new Map();
      for (const [k, value] of Object.entries(s.values ?? {})) keys.set(k, { value, at });
      for (const k of s.removed ?? []) keys.delete(k);
      state.set(s.source, keys);
    }

    paint();
    emit(Object.fromEntries([...state].map(([source, keys]) => [source, Object.fromEntries([...keys].map(([k, v]) => [k, v.value]))])));
  }, { signal });

  // the set row: a key, maybe new, into the first store
  $("set").addEventListener("click", () => {
    const key = $("key").value.trim();
    if (!key) return;

    session.broadcast("store", { source: [...state.keys()][0] ?? "store", key, value: valueOf($("value").value) });
  }, { signal });
  filter.addEventListener("input", paint, { signal });
  list.addEventListener("focusout", () => setTimeout(() => held && paint(), 0), { signal });

  // the fresh marks fade
  const timer = setInterval(() => { if (list.querySelector("[data-x-fresh]")) paint(); }, FRESH);
  signal.addEventListener("abort", () => clearInterval(timer));

  paint();
  session.broadcast("trace", {});
}