// suggestions: what the project and the engine name, by kind, for the inspector's pickers

import test from "node:test";
import assert from "node:assert/strict";

test("suggestions gather events, lights, store keys, graphs, triggers and characters", async () => {
  const { suggestions } = await import("../client/behaviours.js");
  const files = new Map([
    ["behaviours/room.json", { nodes: [{ type: "on", values: { event: "door:open" } }, { type: "set", values: { key: "seen" } }] }],
    ["levels/main.lights.json", { lights: [{ id: "lamp" }] }],
    ["levels/main.triggers.json", { triggers: [{ id: "door" }] }],
    ["characters/ana.json", {}],
  ]);
  const s = suggestions(files, [{ events: ["trigger:enter"] }]);
  assert.deepEqual(s.event, ["door:open", "trigger:enter"]);
  assert.deepEqual(s.light, ["lamp"]);
  assert.deepEqual(s["store key"], ["seen"]);
  assert.deepEqual(s.graph, ["room"]);
  assert.deepEqual(s.trigger, ["door"]);
  assert.deepEqual(s.character, ["ana"]);
});
