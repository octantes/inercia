// rename is what renaming an instance changes in the rest of the project: every file that names it
// owns the list of places a name is referenced, and applying a rename through the server's file api

// CONTRACT: renames(folder, from, to, files) -> [{ path, data }]; freeName(base, taken) -> string;
//   validName(name) -> boolean; applyRename(folder, from, to) -> Promise<void>; moveAsset(from, to) -> Promise<void>;
//   assetUsers(path) -> Promise<[path]>; readFile(path) -> Promise<{ data, version } | null>;
//   writeFile(path, data, base?) -> Promise<void>; writeBytes(path, bytes, base?) -> Promise<void>

// INVARIANTS
// files is a Map of project path -> parsed json; only changed files are returned, each as its whole new data
// a character is named by extends, a rig's target and a level's placed characters
// a rig is named by extends and a character's rig; a behaviour by behaviours lists and use nodes
// a timeline is named by the timeline nodes of behaviours
// a name is lowercase letters, digits, - and _, starting with a letter or a digit
// applyRename writes the new file, then every file naming the old one, then removes the old one
// each write goes over the version it was read at; a file changed meanwhile stops the rename and is named
// a level moves with the files beside it, levels/<name>.<kind>.json
// a character's own rig, named after it and used by no other, is renamed with it; a shared rig keeps its name
// an asset moves with its provenance, and every json file naming its path follows
// it talks to the server directly, not through a session, so it works from the shelf and from a board alike

// whether a string can name an instance -> boolean
export function validName(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(name);
}

// the first "<base>-<n>" not taken -> string
export function freeName(base, taken) {
  const used = new Set(taken);

  let n = 1;
  while (used.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

// a list with one name swapped, or null when it does not hold it
const swapIn = (list, from, to) => (Array.isArray(list) && list.includes(from) ? list.map((x) => (x === from ? to : x)) : null);

// every file that names folder/from, rewritten to name folder/to -> [{ path, data }]
export function renames(folder, from, to, files) {
  const out = [];

  for (const [path, data] of files) {
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const next = structuredClone(data);

    let changed = false;

    // set one key when it names the old name
    const fix = (obj, key) => { if (obj?.[key] === from) { obj[key] = to; changed = true; } };

    // swap the old name inside one list
    const fixList = (obj, key) => { const l = swapIn(obj?.[key], from, to); if (l) { obj[key] = l; changed = true; } };

    if (path.startsWith(folder + "/")) fix(next, "extends");

    if (folder === "characters") {
      if (path.startsWith("rigs/")) fix(next, "target");
      if (/^levels\/[\w-]+\.characters\.json$/.test(path)) for (const c of Array.isArray(next.characters) ? next.characters : []) fix(c, "character");
    }

    if (folder === "rigs" && path.startsWith("characters/")) fix(next, "rig");

    if (folder === "behaviours") {
      if (path.startsWith("characters/") || /^levels\/[\w-]+\.json$/.test(path)) fixList(next, "behaviours");
      if (path.startsWith("behaviours/")) for (const n of Array.isArray(next.nodes) ? next.nodes : []) if (n?.type === "use") fix(n.values, "graph");
    }

    if (folder === "timelines" && path.startsWith("behaviours/")) {
      for (const n of Array.isArray(next.nodes) ? next.nodes : []) if (n?.type === "timeline") fix(n.values, "timeline");
    }

    if (changed) out.push({ path, data: next });
  }

  return out;
}

// one project file with its version, or null when absent -> Promise<{ data, version } | null>
export async function readFile(path) {
  const res = await fetch("/api/file?path=" + encodeURIComponent(path), { cache: "no-store" });
  return res.ok ? { data: await res.json().catch(() => null), version: res.headers.get("x-editor-version") } : null;
}

// write one project file over the version it was read at ("null": only when it does not exist); null data removes it
export async function writeFile(path, data, base) {
  const res = await fetch("/api/file?path=" + encodeURIComponent(path), {
    method: data == null ? "DELETE" : "PUT", headers: { "x-editor-base": base ?? "null" }, body: data == null ? undefined : JSON.stringify(data, null, 2) + "\n",
  });
  if (!res.ok) throw new Error(path + ": " + ((await res.json().catch(() => ({}))).error ?? res.status));
}

// rename folder/from to folder/to: the new file, every file naming it rewritten, then the old one gone
export async function applyRename(folder, from, to) {
  if (!validName(to)) throw new Error(`"${to}" is not a name: lowercase letters, digits, - and _`);

  const list = await fetch("/api/files", { cache: "no-store" }).then((r) => r.json());
  const paths = list.files.map((f) => f.path ?? f).filter((p) => p.endsWith(".json") && !p.startsWith("boards") && p !== "library.json");
  if (paths.includes(folder + "/" + to + ".json")) throw new Error(to + " exists already");

  const read = new Map(await Promise.all(paths.map(async (p) => [p, await readFile(p)])));
  const own = read.get(folder + "/" + from + ".json");
  if (!own?.data) throw new Error(from + " does not exist");

  await writeFile(folder + "/" + to + ".json", own.data);

  const files = new Map([...read].filter(([p, f]) => f?.data && p !== folder + "/" + from + ".json").map(([p, f]) => [p, f.data]));

  for (const { path, data } of renames(folder, from, to, files)) await writeFile(path, data, read.get(path).version);

  // a character's own rig, named after it, follows it: the rig it names, under its old name, used by no other character
  const rig = folder === "characters" && own.data.rig === from ? from : null;
  const shared = rig && [...files].some(([p, d]) => /^characters\//.test(p) && d?.rig === rig);

  if (rig && !shared && read.get("rigs/" + rig + ".json")?.data && !read.has("rigs/" + to + ".json")) {
    await writeFile(folder + "/" + from + ".json", null, own.version);
    return applyRename("rigs", rig, to);
  }

  // a level's files beside it move with it
  if (folder === "levels") {
    for (const [p, f] of read) {
      const side = new RegExp("^levels/" + from + "(\\.[a-z]+\\.json)$").exec(p);
      if (!side || !f?.data) continue;
      await writeFile("levels/" + to + side[1], f.data);
      await writeFile(p, null, f.version);
    }
  }

  await writeFile(folder + "/" + from + ".json", null, own.version);
}

// write raw bytes to a project file, only where none is ("null") or over a version
export async function writeBytes(path, bytes, base) {
  const res = await fetch("/api/file?path=" + encodeURIComponent(path), { method: "PUT", headers: { "x-editor-base": base ?? "null" }, body: bytes });
  if (!res.ok) throw new Error(path + ": " + ((await res.json().catch(() => ({}))).error ?? res.status));
}

// every json file of the project but boards and the library, read with its version -> Map path -> { data, version }
async function projectJson() {
  const list = await fetch("/api/files", { cache: "no-store" }).then((r) => r.json());
  const paths = list.files.map((f) => f.path ?? f).filter((p) => p.endsWith(".json") && !p.startsWith("boards") && p !== "library.json");
  return { all: list.files.map((f) => f.path ?? f), read: new Map(await Promise.all(paths.map(async (p) => [p, await readFile(p)]))) };
}

// move an asset and its provenance to another path, every file naming it rewritten
export async function moveAsset(from, to) {
  const { isAsset, provenanceOf, moveRefs } = await import("./assets.js");
  if (!isAsset(to)) throw new Error(`"${to}" is not an asset path`);

  const { all, read } = await projectJson();
  if (all.includes(to)) throw new Error(to + " exists already");

  const res = await fetch("/api/file?path=" + encodeURIComponent(from), { cache: "no-store" });
  if (!res.ok) throw new Error(from + " does not exist");

  const version = res.headers.get("x-editor-version"), bytes = await res.arrayBuffer();
  await writeBytes(to, bytes);

  const prov = read.get(provenanceOf(from));

  if (prov?.data) { await writeFile(provenanceOf(to), prov.data); await writeFile(provenanceOf(from), null, prov.version); }

  const files = new Map([...read].filter(([, f]) => f?.data).map(([p, f]) => [p, f.data]));

  for (const { path, data } of moveRefs(from, to, files)) await writeFile(path, data, read.get(path).version);

  await writeFile(from, null, version);
}

// the files naming an asset -> [path]
export async function assetUsers(path) {
  const { usersOf } = await import("./assets.js");
  const { read } = await projectJson();
  return usersOf(path, new Map([...read].filter(([, f]) => f?.data).map(([p, f]) => [p, f.data])));
}