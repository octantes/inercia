// timeline is the logic of the timeline component: one timeline file, edited on a ruler in seconds while the game plays it
// owns the tracks, clips, keys and cues of timelines/<name>.json, named by data-x-name, its needs, and scrubbing the game

// CONTRACT: mount({ root, host, emit, signal }) -> void

// INVARIANTS
// the file is the truth: every finished gesture and field change writes it whole
// while a drag is under way the game hears the unsaved state (session "live"), and the file is written on release
// an outside change replaces what is shown unless a drag is under way
// the game is asked through the session's "timeline" broadcast, which the play tool on the page passes to its frame
// play in game asks it to prepare: make every need true in the running game's store, then play; nothing plays on its own
// scrubbing the ruler seeks the game: values are written at that time and no cue fires
// the playhead follows what the game reports ("timeline-at"), and the target list what sources it offers
// plain clicks and drags are the tool's, never the patchbay's; ctrl drags still move the item
// times snap to a tenth of a second; alt keeps them free
// delete or backspace removes the selected key, clip, cue or track; a clip's last key goes with its clip
// the component emits the timeline's data after every write

import { session } from "editor/session.js";
import { suggestions } from "editor/behaviours.js";
import { TIMELINE, EASES, snapTime, valueOf, textOf, addClip, addKey, endOf, ticksOf } from "editor/timelines.js";

const OPS = ["==", "!=", "<", "<=", ">", ">="];

// an element with properties and children
function el(tag, props = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);

  return node;
}

// every project file the pickers read, parsed
async function projectFiles() {
  const res = await fetch("/api/files", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ files: [] }));
  const paths = (res.files ?? []).map((f) => f.path ?? f).filter((p) => /^(behaviours|timelines)\/[\w-]+\.json$/.test(p));
  return new Map(await Promise.all(paths.map(async (p) => [p, await session.file(p).json(null)])));
}

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const box = root.querySelector(".box"), tracksEl = $("tracks"), ruler = $("ruler"), inspect = $("inspect"), note = $("note");
  const name = /^[\w-]+$/.test(host.dataset.xName ?? "") ? host.dataset.xName : null;
  if (!name) { note.textContent = "no timeline named"; return; }

  const path = "timelines/" + name + ".json";
  const file = session.file(path);

  let data = structuredClone(TIMELINE), sel = null, drag = null, playhead = null;

  $("title").textContent = name;

  // the seconds the lanes show
  const view = () => Math.max(data.length, endOf(data), 0.5) * 1.05;

  // the file, written whole
  const write = async () => {
    await file.write(data);
    emit(data);
  };

  // the unsaved state, to the game on this page
  const live = () => session.broadcast("live", { path, data });

  // ask the game something about this timeline
  const ask = (action, extra = {}) => session.broadcast("timeline", { id: name, action, ...extra });

  // a pointer's time on a lane, or on its rect kept while lanes redraw; on-screen, so any board zoom holds
  const timeAt = (lane, e) => {
    const r = lane instanceof Element ? lane.getBoundingClientRect() : lane;
    return Math.max(0, ((e.clientX - r.left) / r.width) * view());
  };

  // the bar's fields from the data
  const paintBar = () => {
    if (root.activeElement !== $("length")) $("length").value = data.length;
    $("loop").checked = data.loop === true;
  };

  // the needs as rows of key, op and value
  const paintNeeds = () => {
    $("needs").replaceChildren(...(data.needs ?? []).map((need, i) => {
      const key = el("input", { value: need.key ?? "", placeholder: "store key", title: "the store key" });
      key.setAttribute("list", "x-keys");
      const op = el("select", {}, ...OPS.map((o) => el("option", { value: o, textContent: o })));
      op.value = need.op ?? "==";
      const to = el("input", { value: textOf(need.to ?? true), title: "what it compares against, as json or text" });
      const x = el("button", { textContent: "×", title: "remove this need" });

      key.addEventListener("change", () => { need.key = key.value.trim(); write(); });
      op.addEventListener("change", () => { need.op = op.value; write(); });
      to.addEventListener("change", () => { need.to = valueOf(to.value); write(); });
      x.addEventListener("click", () => { data.needs.splice(i, 1); paint(); write(); });

      return el("li", {}, key, op, to, x);
    }));
  };

  // the ruler's seconds and the playhead
  const paintRuler = () => {
    const v = view();
    box.style.setProperty("--view", v);
    const ticks = ticksOf(v).map((t) => { const d = el("div", { className: "tick", textContent: t + "s" }); d.style.setProperty("--t", t); return d; });
    const end = el("div", { className: "end" });
    end.style.setProperty("--t", data.length);
    ruler.replaceChildren(...ticks, end, ...(playhead != null ? [mark(playhead)] : []));
  };

  // a playhead line at a time
  const mark = (t) => { const p = el("div", { className: "playhead" }); p.style.setProperty("--t", t); return p; };

  // one track's row: its head and its lane of clips or cues
  const rowOf = (track, ti) => {
    const cues = Array.isArray(track.cues);
    const label = el("span", { textContent: cues ? track.id + " · events" : track.id + " → " + track.target, title: cues ? "events" : track.target });
    const x = el("button", { textContent: "×", title: "remove this track" });
    const head = el("div", { className: "head" + (sel?.ti === ti && sel.kind === "track" ? " sel" : "") }, label, x);
    const lane = el("div", { className: "lane" });

    label.addEventListener("click", () => { sel = { kind: "track", ti }; paint(); });
    x.addEventListener("click", () => { data.tracks.splice(ti, 1); sel = null; paint(); write(); });

    // its clips, each with its keys
    for (const [ci, clip] of (track.clips ?? []).entries()) {
      const c = el("div", { className: "clip" + (sel?.ti === ti && sel.ci === ci && sel.kind === "clip" ? " sel" : "") });
      c.style.setProperty("--at", clip.at);
      c.style.setProperty("--len", clip.length);
      c.dataset.ci = ci;
      c.append(el("div", { className: "grip" }));

      for (const [ki, key] of clip.keys.entries()) {
        const on = sel?.ti === ti && sel.ci === ci && sel.ki === ki;
        const k = el("div", { className: "key" + (on ? " sel" : ""), title: "t " + key.t + " · " + textOf(key.value) });
        k.style.setProperty("--t", key.t);
        k.style.setProperty("--len", Math.max(clip.length, 1e-6));
        k.dataset.ki = ki;
        c.append(k);
      }

      lane.append(c);
    }

    // or its cues
    for (const [ci, cue] of (track.cues ?? []).entries()) {
      const c = el("div", { className: "cue" + (sel?.ti === ti && sel.ci === ci && sel.kind === "cue" ? " sel" : ""), textContent: cue.event });
      c.style.setProperty("--at", cue.at);
      c.dataset.cue = ci;
      lane.append(c);
    }

    if (playhead != null) lane.append(mark(playhead));
    lane.dataset.ti = ti;

    return el("div", { className: "row" }, head, lane);
  };

  // the selection's fields
  const paintInspect = () => {
    const track = data.tracks[sel?.ti];
    if (!track || !sel) { inspect.replaceChildren(); return; }

    // one labelled field, written on change
    const field = (label, value, set, props = {}) => {
      const input = el("input", { value, ...props });
      input.addEventListener("change", () => { set(input.value); paint(); write(); });
      return el("label", {}, el("span", { textContent: label }), input);
    };

    // a field's number, 0 when it does not read
    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

    if (sel.kind === "track") {
      const parts = [field("id", track.id, (v) => { if (/^[\w-]+$/.test(v) && !data.tracks.some((t) => t.id === v)) track.id = v; })];
      if (!track.cues) parts.push(field("target", track.target, (v) => { if (/^[^.]+\..+$/.test(v.trim())) track.target = v.trim(); }, { className: "wide" }));
      parts.at(-1).querySelector("input")?.setAttribute("list", "x-targets");
      inspect.replaceChildren(el("b", { textContent: "track" }), ...parts);
      return;
    }

    if (sel.kind === "cue") {
      const cue = track.cues[sel.ci];
      if (!cue) { inspect.replaceChildren(); return; }

      const ev = field("event", cue.event, (v) => { if (v.trim()) cue.event = v.trim(); });
      ev.querySelector("input").setAttribute("list", "x-events");
      inspect.replaceChildren(el("b", { textContent: "cue" }), field("at", cue.at, (v) => { cue.at = snapTime(num(v), true); }, { type: "number", step: 0.1 }), ev,
        field("payload", cue.payload === undefined ? "" : textOf(cue.payload), (v) => { if (v.trim() === "") delete cue.payload; else cue.payload = valueOf(v); },
        { className: "wide" }));
      return;
    }

    const clip = track.clips?.[sel.ci];
    if (!clip) { inspect.replaceChildren(); return; }

    if (sel.kind === "clip") {
      inspect.replaceChildren(el("b", { textContent: "clip" }), field("at", clip.at, (v) => { clip.at = snapTime(num(v), true); }, { type: "number", step: 0.1 }),
        field("length", clip.length, (v) => { clip.length = Math.max(0, snapTime(num(v), true)); }, { type: "number", step: 0.1 }),
        el("span", { className: "note", textContent: clip.keys.length + " keys" }));
      return;
    }

    const key = clip.keys[sel.ki];
    if (!key) { inspect.replaceChildren(); return; }

    const ease = el("select", {}, ...EASES.map((e) => el("option", { value: e, textContent: e })));
    ease.value = key.ease ?? "linear";
    ease.title = "how the value travels to this key from the one before";
    ease.addEventListener("change", () => { if (ease.value === "linear") delete key.ease; else key.ease = ease.value; write(); });
    inspect.replaceChildren(el("b", { textContent: "key" }),
      field("t", key.t, (v) => { key.t = Math.min(clip.length, snapTime(num(v), true)); clip.keys.sort((a, b) => a.t - b.t); sel.ki = clip.keys.indexOf(key); },
      { type: "number", step: 0.1 }),
      field("value", textOf(key.value), (v) => { key.value = valueOf(v); }, { className: "wide", title: "a number, an array of numbers, or any json" }),
      el("label", {}, el("span", { textContent: "ease" }), ease));
  };

  // everything, from the data
  const paint = () => {
    paintBar();
    paintNeeds();
    paintRuler();
    tracksEl.replaceChildren(...(data.tracks.length ? data.tracks.map(rowOf) : [el("div", { className: "empty", textContent: "no tracks yet: add one below" })]));
    paintInspect();
  };

  // the bar's fields
  $("length").addEventListener("change", () => {
    const v = snapTime(Number($("length").value), true);
    if (v > 0) data.length = v;
    paint(); write();
  }, { signal });
  $("loop").addEventListener("change", () => { data.loop = $("loop").checked; write(); }, { signal });
  $("need").addEventListener("click", () => { data.needs = [...(data.needs ?? []), { key: "", op: "==", to: true }]; paint(); }, { signal });
  $("play").addEventListener("click", async () => { await session.flush(); note.textContent = "asked the game to play it"; ask("prepare"); }, { signal });
  $("stop").addEventListener("click", () => ask("stop"), { signal });

  // a new track: free ids "<kind>-<n>"
  const freeId = (base) => { let n = 1; while (data.tracks.some((t) => t.id === base + "-" + n)) n++; return base + "-" + n; };

  $("value").addEventListener("click", () => {
    const target = $("target").value.trim();
    if (!/^[^.]+\..+$/.test(target)) { note.textContent = "a target reads source.path, as store.fog"; return; }
    data.tracks.push({ id: freeId(target.split(".").pop().replace(/[^\w-]/g, "") || "value"), target, clips: [] });
    sel = { kind: "track", ti: data.tracks.length - 1 };
    paint(); write();
  }, { signal });
  $("cues").addEventListener("click", () => {
    data.tracks.push({ id: freeId("events"), cues: [] });
    sel = { kind: "track", ti: data.tracks.length - 1 };
    paint(); write();
  }, { signal });

  // the ruler scrubs the game
  ruler.addEventListener("pointerdown", (e) => {
    if (e.ctrlKey || e.metaKey) return; // the patchbay's move
    e.stopPropagation();
    ruler.setPointerCapture(e.pointerId);

    // seek to where the pointer is
    const seek = (ev) => { playhead = Math.min(data.length, snapTime(timeAt(ruler, ev), ev.altKey)); paintRuler(); ask("seek", { t: playhead }); };
    seek(e);
    ruler.onpointermove = seek;
    ruler.onpointerup = () => { ruler.onpointermove = null; ruler.onpointerup = null; };
  }, { signal });

  // a gesture on the lanes: select, then drag a key, a clip, its edge or a cue
  tracksEl.addEventListener("pointerdown", (e) => {
    if (e.ctrlKey || e.metaKey || e.button !== 0) return;
    const lane = e.target.closest(".lane");
    if (!lane) return;

    e.stopPropagation();
    box.focus({ preventScroll: true });

    const ti = Number(lane.dataset.ti), track = data.tracks[ti], box0 = lane.getBoundingClientRect();
    const clipEl = e.target.closest(".clip"), keyEl = e.target.closest(".key"), cueEl = e.target.closest(".cue");
    const t0 = timeAt(lane, e), was = JSON.stringify(sel);

    if (keyEl) {
      const ci = Number(clipEl.dataset.ci), clip = track.clips[ci], key = clip.keys[Number(keyEl.dataset.ki)];
      sel = { kind: "key", ti, ci, ki: clip.keys.indexOf(key) };
      drag = { move: (ev) => { key.t = Math.max(0, Math.min(clip.length, snapTime(timeAt(box0, ev) - clip.at, ev.altKey))); clip.keys.sort((a, b) => a.t - b.t);
        sel.ki = clip.keys.indexOf(key); } };
    } else if (clipEl) {
      const ci = Number(clipEl.dataset.ci), clip = track.clips[ci], at0 = clip.at, len0 = clip.length;
      sel = { kind: "clip", ti, ci };
      drag = e.target.classList.contains("grip")
        ? { move: (ev) => {
          clip.length = Math.max(0.1, snapTime(len0 + timeAt(box0, ev) - t0, ev.altKey));
          for (const k of clip.keys) k.t = Math.min(k.t, clip.length);
        } }
        : { move: (ev) => { clip.at = snapTime(at0 + timeAt(box0, ev) - t0, ev.altKey); } };
    } else if (cueEl) {
      const ci = Number(cueEl.dataset.cue), cue = track.cues[ci];
      sel = { kind: "cue", ti, ci };
      drag = { move: (ev) => { cue.at = snapTime(timeAt(box0, ev), ev.altKey); } };
    } else {
      sel = { kind: "track", ti };
    }

    // the lanes stay as they are when nothing changed, so a second click of a double-click lands where the first did
    if (JSON.stringify(sel) !== was) paint();
    if (!drag) return;

    drag.moved = false;
    tracksEl.setPointerCapture(e.pointerId);

    // follow the pointer, the game hearing every step
    tracksEl.onpointermove = (ev) => { drag.moved = true; drag.move(ev); paint(); live(); };

    // let go, writing once when anything moved
    tracksEl.onpointerup = () => {
      tracksEl.onpointermove = null; tracksEl.onpointerup = null;
      const moved = drag.moved;
      drag = null;
      if (moved) write();
    };
  }, { signal });

  // double-click adds: a clip or a cue on a lane, a key in a clip
  tracksEl.addEventListener("dblclick", (e) => {
    const lane = e.target.closest(".lane");
    if (!lane || e.target.closest(".key, .cue")) return;

    e.stopPropagation();

    const ti = Number(lane.dataset.ti), track = data.tracks[ti], t = timeAt(lane, e);
    const clipEl = e.target.closest(".clip");

    if (clipEl) {
      const ci = Number(clipEl.dataset.ci), clip = track.clips[ci], key = addKey(clip, t - clip.at);
      sel = { kind: "key", ti, ci, ki: clip.keys.indexOf(key) };
    } else if (track.cues) {
      track.cues.push({ at: snapTime(t, e.altKey), event: "cue" });
      sel = { kind: "cue", ti, ci: track.cues.length - 1 };
    } else {
      addClip(track, t, view());
      sel = { kind: "clip", ti, ci: track.clips.length - 1 };
    }

    paint(); write();
  }, { signal });

  // the keyboard's drag: left and right move the selection a tenth of a second, a second with shift
  box.addEventListener("keydown", (e) => {
    if (!(e.key === "ArrowLeft" || e.key === "ArrowRight") || !sel || sel.kind === "track" || e.target !== box) return;

    e.preventDefault();
    e.stopPropagation();

    const track = data.tracks[sel.ti], by = (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 0.1);

    // a time moved by the step, never before zero
    const step = (t) => Math.max(0, Math.round((t + by) * 100) / 100);

    if (sel.kind === "cue") track.cues[sel.ci].at = step(track.cues[sel.ci].at);
    else if (sel.kind === "clip") track.clips[sel.ci].at = step(track.clips[sel.ci].at);
    else {
      const clip = track.clips[sel.ci], key = clip.keys[sel.ki];
      key.t = Math.min(clip.length, step(key.t));
      clip.keys.sort((a, b) => a.t - b.t);
      sel.ki = clip.keys.indexOf(key);
    }

    paint(); write();
  }, { signal });

  // delete the selection
  box.addEventListener("keydown", (e) => {
    if (!(e.key === "Delete" || e.key === "Backspace") || !sel || e.target !== box) return;

    e.preventDefault();
    e.stopPropagation();

    const track = data.tracks[sel.ti];

    if (sel.kind === "track") data.tracks.splice(sel.ti, 1);
    else if (sel.kind === "cue") track.cues.splice(sel.ci, 1);
    else if (sel.kind === "clip") track.clips.splice(sel.ci, 1);
    else if (track.clips[sel.ci].keys.length > 1) track.clips[sel.ci].keys.splice(sel.ki, 1);
    else track.clips.splice(sel.ci, 1);

    sel = null;
    paint(); write();
  }, { signal });

  // the file, now and whenever anyone else changes it
  const take = (text) => {
    if (drag) return;

    try {
      const next = JSON.parse(text ?? "null");
      if (next && Array.isArray(next.tracks)) data = next;
    } catch {
      note.textContent = "the file does not read; fix it by hand or write over it";
    }

    paint();
  };
  file.text().then(take, () => paint());
  const offFile = file.subscribe(take);

  // what the game says: where this timeline is, and what it can write
  const offAt = session.on("timeline-at", (m) => {
    if (m?.id !== name) return;
    playhead = Number.isFinite(m.time) ? m.time : null;
    note.textContent = m.none ? "press play in the play tool first" : m.playing ? "playing in the game" : m.refused ? "refused: its needs do not hold" : "";
    paintRuler();
    for (const lane of tracksEl.querySelectorAll(".lane")) { lane.querySelector(".playhead")?.remove(); if (playhead != null) lane.append(mark(playhead)); }
  });
  const offSources = session.on("timeline-sources", (m) => {
    const opts = (m?.sources ?? []).flatMap((s) => (s.paths ?? []).map((p) => s.name + "." + p));
    $("targets").replaceChildren(...opts.map((v) => el("option", { value: v })));
  });

  // the pickers' names, from the project
  projectFiles().then((files) => {
    const names = suggestions(files);
    $("keys").replaceChildren(...names["store key"].map((v) => el("option", { value: v })));
    $("events").replaceChildren(...names.event.map((v) => el("option", { value: v })));
    if (!$("targets").children.length) $("targets").replaceChildren(...names["store key"].map((v) => el("option", { value: "store." + v })));
  });
  ask("sources");

  signal.addEventListener("abort", () => { offFile(); offAt(); offSources(); });
}