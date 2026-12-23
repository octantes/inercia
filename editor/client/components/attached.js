// attached is the logic of the attached component: the behaviours one character or level runs
// owns the behaviours list of its file, characters/<name>.json or levels/<name>.json, named by data-x-file

// CONTRACT: mount({ root, host, emit, signal }) -> void

// INVARIANTS
// the file is the truth: every change here is one write of it, flushed at once
// clicking a name opens that behaviour's board; × takes it off the list and never deletes its file
// new makes an empty behaviours/<free name>.json and lists it; it opens only when its name is clicked
// attach puts an existing one on the list
// a listed behaviour with no file is shown, marked, so the list never hides what the game will miss
// the component emits the list whenever it changes

import { session } from "editor/session.js";
import { freeName, writeFile } from "editor/rename.js";

// the names of every behaviour file in the project
async function behaviourNames() {
  const res = await fetch("/api/files", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ files: [] }));
  return (res.files ?? []).map((f) => f.path ?? f).map((p) => /^behaviours\/([\w-]+)\.json$/.exec(p)?.[1]).filter(Boolean).sort();
}

// open one behaviour's board; in the studio the board is a frame, so the studio navigates
function open(name) {
  const hash = "#board/instance/behaviours/" + encodeURIComponent(name);
  if (parent !== window) parent.location.hash = hash; else location.hash = hash;
}

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const list = $("list"), note = $("note"), pick = $("attach");
  const path = /^(characters|levels)\/[\w-]+\.json$/.test(host.dataset.xFile ?? "") ? host.dataset.xFile : null;
  if (!path) { note.textContent = "no file"; return; }
  const file = session.file(path);

  let data = null, all = [];

  // the list as the file holds it
  const listed = () => (Array.isArray(data?.behaviours) ? data.behaviours.filter((b) => typeof b === "string") : []);

  // write the list back
  const put = async (next) => {
    data = { ...(data ?? { version: 1 }), behaviours: next };
    paint();
    await file.write(data);

    // on disk before anything leaves the board
    await session.flush();
    emit(next);
  };

  // the rows and the attach menu
  const paint = () => {
    const names = listed();
    note.textContent = names.length ? names.length + " run" : "none yet";

    list.replaceChildren(...names.map((n) => {
      const li = document.createElement("li");
      li.dataset.xName = n;

      if (!all.includes(n)) { li.dataset.xMissing = ""; li.title = "behaviours/" + n + ".json does not exist"; }

      const b = Object.assign(document.createElement("b"), { textContent: n, title: "open its board", tabIndex: 0 });
      b.setAttribute("role", "button");
      b.addEventListener("click", () => open(n));
      b.addEventListener("keydown", (k) => { if (k.key === "Enter" || k.key === " ") { k.preventDefault(); k.stopPropagation(); open(n); } });

      const x = Object.assign(document.createElement("button"), { textContent: "×", title: "take it off this list; the behaviour stays" });
      x.addEventListener("click", () => put(listed().filter((m) => m !== n)));
      li.append(b, x);

      return li;
    }));
    pick.replaceChildren(Object.assign(document.createElement("option"), { value: "", textContent: "attach…" }),
      ...all.filter((n) => !names.includes(n)).map((n) => Object.assign(document.createElement("option"), { value: n, textContent: n })));
  };

  // the project's behaviours, read again
  const refresh = async () => { all = await behaviourNames(); paint(); };

  $("new").addEventListener("click", async () => {
    const name = freeName("behaviour", await behaviourNames());
    try {
      await writeFile("behaviours/" + name + ".json", { version: 1, kind: "behaviour", nodes: [], wires: [] });
      await put([...listed(), name]);
      await refresh();
    } catch (e) { note.textContent = e.message; }
  }, { signal });

  pick.addEventListener("pointerdown", (e) => e.stopPropagation(), { signal });
  pick.addEventListener("change", () => { const n = pick.value; if (n) put([...listed(), n]); }, { signal });

  const off = file.subscribe((text) => {
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    refresh();
  });
  const offChange = session.on("change", (c) => { if (c?.path?.startsWith("behaviours/")) refresh(); });
  signal.addEventListener("abort", () => { off(); offChange(); });
}