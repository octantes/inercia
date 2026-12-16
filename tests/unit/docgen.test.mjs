import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { docsText, unnamedReturns, splitDoc, contractReturns, headerOf } from "./docgen.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("docs.json is the code as it is now", async () => {
  assert.equal(readFileSync(root + "docs.json", "utf8"), await docsText(), "run node tests/unit/docgen.mjs");
});

test("every public method and function that returns a value names it, after -> in its comment or in the contract", async () => {
  assert.deepEqual(await unnamedReturns(), []);
});

test("a comment splits at its last arrow, and a contract names its functions' returns", () => {
  assert.deepEqual(splitDoc("// aim at a point -> [x, y, z]"), { doc: "aim at a point", returns: "[x, y, z]" });
  assert.deepEqual(splitDoc("// interpolate previous -> current"), { doc: "interpolate previous", returns: "current" });
  assert.deepEqual(splitDoc("// no return here"), { doc: "no return here", returns: null });
  assert.deepEqual([...contractReturns("a(x) -> number; b(y, z?) -> { p, q }, c(w) -> [x, y]")], [["a", "number"], ["b", "{ p, q }"], ["c", "[x, y]"]]);
});

test("a header parts into is, owns, contract, returns, invariants and titled notes", () => {
  const h = headerOf("// thing is a thing\n// owns stuff\n\n// CONTRACT: createThing(options) -> { a,\n//   b }\n\n"
    + "// RETURNS: a() -> { x }\n\n// INVARIANTS\n// one rule\n\n// NOTES\n// a note\n\nconst x = 1;");

  assert.equal(h.is, "thing is a thing");
  assert.equal(h.owns, "stuff");
  assert.equal(h.contract, "createThing(options) -> { a, b }");
  assert.deepEqual(h.returns, [{ name: "a()", shape: "{ x }" }]);
  assert.deepEqual(h.invariants, ["one rule"]);
  assert.deepEqual(h.notes, [{ title: "NOTES", lines: ["a note"] }]);
});