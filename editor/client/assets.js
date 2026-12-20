// CONTRACT: SECTIONS; sectionOf(name) -> section id; assetPath(section, file, taken) -> "assets/<section>/<name>"
// CONTRACT: isAsset(path) -> boolean; provenanceOf(path) -> path; usersOf(asset, files) -> [path]
// CONTRACT: moveRefs(from, to, files) -> [{ path, data }]
// assets is what the editor knows about the game's assets: every file under project/assets/, sorted into sections
// owns the sections, how an imported file is named and placed, its provenance file, and where the project names it

// INVARIANTS
// an asset lives at assets/<section>/<path>; the section is its kind (images, audio, other), chosen by extension on import
// and kept by folder after: a file is in the section its folder names, whatever its extension
// beside every asset sits its provenance, "<asset path>.json": { version, kind: "provenance", source, from, at, ... }
// source is imported, drawn or generated; a generated one also keeps workflow, seed, models and settings, so it can be
// made again, varied or traced; a provenance file is never an asset itself
// an imported name is lowercased, its spaces and odd characters made "-", and given "-<n>" before its extension when taken
// a project file names an asset by its path, as any string value equal to it at any depth: usersOf finds them and
// moveRefs rewrites them, so a rename or a move keeps every user; nothing here reads or writes
// sections are folders so a shared library of assets, kept outside one game, can later hold the same sections

export const SECTIONS = [
  { id: "images", label: "images", about: "images are the game's pictures: tiles, sprite parts, sheets - each with where it came from",
    exts: ["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp"] },
  { id: "audio", label: "audio", about: "audio is the game's sound: music, effects, voices - each with where it came from",
    exts: ["wav", "ogg", "mp3", "flac", "m4a", "aac", "opus"] },
  { id: "other", label: "other", about: "every other asset the game keeps: fonts, data, anything without a section of its own", exts: [] },
];

// a file name's extension, lowercased, or ""
const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? "").toLowerCase();

// the section an imported file goes to, by its extension
export function sectionOf(name) {
  const ext = extOf(name);
  return (SECTIONS.find((s) => s.exts.includes(ext)) ?? SECTIONS.at(-1)).id;
}

// whether a project path is an asset (never its provenance)
export function isAsset(path) {
  return typeof path === "string" && /^assets\/[a-z]+\/.+/.test(path) && !path.endsWith(".json");
}

// the provenance file beside an asset
export function provenanceOf(path) {
  return path + ".json";
}

// where an imported file goes: its section's folder, its name cleaned, the first free one
export function assetPath(section, file, taken) {
  const ext = extOf(file);
  const base = (ext ? file.slice(0, -ext.length - 1) : file).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "asset";
  const dot = ext ? "." + ext : "";
  const used = new Set(taken);
  if (!used.has(`assets/${section}/${base}${dot}`)) return `assets/${section}/${base}${dot}`;
  for (let n = 1; ; n++) if (!used.has(`assets/${section}/${base}-${n}${dot}`)) return `assets/${section}/${base}-${n}${dot}`;
}

// whether a json value names a path anywhere in it
function names(v, path) {
  if (v === path) return true;
  if (Array.isArray(v)) return v.some((x) => names(x, path));
  if (v && typeof v === "object") return Object.values(v).some((x) => names(x, path));
  return false;
}

// a json value with every string equal to from made to
function swap(v, from, to) {
  if (v === from) return to;
  if (Array.isArray(v)) return v.map((x) => swap(x, from, to));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x, from, to)]));
  return v;
}

// the project files that name an asset, files a Map of path -> json -> [path]
export function usersOf(asset, files) {
  return [...files].filter(([p, d]) => p !== provenanceOf(asset) && names(d, asset)).map(([p]) => p).sort();
}

// every file naming from, rewritten to name to -> [{ path, data }]
export function moveRefs(from, to, files) {
  return usersOf(from, files).map((path) => ({ path, data: swap(files.get(path), from, to) }));
}