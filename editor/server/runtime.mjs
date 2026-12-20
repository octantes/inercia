// CONTRACT: topBlocks(html) -> [{ tag, id, start, end }]; stampOf(html) -> "x.y.z" | null;
//   withRuntime(board, current) -> html
// runtime is how a saved board runs the scavenger runtime the editor ships, not the one it was saved with:
//   a board file carries its own runtime, so without this an update never reaches existing boards
// owns finding a patchbay file's top-level script and style blocks, and swapping the runtime scripts

// INVARIANTS
// only the scripts scavenger's contract freezes as self-contained blocks are swapped:
//   #scv-runtime, #scv-canvas, #scv-studio
//   everything else in the board (its theme #scv-runtime-css, the patchbay, every unit, definition and asset) is
//   the author's and passes through byte for byte
// a block counts only at the top level of the document:
//   text inside a script, style, comment, title or textarea is never read as markup
//   (the studio script holds markup in strings)
// a board stamped newer than the shipped runtime is never downgraded; an unstamped or unparseable board is left alone
// the file on disk is not rewritten here: the page runs the current runtime,
//   and its next save writes the upgraded file from the live document

const RAW = new Set(["script", "style", "title", "textarea"]);
const SWAPPED = ["scv-runtime", "scv-canvas", "scv-studio"];

// every top-level raw-text block (script, style, title, textarea) with its id
export function topBlocks(html) {
  const out = [];
  const low = html.toLowerCase();

  let i = 0;

  while ((i = html.indexOf("<", i)) >= 0) {
    if (html.startsWith("<!--", i)) { const e = html.indexOf("-->", i + 4); if (e < 0) break; i = e + 3; continue; }
    const m = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(i, i + 40));
    if (!m) { i++; continue; }
    const tag = m[1].toLowerCase();

    // the end of the open tag, minding quoted attribute values
    let j = i + m[0].length, q = null;

    for (; j < html.length; j++) {
      const c = html[j];
      if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === ">") break;
    }

    if (j >= html.length) break;
    if (!RAW.has(tag)) { i = j + 1; continue; }

    const close = low.indexOf("</" + tag, j + 1);
    if (close < 0) break;

    const end = low.indexOf(">", close) + 1;
    const id = (/\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html.slice(i, j + 1)) ?? []).slice(1).find((v) => v != null) ?? null;
    out.push({ tag, id, start: i, end });
    i = end;
  }

  return out;
}

// the runtime version a patchbay file was saved with
export function stampOf(html) {
  return (/<html\b[^>]*\bdata-scv-runtime\s*=\s*["']?(\d+\.\d+\.\d+)/i.exec(html) ?? [])[1] ?? null;
}

// compare two x.y.z versions
function compare(a, b) {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let k = 0; k < 3; k++) if (pa[k] !== pb[k]) return pa[k] - pb[k];
  return 0;
}

// a board running the current runtime scripts, everything else untouched
export function withRuntime(board, current) {
  const was = stampOf(board), now = stampOf(current);
  if (!was || !now || compare(was, now) > 0) return board;

  const fresh = new Map();

  for (const b of topBlocks(current)) if (b.tag === "script" && SWAPPED.includes(b.id) && !fresh.has(b.id)) fresh.set(b.id, current.slice(b.start, b.end));

  const swaps = topBlocks(board).filter((b) => b.tag === "script" && fresh.has(b.id));

  let out = board;

  for (const b of swaps.reverse()) out = out.slice(0, b.start) + fresh.get(b.id) + out.slice(b.end);

  return out;
}