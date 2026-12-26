// the editor's copy of scavenger is a published release, untouched, and the studio is built from it

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const vendor = path.join(root, "vendor", "scavenger");
const [head, ...rows] = fs.readFileSync(path.join(vendor, "VERSION"), "utf8").split("\n");

test("VERSION names a release of the package and its registry integrity", () => {
  assert.match(head, /^scavenger \d+\.\d+\.\d+ sha512-[A-Za-z0-9+/]+=*$/);
});

test("every vendored file is listed in VERSION with the hash it was published with, and nothing else is there", () => {
  const listed = new Map(rows.map((row) => row.split("  ")).map(([hash, name]) => [name, hash]));
  const present = fs.readdirSync(vendor, { recursive: true }).filter((f) => fs.statSync(path.join(vendor, f)).isFile() && f !== "VERSION")
    .map((f) => f.split(path.sep).join("/")).sort();

  assert.deepEqual(present, [...listed.keys()].sort(), "pull a release with node tools/scavenger.mjs <version>, never copy files in");

  for (const name of present) {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(vendor, name))).digest("hex");
    assert.equal(hash, listed.get(name), `${name} differs from the release: the copy is never edited`);
  }
});

test("the studio and the library are built from the pinned copy", () => {
  execFileSync(process.execPath, [path.join(root, "tools", "build-studio.mjs"), "--check"], { stdio: "pipe" });
});