import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// node built-ins the layout checks need
const require_ = () => createRequire(import.meta.url)("node:child_process");

// the engine file template as a law: the code documents itself, so the shape of that documentation is checked

const root = fileURLToPath(new URL("../..", import.meta.url));
const DIRS = ["control", "systems", "services"];
const ROOT_FILES = ["index.js", "serve.mjs"];                  // the entry and the server follow the template too

// every engine source file under the engine directories, at any depth, relative to the root
function engineFiles() {
  return [...DIRS.flatMap((dir) => readdirSync(root + dir, { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => dir + "/" + f).sort()), ...ROOT_FILES];
}

// every file git tracks outside the editor, whose layout and names are its own
function trackedFiles() {
  const { execSync } = require_();
  return execSync("git ls-files", { cwd: root }).toString().split("\n").filter((f) => f && !f.startsWith("editor/"));
}

// the files the house style holds: the engine's and the editor's, but not what is vendored or generated
function styledFiles() {
  const { execSync } = require_();
  const made = ["editor/client/library.js", "editor/client/studio.html"];
  const editor = execSync("git ls-files editor", { cwd: root }).toString().split("\n");
  return [...trackedFiles(), ...editor.filter((f) => f && !f.startsWith("editor/vendor/") && !made.includes(f))];
}

// read a file as lines
function linesOf(file) {
  return readFileSync(root + file, "utf8").split("\n");
}

// whether a line opens a named function or a named arrow function
function opensFunction(line) {
  return /^\s*(export )?(async )?function\s*\*?\s*[A-Za-z_$]/.test(line)
    || /^\s*(export )?(const|let) [A-Za-z_$][\w$]* = (async )?(\([^)]*\)|[A-Za-z_$][\w$]*) =>/.test(line);
}

test("every engine file opens with what it is and owns, then its contract, its returns and its invariants, apart", () => {
  for (const file of engineFiles()) {
    const lines = linesOf(file);
    const name = file.split("/").pop().replace(/\.m?js$/, "");
    assert.match(lines[0] ?? "", new RegExp("^// " + name + " (is|are) "), file + ": line 1 says what the file is, by its own name");
    assert.match(lines[1] ?? "", /^\/\/ (it )?owns /, file + ": line 2 says what it owns");

    let i = 2;

    while (lines[i]?.startsWith("// ")) i += 1;   // what it owns may go on

    assert.equal(lines[i], "", file + ": a blank line closes what it is and owns");

    i += 1;
    assert.ok(lines[i]?.startsWith("// CONTRACT: "), file + ": then the CONTRACT line");
    assert.equal(lines.filter((l) => l.startsWith("// CONTRACT:")).length, 1, file + ": one CONTRACT line; what it hands back goes in RETURNS lines");
    i += 1;

    while (lines[i]?.startsWith("//   ")) i += 1; // a long contract goes on under itself

    assert.equal(lines[i], "", file + ": a blank line closes the contract");

    i += 1;

    if (lines[i]?.startsWith("// RETURNS: ")) {
      while (lines[i]?.startsWith("// RETURNS: ") || lines[i]?.startsWith("//   ")) i += 1;
      assert.equal(lines[i], "", file + ": a blank line closes the returns");
      i += 1;
    }

    assert.ok(lines[i] === "// INVARIANTS" && lines[i + 1]?.startsWith("// "), file + ": then its INVARIANTS");
  }
});

test("a file that swallows an error on purpose says so in its invariants", () => {
  const unexplained = [];

  for (const file of engineFiles()) {
    const text = readFileSync(root + file, "utf8");
    if (!/catch\s*(\(\w+\))?\s*\{\s*(\/\*[^*]*\*\/)?\s*\}/.test(text)) continue;
    const invariants = text.split("\n// INVARIANTS\n")[1]?.split("\n\n")[0] ?? "";
    if (!/silent|expected/i.test(invariants)) unexplained.push(file);
  }

  assert.deepEqual(unexplained, []);
});

test("every named function has a one-line comment directly above it", () => {
  const missing = [];

  for (const file of engineFiles()) {
    const lines = linesOf(file);
    lines.forEach((line, i) => {
      if (opensFunction(line) && !/^\s*\/\/ /.test(lines[i - 1] ?? "")) missing.push(file + ":" + (i + 1) + " " + line.trim().slice(0, 50));
    });
  }

  assert.deepEqual(missing, []);
});

// capitalized words a comment may start with: names, not sentence case
const NAMES = new RegExp("^(" + ["CONTRACT", "INVARIANTS", "WebGL", "WebGPU", "Canvas", "Web", "GLSL", "WGSL", "DOM", "IndexedDB", "AbortSignal",
  "Math", "Date", "TRS", "PBR", "BVH", "AABB", "HUD", "URL", "API", "JSON", "Phong", "Float32Array", "Uint", "ResizeObserver",
  "OffscreenCanvas", "MediaRecorder", "AudioContext", "HRTF"].join("|") + ")");

test("comments are lowercase-led and carry no trailing period", () => {
  const bad = [];

  for (const file of engineFiles()) {
    linesOf(file).forEach((line, i) => {
      const m = line.match(/^\s*\/\/ (.*)$/);
      if (!m) return;

      const text = m[1];

      if (/[a-z0-9)\]]\.$/.test(text) && !text.endsWith("...")) bad.push(file + ":" + (i + 1) + " trailing period");
      if (/^[A-Z][a-z]+ [a-z]/.test(text)
        && !NAMES.test(text)) bad.push(file + ":" + (i + 1) + " " + text.slice(0, 40));
    });
  }

  assert.deepEqual(bad, []);
});

test("the layout is control, systems, services and tests, plus the landing's assets, never deeper than a folder inside them", () => {
  const tracked = trackedFiles().filter((f) => !f.startsWith(".github/"));                      // github fixes its own path
  const folders = new Set(tracked.filter((f) => f.includes("/")).map((f) => f.split("/")[0]));
  assert.deepEqual([...folders].sort(), ["assets", "control", "services", "systems", "tests"]);
  const deep = tracked.filter((f) => f.split("/").length > 3);
  assert.deepEqual(deep, [], "root/folder/file at most");
});

test("the editor is opt in: no engine file imports it or names its folder", () => {
  const reaching = engineFiles().filter((f) => /["'`/]editor\//.test(readFileSync(root + f, "utf8")));
  assert.deepEqual(reaching, [], "the editor imports the engine, never the other way round");
});

test("file names are 5 to 7 characters and inner folder names 4 to 6", () => {
  const { execSync } = require_();
  const tracked = execSync("git ls-files control systems services tests", { cwd: root }).toString().split("\n").filter(Boolean);
  const bad = [];

  for (const f of tracked) {
    const parts = f.split("/");
    const name = parts.at(-1).split(".")[0];
    if (name.length < 5 || name.length > 7) bad.push(f);
    if (parts.length === 3 && (parts[1].length < 4 || parts[1].length > 6)) bad.push(parts.slice(0, 2).join("/") + "/");
  }

  assert.deepEqual([...new Set(bad)], []);
});

test("systems are the factories that tick; services are the rest; dependencies only point down", async () => {
  const misplaced = [], upward = [];

  for (const file of engineFiles().filter((f) => f.includes("/"))) {
    const mod = await import(root + file);

    for (const value of Object.values(mod)) {
      if (!value?.manifest) continue;
      const ticks = !!value.manifest.system;
      if (ticks !== file.startsWith("systems/")) misplaced.push(file + (ticks ? " ticks" : " does not tick"));
      const tier = { control: "control", systems: "system", services: "service" }[file.split("/")[0]];
      if (value.manifest.tier !== tier) misplaced.push(file + " says tier " + value.manifest.tier);
    }

    const text = readFileSync(root + file, "utf8");
    const imports = [...text.matchAll(/from "(\.[^"]+)"/g)].map((m) => m[1]);

    for (const spec of imports) {
      const target = new URL(spec, "file:///" + file).pathname.slice(1);
      const layer = (p) => ["control", "services", "systems"].indexOf(p.split("/")[0]);
      if (layer(target) > layer(file)) upward.push(file + " -> " + target);
    }
  }

  assert.deepEqual(misplaced, []);
  assert.deepEqual(upward, [], "control imports only control; services import control and services; systems import anything below");
});

test("the house style holds: every file ends on its last line, never two blank lines in a row, "
  + "comments align per run and with their block's opening line, manifests in rows",
  async () => {
  const { houseStyle } = await import("./aligner.mjs");
  const tracked = styledFiles().filter((f) => !/\.(svg|png)$/.test(f));
  const endsBlank = [], unaligned = [];

  for (const file of tracked) {
    let text;
    try { text = readFileSync(root + file, "utf8"); } catch { continue; }           // removed but not committed
    if (/\s$/.test(text)) endsBlank.push(file);
    if (!/\s$/.test(text) && houseStyle(text, file) !== text) unaligned.push(file);
  }

  assert.deepEqual(endsBlank, [], "no file ends with a newline or spaces");
  assert.deepEqual(unaligned, [], "run node tests/unit/aligner.mjs on these");
});
test("no comment passes column 125, unless the code it follows already does", async () => {
  const { scan, EDGE } = await import("./aligner.mjs");
  const files = styledFiles().filter((f) => /\.m?js$/.test(f));
  const long = [];

  for (const file of files) {
    let text;
    try { text = readFileSync(root + file, "utf8"); } catch { continue; } // removed but not committed
    scan(text).forEach(({ line, comment, startsInside }, i) => {
      if (startsInside || comment < 0 || line.length <= EDGE) return;
      if (line.slice(0, comment).trimEnd().length < EDGE - 3) long.push(file + ":" + (i + 1));
    });
  }

  assert.deepEqual(long, [], "shorten these comments, or split them over lines");
});

test("no line of code passes 165 characters, so every file fits the screen; documentation is free", () => {
  const code = (f) => /\.(m?js|html|json|css)$/.test(f) && f !== "docs.json";                // docs.json is generated
  const files = styledFiles().filter(code);
  const long = [];

  for (const file of files) {
    let text;
    try { text = readFileSync(root + file, "utf8"); } catch { continue; } // removed but not committed
    text.split("\n").forEach((line, i) => {
      if (line.length > 165) long.push(file + ":" + (i + 1));
    });
  }

  assert.deepEqual(long, [], "split these lines in two");
});

// whether an invariant line ends mid-sentence or carries on from the one above it
function wrapped(line) {
  const text = line.slice(3).trim();
  return line.startsWith("//  ")
    || /([,:;(\-]|\b(a|an|the|and|or|but|so|of|to|in|on|by|for|with|from|its|their|than|which|whose|that|is|are|were|be))$/.test(text)
    || /^(so|and|or|but|which|than|then|nor|were)\b/.test(text)
    || /^[a-z]+\)/.test(text);
}

test("every invariant is one line: none ends mid-sentence or carries on from the one above, so each says one thing", () => {
  const long = [];

  for (const file of engineFiles()) {
    const lines = linesOf(file);
    const at = lines.indexOf("// INVARIANTS");
    if (at < 0) continue;
    for (let i = at + 1; lines[i]?.startsWith("//"); i++) if (wrapped(lines[i])) long.push(file + ":" + (i + 1) + " " + lines[i]);
  }

  assert.deepEqual(long, [], "shorten each to one line, or split it into rules that stand alone");
});

test("no invariant repeats another in the same file", () => {
  const STOP = new Set("the and its are one every when that this not never only into than then their there once each any all for with from".split(" "));

  // the meaningful words of a line
  const words = (line) => new Set((line.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)));
  const repeats = [];

  for (const file of engineFiles()) {
    const text = readFileSync(root + file, "utf8");
    const block = text.split("\n// INVARIANTS\n")[1]?.split("\n\n")[0] ?? "";
    const lines = block.split("\n").filter((l) => l.startsWith("// ")).map((l) => l.slice(3));

    for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
      const a = words(lines[i]), b = words(lines[j]);
      if (Math.min(a.size, b.size) < 4) continue; // a line this short is contained by chance, not repeated
      const shared = [...a].filter((w) => b.has(w)).length / Math.min(a.size, b.size);
      if (shared >= 0.75) repeats.push(file + ": \"" + lines[i] + "\" ~ \"" + lines[j] + "\"");
    }
  }

  assert.deepEqual(repeats, [], "an invariant that says what another already says is one too many");
});