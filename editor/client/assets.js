// assets is what the editor knows about the game's assets: every file under project/assets/, sorted into sections
// owns the sections, how an imported file is named and placed, its provenance file, and where the project names it

// CONTRACT: sectionOf(name) -> section id; assetPath(section, file, taken) -> "assets/<section>/<name>";
//   isAsset(path) -> boolean; provenanceOf(path) -> path; usersOf(asset, files) -> [path];
//   moveRefs(from, to, files) -> [{ path, data }]; SECTIONS -> the sections, in rail order

// INVARIANTS
// an asset lives at assets/<section>/<path>; the section is images, audio or other
// the extension picks the section on import; from then on the folder decides, whatever the extension
// provenance sits beside its asset as "<asset path>.json": { version, kind: "provenance", source, from, at, ... }
// source is imported, drawn or generated; a generated one also keeps its workflow, seed, models and settings
// a provenance file is never an asset itself
// an imported name is lowercased, odd characters become "-", and a taken one gets "-<n>" before its extension
// a project file names an asset by its path, as any string value equal to it, at any depth
// usersOf finds those values and moveRefs rewrites them, so a move keeps every user
// nothing here reads or writes the disk

export const SECTIONS = [
  { id: "images", label: "images", about: "images are the game's pictures: tiles, sprite parts, sheets - each with where it came from",
    exts: ["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp"] },
  { id: "audio", label: "audio", about: "audio is the game's sound: music, effects, voices - each with where it came from",
    exts: ["wav", "ogg", "mp3", "flac", "m4a", "aac", "opus"] },
  { id: "other", label: "other", about: "every other asset the game keeps: fonts, data, anything without a section of its own", exts: [] },
];

// a file name's extension, lowercased, or ""
const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? "").toLowerCase();

// the section an imported file goes to, by its extension -> section id
export function sectionOf(name) {
  const ext = extOf(name);
  return (SECTIONS.find((s) => s.exts.includes(ext)) ?? SECTIONS.at(-1)).id;
}

// whether a project path is an asset (never its provenance) -> boolean
export function isAsset(path) {
  return typeof path === "string" && /^assets\/[a-z]+\/.+/.test(path) && !path.endsWith(".json");
}

// the provenance file beside an asset -> path
export function provenanceOf(path) {
  return path + ".json";
}

// where an imported file goes: its section's folder, its name cleaned, the first free one -> path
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