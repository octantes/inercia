// the aligner is the house style as code: trailing comments aligned per run, manifests in rows,
// never two blank lines in a row, an empty line before a comment after code and between kinds of statement, no final newline
// node tests/unit/aligner.mjs <files> fixes them in place; tests/unit/tmplate.test.mjs fails any file it would change
import { readFileSync, writeFileSync } from "node:fs";

// per line: where a trailing // comment starts, or -1, and whether it starts inside a string, template or comment
export function scan(text) {
  const lines = text.split("\n");
  const out = [];
  const stack = [];               // template nesting: braces depth when a ${ opened

  let state = "code";             // code | template | block
  let braces = 0;

  for (const line of lines) {
    const startsInside = state !== "code";

    let comment = -1;
    let i = 0, prevSig = "";

    while (i < line.length) {
      const c = line[i], d = line[i + 1];

      if (state === "block") { if (c === "*" && d === "/") { state = "code"; i += 2; continue; } i++; continue; }

      if (state === "template") {
        if (c === "\\") { i += 2; continue; }
        if (c === "`") { state = stack.length && stack.at(-1).inCode ? "code" : "code"; i++; prevSig = "`"; continue; }
        if (c === "$" && d === "{") { stack.push({ braces }); braces++; state = "code"; i += 2; continue; }

        i++; continue;
      }

      // code
      if (c === "/" && d === "/") { comment = i; break; }
      if (c === "/" && d === "*") { state = "block"; i += 2; continue; }

      if (c === "'" || c === '"') {
        let j = i + 1;

        while (j < line.length && line[j] !== c) { if (line[j] === "\\") j++; j++; }

        i = j + 1; prevSig = c; continue;
      }

      if (c === "`") { state = "template"; i++; continue; }
      if (c === "{") { braces++; i++; prevSig = c; continue; }

      if (c === "}") {
        if (stack.length && stack.at(-1).braces === braces - 1) { stack.pop(); braces--; state = "template"; i++; continue; }
        braces--; i++; prevSig = c; continue;
      }

      if (c === "/") {
        // a regex starts where an operand cannot end
        const before = line.slice(0, i).trimEnd();
        const last = before.at(-1) ?? "";

        if (!last || "(,=:[!&|?{};+-*%<>~^".includes(last) || /\b(return|typeof|case|of|in)$/.test(before)) {
          let j = i + 1, cls = false;

          while (j < line.length) {
            if (line[j] === "\\") { j += 2; continue; }
            if (line[j] === "[") cls = true; else if (line[j] === "]") cls = false;
            else if (line[j] === "/" && !cls) break;

            j++;
          }

          i = j + 1; continue;
        }
      }

      if (!/\s/.test(c)) prevSig = c;

      i++;
    }

    out.push({ line, comment, startsInside });
  }

  return out;
}

const WIDE = 98;         // widest code that still aligns its comment with the run
export const EDGE = 125; // the last column a comment may reach

// whether a line ending in { opens a code block rather than an object literal
export function opensBlock(code) {
  const t = code.trimEnd();
  if (/^\s*(\} )?(else|try|do|finally)\b/.test(t) || /^\s*(\} )?(if|for|while|switch|catch)\b/.test(t)) return true;
  if (/=>\s*\{$/.test(t) || /^\s*(export )?(async )?function\b/.test(t) || /^\s*class\b/.test(t)) return true;
  if (/^\s*(get |set |static |async )?[\w$]+\s*\([^)]*\)\s*\{$/.test(t)) return true;

  return /\)\s*\{$/.test(t) && !/[=:(,]\s*\{$/.test(t);
}

// align trailing comments in runs of same-indented lines; a line opening a block aligns with the keys inside it
export function alignComments(text) {
  const info = scan(text);
  const lines = info.map((x) => x.line);
  const indentOf = (l) => l.match(/^\s*/)[0].length;

  // a run: consecutive code lines of one indent, not starting inside a string or comment, not pure comment lines
  const usable = (k) => info[k] && info[k].line.trim() !== "" && !info[k].startsInside && !info[k].line.trim().startsWith("//");
  const commented = (k) => {
    const { line, comment } = info[k];
    return comment > 0 && line.slice(0, comment).trim() !== "" && line[comment - 1] === " " && (line[comment + 2] === " " || comment + 2 === line.length);
  };
  const codeOf = (k) => info[k].line.slice(0, info[k].comment).trimEnd();

  // whether line k sits directly inside an object or array literal, not a code block
  const inLiteral = (k, indent) => {
    let o = k - 1;
    while (o >= 0 && (info[o].line.trim() === "" || info[o].startsInside || indentOf(info[o].line) >= indent)) o--;
    if (o < 0) return false;

    const code = (info[o].comment > 0 ? info[o].line.slice(0, info[o].comment) : info[o].line).trimEnd();
    if (code.endsWith("[")) return true;
    if (!code.endsWith("{")) return false;

    return !opensBlock(code);
  };
  const runs = [], runOf = new Map();
  const taken = new Set();            // lines already in a run; deeper lines inside a run get runs of their own

  let i = 0;

  while (i < info.length) {
    if (!usable(i) || taken.has(i)) { i++; continue; }

    const indent = indentOf(info[i].line);

    let j = i;

    const run = { first: i, indent, lines: [], all: [] };

    if (inLiteral(i, indent)) {
      // inside an object or array literal one column holds for the whole literal at this indent:
      // the run goes on over blank lines, comments and multi-line members, until the literal closes
      for (let k = i + 1; k < info.length; k++) {
        const l = info[k].line;

        if (info[k].startsInside || l.trim() === "" || l.trim().startsWith("//") || indentOf(l) > indent) continue;
        if (indentOf(l) < indent) break;

        j = k;
      }
      for (let k = i; k <= j; k++) {
        if (!usable(k) || indentOf(info[k].line) !== indent) continue;

        run.all.push(k);

        if (commented(k)) { run.lines.push(k); runOf.set(k, run); }
      }
    } else {
      // blocks in one scope share a column: the run goes on over blank lines, heading comments and statements
      // that wrap deeper, and stops where the scope changes (a line opening a code block) or the body ends
      const opens = (k) => opensBlock((info[k].comment > 0 ? info[k].line.slice(0, info[k].comment) : info[k].line).trimEnd());

      if (!opens(i)) {
        for (let k = i + 1; k < info.length; k++) {
          const l = info[k].line;

          if (info[k].startsInside || l.trim() === "" || l.trim().startsWith("//") || indentOf(l) > indent) continue;
          if (indentOf(l) < indent || opens(k) || /^[}\])]/.test(l.trim())) break;

          j = k;
        }
      }

      for (let k = i; k <= j; k++) {
        if (!usable(k) || indentOf(info[k].line) !== indent) continue;

        run.all.push(k);

        if (commented(k)) { run.lines.push(k); runOf.set(k, run); }
      }
    }

    for (const k of run.all) taken.add(k);

    runs.push(run);

    i++;
  }

  // the line that opens a block (`const state = { // ...`) takes the column of the keys inside it, not of its neighbours
  for (const run of runs) {
    const k = run.first - 1;

    if (!run.lines.length || !usable(k) || !commented(k) || indentOf(info[k].line) >= run.indent || !/[{[(]$/.test(codeOf(k))) continue;

    const from = runOf.get(k);

    if (from) from.lines = from.lines.filter((x) => x !== k);

    run.lines.unshift(k);
    runOf.set(k, run);
  }

  // a block's comments start one space past its longest line, commented or not; code wider than WIDE never sets it,
  // and when that column would push a comment past EDGE, the commented lines alone set it
  const lengthOf = (k) => (info[k].comment > 0 && commented(k) ? codeOf(k) : info[k].line.trimEnd()).length;
  const fits = (ks) => ks.filter((k) => lengthOf(k) <= WIDE);
  const commentLength = (k) => info[k].line.length - info[k].comment;
  const widest = (ks) => Math.max(0, ...fits(ks).map(lengthOf));
  const overflows = (ks, width) => ks.some((k) => lengthOf(k) <= WIDE && width + 1 + commentLength(k) > EDGE);

  // the column for some lines: past all of them, else past the commented ones, else null when even that overflows
  const columnOf = (all, commented) => {
    const width = widest([...all, ...commented]);
    if (!overflows(commented, width)) return width;

    const tight = widest(commented);

    return overflows(commented, tight) ? null : tight;
  };
  const place = (commented, width) => {
    for (const k of commented) {
      const pad = lengthOf(k) <= WIDE ? width - codeOf(k).length + 1 : 1;
      lines[k] = codeOf(k) + " ".repeat(Math.max(1, pad)) + info[k].line.slice(info[k].comment);
    }
  };

  // the blank- or heading-separated blocks of a run
  const blocksOf = (run) => {
    const blocks = [];

    for (const k of run.all) {
      const last = blocks.at(-1);
      if (last && !info.slice(last.at(-1) + 1, k).some((x) => x.line.trim() === "" || x.line.trim().startsWith("//"))) last.push(k);
      else blocks.push([k]);
    }

    return blocks;
  };

  for (const run of runs) {
    if (run.lines.length < 1 || run.lines.length + run.all.length < 3) continue;

    // only blocks that carry comments set the shared column
    const blocks = blocksOf(run);
    const near = blocks.filter((b) => b.some((k) => run.lines.includes(k))).flat();
    const shared = widest([...near, ...run.lines]);
    const width = overflows(run.lines, shared) ? null : shared;

    if (width !== null) {
      if (run.lines.length < 2 && width === widest(run.lines)) continue; // a lone comment stays put

      place(run.lines, width);

      continue;
    }

    // the shared column does not fit: each block of the run takes its own
    for (const block of blocks) {
      const commented = block.filter((k) => run.lines.includes(k));

      if (!commented.length) continue;

      const own = columnOf(block, commented) ?? widest(commented);

      place(commented, own);
    }
  }

  return lines.join("\n");
}

// collapse two or more blank lines into one, outside strings, templates and block comments
export function collapseBlanks(text) {
  const out = [];

  let blank = false;                                 // whether the last kept line was a blank line in code

  for (const { line, startsInside } of scan(text)) {
    const empty = line.trim() === "" && !startsInside;

    if (empty && blank) continue;

    blank = empty;

    out.push(line);
  }

  return out.join("\n");
}

// a comment line never follows code directly: an empty line comes first, unless the line above opens a block or is a comment
export function spaceComments(text) {
  const out = [];

  let prev = null; // the last line kept, with its scan state

  for (const row of scan(text)) {
    const t = row.line.trim();

    if (t.startsWith("//") && !row.startsInside && prev && !prev.startsInside) {
      const above = prev.line.trim();
      const code = (prev.comment > 0 ? prev.line.slice(0, prev.comment) : prev.line).trimEnd();

      if (above !== "" && !above.startsWith("//") && !/[{[(]$/.test(code)) out.push("");
    }

    out.push(row.line);

    prev = row;
  }

  return out.join("\n");
}

// what a statement is, by its first line: a change of kind starts a new block
export function statementKind(code) {
  const t = code.trim();
  if (/^(export\s+)?(import|export)\b/.test(t) && !/^export\s+(const|let|var|function|async|class|default)\b/.test(t)) return "module";

  const decl = t.match(/^(?:export\s+)?(const|let|var)\s/);
  if (decl) return decl[1] === "var" ? "let" : decl[1];
  if (/^(export\s+)?(default\s+)?(async\s+)?function\b|^(export\s+)?class\b/.test(t)) return "function";
  if (/^(if|for|while|switch|try|do)\b/.test(t)) return "control";
  if (/^(return|throw|break|continue)\b/.test(t)) return "exit";
  if (/^(case\b|default:)/.test(t)) return "case";
  if (/^(\+\+|--)/.test(t) || /^[\w$.\]\["'?!]+?(\s*([-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?!=)|\+\+|--)/.test(t)) return "assign";

  return "call";
}

// statements split by what they work on: in a long stretch a new block starts where the subject changes - a declaration
// after other work, a conditional, a loop or an exit - while an assignment or call stays with the block that declared or
// touched the name it works on; let and const split in any stretch, a factory's `options ??= {}` always stands alone,
// a conditional, loop or try over several lines stands apart unless it only throws or returns, a check of what was just
// declared stays with it, and bodies of fewer than three statements are left as they are
export function spaceStatements(text) {
  const LONG = 7; // lines a stretch needs before its kinds split; let and const split always

  const rows = scan(text);
  const indentOf = (l) => l.match(/^ */)[0].length;
  const codeOf = (r) => (r.comment > 0 ? r.line.slice(0, r.comment) : r.line).trimEnd();
  const blank = (r) => r.line.trim() === "" || r.line.trim().startsWith("//");
  const continues = (t) => /^([}\])]|\.(?!\.)|\?|:|&&|\|\||\+|-(?!-)|\*|\/(?!\/)|else\b|catch\b|finally\b|while\b.*;$)/.test(t);

  // statement starts and the body each belongs to
  const starts = [], parentOf = new Map(), count = new Map();

  rows.forEach((row, i) => {
    if (row.startsInside || blank(row) || continues(row.line.trim())) return;

    const d = indentOf(row.line);

    let p = i - 1;
    while (p >= 0 && (rows[p].startsInside || rows[p].line.trim() === "" || indentOf(rows[p].line) >= d)) p--;

    if (p >= 0) {
      const opener = codeOf(rows[p]);
      if (!opener.endsWith("{") || !opensBlock(opener)) return; // inside a literal, a call or a wrapped expression
    } else if (d !== 0) return;

    // the line before must end a statement at this indent, or this one is a continuation
    let q = i - 1;
    while (q >= 0 && (rows[q].startsInside || indentOf(rows[q].line) > d) && rows[q].line.trim() !== "") q--;
    if (q > p && q >= 0 && !blank(rows[q]) && !/[;}]$|\)$/.test(codeOf(rows[q])) && !opensBlock(codeOf(rows[q]))) return;

    starts.push(i);
    parentOf.set(i, p);
    count.set(p, (count.get(p) ?? 0) + 1);
  });
  const startSet = new Set(starts);
  const insert = new Set();

  // names a statement declares, or the name it works on
  const depth0 = (t) => { let out = "",
    depth = 0; for (const c of t) { if ("([{".includes(c)) depth++; if (depth === 0) out += c; if (")]}".includes(c)) depth--; } return out; };
  const namesOf = (code) => {
    const t = code.trim();
    const decl = t.match(/^(?:export\s+)?(?:const|let|var)\s+(.*)$/);

    if (decl) {
      const names = [...depth0(decl[1]).matchAll(/(?:^|,)\s*([\w$]+)\s*=(?!=)/g)].map((m) => m[1]);
      const pattern = decl[1].match(/^([{[][^=]*[}\]])\s*=/);
      if (pattern) names.push(...(pattern[1].match(/[\w$]+/g) ?? []));
      return names;
    }

    const subject = t.match(/^(?:await\s+|\+\+|--)?([\w$]+)/);

    return subject ? [subject[1]] : [];
  };
  const mentions = (code, names) => names.some((n) => new RegExp("(?<![\\w$.])" + n.replace(/\$/g, "\\$") + "(?![\\w$])").test(code));
  const block = new Map(); // parent -> names the current block declared or touched

  // an if that only throws, returns, continues or breaks, on one line or as `if (...) {` / `throw ...;` / `}`
  const checkOf = (i) => {
    const line = codeOf(rows[i]).trim();
    if (!/^if\b/.test(line)) return null;
    if (/\b(throw|return|continue|break)\b/.test(line) && /[;}]$/.test(line)) return line;

    const d = indentOf(rows[i].line);

    if (line.endsWith("{") && rows[i + 2] && /^(throw|return|continue|break)\b/.test(rows[i + 1].line.trim())
      && rows[i + 2].line === " ".repeat(d) + "}") return line;

    return null;
  };

  for (const i of starts) {
    const parent = parentOf.get(i);

    // the line before, if it is the statement before in the same body
    let k = i - 1;

    const level = indentOf(rows[i].line);
    const breaks = (x) => blank(rows[x]) && !rows[x].startsInside && (x + 1 === i || indentOf(rows[x + 1].line) <= level); // an empty line or heading at this level
    while (k > parent && !breaks(k) && !(startSet.has(k) && parentOf.get(k) === parent)) k--;

    const follows = k >= 0 && startSet.has(k) && parentOf.get(k) === parent;
    if (!follows) block.set(parent, namesOf(codeOf(rows[i])));

    // a factory's `options ??= {}` stands alone
    if (follows && /^[\w$]+ \?\?= \{\};$/.test(codeOf(rows[k]).trim()) && starts.find((s) => parentOf.get(s) === parent) === k) {
      insert.add(i);
      block.set(parent, namesOf(codeOf(rows[i])));
      continue;
    }

    if ((count.get(parent) ?? 0) < 3) continue;

    // a conditional, loop or try spanning several lines is a block of its own, unless it only throws or returns
    const big = (x) => statementKind(codeOf(rows[x])) === "control" && !checkOf(x) && /\{$/.test(codeOf(rows[x]));

    if (follows && (big(i) || big(k))) {
      insert.add(i);
      block.set(parent, namesOf(codeOf(rows[i])));
      continue;
    }

    const d = indentOf(rows[i].line);

    // the stretch without empty lines this statement sits in, at its indent or deeper
    let top = i, bottom = i;
    while (top > 0 && rows[top - 1].line.trim() !== "" && (rows[top - 1].startsInside || indentOf(rows[top - 1].line) >= d)) top--;
    while (bottom + 1 < rows.length && rows[bottom + 1].line.trim() !== "" && (rows[bottom + 1].startsInside || indentOf(rows[bottom + 1].line) >= d)) bottom++;

    const long = rows.slice(top, bottom + 1).filter((r) => r.startsInside || !r.line.trim().startsWith("//")).length >= LONG; // headings do not count

    if (!follows) continue;

    const code = codeOf(rows[i]);
    const before = statementKind(codeOf(rows[k])), kind = statementKind(code);
    const names = block.get(parent) ?? [];
    const keep = () => block.set(parent, [...names, ...namesOf(code)]);
    const split = () => { insert.add(i); block.set(parent, namesOf(code)); };

    if (before === kind) { keep(); continue; }
    if (["const", "let"].includes(before) && ["const", "let"].includes(kind)) { split(); continue; }

    // a check of what was just declared stays with it
    const check = checkOf(i);
    if (check && ["const", "let"].includes(before) && mentions(check, namesOf(codeOf(rows[k])))) { keep(); continue; }
    if (!long) { keep(); continue; }

    // an assignment or call on a name the block already works with stays in it
    if (["assign", "call"].includes(kind) && !["control", "exit"].includes(before) && mentions(code, names)) { keep(); continue; }
    split();
  }

  return rows.map((r, i) => (insert.has(i) ? "\n" : "") + r.line).join("\n");
}

// the whole house style for one file's text
export function houseStyle(text, path) {
  let out = text.replace(/\s+$/, "");

  if (/\.m?js$/.test(path)) out = alignComments(alignManifests(collapseBlanks(spaceStatements(spaceComments(out)))));
  else if (/\.(md|html|css|json|yml)$/.test(path)) out = out.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n");

  return out;
}

// split an object literal's inside at top-level commas
function splitTop(inner) {
  const parts = [];

  let depth = 0, cur = "", q = null;

  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];

    if (q) { cur += c; if (c === "\\") { cur += inner[++i]; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === "`") { q = c; cur += c; continue; }
    if ("[{(".includes(c)) depth++;
    if ("]})".includes(c)) depth--;
    if (c === "," && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }

    cur += c;
  }

  if (cur.trim()) parts.push(cur.trim());

  return parts;
}

// every manifest in rows: each option entry, each field, each listed name on its own line; top-level keys aligned
export function alignManifests(text) {
  let lines = text.split("\n");

  const start = lines.findIndex((l) => /^defineFactory\(/.test(l));
  if (start < 0) return text;

  const out = lines.slice(0, start);

  for (let i = start; i < lines.length; i++) {
    const l = lines[i];

    // an option entry or the system object on one line: `    key: { a: 1, b: 2 },`
    const entry = l.match(/^(\s{2,4})([\w$]+):\s+\{ (.*?)\s*\}(,?)$/);

    // a top-level list on one line: `  reports: ["a", "b"],`
    const list = l.match(/^(\s{2})([\w$]+):\s+\[(.+)\](,?)$/);

    if (entry && (entry[1] === "    " || entry[2] === "system")) {
      const [, ind, key, body, comma] = entry;
      const fields = splitTop(body);

      out.push(ind + key + ": {", ...fields.map((f, k) => ind + "  " + f.replace(/:\s+/, ": ") + (k < fields.length - 1 ? "," : "")), ind + "}" + comma);
    } else if (list && !/^(name|tier|summary)$/.test(list[2])) {
      const [, ind, key, body, comma] = list;
      const items = splitTop(body);

      out.push(ind + key + ": [", ...items.map((f, k) => ind + "  " + f + (k < items.length - 1 ? "," : "")), ind + "]" + comma);
    } else out.push(l);
  }

  lines = out;

  let i;

  // top-level keys of the manifest: runs of `  key: value` single lines
  const keyRe = /^ {2}([\w$]+):( +)(\S.*)$/;

  i = start;

  while (i < lines.length) {
    if (!keyRe.test(lines[i]) || /[{[]$/.test(lines[i].trimEnd())) { i++; continue; }

    let j = i;
    while (j + 1 < lines.length && keyRe.test(lines[j + 1]) && !/[{[]$/.test(lines[j + 1].trimEnd())) j++;

    if (j > i) {
      const w = Math.max(...lines.slice(i, j + 1).map((l) => l.match(keyRe)[1].length + 1));
      for (let k = i; k <= j; k++) {
        const m = lines[k].match(keyRe);
        lines[k] = "  " + (m[1] + ":").padEnd(w) + " " + m[3];
      }
    }

    i = j + 1;
  }

  return lines.join("\n");
}

// format one file in place; returns whether it changed
export function formatFile(path) {
  const before = readFileSync(path, "utf8");
  const text = houseStyle(before, path);

  if (text !== before) writeFileSync(path, text);

  return text !== before;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()) && process.argv[2]) {
  let changed = 0;

  for (const f of process.argv.slice(2)) if (formatFile(f)) changed++;

  console.log("formatted", changed, "of", process.argv.length - 2);
}