// play is the logic of the play component: the game in a frame, fed by the project on disk
// owns the frame's life: started by hand, reloaded on project changes while following, gone when stopped

// CONTRACT: mount({ root, host, emit, signal }) -> void

// INVARIANTS
// the game loads what a player would: /game/ reading the project's files, never the editor's memory
// the picked camera is passed as ?camera=<id>, and the game starts there
// data-x-level, data-x-character and data-x-rig pass as ?level=, ?character= and ?rig=; generated pages set them
// a reload waits for queued writes to land, so the frame never shows an edit older than the board
// while following, a saved change or a server restart reloads the frame, at most once per 400 ms
// boards and the library never reload it
// a behaviour, character, rig or timeline file is posted to the running game instead: { editor: "live", path, data }
// what is posted is resolved through its extends chain, and the game applies it without a reload
// an unsaved state broadcast on the session as "live" is posted too, so a drag arrives before the file
// a timeline tool's asks go to the game as { editor: "timeline", id, action, t? }
// a store inspector's "trace" and "store" broadcasts go to the game's probe as { editor: "trace" } and { editor: "store" }
// the game's timeline-at and timeline-sources answers, from its frame and origin only, go back on the session
// stopped means no frame at all: no gpu, no audio, nothing running
// the frame emits "reloaded" out of the component each time it loads
// an unreadable cameras file is expected while it is being edited: the list shows only the player

import { session } from "editor/session.js";
import { KINDS, resolve } from "editor/kinds.js";

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const stage = $("stage"), note = $("note"), toggle = $("toggle"), reload = $("reload");
  const follow = root.querySelector('[data-scv-slot="follow"]'), pickCamera = root.querySelector('[data-scv-slot="camera"]');
  const chosen = pickCamera.value;

  let frame = null, timer = 0, loads = 0;

  // load (or reload) the game
  const start = async () => {
    await session.flush();

    const info = await session.ready;

    if (!frame) {
      frame = document.createElement("iframe");
      frame.allow = "fullscreen; pointer-lock; gamepad; autoplay";
      frame.addEventListener("load", () => { note.textContent = "running, load " + ++loads; emit("reloaded"); tell({ action: "sources" }); }, { signal });
      stage.replaceChildren(frame);
      toggle.textContent = "stop";
    }

    const as = [["level", host.dataset.xLevel], ["character", host.dataset.xCharacter], ["rig", host.dataset.xRig]].filter(([, v]) => v).map(([k, v]) => "&" + k
      + "=" + encodeURIComponent(v)).join("");
    frame.src = info.game + "?editor=" + Date.now() + as + (pickCamera.value ? "&camera=" + encodeURIComponent(pickCamera.value) : "");
  };

  // remove the game
  const stop = () => {
    frame?.remove();
    frame = null;
    stage.textContent = "press play";
    note.textContent = "stopped";
    toggle.textContent = "play";
  };

  // a project change while following
  const changed = (c) => {
    if (!frame || !follow.checked || c.path.startsWith("boards/") || c.path === "boards.json" || c.path === "library.json") return;
    if (/^(behaviours|characters|rigs|timelines)\/[\w-]+\.json$/.test(c.path)) { live(c.path); return; }
    clearTimeout(timer);
    timer = setTimeout(start, 400);
  };

  // a file into the running game, as it is now, through its extends chain when it is an instance
  const live = async (path) => {
    const [folder, file] = path.split("/");
    const kind = KINDS.find((k) => k.id === folder);
    const data = kind ? (await resolve(kind, file.slice(0, -5), (p) => session.file(p).text())).data : await session.file(path).json(null);
    if (data) post(path, data);
  };

  // one live message to the game
  const post = (path, data) => { try { frame?.contentWindow?.postMessage({ editor: "live", path, data }, "/"); } catch (e) { console.warn("[inercia] play", e); } };

  // an editor's state before it is saved
  const offLive = session.on("live", (m) => { if (m?.path && m.data) post(m.path, m.data); });
  signal.addEventListener("abort", offLive);

  // a timeline tool's ask, to the game: { editor: "timeline", id, action, t? }
  const tell = (m, raw = null) => {
    try { frame?.contentWindow?.postMessage(raw ?? { ...m, editor: "timeline" }, "/"); } catch (e) { console.warn("[inercia] play", e); }
  };

  // a store inspector's asks, to the game's probe: traces on, and a value set
  const offProbe = [session.on("trace", () => frame && tell({}, { editor: "trace", on: true })),
    session.on("store", (m) => frame && tell({}, { ...m, editor: "store" }))];
  signal.addEventListener("abort", () => offProbe.forEach((off) => off()));
  const offTimeline = session.on("timeline", (m) => {
    if (frame) tell(m);
    else session.broadcast("timeline-at", { id: m?.id, time: null, playing: false, none: true });
  });
  signal.addEventListener("abort", offTimeline);

  // the game's answers, from this frame and its origin only (a srcdoc board has none of its own), back on the session
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!frame || e.source !== frame.contentWindow || e.origin !== new URL(frame.src, document.baseURI).origin) return;
    if (m?.editor === "timeline-at" || m?.editor === "timeline-sources") session.broadcast(m.editor, m);
  }, { signal });

  // the camera list follows the level's cameras file
  const fillCameras = (text) => {
    let ids = [];
    try { ids = (JSON.parse(text ?? "{}").cameras ?? []).map((c) => c.id).filter((id) => id && id !== "player"); } catch {}
    const keep = pickCamera.value || chosen;
    pickCamera.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "player" }),
      ...ids.map((id) => Object.assign(document.createElement("option"), { value: id, textContent: id })));
    pickCamera.value = ids.includes(keep) ? keep : "";
  };
  const level = /^[\w-]+$/.test(host.dataset.xLevel ?? "") ? host.dataset.xLevel : "main";
  const offCameras = session.file("levels/" + level + ".cameras.json").subscribe(fillCameras);

  pickCamera.addEventListener("pointerdown", (e) => e.stopPropagation(), { signal });
  pickCamera.addEventListener("change", () => frame && start(), { signal });

  // another tool asks to play from a camera
  const offLook = session.on("look", ({ camera }) => {
    if (![...pickCamera.options].some((o) => o.value === camera)) pickCamera.append(Object.assign(document.createElement("option"),
      { value: camera, textContent: camera }));
    pickCamera.value = camera === "player" ? "" : camera;
    start();
  });
  signal.addEventListener("abort", () => { offCameras(); offLook(); });
  toggle.addEventListener("click", () => (frame ? stop() : start()), { signal });
  reload.addEventListener("click", () => start(), { signal });

  // the page's own saves count even with the stream down, and a restarted server may hold anything
  const offs = [session.on("change", changed), session.on("saved", changed), session.on("hello", (h) => h.restarted && changed({ path: "" }))];
  signal.addEventListener("abort", () => { offs.forEach((off) => off()); clearTimeout(timer); stop(); });
}