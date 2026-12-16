import test from "node:test";
import assert from "node:assert/strict";
import { createBehaviours } from "../../systems/behavr.js";
import { createEvents } from "../../services/state/events.js";
import { createStore } from "../../services/state/store.js";
import { createLighting } from "../../systems/lights.js";
import { createRandom } from "../../control/random.js";

// a behaviour system over a real bus, store and lighting, ticked by hand
function rig(extra = {}) {
  const events = createEvents();
  const store = createStore();
  const lighting = createLighting();
  const random = createRandom({ seed: 7 });
  const b = createBehaviours({ events, store, lighting, ...extra });
  const tick = (n = 1) => { for (let i = 0; i < n; i++) b.tick({ random }, {}); };

  return { b, events, store, lighting, tick };
}

const lamp = {
  nodes: [
    { id: "enter", type: "on", values: { event: "trigger:enter" } },
    { id: "only-door", type: "compare", values: { path: "trigger.name", op: "==", to: "door" } },
    { id: "lamp", type: "light", values: { light: "lamp-1" } },
  ],
  wires: [
    { from: ["enter", "out"], to: ["only-door", "in"] },
    { from: ["only-door", "yes"], to: ["lamp", "on"] },
  ],
};

test("an event turns a light on through a graph, on the tick after it was emitted", () => {
  const { b, events, lighting, tick } = rig();
  const light = lighting.createLight({ name: "lamp-1", visible: false });

  assert.deepEqual(b.setGraph("room", lamp), []);
  events.emit("trigger:enter", { trigger: { name: "window" }, entity: 1 });
  tick();
  assert.equal(light.visible, false, "a trigger that isn't the door does nothing");

  events.emit("trigger:enter", { trigger: { name: "door" }, entity: 1 });
  assert.equal(light.visible, false, "nothing runs before the tick");
  tick();
  assert.equal(light.visible, true);
});

test("an event a graph emits lands on the next tick, never inside the one that sent it", () => {
  const { b, events, store, tick } = rig();
  b.setGraph("relay", {
    nodes: [
      { id: "ping", type: "on", values: { event: "ping" } },
      { id: "pong", type: "emit", values: { event: "pong" } },
      { id: "heard", type: "on", values: { event: "pong" } },
      { id: "count", type: "counter" },
      { id: "keep", type: "set", values: { key: "pongs" } },
    ],
    wires: [
      { from: ["ping", "out"], to: ["pong", "in"] },
      { from: ["heard", "out"], to: ["count", "add"] },
      { from: ["count", "out"], to: ["keep", "in"] },
    ],
  });

  events.emit("ping", 1);
  tick();
  assert.equal(store.get("pongs"), undefined);
  tick();
  assert.equal(store.get("pongs"), 1);
});

test("check names every problem, and a graph with problems is not taken", () => {
  const { b } = rig();
  const problems = b.check({
    nodes: [
      { id: "a", type: "on" },
      { id: "a", type: "gate" },
      { id: "b", type: "nope" },
      { id: "c", type: "compare", values: { op: "~", extra: 1 } },
      { id: "d", type: "gate", values: { open: "yes" } },
    ],
    wires: [{ from: ["a", "out"], to: ["zz", "in"] }, { from: ["c", "maybe"], to: ["d", "in"] }],
  });
  const codes = problems.map((p) => p.code);

  assert.ok(codes.includes("id"));
  assert.ok(codes.includes("type"));
  assert.ok(codes.filter((c) => c === "value").length >= 4, "missing event, bad op, unknown value, wrong kind");
  assert.ok(codes.filter((c) => c === "wire").length === 2);
  assert.deepEqual(b.check(null)[0].code, "shape");
  assert.ok(b.setGraph("bad", { nodes: [{ id: "x", type: "nope" }] }).length > 0);
  assert.deepEqual(b.graphs(), []);
});

test("a graph with problems leaves the running version running", () => {
  const { b, events, lighting, tick } = rig();
  const light = lighting.createLight({ name: "lamp-1", visible: false });
  b.setGraph("room", lamp);
  b.setGraph("room", { nodes: [{ id: "x", type: "nope" }] });

  events.emit("trigger:enter", { trigger: { name: "door" } });
  tick();
  assert.equal(light.visible, true);
  assert.ok(b.reports.some((r) => r.code === "graph"));
});

test("setting a graph again keeps the state of nodes whose id and type stay", () => {
  const { b, events, store, tick } = rig();
  const graph = (step) => ({
    nodes: [
      { id: "hit", type: "on", values: { event: "hit" } },
      { id: "count", type: "counter", values: { step } },
      { id: "keep", type: "set", values: { key: "hits" } },
    ],
    wires: [{ from: ["hit", "out"], to: ["count", "add"] }, { from: ["count", "out"], to: ["keep", "in"] }],
  });

  b.setGraph("g", graph(1));
  events.emit("hit");
  events.emit("hit");
  tick();
  assert.equal(store.get("hits"), 2);

  b.setGraph("g", graph(10));
  events.emit("hit");
  tick();
  assert.equal(store.get("hits"), 12);
});

test("wait sends a value a number of ticks later; gate holds values while closed", () => {
  const { b, events, store, tick } = rig();
  b.setGraph("g", {
    nodes: [
      { id: "go", type: "on", values: { event: "go" } },
      { id: "shut", type: "on", values: { event: "shut" } },
      { id: "later", type: "wait", values: { ticks: 3 } },
      { id: "door", type: "gate" },
      { id: "keep", type: "set", values: { key: "arrived" } },
    ],
    wires: [
      { from: ["go", "out"], to: ["later", "in"] },
      { from: ["shut", "out"], to: ["door", "close"] },
      { from: ["later", "out"], to: ["door", "in"] },
      { from: ["door", "out"], to: ["keep", "in"] },
    ],
  });

  events.emit("go", "first");
  tick();
  tick();
  assert.equal(store.get("arrived"), undefined);
  tick();
  assert.equal(store.get("arrived"), undefined, "sent on the third tick after the one that received it");
  tick();
  assert.equal(store.get("arrived"), "first");

  events.emit("shut");
  events.emit("go", "second");
  tick(5);
  assert.equal(store.get("arrived"), "first");
});

test("chance draws from the seeded stream, so two runs with one seed agree", () => {
  const run = () => {
    const { b, events, store, tick } = rig();
    b.setGraph("g", {
      nodes: [
        { id: "roll", type: "on", values: { event: "roll" } },
        { id: "coin", type: "chance", values: { p: 0.5 } },
        { id: "heads", type: "counter" },
        { id: "keep", type: "set", values: { key: "heads" } },
      ],
      wires: [{ from: ["roll", "out"], to: ["coin", "in"] }, { from: ["coin", "yes"], to: ["heads", "add"] },
        { from: ["heads", "out"], to: ["keep", "in"] }],
    });

    for (let i = 0; i < 200; i++) { events.emit("roll"); tick(); }

    return store.get("heads");
  };

  const a = run();
  assert.equal(run(), a);
  assert.ok(a > 60 && a < 140);
});

test("a loop stops at the budget for the tick and reports overload", () => {
  const { b, events, tick } = rig();
  b.setGraph("loop", {
    nodes: [{ id: "start", type: "on", values: { event: "go" } }, { id: "a", type: "value", values: { value: 1 } },
      { id: "b", type: "value", values: { value: 2 } }],
    wires: [{ from: ["start", "out"], to: ["a", "in"] }, { from: ["a", "out"], to: ["b", "in"] }, { from: ["b", "out"], to: ["a", "in"] }],
  });

  events.emit("go");
  tick();
  assert.ok(b.reports.some((r) => r.code === "overload"));
  tick();
});

test("a node that fails, or lacks its capability, is reported and the tick goes on", () => {
  const events = createEvents();
  const store = createStore();
  const b = createBehaviours({ events, store });
  b.setGraph("g", {
    nodes: [{ id: "go", type: "on", values: { event: "go" } }, { id: "lamp", type: "light", values: { light: "none" } },
      { id: "keep", type: "set", values: { key: "ran" } }],
    wires: [{ from: ["go", "out"], to: ["lamp", "on"] }, { from: ["go", "out"], to: ["keep", "in"] }],
  });

  events.emit("go", true);
  b.tick({}, {});
  assert.equal(store.get("ran"), true);
  assert.ok(b.reports.some((r) => r.code === "node" && /needs lighting/.test(r.message)));
});

test("snapshot and restore resume a run where it was", () => {
  const graph = {
    nodes: [{ id: "go", type: "on", values: { event: "go" } }, { id: "count", type: "counter" },
      { id: "later", type: "wait", values: { ticks: 2 } }, { id: "keep", type: "set", values: { key: "n" } }],
    wires: [{ from: ["go", "out"], to: ["count", "add"] }, { from: ["count", "out"], to: ["later", "in"] }, { from: ["later", "out"], to: ["keep", "in"] }],
  };
  const first = rig();
  first.b.setGraph("g", graph);
  first.events.emit("go");
  first.events.emit("go");
  first.tick();
  first.events.emit("go");

  const snap = JSON.parse(JSON.stringify(first.b.snapshot()));

  const second = rig();
  second.b.setGraph("g", graph);
  second.b.restore(snap);
  first.tick(3);
  second.tick(3);
  assert.equal(second.store.get("n"), first.store.get("n"));
  assert.equal(second.store.get("n"), 3);
  assert.deepEqual(second.b.stats(), first.b.stats());
});

test("node types describe themselves as data, and a game type cannot replace a built-in", () => {
  const { b } = rig();
  const types = b.nodeTypes();

  assert.deepEqual(types.light.inputs, ["on", "off", "toggle", "intensity"]);
  assert.deepEqual(types.light.needs, ["lighting"]);
  assert.equal(types.compare.values.op.default, "==");
  assert.doesNotThrow(() => JSON.stringify(types));
  assert.throws(() => createBehaviours({ nodes: { on: { inputs: [], outputs: [] } } }), TypeError);

  const extra = createBehaviours({ nodes: { twice: { inputs: ["in"], outputs: ["out"], receive: (p, v, n, out) => out("out", v * 2) } } });
  assert.equal(extra.nodeTypes().twice.builtin, false);
});

test("removing a graph or disposing leaves the bus", () => {
  const { b, events } = rig();
  b.setGraph("room", lamp);
  assert.equal(events.stats().listeners, 1);
  b.removeGraph("room");
  assert.equal(events.stats().listeners, 0);
  b.setGraph("room", lamp);
  b.dispose();
  assert.equal(events.stats().listeners, 0);
});

test("lights are found by the name they were created with", () => {
  const lighting = createLighting();
  const a = lighting.createLight({ name: "lamp-1" });
  const c = lighting.createLight({});

  assert.equal(lighting.getLight("lamp-1"), a);
  assert.equal(lighting.getLight(c.id), c);
  assert.equal(lighting.getLight("nope"), null);
  assert.equal(c.name, null);
});