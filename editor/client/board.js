// CONTRACT: board -> { id, state(), onState(fn), watch(pb), saveNow() }
// CONTRACT: unitsOf(patchbayElement) -> Map<identity, unit element>
// board is what keeps the patchbay itself durable: the canvas is saved to its project file, boards/<id>.html, as it changes
// owns board autosave, the local copy of an unsaved board and its replay

// INVARIANTS
// any change under the patchbay (items, wires, slots, positions) marks the board dirty; a save follows 800 ms after the last change
// a hidden page saves at once; the save that is in flight finishes even if the page is closing, as far as the browser allows
// a board the server could not take is kept in localStorage (per project) and retried; a page booting with one pushes it and reloads, so it is never shadowed by an older server copy
// the patchbay's own extent attribute, rewritten by every save, is not a change
// an instance page (id instance/<kind>/<id>) is never saved; its truth is the instance file
// saves never overlap: a change during a save schedules the next one
// two pages on one board stay in step: a board saved by another page is applied here unit by unit when this page has nothing unsaved
// (a page with unsaved changes saves them and the other page follows); units the other save did not change are left running untouched
// a unit's identity is its item's data-scv-id, or for nodes (which carry no id) its order among nodes; types travel with redefine imports

import { session } from "./session.js";

const DEBOUNCE = 800;
// which board this page is: the studio and the server name it in a meta; a bare page is "main"
const ID = document.querySelector('meta[name="editor-board"]')?.content || "main";
const PATH = "boards/" + ID + ".html";
// an instance page (instance/<kind>/<id>) is generated from its file every time: it is never saved, and the studio always hears it is clean
const INSTANCE = ID.startsWith("instance/");
// inside the studio the board is the frame's srcdoc; a board in a window (or alone in a tab) has its own url
const STUDIO = parent !== window && location.href === "about:srcdoc";
// an instance page says so as soon as this module runs, before boot fetches anything, so leaving it early never asks
if (INSTANCE && STUDIO) parent.postMessage({ scvShelf: 1, type: "clean" }, "*");
const state = { dirty: false, saving: false, savedAt: 0, followedAt: 0, error: null };
const fns = new Set();
let pb = null;
let timer = 0;
let again = false;
let key = null;
let baseline = null;   // the board text both pages last agreed on: our last save or the last one applied
let observer = null;

// tell listeners, and the studio around this board (its save button follows the editor's state)
function announce() {
  const s = { ...state };
  // a studio around the board hears it is clean (scavenger's studio-host "clean"), after the studio bridge's own "dirty" for the same mutations
  if (STUDIO && !s.dirty && !s.saving && (s.savedAt || s.followedAt)) setTimeout(() => parent.postMessage({ scvShelf: 1, type: "clean" }, "*"), 0);
  for (const fn of fns) { try { fn(s); } catch (e) { console.warn("[inercia] board listener", e); } }
}

// the patchbay as a board file
async function snapshot() {
  return (await pb.save("quine")).text();
}

// send a board to the server; true when it was taken
async function put(html) {
  try {
    const res = await fetch("/api/board?id=" + encodeURIComponent(ID), { method: "PUT", body: html, headers: { "x-editor-origin": session.origin }, keepalive: html.length < 60000 });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
    return true;
  } catch (e) {
    state.error = e.message;
    return false;
  }
}

// save the board now
async function saveNow() {
  if (!pb) return;
  clearTimeout(timer);
  if (state.saving) { again = true; return; }
  state.saving = true;
  state.dirty = false;
  announce();
  let html = null;
  try {
    html = await snapshot();
    if (await put(html)) {
      baseline = html;
      state.savedAt = Date.now();
      state.error = null;
      localStorage.removeItem(key);
    } else {
      try { localStorage.setItem(key, html); } catch (e) { state.error = "board not saved and too large to keep locally: " + e.message; }
      state.dirty = true;
      timer = setTimeout(saveNow, 3000);
    }
  } catch (e) {
    state.error = "board save failed: " + e.message;
    state.dirty = true;
  } finally {
    state.saving = false;
    announce();
    if (again) { again = false; saveNow(); }
  }
}

// mark dirty and schedule a save
function touch() {
  state.dirty = true;
  announce();
  clearTimeout(timer);
  timer = setTimeout(saveNow, DEBOUNCE);
}

// the units of a patchbay element keyed by identity, in order
export function unitsOf(root) {
  const out = new Map();
  let nodes = 0, items = 0;
  for (const el of root.children) {
    if (el.localName === "scv-logic") out.set("node#" + nodes++, el);
    else if (el.localName === "scv-item") { const id = el.firstElementChild?.getAttribute("data-scv-id"); out.set(id && id !== "x" ? "item:" + id : "item#" + items, el); items++; }
  }
  return out;
}

// apply another page's board save to this one; true when anything changed
function applyRemote(html) {
  const before = baseline ? unitsOf(Document.parseHTMLUnsafe(baseline).querySelector("scv-patchbay") ?? document.createElement("div")) : new Map();
  const doc = Document.parseHTMLUnsafe(html), remotePb = doc.querySelector("scv-patchbay");
  if (!remotePb) return false;
  pb.import(html, { redefine: true });
  const remote = unitsOf(remotePb), live = unitsOf(pb);
  let changed = false;
  for (const [k, el] of live) if (!remote.has(k)) { el.remove(); changed = true; }
  for (const [k, el] of remote) {
    const was = before.get(k), mine = live.get(k);
    if (mine && was && was.outerHTML === el.outerHTML) continue;
    const fresh = document.adoptNode(el);
    if (mine) mine.replaceWith(fresh); else pb.appendChild(fresh);
    changed = true;
  }
  baseline = html;
  observer?.takeRecords();
  return changed;
}

// another page saved the board: follow it unless this page has its own changes waiting
async function remoteSaved(change) {
  if (change.path !== PATH || change.origin === session.origin) return;
  if (state.dirty || state.saving) return;
  const res = await fetch("/api/file?path=" + encodeURIComponent(change.path), { cache: "no-store" });
  if (!res.ok) return;
  const html = await res.text();
  if (html === baseline || state.dirty || state.saving) return;
  if (applyRemote(html)) { state.followedAt = Date.now(); announce(); }
}

// start keeping a patchbay; resolves false when a newer local board was pushed and the page is reloading
async function watch(target) {
  pb = target;
  if (INSTANCE) {
    // clean after the studio bridge's own "dirty" for each change
    const clean = () => { if (STUDIO) setTimeout(() => parent.postMessage({ scvShelf: 1, type: "clean" }, "*"), 0); };
    new MutationObserver(clean).observe(pb, { subtree: true, childList: true, attributes: true, characterData: true });
    clean();
    return true;
  }
  const info = await session.ready;
  key = "editor:board:" + info.id + ":" + ID;
  const left = localStorage.getItem(key);
  if (left && await put(left)) {
    localStorage.removeItem(key);
    // in the studio the board is the frame's srcdoc, so the studio reopens it from the server
    if (STUDIO) parent.location.reload(); else location.reload();
    return false;
  }
  observer = new MutationObserver((records) => {
    if (records.every((r) => r.type === "attributes" && r.target === pb && r.attributeName === "extent")) return;
    touch();
  });
  observer.observe(pb, { subtree: true, childList: true, attributes: true, characterData: true });
  baseline = await snapshot().catch(() => null);
  observer.takeRecords();
  session.on("change", remoteSaved);
  // slot values typed into inputs live in properties, not attributes
  pb.addEventListener("input", touch, true);
  pb.addEventListener("change", touch, true);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden" && state.dirty) saveNow(); });
  addEventListener("pagehide", () => { if (state.dirty) saveNow(); });
  if (STUDIO) setTimeout(() => parent.postMessage({ scvShelf: 1, type: "clean" }, "*"), 0); // the studio learns this board keeps itself saved
  return true;
}

export const board = {
  id: ID,                                                               // this board's id (its file is boards/<id>.html)
  state: () => ({ ...state }),                                          // dirty, saving, savedAt, error
  onState(fn) { fns.add(fn); fn({ ...state }); return () => fns.delete(fn); }, // listen for save state
  watch,                                                                // keep a patchbay saved
  saveNow,                                                              // save at once
};
