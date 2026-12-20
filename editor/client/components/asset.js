// CONTRACT: mount({ root, host, emit, signal }) -> void
// asset is the inercia-asset component's logic: one asset of the project (data-x-path, assets/<section>/<name>)
// owns showing it, keeping its provenance file, listing what uses it, and deleting it

// INVARIANTS
// an image shows at the largest whole zoom that fits, pixels kept square and sharp; sound plays; anything else is named
// the provenance file is the truth for where it came from: every field change is one write of it; workflow, seed,
// models and settings show only for a generated asset; settings is json, kept as text when it does not read
// used by lists every project file naming the asset's path (client/assets.js); delete says how many first, then
// removes the asset and its provenance and goes back to its section, leaving the files that named it as they are

import { session } from "editor/session.js";
import { provenanceOf } from "editor/assets.js";
import { assetUsers, readFile, writeFile } from "editor/rename.js";

// wire the component's shadow
export function mount({ root, host, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const path = /^assets\/[a-z]+\/[\w./-]+$/.test(host.dataset.xPath ?? "") ? host.dataset.xPath : null;
  if (!path) { $("note").textContent = "no asset"; return; }

  const section = path.split("/")[1], ext = path.split(".").pop().toLowerCase();
  const prov = session.file(provenanceOf(path));

  let data = null;

  $("title").textContent = path.slice(8 + section.length) + " · " + section;

  // what the asset looks or sounds like
  const view = $("view"), url = "/api/file?path=" + encodeURIComponent(path) + "&t=" + Date.now();

  if (section === "images") {
    const img = Object.assign(document.createElement("img"), { src: url, alt: "" });
    img.addEventListener("load", () => {
      const zoom = Math.max(1, Math.floor(Math.min(496 / img.naturalWidth, 396 / img.naturalHeight)));
      img.width = img.naturalWidth * zoom; img.height = img.naturalHeight * zoom;
      $("note").textContent = img.naturalWidth + "×" + img.naturalHeight + " · ×" + zoom;
    });
    img.addEventListener("error", () => { $("note").textContent = "does not load as an image"; });
    view.replaceChildren(img);
  } else if (section === "audio") {
    const audio = Object.assign(document.createElement("audio"), { src: url, controls: true });
    audio.addEventListener("loadedmetadata", () => { $("note").textContent = audio.duration.toFixed(2) + " s"; });
    view.replaceChildren(audio);
  } else {
    view.replaceChildren(Object.assign(document.createElement("span"), { textContent: "." + ext + " file" }));
    fetch("/api/files", { cache: "no-store" }).then((r) => r.json()).then((l) => {
      const f = l.files.find((x) => (x.path ?? x) === path);
      $("note").textContent = f ? f.size + " bytes" : "";
    });
  }

  const fields = [...root.querySelectorAll("[data-x-field]")];

  // the fields as the provenance holds it
  const paint = () => {
    for (const f of fields) {
      const k = f.dataset.xField, v = data?.[k];
      f.value = v == null ? (k === "source" ? "imported" : "") : k === "settings" && typeof v !== "string" ? JSON.stringify(v, null, 1) : Array.isArray(v)
        ? v.join(", ") : String(v);
    }
    for (const g of root.querySelectorAll("[data-x-gen]")) g.hidden = (data?.source ?? "imported") !== "generated";
  };
  const off = prov.subscribe((text) => { try { data = text ? JSON.parse(text) : null; } catch { data = null; } if (!fields.includes(root.activeElement)) paint(); });
  signal.addEventListener("abort", off);

  for (const f of fields) {
    f.addEventListener("keydown", (e) => e.stopPropagation(), { signal });
    f.addEventListener("pointerdown", (e) => e.stopPropagation(), { signal });
    f.addEventListener("change", async () => {
      const k = f.dataset.xField;

      let v = f.value.trim();

      if (k === "models") v = v ? v.split(",").map((m) => m.trim()).filter(Boolean) : [];
      if (k === "settings") { try { v = v ? JSON.parse(v) : null; } catch {} }

      data = { version: 1, kind: "provenance", ...data, [k]: v === "" ? null : v };

      paint();
      await prov.write(data);
      await session.flush();
    }, { signal });
  }

  // what names it
  assetUsers(path).then((users) => {
    $("users").replaceChildren(...(users.length ? users : ["nothing yet"]).map((u) => Object.assign(document.createElement("li"), { textContent: u })));
    $("users").dataset.xCount = String(users.length);
  });

  $("delete").addEventListener("click", async () => {
    const users = await assetUsers(path);
    if (!confirm(`delete ${path}${users.length ? ` - ${users.length} file(s) name it and will point at nothing` : ""}?`)) return;

    try {
      await session.flush();

      const p = await readFile(provenanceOf(path));

      if (p) await writeFile(provenanceOf(path), null, p.version);

      const a = await fetch("/api/file?path=" + encodeURIComponent(path), { cache: "no-store" });
      await writeFile(path, null, a.headers.get("x-editor-version"));

      const hash = "#studio/" + section;

      if (parent !== window) parent.location.hash = hash; else location.hash = hash;
    } catch (e) { $("note").textContent = "not deleted: " + e.message; }
  }, { signal });
}