// CONTRACT: bind(ctx) -> void; parseRef(text) -> { path, keys } | null; getAt(obj, keys) -> value;
//   setAt(obj, keys, value) -> obj
// value is the project-value node's logic: one key of one project json file, read and written through the session
// owns the "file.json#a.b" reference, reading the key on every change and writing it on every received value

// INVARIANTS
// the file is the truth: the node keeps only what it last read, and a received value is written into the file, never held
// a reference without "#" names the whole file; numeric keys index arrays
// a change to the key from anywhere (the board, another tool, a text editor) is output by the node
// its own write is not echoed
// rebinding (a new reference typed in) drops the old subscription first

import { session } from "editor/session.js";

// split "file.json#a.b.0" into a path and keys
export function parseRef(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  const [path, key = ""] = t.split("#");
  if (!path) return null;
  return { path, keys: key ? key.split(".").filter(Boolean) : [] };
}

// the value at a key path, or undefined
export function getAt(obj, keys) {
  return keys.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

// a copy of obj with value set at a key path, creating objects on the way
export function setAt(obj, keys, value) {
  if (!keys.length) return value;
  const [k, ...rest] = keys;
  const base = obj && typeof obj === "object" ? (Array.isArray(obj) ? [...obj] : { ...obj }) : /^\d+$/.test(k) ? [] : {};
  base[k] = setAt(base[k], rest, value);
  return base;
}

// bind a node to the reference in its value
export function bind(ctx) {
  ctx.mem.off?.();
  ctx.mem.off = null;
  ctx.mem.set = null;

  const ref = parseRef(ctx.value);
  if (!ref) return;

  const file = session.file(ref.path);

  let json = null;

  ctx.mem.off = file.subscribe((text) => {
    try { json = text == null ? null : JSON.parse(text); } catch { ctx.flashError("not json", ref.path); return; }
    const v = getAt(json, ref.keys);
    if (JSON.stringify(v) === JSON.stringify(ctx.mem.current)) return;
    ctx.mem.current = v;
    if (v !== undefined) ctx.output(v);
  });
  ctx.mem.set = (v) => {
    let value = v;
    if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) value = Number(v);
    ctx.mem.current = value;
    json = setAt(json, ref.keys, value);
    return file.write(json);
  };
}