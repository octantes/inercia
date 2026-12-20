// what renaming an instance rewrites in the rest of the project

import test from "node:test";
import assert from "node:assert/strict";
import { renames, freeName, validName } from "../client/rename.js";

test("renaming a character rewrites the rigs following it, the characters extending it and the levels placing it", () => {
  const files = new Map([
    ["characters/walker.json", { kind: "character", extends: "player" }],
    ["characters/player.json", { kind: "character" }],
    ["rigs/main.json", { kind: "rig", target: "player" }],
    ["rigs/other.json", { kind: "rig", target: "walker" }],
    ["levels/main.characters.json", { characters: [{ id: "a", character: "player" }, { id: "b", character: "walker" }] }],
    ["behaviours/room.json", { nodes: [{ id: "u", type: "use", values: { graph: "player" } }] }],
  ]);
  const out = Object.fromEntries(renames("characters", "player", "runner", files).map((f) => [f.path, f.data]));
  assert.deepEqual(Object.keys(out).sort(), ["characters/walker.json", "levels/main.characters.json", "rigs/main.json"]);
  assert.equal(out["characters/walker.json"].extends, "runner");
  assert.equal(out["rigs/main.json"].target, "runner");
  assert.deepEqual(out["levels/main.characters.json"].characters.map((c) => c.character), ["runner", "walker"]);
  assert.equal(files.get("rigs/main.json").target, "player", "the inputs are never changed");
});

test("renaming a behaviour rewrites the lists that run it and the use nodes that run it inside", () => {
  const files = new Map([
    ["characters/player.json", { behaviours: ["tired", "look"] }],
    ["levels/main.json", { rooms: [], behaviours: ["tired"] }],
    ["levels/main.lights.json", { behaviours: ["tired"] }],
    ["behaviours/room.json", { nodes: [{ id: "u", type: "use", values: { graph: "tired" } }, { id: "v", type: "on", values: { event: "tired" } }] }],
  ]);
  const out = Object.fromEntries(renames("behaviours", "tired", "sleepy", files).map((f) => [f.path, f.data]));
  assert.deepEqual(Object.keys(out).sort(), ["behaviours/room.json", "characters/player.json", "levels/main.json"]);
  assert.deepEqual(out["characters/player.json"].behaviours, ["sleepy", "look"]);
  assert.deepEqual(out["behaviours/room.json"].nodes.map((n) => n.values), [{ graph: "sleepy" }, { event: "tired" }], "only use nodes name a behaviour");
});

test("renaming a rig rewrites the characters naming it; names are free and plain", () => {
  const out = renames("rigs", "main", "close", new Map([["characters/player.json", { rig: "main" }], ["rigs/near.json", { extends: "main" }]]));
  assert.deepEqual(out.map((f) => f.path).sort(), ["characters/player.json", "rigs/near.json"]);
  assert.equal(freeName("character", ["character-1", "character-3"]), "character-2");
  assert.ok(validName("door-bell_2"));
  for (const bad of ["", "-x", "A", "a b", "../x", "a.b"]) assert.equal(validName(bad), false, bad);
});
