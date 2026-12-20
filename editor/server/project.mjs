// CONTRACT: openProject(dir) -> { dir, list, read, write, remove, readBoard, writeBoard, journal, watch, close }
// project is the game's authored data on disk: plain files under one folder, the only source of truth the studio edits
// owns path safety, versions, atomic writes, the change journal and conflict copies

// INVARIANTS
// paths are project-relative with forward slashes
// absolute paths, empty or dot segments ("..", ".git", ".inercia") are refused
// a version is the first 16 hex digits of a file's sha-256, so equal bytes are the same version wherever they came from
// write(path, bytes, { base }) succeeds only when base names the current version:
//   null means "must not exist", "*" overwrites anything
// a refused write is never lost: its bytes land in .inercia/conflicts/ and the error carries
//   that path and the current version
// writes are atomic: bytes go to a temp file in .inercia/tmp, are synced, then renamed over the target
// every accepted write and removal appends one line to .inercia/journal.jsonl: { t, path, version, previous, origin }
// the board (board.html) is a file like any other, but readBoard/writeBoard skip the version check:
//   one page owns the board at a time

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const BOARD = "board.html";

// the version of some bytes
export function versionOf(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

// a validated project-relative path, or a thrown TypeError
export function cleanPath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 512) throw new TypeError("a project path is a non-empty string");
  if (p.startsWith("/") || p.includes("\\") || /^[a-zA-Z]:/.test(p)) throw new TypeError("a project path is relative: " + p);
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s.startsWith("."))) throw new TypeError("a project path has no empty or dot segments: " + p);
  return parts.join("/");
}

// a write whose base is stale; carries where the refused bytes were kept
export class ConflictError extends Error {
  constructor(file, current, savedAs) {
    super(`${file} changed since this edit began (now ${current ?? "absent"})`);
    this.name = "ConflictError";
    this.path = file;
    this.current = current;
    this.savedAs = savedAs;
  }
}

// open a project folder, creating it if needed
export function openProject(dir) {
  const root = path.resolve(dir);
  const meta = path.join(root, ".inercia");
  fs.mkdirSync(path.join(meta, "tmp"), { recursive: true });
  const watchers = new Set();

  let watcher = null;

  // the bytes we wrote last per path, so the watcher can tell our writes from outside edits
  const ours = new Map();

  // the absolute location of a project path
  const where = (p) => path.join(root, ...cleanPath(p).split("/"));

  // the current bytes and version of a path, or null when absent
  function read(p) {
    let bytes;
    try { bytes = fs.readFileSync(where(p)); } catch (e) { if (e.code === "ENOENT" || e.code === "EISDIR") return null; throw e; }
    return { bytes, version: versionOf(bytes) };
  }

  // every file in the project, skipping dot folders
  function list() {
    const out = [];

    // walk one folder
    const walk = (abs, rel) => {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;

        const r = rel ? rel + "/" + entry.name : entry.name;

        if (entry.isDirectory()) walk(path.join(abs, entry.name), r);
        else if (entry.isFile()) {
          const bytes = fs.readFileSync(path.join(abs, entry.name));
          out.push({ path: r, version: versionOf(bytes), size: bytes.length });
        }
      }
    };
    walk(root, "");

    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  // append one journal line
  function note(entry) {
    fs.appendFileSync(path.join(meta, "journal.jsonl"), JSON.stringify({ t: Date.now(), ...entry }) + "\n");
  }

  // write bytes atomically
  function put(abs, bytes) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = path.join(meta, "tmp", crypto.randomBytes(6).toString("hex"));
    const fd = fs.openSync(tmp, "w");
    try { fs.writeSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, abs);
  }

  // keep refused bytes where nothing overwrites them
  function keepConflict(p, bytes) {
    const name = new Date().toISOString().replace(/[:.]/g, "-") + "-" + p.replace(/\//g, "__");
    const at = path.join(meta, "conflicts", name);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, bytes);
    return ".inercia/conflicts/" + name;
  }

  // write a file when base matches its current version
  function write(p, bytes, { base = "*", origin = null } = {}) {
    const file = cleanPath(p);
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const now = read(file);
    const current = now ? now.version : null;
    if (base !== "*" && base !== current) throw new ConflictError(file, current, keepConflict(file, data));

    const version = versionOf(data);
    if (version === current) return { path: file, version, changed: false };

    ours.set(file, version);
    put(where(file), data);
    note({ path: file, version, previous: current, origin });
    emit({ path: file, version, origin });

    return { path: file, version, changed: true };
  }

  // remove a file when base matches its current version
  function remove(p, { base = "*", origin = null } = {}) {
    const file = cleanPath(p);
    const now = read(file);
    if (!now) return { path: file, version: null, changed: false };
    if (base !== "*" && base !== now.version) throw new ConflictError(file, now.version, keepConflict(file, now.bytes));

    ours.set(file, null);
    fs.rmSync(where(file));
    note({ path: file, version: null, previous: now.version, origin });
    emit({ path: file, version: null, origin });

    return { path: file, version: null, changed: true };
  }

  // the board's html, or null when the project has none yet
  function readBoard() {
    const r = read(BOARD);
    return r ? r.bytes.toString("utf8") : null;
  }

  // replace the board
  function writeBoard(html, { origin = null } = {}) {
    return write(BOARD, Buffer.from(html, "utf8"), { base: "*", origin });
  }

  // the last n journal entries, newest first
  function journal(n = 50) {
    let text;
    try { text = fs.readFileSync(path.join(meta, "journal.jsonl"), "utf8"); } catch { return []; }
    return text.trim().split("\n").filter(Boolean).slice(-n).reverse().map((l) => JSON.parse(l));
  }

  // tell listeners about a change
  function emit(change) {
    for (const fn of watchers) fn(change);
  }

  // listen for changes, ours and outside edits alike; returns an unsubscribe
  function watch(fn) {
    watchers.add(fn);

    if (!watcher) {
      // outside edits (an editor, git checkout) arrive through the file system; our own writes were already announced
      watcher = fs.watch(root, { recursive: true }, (event, name) => {
        if (!name) return;

        const rel = name.split(path.sep).join("/");
        if (rel.split("/").some((s) => s.startsWith("."))) return;

        let file;

        try { file = cleanPath(rel); } catch { return; }
        try { if (fs.statSync(where(file)).isDirectory()) return; } catch {}

        const now = read(file);
        const version = now ? now.version : null;
        if (ours.get(file) === version) return;

        ours.set(file, version);
        emit({ path: file, version, origin: "disk" });
      });
    }

    return () => watchers.delete(fn);
  }

  // stop watching
  function close() {
    watcher?.close();
    watcher = null;
    watchers.clear();
  }

  return { dir: root, list, read, write, remove, readBoard, writeBoard, journal, watch, close };
}