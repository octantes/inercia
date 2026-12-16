// docgen is the reference as data: every file's header, every factory's manifest, every method's parameters and return
// read from the code itself and written to docs.json, which the docs page reads; nothing in it is written by hand
// node tests/unit/docgen.mjs writes it; tests/unit/docgen.test.mjs fails when it is stale or a returned value goes unnamed
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SHARED = {                                               // members finishApi gives every factory, documented once
  onReport: { params: "listener", doc: "hear this factory's reports", returns: "() => void" },
};
const OPENERS = { "{": "}", "(": ")", "[": "]" };   // brackets the scanners match

// the source with strings, templates, regexes and comments turned to spaces, so offsets still line up
export function blank(src) {
  let out = "", i = 0, quote = null;

  while (i < src.length) {
    const c = src[i], n = src[i + 1];

    if (quote) {
      if (c === "\\") { out += "  "; i += 2; continue; }
      if (c === quote) quote = null;

      out += c === "\n" ? "\n" : (quote ? " " : c);
      i++;
      continue;
    }

    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") { out += " "; i++; } continue; }

    if (c === "/" && n === "*") {
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { out += src[i] === "\n" ? "\n" : " "; i++; }
      out += "  ";
      i += 2;
      continue;
    }

    if (c === '"' || c === "'" || c === "`") quote = c;

    out += c;
    i++;
  }

  return out;
}

// the offset of the bracket that closes the one at i, in blanked source
function closeOf(b, i) {
  const open = b[i], shut = OPENERS[open];

  let depth = 0;

  for (; i < b.length; i++) {
    if (b[i] === open) depth++;
    else if (b[i] === shut && --depth === 0) return i;
  }

  return -1;
}

// split at commas outside every bracket
function splitTop(text) {
  const parts = [];

  let depth = 0, start = 0;

  for (let i = 0; i < text.length; i++) {
    if ("([{".includes(text[i])) depth++;
    else if (")]}".includes(text[i])) depth--;
    else if (text[i] === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }

  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

// whether a body returns a value at its own level; nested functions and arrow bodies do not count
export function returnsValue(b, from, to) {
  const skip = [];
  const nested = /\bfunction\b[^{]*\{|=>\s*\{/g;

  nested.lastIndex = from + 1;

  for (let m; (m = nested.exec(b)) && m.index < to;) {
    const open = m.index + m[0].length - 1, shut = closeOf(b, open);
    if (shut > 0 && shut < to) { skip.push([open, shut]); nested.lastIndex = shut; }
  }

  const ret = /\breturn\b\s*([^;\s}])/g;

  ret.lastIndex = from;

  for (let m; (m = ret.exec(b)) && m.index < to;) if (!skip.some(([a, z]) => m.index > a && m.index < z)) return true;
  return false;
}

// a comment's text split at its return arrow: { doc, returns }
export function splitDoc(comment) {
  const text = (comment ?? "").replace(/^\s*\/\/\s?/, "").trim();
  const at = text.lastIndexOf(" -> ");

  if (at < 0) return { doc: text, returns: null };
  return { doc: text.slice(0, at).trim(), returns: text.slice(at + 4).trim() };
}

// a named function's declaration: its parameters, comment above, whether it returns a value, and its line
export function declOf(src, b, name) {
  const esc = name.replace(/\$/g, "\\$");
  const fn = new RegExp("(^|\\n)([ \\t]*)(export\\s+)?(async\\s+)?function\\s*\\*?\\s*" + esc + "\\s*\\(").exec(b);
  const arrow = fn ? null : new RegExp("(^|\\n)([ \\t]*)(export\\s+)?const\\s+" + esc + "\\s*=\\s*(async\\s+)?(\\(|[A-Za-z_$][\\w$]*\\s*=>)").exec(b);
  const m = fn ?? arrow;

  if (!m) return null;

  const start = m.index + m[1].length;
  const line = src.slice(0, start).split("\n").length;
  const comment = src.split("\n")[line - 2] ?? "";

  let params, after;

  // the parameter list, in parentheses or a lone arrow parameter
  const paren = b.indexOf("(", start + m[2].length);

  if (fn || b[start + m[0].length - m[1].length - 1] === "(") {
    const shut = closeOf(b, paren);
    params = src.slice(paren + 1, shut);
    after = shut + 1;
  } else {
    params = m[5].replace(/\s*=>$/, "");
    after = start + m[0].length - m[1].length;
  }

  // the body: a block, or the concise expression an arrow returns
  let returns;

  const arrowAt = fn ? -1 : b.indexOf("=>", after - 2);

  if (arrowAt >= 0 && !/^\s*\{/.test(b.slice(arrowAt + 2))) returns = true;
  else {
    const open = b.indexOf("{", after);
    returns = returnsValue(b, open, closeOf(b, open));
  }

  return { line, params: params.replace(/\s+/g, " ").trim(), comment, returnsValue: returns, async: !!m[4] };
}

// the api object literal's entries: name -> { value, comment, line, inline }
export function apiOf(src, b) {
  const at = b.search(/const api = \{/);

  if (at < 0) return new Map();

  const open = b.indexOf("{", at), shut = closeOf(b, open);
  const out = new Map();

  let depth = 0, start = open + 1;

  // one entry, from its first character of code to the comma that ends it
  const take = (from, to) => {
    const lead = b.slice(from, to).search(/\S/);

    if (lead < 0) return;

    const first = from + lead, codeText = b.slice(first, to);
    const m = codeText.match(/^(?:(?:get|async)\s+)?([A-Za-z_$][\w$]*)\s*(:|\(|$)/);

    if (!m) return;

    const line = src.slice(0, first).split("\n").length;
    const lineText = src.split("\n")[line - 1];
    const cut = lineText.indexOf("//", blank(lineText).trimEnd().length); // the trailing comment starts where the code ends
    const comment = cut >= 0 ? lineText.slice(cut) : "";
    const value = m[2] === ":" ? src.slice(first + m[0].length, to).replace(/\/\/[^\n]*/g, "").replace(/\s+/g, " ").trim() : null;

    out.set(m[1], { value, comment, line, method: m[2] === "(", first, to });
  };

  for (let i = open + 1; i < shut; i++) {
    if ("([{".includes(b[i])) depth++;
    else if (")]}".includes(b[i])) depth--;
    else if (b[i] === "," && depth === 0) { take(start, i); start = i + 1; }
  }

  take(start, shut);
  return out;
}

// a file's header: is, owns, contract, returns, invariants, and any other titled block
export function headerOf(src) {
  const lines = src.split("\n");
  const head = [];

  for (const l of lines) {
    if (l.startsWith("//") || l.trim() === "") head.push(l);
    else break;
  }

  // blocks of comment lines, split at empty lines
  const blocks = [];

  let cur = [];

  for (const l of head) {
    if (l.trim() === "") { if (cur.length) blocks.push(cur); cur = []; }
    else cur.push(l.replace(/^\/\/ ?/, ""));
  }

  if (cur.length) blocks.push(cur);

  const out = { is: "", owns: "", contract: "", returns: [], invariants: [], notes: [] };
  const [first = []] = blocks;

  out.is = first[0] ?? "";
  out.owns = (first[1] ?? "").replace(/^owns\s+/, "");

  // a block's continuation lines (indented three spaces) join the line above
  const joined = (block) => block.reduce((acc, l) => {
    if (/^ {2,}/.test(l) && acc.length) acc[acc.length - 1] += " " + l.trim();
    else acc.push(l);

    return acc;
  }, []);

  // a note opens with a title in capitals; the note an untitled block belongs to, if any
  let last = null;

  for (const block of blocks.slice(1)) {
    const rows = joined(block);

    if (rows[0].startsWith("CONTRACT:")) { out.contract = rows[0].slice(9).trim(); last = null; }
    else if (rows[0].startsWith("RETURNS:")) {
      last = null;
      for (const r of rows) {
        const text = r.replace(/^RETURNS:\s*/, ""), at = text.indexOf(" -> ");
        out.returns.push(at < 0 ? { name: text, shape: "" } : { name: text.slice(0, at).trim(), shape: text.slice(at + 4).trim() });
      }
    } else if (rows[0] === "INVARIANTS") { out.invariants = rows.slice(1); last = null; }
    else if (/^[A-Z]{2,}\b/.test(rows[0])) out.notes.push(last = { title: rows[0], lines: rows.slice(1) });
    else if (last) last.lines.push("", ...rows);           // an untitled block goes on under the titled one above it
  }                                                         // any other untitled block is the comment of the code after it

  return out;
}

// the returns a contract names for its functions: name -> shape, from "name(args) -> shape" entries
export function contractReturns(contract) {
  const out = new Map();

  for (const item of contract.split(/;\s*|,\s*(?=[A-Za-z_$][\w$]*\()/)) {
    const m = item.match(/^([A-Za-z_$][\w$]*)\(.*?\)\s*->\s*(.+)$/);
    if (m) out.set(m[1], m[2].trim());
  }

  return out;
}

// the domain a file belongs to: control, systems, or its services folder
function domainOf(path) {
  const [top, mid] = path.split("/");
  return top === "services" ? mid : top;
}

// every exported function a file declares, besides its factory
function exportsOf(src) {
  return [...src.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?\s*|const\s+)([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
}

// one method of a factory's api, from its declaration or its inline entry
function methodOf(name, entry, src, b) {
  if (!entry) return SHARED[name] ? { name, shared: true, ...SHARED[name] } : { name, params: "", doc: "", returns: null };

  const alias = entry.value && /^[A-Za-z_$][\w$]*$/.test(entry.value) ? entry.value : null;
  const decl = entry.value && !alias ? null : declOf(src, b, alias ?? name);

  // inline: the api entry is the declaration and its comment the doc
  if (!decl) {
    const text = src.slice(entry.first, entry.to).replace(/\/\/[^\n]*/g, "");
    const m = entry.method ? text.match(/^[\w$]+\s*\(([^)]*)\)/) : text.match(/:\s*(?:async\s+)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/);
    const { doc, returns } = splitDoc(entry.comment);
    return { name, params: m ? (m[1] ?? m[2] ?? "").trim() : "", doc, returns };
  }

  const own = splitDoc(decl.comment), key = splitDoc(entry.comment);
  return { name, params: decl.params, doc: own.doc || key.doc, returns: own.returns ?? key.returns, async: decl.async || undefined };
}

// build the whole reference from the code
export async function buildDocs() {
  const index = await import(root + "index.js");
  const files = execSync("git ls-files control systems services", { cwd: root }).toString().trim().split("\n").filter((f) => f.endsWith(".js")).sort();
  const factories = new Map();

  for (const [exportName, value] of Object.entries(index)) if (value?.manifest) factories.set(value.manifest.name, { exportName, manifest: value.manifest });

  const exported = new Set(Object.keys(index));
  const out = { files: [], domains: [] };

  for (const path of files) {
    const src = readFileSync(root + path, "utf8"), b = blank(src);
    const name = path.split("/").pop().replace(/\.js$/, "");
    const entry = { path, name, domain: domainOf(path), ...headerOf(src), factory: null, functions: [] };
    const made = factories.get(name);

    if (made) {
      const api = apiOf(src, b), mf = made.manifest;

      entry.factory = {
        export: made.exportName,
        summary: mf.summary,
        tier: mf.tier,
        options: mf.options,
        methods: mf.methods.map((m) => methodOf(m, api.get(m), src, b)),
        values: mf.values.map((v) => ({ name: v, doc: splitDoc(api.get(v)?.comment).doc })),
        events: mf.events ?? [],
        reports: mf.reports ?? [],
        system: mf.system ?? null,
      };
    }

    // plain exported functions the package exposes
    for (const fn of exportsOf(src)) {
      if (!exported.has(fn) || index[fn]?.manifest) continue;

      const decl = declOf(src, b, fn);

      if (!decl) continue;

      const { doc, returns } = splitDoc(decl.comment);
      const shape = returns ?? contractReturns(entry.contract).get(fn) ?? null;
      entry.functions.push({ name: fn, params: decl.params, doc: doc.replace(new RegExp("^" + fn + ":\\s*"), ""), returns: shape, async: decl.async || undefined });
    }

    out.files.push(entry);
  }

  // domains in layout order, each with its files
  const order = ["control", "systems", "maths", "render", "bcknds", "physcs", "world", "audio", "screen", "state", "webapi", "devtls"];

  for (const id of order) out.domains.push({ id, files: out.files.filter((f) => f.domain === id).map((f) => f.path) });
  return out;
}

// every public method or function whose body returns a value but whose comment names no return
export async function unnamedReturns() {
  const docs = await buildDocs();
  const missing = [];

  for (const file of docs.files) {
    const src = readFileSync(root + file.path, "utf8"), b = blank(src), api = apiOf(src, b);
    const named = [...(file.factory?.methods ?? []).filter((m) => !m.shared).map((m) => m.name), ...file.functions.map((f) => f.name)];

    for (const name of named) {
      if (/^(stats|dispose|tick)$/.test(name)) continue;

      const e = api.get(name);
      const alias = e?.value && /^[A-Za-z_$][\w$]*$/.test(e.value) ? e.value : null;
      const decl = file.functions.some((f) => f.name === name) ? declOf(src, b, name) : (e?.value && !alias ? null : declOf(src, b, alias ?? name));

      if (!decl || !decl.returnsValue) continue;
      const shape = splitDoc(decl.comment).returns ?? splitDoc(e?.comment).returns ?? contractReturns(file.contract).get(name);
      if (!shape) missing.push(file.path + ":" + decl.line + " " + name);
    }
  }

  return missing;
}

// the json exactly as docs.json holds it
export async function docsText() {
  return JSON.stringify(await buildDocs(), null, 2);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  writeFileSync(root + "docs.json", await docsText());
  console.log("wrote docs.json");
}