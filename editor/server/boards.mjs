// CONTRACT: openBoards(project) -> { list(), get(id), put(id, meta, html?), saveHtml(id, html, origin?), purge(ids),
//   library(), putLibrary(entry), deleteLibrary(ids), pathOf(id), first() }
// boards is the project's set of boards: every patchbay the studio shelves (one per level, one for the whole game, any mix)
// owns board ids, the board index, board files, thumbnails,
//   the project library and moving a single legacy board.html into the set

// INVARIANTS
// a board is a patchbay file at boards/<id>.html
// boards.json holds what the shelf shows: { version, boards: [{ id, title, kind, order, created,
//   updated, deletedAt, parent }] }
// a child board (the board inside a window on another board) names its parent and has the id <parent>--child-<n>
// ids made from titles never hold "--", so the marker is unambiguous. purging a board purges its children, at any depth
// ids are lowercase slugs (a-z, 0-9, dashes), stable once made; titles change freely
// thumbnails are working memory, not project data: .inercia/thumbs/<id>.txt, never committed
// a trashed board keeps its file until purged; purging removes the file, its thumbnail and its index entry
// the library (authored components and nodes the shelf keeps) is project data: library.json { version, entries: [...] }
// a project with a board.html and no index gets it moved to boards/main.html, titled "main"; nothing is lost

import fs from "node:fs";
import path from "node:path";

const INDEX = "boards.json";
const LIBRARY = "library.json";

// a valid board id, or a thrown TypeError
export function boardId(id) {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new TypeError("a board id is a lowercase slug: " + id);
  return id;
}

// the board set of an open project store
export function openBoards(project) {
  const thumbs = path.join(project.dir, ".inercia", "thumbs");
  fs.mkdirSync(thumbs, { recursive: true });

  // the parsed json of a project file, or fallback
  const readJson = (file, fallback) => {
    const r = project.read(file);
    if (!r) return fallback;
    try { return JSON.parse(r.bytes.toString("utf8")); } catch { return fallback; }
  };

  // write a project json file
  const writeJson = (file, value, origin) => project.write(file, JSON.stringify(value, null, 2) + "\n", { origin });

  // the index's board list
  const index = () => readJson(INDEX, { version: 1, boards: [] }).boards ?? [];

  // the project path of a board file
  const pathOf = (id) => "boards/" + boardId(id) + ".html";

  // a legacy single board moves into the set once
  if (!project.read(INDEX) && project.read("board.html")) {
    const html = project.read("board.html").bytes;
    project.write(pathOf("main"), html, { origin: "migrate" });
    const t = new Date().toISOString();
    writeJson(INDEX, { version: 1, boards: [{ id: "main", title: "main", kind: "draft", order: 0, created: t, updated: t, deletedAt: null }] }, "migrate");
    project.remove("board.html", { origin: "migrate" });
  }

  // the thumbnail of a board, or ""
  const thumbOf = (id) => { try { return fs.readFileSync(path.join(thumbs, id + ".txt"), "utf8"); } catch { return ""; } };

  // every board's shelf record, without html
  function list() {
    return index().map((b) => ({ ...b, thumb: thumbOf(b.id), hasFile: !!project.read(pathOf(b.id)) }));
  }

  // one board with its html, or null
  function get(id) {
    const meta = index().find((b) => b.id === boardId(id));
    if (!meta) return null;
    const r = project.read(pathOf(id));
    return { ...meta, thumb: thumbOf(id), html: r ? r.bytes.toString("utf8") : null };
  }

  // create or update a board's record, and its html when given
  function put(id, meta, html, origin = null) {
    boardId(id);

    const boards = index();
    const at = boards.findIndex((b) => b.id === id);
    const clean = {
      id,
      title: String(meta.title ?? "untitled board").slice(0, 200),
      kind: meta.kind ?? "draft",
      order: Number.isFinite(meta.order) ? meta.order : boards.length,
      created: meta.created ?? new Date().toISOString(),
      updated: meta.updated ?? new Date().toISOString(),
      deletedAt: meta.deletedAt ?? null,
      parent: meta.parent !== undefined ? (meta.parent && boardId(meta.parent)) : (boards[at]?.parent ?? null),
    };

    if (typeof meta.thumb === "string") fs.writeFileSync(path.join(thumbs, id + ".txt"), meta.thumb);
    if (html != null) project.write(pathOf(id), html, { origin });
    if (at >= 0) boards[at] = clean; else boards.push(clean);

    writeJson(INDEX, { version: 1, boards }, origin);

    return clean;
  }

  // replace a board's html only (autosave); a board missing from the index is added
  function saveHtml(id, html, origin = null) {
    if (!index().some((b) => b.id === boardId(id))) return put(id, { title: id }, html, origin);
    const r = project.write(pathOf(id), html, { origin });
    return r;
  }

  // delete boards for good
  function purge(ids, origin = null) {
    const drop = new Set(ids.map(boardId));

    // children go with their parent
    for (const b of index()) if ([...drop].some((id) => b.id.startsWith(id + "--"))) drop.add(b.id);

    for (const id of drop) {
      project.remove(pathOf(id), { origin });
      fs.rmSync(path.join(thumbs, id + ".txt"), { force: true });
    }

    writeJson(INDEX, { version: 1, boards: index().filter((b) => !drop.has(b.id)) }, origin);
  }

  // the first board not in the trash, by shelf order, or null
  function first() {
    return index().filter((b) => !b.deletedAt).sort((a, b) => a.order - b.order)[0] ?? null;
  }

  // the project library's entries
  const library = () => readJson(LIBRARY, { version: 1, entries: [] }).entries ?? [];

  // add or replace a library entry
  function putLibrary(entry, origin = null) {
    if (!entry || typeof entry.id !== "string") throw new TypeError("a library entry needs an id");
    const entries = library().filter((e) => e.id !== entry.id);
    entries.push(entry);
    writeJson(LIBRARY, { version: 1, entries }, origin);
    return entry;
  }

  // remove library entries
  function deleteLibrary(ids, origin = null) {
    const drop = new Set(ids);
    writeJson(LIBRARY, { version: 1, entries: library().filter((e) => !drop.has(e.id)) }, origin);
  }

  return { list, get, put, saveHtml, purge, first, library, putLibrary, deleteLibrary, pathOf };
}