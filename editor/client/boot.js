// boot is what the editor's injected head runs on the board page
// owns the order of the studio's start: the patchbay, the editor's types, then board autosave

// CONTRACT: boot (module, side effects only) -> the board page becomes an editor studio

// INVARIANTS
// the editor's types are imported with redefine: never placed, and an older copy in a saved board is replaced
// templates stay thin (markup, style, one import of their module), so the copy a board saves rarely changes
// boot touches nothing in the patchbay but its types; everything placed is the author's

import { board } from "./board.js";
import { session } from "./session.js";
import { SOURCES } from "./catalog.js";

// the first patchbay once its runtime has upgraded it
function patchbay() {
  return new Promise((resolve) => {
    // look again each frame until the studio has wired the element
    const look = () => {
      const pb = document.querySelector("scv-patchbay");
      if (pb && typeof pb.import === "function" && typeof pb.save === "function") resolve(pb);
      else requestAnimationFrame(look);
    };
    look();
  });
}

// fetch one authoring file
async function source(rel) {
  const res = await fetch(new URL(rel, import.meta.url), { cache: "no-store" });
  if (!res.ok) throw new Error(rel + ": " + res.status);
  return res.text();
}

const pb = await patchbay();
const texts = await Promise.all(SOURCES.map((s) => source(s).catch((e) => (console.warn("[inercia] " + e.message), null))));

for (const text of texts) if (text) pb.import(text, { redefine: true });

const kept = await board.watch(pb);

if (kept) {
  document.documentElement.dataset.xEditor = "ready";
  window.editor = { pb, board, session };
}