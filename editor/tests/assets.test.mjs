// assets: sections by extension, imported names, provenance beside, and the files that name an asset

import test from "node:test";
import assert from "node:assert/strict";
import { SECTIONS, sectionOf, assetPath, isAsset, provenanceOf, usersOf, moveRefs } from "../client/assets.js";

test("an imported file goes to its section by extension, under a clean free name", () => {
  assert.deepEqual(SECTIONS.map((s) => s.id), ["images", "audio", "other"]);
  assert.equal(sectionOf("Tile.PNG"), "images");
  assert.equal(sectionOf("step.ogg"), "audio");
  assert.equal(sectionOf("font.ttf"), "other");
  assert.equal(sectionOf("README"), "other");
  assert.equal(assetPath("images", "Brick Wall (1).PNG", []), "assets/images/brick-wall-1.png");
  assert.equal(assetPath("images", "a.png", ["assets/images/a.png", "assets/images/a-1.png"]), "assets/images/a-2.png");
  assert.equal(assetPath("other", "???", []), "assets/other/asset");
});

test("a provenance file sits beside its asset and is never one", () => {
  assert.equal(provenanceOf("assets/images/a.png"), "assets/images/a.png.json");
  assert.equal(isAsset("assets/images/a.png"), true);
  assert.equal(isAsset("assets/images/a.png.json"), false);
  assert.equal(isAsset("levels/main.json"), false);
  assert.equal(isAsset("assets/images/tiles/a.png"), true, "folders inside a section are fine");
});

test("the files naming an asset are found at any depth, and a move rewrites them", () => {
  const files = new Map([
    ["levels/main.json", { rooms: [{ wallpaper: "assets/images/a.png" }] }],
    ["characters/ana.json", { parts: ["assets/images/a.png", "assets/images/b.png"] }],
    ["assets/images/a.png.json", { from: "assets/images/a.png" }],
    ["world.json", { sun: {} }],
  ]);
  assert.deepEqual(usersOf("assets/images/a.png", files), ["characters/ana.json", "levels/main.json"], "its own provenance is not a user");
  const moved = moveRefs("assets/images/a.png", "assets/images/c.png", files);
  assert.deepEqual(moved.map((m) => m.path), ["characters/ana.json", "levels/main.json"]);
  assert.deepEqual(moved[0].data.parts, ["assets/images/c.png", "assets/images/b.png"]);
  assert.equal(moved[1].data.rooms[0].wallpaper, "assets/images/c.png");
});
