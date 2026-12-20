// behaviour files: the check against inercia's node types and the project's lights

import test from "node:test";
import assert from "node:assert/strict";
import * as engine from "inercia";
import { checkBehaviour, nodeTypes } from "../client/behaviours.js";

const room = {
  version: 1,
  kind: "behaviour",
  nodes: [
    { id: "enter", type: "on", values: { event: "trigger:enter" }, at: [40, 60] },
    { id: "lamp", type: "light", values: { light: "light-1" }, at: [240, 60] },
  ],
  wires: [{ from: ["enter", "out"], to: ["lamp", "on"] }],
};

test("a sound behaviour file has no problems", () => {
  assert.deepEqual(checkBehaviour("behaviours/room.json", room, engine, { lights: new Set(["light-1"]) }), []);
});

test("what the game would refuse is an error, named by file", () => {
  const bad = { ...room, nodes: [...room.nodes, { id: "x", type: "nope" }], wires: [...room.wires, { from: ["enter", "out"], to: ["lamp", "dim"] }] };
  const texts = checkBehaviour("behaviours/room.json", bad, engine).map((p) => p.level + " " + p.text);

  assert.ok(texts.some((t) => /^error behaviours\/room\.json: .*unknown type "nope"/.test(t)));
  assert.ok(texts.some((t) => /^error .*no input "dim"/.test(t)));
});

test("a light no level has is a warning; a bad place and a wrong kind are reported", () => {
  const off = { ...room, kind: "character", nodes: [room.nodes[0], { ...room.nodes[1], at: [1, "a"] }] };
  const problems = checkBehaviour("behaviours/room.json", off, engine, { lights: new Set(["other"]) });

  assert.ok(problems.some((p) => p.level === "warning" && /names light "light-1"/.test(p.text)));
  assert.ok(problems.some((p) => p.level === "error" && /no usable place/.test(p.text)));
  assert.ok(problems.some((p) => p.level === "warning" && /kind is "character"/.test(p.text)));
  assert.equal(checkBehaviour("behaviours/room.json", [], engine)[0].level, "error");
});

test("node types come from the engine, as data", () => {
  const types = nodeTypes(engine);
  assert.deepEqual(types.light.inputs, ["on", "off", "toggle", "intensity"]);
  assert.equal(nodeTypes({}), null);
});

// the records a board's nodes give, read out of toBoard's markup the way the component reads the dom
function recordsOf(markup) {
  return [...markup.matchAll(/<scv-logic ([^>]*)>/g)].map(([, a]) => {
    const get = (k) => (new RegExp(k + '="([^"]*)"').exec(a)?.[1] ?? "").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&amp;/g, "&");
    const tokens = (k) => get(k).split(/\s+/).filter(Boolean).map((t) => t.split("@"));
    const [, left, top] = /left: (-?[\d.]+)px; top: (-?[\d.]+)px/.exec(a);
    return { node: get("data-x-node"), type: get("data-type"), value: get("value"), left: +left, top: +top, emits: tokens("data-scv-emits"),
      receives: tokens("data-scv-receives") };
  });
}

test("every node type's values read back from their text", async () => {
  const { textOf, valuesOf } = await import("../client/behaviours.js");
  const types = nodeTypes(engine);
  const cases = [
    ["compare", { path: "name", op: "==", to: "door" }], ["compare", { path: "", op: ">=", to: 3 }], ["counter", { step: 2 }],
    ["counter", { step: 1, start: 5 }], ["gate", { open: false }], ["value", { value: { a: 1 } }], ["value", { value: "hi" }],
    ["on", { event: "trigger:enter" }], ["wait", { ticks: 30 }], ["chance", { p: 0.25 }], ["light", { light: "lamp-1" }],
  ];

  for (const [type, values] of cases) assert.deepEqual(valuesOf(type, textOf(type, values), types[type]).values, values, type);

  assert.ok(valuesOf("compare", "nope", types.compare).problem);
  assert.ok(valuesOf("wait", "soon", types.wait).problem);
  assert.ok(valuesOf("on", "", types.on).problem, "an event is needed");
  assert.deepEqual(valuesOf("wait", "", types.wait).values, {}, "a value with a default may be left empty");
});

test("a behaviour file goes to the board and comes back the same", async () => {
  const { toBoard, fromBoard } = await import("../client/behaviours.js");
  const types = nodeTypes(engine);
  const file = {
    nodes: [
      { id: "enter", type: "on", values: { event: "trigger:enter" }, at: [40, 60] },
      { id: "door", type: "compare", values: { path: "name", op: "==", to: "door" }, at: [260, 60] },
      { id: "lamp", type: "light", values: { light: "lamp-1" }, at: [480, 20] },
      { id: "count", type: "counter", values: { step: 1 }, at: [480, 140] },
    ],
    wires: [
      { from: ["enter", "out"], to: ["door", "in"] },
      { from: ["door", "yes"], to: ["lamp", "on"] },
      { from: ["door", "yes"], to: ["count", "add"] },
      { from: ["door", "no"], to: ["lamp", "off"] },
    ],
  };
  const markup = toBoard(file, types);

  assert.match(markup, /defineNode\(\{"name":"bh-light"/);
  const back = fromBoard(recordsOf(markup), types);
  assert.deepEqual(back.problems, []);
  assert.deepEqual(back.ids, []);
  assert.deepEqual(back.data.nodes, file.nodes);
  assert.deepEqual(new Set(back.data.wires.map((w) => JSON.stringify(w))), new Set(file.wires.map((w) => JSON.stringify(w))));
});

test("a new node gets the first free id, a portless token its first port, a foreign node is left out and named", async () => {
  const { fromBoard } = await import("../client/behaviours.js");
  const types = nodeTypes(engine);
  const back = fromBoard([
    { node: "on-1", type: "bh-on", value: "go", left: 0, top: 0, emits: [["c", ""]], receives: [] },
    { node: "", type: "bh-on", value: "stop", left: 0, top: 100, emits: [], receives: [] },
    { node: "", type: "bh-gate", value: "", left: 200, top: 0, emits: [], receives: [["c", ""]] },
    { node: "", type: "clock", value: "", left: 0, top: 0, emits: [], receives: [] },
    { node: "", type: "bh-wait", value: "later", left: 0, top: 0, emits: [], receives: [] },
  ], types);

  assert.deepEqual(back.ids, [[1, "on-2"], [2, "gate-1"], [4, "wait-1"]]);
  assert.deepEqual(back.data.wires, [{ from: ["on-1", "out"], to: ["gate-1", "in"] }]);
  assert.deepEqual(back.data.nodes.map((n) => n.id), ["on-1", "on-2", "gate-1"]);
  assert.equal(back.problems.length, 2);
});

// a behaviour used as a node: one input, one output, counting between
const tally = {
  version: 1, kind: "behaviour",
  nodes: [
    { id: "i", type: "input", values: { name: "in" }, at: [0, 0] },
    { id: "c", type: "counter", values: { step: 1 }, at: [200, 0] },
    { id: "o", type: "output", values: { name: "out" }, at: [400, 0] },
  ],
  wires: [{ from: ["i", "out"], to: ["c", "add"] }, { from: ["c", "out"], to: ["o", "in"] }],
};

test("a use node is a board type per behaviour, its ports that behaviour's, and comes back the same", async () => {
  const { toBoard, fromBoard, portsOf } = await import("../client/behaviours.js");
  const types = nodeTypes(engine);
  const file = {
    nodes: [
      { id: "go", type: "on", values: { event: "go" }, at: [0, 0] },
      { id: "t", type: "use", values: { graph: "tally" }, at: [200, 0] },
      { id: "keep", type: "set", values: { key: "n" }, at: [400, 0] },
    ],
    wires: [{ from: ["go", "out"], to: ["t", "in"] }, { from: ["t", "out"], to: ["keep", "in"] }],
  };
  const library = { tally, room: file };
  assert.deepEqual(portsOf(tally), { inputs: ["in"], outputs: ["out"] });

  const markup = toBoard(file, types, library, "room");
  assert.match(markup, /"name":"bh-use--tally"[^)]*"inputs":\[\{"name":"in"\}\],"outputs":\[\{"name":"out"\}\]/);
  assert.doesNotMatch(markup, /bh-use--room/, "a behaviour is never offered to itself");
  assert.doesNotMatch(markup, /"name":"bh-use"/, "no use type without a behaviour");

  const back = fromBoard(recordsOf(markup), types, library);
  assert.deepEqual(back.problems, []);
  assert.deepEqual(back.data.nodes, file.nodes);
  assert.deepEqual(new Set(back.data.wires.map((w) => JSON.stringify(w))), new Set(file.wires.map((w) => JSON.stringify(w))));

  // a use node placed fresh is named after what it runs, and a portless wire takes its first port
  const fresh = fromBoard([
    { node: "go", type: "bh-on", value: "go", left: 0, top: 0, emits: [["c", ""]], receives: [] },
    { node: "", type: "bh-use--tally", value: "", left: 0, top: 0, emits: [], receives: [["c", ""]] },
  ], types, library);
  assert.deepEqual(fresh.ids, [[1, "tally-1"]]);
  assert.deepEqual(fresh.data.wires, [{ from: ["go", "out"], to: ["tally-1", "in"] }]);
});

test("the check knows the project's other behaviours: a missing one and a use that comes back are errors", () => {
  const use = (graph) => ({ version: 1, kind: "behaviour", nodes: [{ id: "u", type: "use", values: { graph } }], wires: [] });
  const library = new Map([["tally", tally], ["a", use("b")], ["b", use("a")]]);

  assert.deepEqual(checkBehaviour("behaviours/room.json", use("tally"), engine, { behaviours: library }), []);
  assert.match(checkBehaviour("behaviours/room.json", use("ghost"), engine, { behaviours: library })[0].text, /"ghost", which is not known/);
  const loop = checkBehaviour("behaviours/a.json", use("b"), engine, { behaviours: library });
  assert.equal(loop[0].level, "error");
  assert.match(loop[0].text, /uses itself/);
});