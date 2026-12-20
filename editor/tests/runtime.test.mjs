// CONTRACT: node --test tests/runtime.test.mjs
// the runtime test is the check that a saved board runs the shipped scavenger runtime and nothing authored changes
// owns runtime.mjs's block finding, swapping and version rules

// INVARIANTS
// fixtures are tiny hand-made patchbay files; one check runs on the pinned patchbay.html itself

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { topBlocks, stampOf, withRuntime } from "../server/runtime.mjs";

// a tiny patchbay file at a version, with a marker in each runtime block
const file = (v, mark, body = "<scv-patchbay><scv-item>mine</scv-item></scv-patchbay>") => `<!DOCTYPE html>
<html lang="en" data-scv-runtime="${v}"><head>
<style id="scv-runtime-css">:root { --scv-theme: ${v}; --mine: 1; }</style>
<script id="scv-runtime">(function scvRuntime() { "${mark}-runtime"; const t = '<script id="scv-runtime">'; })()</script>
</head><body>
${body}
<!-- <script id="scv-canvas">commented</script> -->
<script id="scv-canvas">(function scvCanvas() { "${mark}-canvas"; })()</script>
<script id='scv-studio'>(function scvStudio() { "${mark}-studio"; const s = \`<style id="scv-runtime-css">x</style>\`; })()</script>
</body></html>`;

test("only top-level blocks count: markup inside scripts and comments is text", () => {
  const ids = topBlocks(file("2.0.0", "old")).map((b) => b.tag + "#" + b.id);
  assert.deepEqual(ids, ["style#scv-runtime-css", "script#scv-runtime", "script#scv-canvas", "script#scv-studio"]);
});

test("an older board runs the current scripts; its theme and everything authored pass through", () => {
  const old = file("2.0.0", "old",
    "<scv-patchbay extent=\"1 2\"><scv-item><b data-scv-id=\"x\">kept</b></scv-item>"
      + "<template data-scv-comp=\"c\"><script>'<script id=\"scv-runtime\">'</script></template></scv-patchbay>");
  const out = withRuntime(old, file("2.0.1", "new"));

  for (const k of ["runtime", "canvas", "studio"]) { assert.ok(out.includes(`"new-${k}"`)); assert.ok(!out.includes(`"old-${k}"`)); }

  assert.ok(out.includes("--scv-theme: 2.0.0; --mine: 1;"), "the board's theme stays");
  assert.ok(out.includes('<scv-patchbay extent="1 2"><scv-item><b data-scv-id="x">kept</b></scv-item>'), "the patchbay is untouched");
  assert.ok(out.includes("<!-- <script id=\"scv-canvas\">commented</script> -->"), "comments are untouched");
  assert.equal(stampOf(out), "2.0.0", "the stamp is the save's to write");
});

test("never a downgrade, and unstamped files are left alone", () => {
  const newer = file("2.1.0", "newer");
  assert.equal(withRuntime(newer, file("2.0.1", "x")), newer);
  const bare = "<html><body><scv-patchbay></scv-patchbay></body></html>";
  assert.equal(withRuntime(bare, file("2.0.1", "x")), bare);
});

test("the pinned patchbay has every block runtime.mjs swaps", () => {
  const pinned = fs.readFileSync(new URL("../vendor/scavenger/patchbay.html", import.meta.url), "utf8");
  const ids = topBlocks(pinned).filter((b) => b.id).map((b) => b.id);
  for (const id of ["scv-runtime-css", "scv-runtime", "scv-canvas", "scv-studio"]) assert.ok(ids.includes(id), id);
  assert.ok(stampOf(pinned));
});