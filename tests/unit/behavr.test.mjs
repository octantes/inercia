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
    { id: "only-door", type: "compare", values: { path: "name", op: "==", to: "door" } },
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
  events.emit("trigger:enter", { trigger: 2, name: "window", entity: 1 });
  tick();
  assert.equal(light.visible, false, "a trigger that isn't the door does nothing");

  events.emit("trigger:enter", { trigger: 1, name: "door", entity: 1 });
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

  events.emit("trigger:enter", { trigger: 1, name: "door" });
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
  assert.equal(types.light.values.light.names, "light", "a value naming a thing says what it names");
  assert.equal(types.on.values.event.names, "event");

  for (const [name, t] of Object.entries(types)) for (const port of [...t.inputs, ...t.outputs]) assert.ok(t.docs[port], `${name}.${port} has a doc`);

  assert.doesNotThrow(() => JSON.stringify(types));
  assert.throws(() => createBehaviours({ nodes: { on: { inputs: [], outputs: [] } } }), TypeError);

  const extra = createBehaviours({ nodes: { twice: { inputs: ["in"], outputs: ["out"], receive: (p, v, n, out) => out("out", v * 2) } } });
  assert.equal(extra.nodeTypes().twice.builtin, false);
  assert.deepEqual(extra.nodeTypes().twice.docs, {}, "port docs are optional");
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
test("each event carries a seq, the tick it was queued in and its cause; pending shows what comes next", () => {
  const { b, events, tick } = rig();
  b.setGraph("relay", {
    nodes: [{ id: "ping", type: "on", values: { event: "ping" } }, { id: "pong", type: "emit", values: { event: "pong" } },
      { id: "late", type: "wait", values: { ticks: 2 } }, { id: "heard", type: "on", values: { event: "pong" } }],
    wires: [{ from: ["ping", "out"], to: ["pong", "in"] }, { from: ["ping", "out"], to: ["late", "in"] }],
  });

  events.emit("ping", 1);
  assert.deepEqual(b.pending().queued, [{ seq: 1, type: "ping", at: 0, cause: null }]);
  tick();
  assert.deepEqual(b.pending().queued, [{ seq: 2, type: "pong", at: 1, cause: { graph: "relay", node: "pong" } }]);
  assert.deepEqual(b.pending().waits, [{ graph: "relay", node: "late", left: [2] }]);
});

test("a trace names every event, the nodes it reached in arrival order, and the queue it leaves; it never feeds the bus", () => {
  const { b, events, tick } = rig();
  const traces = [];
  b.setGraph("g", {
    nodes: [{ id: "go", type: "on", values: { event: "go" } }, { id: "split", type: "compare", values: { to: 1 } },
      { id: "out", type: "emit", values: { event: "done" } }, { id: "keep", type: "set", values: { key: "k" } },
      { id: "after", type: "on", values: { event: "done" } }],
    wires: [{ from: ["go", "out"], to: ["split", "in"] }, { from: ["split", "yes"], to: ["out", "in"] }, { from: ["split", "no"], to: ["keep", "in"] }],
  });
  assert.equal(b.trace(), null, "no trace is built while nobody listens");

  const off = b.onTrace((t) => traces.push(t));

  let busy = 0;
  events.on("done", () => busy++);
  events.emit("go", 1);
  tick();
  off();
  tick();

  assert.equal(traces.length, 1);
  assert.deepEqual(traces[0].events, [{ seq: 1, type: "go", at: 0, cause: null, graphs: [{ graph: "g", fired: [["go", null], ["split", "in"], ["out", "in"]] }] }]);
  assert.deepEqual(traces[0].next, [{ seq: 2, type: "done", at: 1, cause: { graph: "g", node: "out" } }]);
  assert.equal(busy, 1, "only the graph's own emit reached the bus");
  assert.doesNotThrow(() => JSON.stringify(traces[0]));
});

test("a full queue drops events, counts them, and reports overload once per tick", () => {
  const { b, events, tick } = rig({ trace: true });
  b.setGraph("g", { nodes: [{ id: "x", type: "on", values: { event: "x" } }], wires: [] });

  for (let i = 0; i < 10005; i++) events.emit("x", i);
  tick();
  assert.equal(b.reports.filter((r) => r.code === "overload").length, 1);
  assert.equal(b.trace().dropped, 5);
  assert.equal(b.trace().events.length, 10000);
});

test("a recorded run replays exactly: the body's path through the triggers gives the same ticks of behaviour", async () => {
  const { createTriggers } = await import("../../systems/trigger.js");
  const { createReplay } = await import("../../services/devtls/replay.js");
  const graph = {
    nodes: [{ id: "in", type: "on", values: { event: "trigger:enter" } }, { id: "out", type: "on", values: { event: "trigger:exit" } },
      { id: "visits", type: "counter" }, { id: "coin", type: "chance", values: { p: 0.5 } }, { id: "keep", type: "set", values: { key: "visits" } },
      { id: "lamp", type: "light", values: { light: "lamp" } }],
    wires: [{ from: ["in", "out"], to: ["visits", "add"] }, { from: ["visits", "out"], to: ["keep", "in"] }, { from: ["out", "out"], to: ["coin", "in"] },
      { from: ["coin", "yes"], to: ["lamp", "toggle"] }],
  };

  // one world, driven tick by tick from body positions -> every tick's store and lamp
  const run = (path) => {
    const events = createEvents(), store = createStore(), lighting = createLighting(), random = createRandom({ seed: 3 });
    const lamp = lighting.createLight({ name: "lamp" });
    const triggers = createTriggers({ events });
    const b = createBehaviours({ events, store, lighting, graphs: { g: graph } });
    const body = { position: [0, 0, 0] };
    triggers.createTrigger({ name: "zone", position: [0, 0, 0], size: [2, 2, 2] });
    triggers.watch("player", body);

    return path.map((p) => { body.position = p; triggers.tick({}, {}); b.tick({ random }, {}); return [store.get("visits") ?? 0, lamp.visible]; });
  };

  const recorder = createReplay();
  recorder.startRecording();
  const path = Array.from({ length: 120 }, (_, i) => [Math.sin(i / 6) * 3, 0, 0]);
  path.forEach((p, i) => recorder.recordFrame({ body: p }, i / 60));
  recorder.stopRecording();

  const player = createReplay();
  assert.equal(player.deserialize(JSON.parse(JSON.stringify(recorder.serialize()))).ok, true);
  const replayed = Array.from({ length: 120 }, (_, i) => player.sample(i / 60).body);

  const live = run(path);
  assert.deepEqual(run(replayed), live);
  assert.ok(live.at(-1)[0] >= 3, "the body went through the zone several times");
});

// a graph that listens for one event and sends it through a used graph to a store key
const user = (use, key = "out") => ({
  nodes: [
    { id: "go", type: "on", values: { event: "go" } },
    { id: "u", type: "use", values: { graph: use } },
    { id: "keep", type: "set", values: { key } },
  ],
  wires: [{ from: ["go", "out"], to: ["u", "in"] }, { from: ["u", "out"], to: ["keep", "in"] }],
});

// a graph with one input and one output, counting what passes
const counting = {
  nodes: [
    { id: "i", type: "input", values: { name: "in" } },
    { id: "c", type: "counter", values: { step: 1 } },
    { id: "o", type: "output", values: { name: "out" } },
  ],
  wires: [{ from: ["i", "out"], to: ["c", "add"] }, { from: ["c", "out"], to: ["o", "in"] }],
};

test("a use node runs a known graph inside, each use with its own state, its ports the graph's inputs and outputs", async () => {
  const { createBehaviours } = await import("../../systems/behavr.js");
  const { createEvents } = await import("../../services/state/events.js");
  const { createStore } = await import("../../services/state/store.js");
  const events = createEvents(), store = createStore();
  const b = createBehaviours({ events, store, library: { count: counting }, graphs: { a: user("count", "a"), b: user("count", "b") } });

  assert.deepEqual(b.graphs(), ["a", "b"]);
  assert.deepEqual(b.known().sort(), ["a", "b", "count"]);
  assert.deepEqual(b.ports("count"), { inputs: ["in"], outputs: ["out"] });

  for (let i = 0; i < 3; i++) { events.emit("go", i); b.tick({}); }
  events.emit("go", 9);
  b.tick({});
  assert.equal(store.get("a"), 4);
  assert.equal(store.get("b"), 4, "each use counts on its own");
  assert.equal(b.snapshot().graphs.a["u/c"].state.count, 4, "inner nodes are named <use>/<node>");

  // the used graph changes: every user takes it, keeping the count
  b.setGraph("count", { ...counting, nodes: counting.nodes.map((n) => (n.id === "c" ? { ...n, values: { step: 10 } } : n)) }, { run: false });
  events.emit("go", 0);
  b.tick({});
  assert.equal(store.get("a"), 14);

  // a wire to a port the used graph lacks is a problem
  const bad = user("count");
  bad.wires.push({ from: ["go", "out"], to: ["u", "nope"] });
  assert.equal(b.setGraph("c", bad)[0].code, "wire");
});

test("a graph waits for the graphs it uses, and one that uses itself is refused", async () => {
  const { createBehaviours } = await import("../../systems/behavr.js");
  const { createEvents } = await import("../../services/state/events.js");
  const { createStore } = await import("../../services/state/store.js");
  const events = createEvents(), store = createStore();
  const b = createBehaviours({ events, store });
  const codes = [];
  b.onReport((r) => codes.push(r.code));

  assert.equal(b.setGraph("a", user("outer"))[0].code, "use");
  assert.deepEqual(b.graphs(), [], "held, not run");

  // outer uses count, which is not known either; both land once count arrives
  const outer = {
    nodes: [
      { id: "i", type: "input", values: { name: "in" } },
      { id: "n", type: "use", values: { graph: "count" } },
      { id: "o", type: "output", values: { name: "out" } },
    ],
    wires: [{ from: ["i", "out"], to: ["n", "in"] }, { from: ["n", "out"], to: ["o", "in"] }] };
  b.setGraph("outer", outer, { run: false });

  assert.deepEqual(b.graphs(), []);
  b.setGraph("count", counting, { run: false });
  assert.deepEqual(b.graphs(), ["a"], "taken as soon as everything it uses is known");

  events.emit("go", 1);
  b.tick({});
  assert.equal(store.get("out"), 1, "two levels deep");
  assert.ok(b.snapshot().graphs.a["u/n/c"], "nested uses are named <use>/<use>/<node>");

  // a cycle at any depth
  const loop = { nodes: [{ id: "i", type: "input", values: { name: "in" } }, { id: "x", type: "use", values: { graph: "outer" } }], wires: [] };
  const problems = b.setGraph("count", loop, { run: false });
  assert.equal(problems[0].code, "use");
  assert.match(problems[0].message, /uses itself/);
  events.emit("go", 1);
  b.tick({});
  assert.equal(store.get("out"), 2, "the graphs already running are untouched");
  assert.ok(codes.includes("graph"));
});

test("the trace names nodes inside a use by their laid-in ids", async () => {
  const { createBehaviours } = await import("../../systems/behavr.js");
  const { createEvents } = await import("../../services/state/events.js");
  const { createStore } = await import("../../services/state/store.js");
  const events = createEvents();
  const b = createBehaviours({ events, store: createStore(), library: { count: counting }, graphs: { a: user("count") }, trace: true });

  events.emit("go", 1);
  b.tick({});
  assert.deepEqual(b.trace().events[0].graphs[0].fired, [["go", null], ["u/i", "in"], ["u/c", "add"], ["u/o", "in"], ["keep", "in"]]);
});
test("an attached copy runs a graph for one thing, {self} read as it, each copy with its own state", async () => {
  const { createBehaviours } = await import("../../systems/behavr.js");
  const { createEvents } = await import("../../services/state/events.js");
  const { createStore } = await import("../../services/state/store.js");
  const events = createEvents(), store = createStore();
  const b = createBehaviours({ events, store, trace: true });

  // the trigger events this thing enters count, under its own key
  const mine = {
    nodes: [
      { id: "enter", type: "on", values: { event: "trigger:enter" } },
      { id: "me", type: "compare", values: { path: "entity", op: "==", to: "{self}" } },
      { id: "n", type: "counter", values: { step: 1 } },
      { id: "keep", type: "set", values: { key: "{self}.entered" } },
    ],
    wires: [{ from: ["enter", "out"], to: ["me", "in"] }, { from: ["me", "yes"], to: ["n", "add"] }, { from: ["n", "out"], to: ["keep", "in"] }],
  };

  // attached before it is known: held, then taken
  assert.equal(b.attach("entered", "ana")[0].code, "use");
  assert.deepEqual(b.graphs(), []);
  b.setGraph("entered", mine, { run: false });
  b.attach("entered", "bo");
  assert.deepEqual(b.graphs(), ["entered@ana", "entered@bo"]);

  for (const entity of ["ana", "ana", "bo"]) { events.emit("trigger:enter", { entity }); b.tick({}); }
  assert.equal(store.get("ana.entered"), 2);
  assert.equal(store.get("bo.entered"), 1);
  assert.equal(b.trace().events[0].graphs.map((g) => g.graph).join(), "entered@ana,entered@bo", "traces name the copies");
  assert.equal(b.snapshot().graphs["entered@ana"].n.state.count, 2);

  // the graph changes: every copy takes it, keeping its count
  b.setGraph("entered", { ...mine, nodes: mine.nodes.map((n) => (n.id === "n" ? { ...n, values: { step: 10 } } : n)) }, { run: false });
  events.emit("trigger:enter", { entity: "ana" });
  b.tick({});
  assert.equal(store.get("ana.entered"), 12);

  b.detach("entered", "bo");
  assert.deepEqual(b.graphs(), ["entered@ana"]);
  b.removeGraph("entered");
  assert.deepEqual(b.graphs(), [], "removing a graph stops its copies");
  assert.throws(() => b.setGraph("a@b", mine), TypeError);
});

test("a copy reads {self} in the graphs it uses too", async () => {
  const { createBehaviours } = await import("../../systems/behavr.js");
  const { createEvents } = await import("../../services/state/events.js");
  const { createStore } = await import("../../services/state/store.js");
  const events = createEvents(), store = createStore();
  const inner = {
    nodes: [{ id: "i", type: "input", values: { name: "in" } }, { id: "keep", type: "set", values: { key: "{self}.seen" } }],
    wires: [{ from: ["i", "out"], to: ["keep", "in"] }],
  };
  const outer = {
    nodes: [{ id: "go", type: "on", values: { event: "go" } }, { id: "u", type: "use", values: { graph: "inner" } }],
    wires: [{ from: ["go", "out"], to: ["u", "in"] }],
  };
  const b = createBehaviours({ events, store, library: { inner, outer } });
  b.attach("outer", "ana");
  events.emit("go", 7);
  b.tick({});
  assert.equal(store.get("ana.seen"), 7);
});

test("a timeline node plays a timeline when its needs hold, and says when they don't", async () => {
  const { createTimelines } = await import("../../systems/timeln.js");
  const events = createEvents();
  const store = createStore();
  const timelines = createTimelines({ events, store });
  const b = createBehaviours({ events, store, timelines });
  const random = createRandom({ seed: 1 });

  timelines.setTimeline("dusk", { length: 1, needs: [{ key: "act", op: "==", to: 2 }], tracks: [] });
  b.setGraph("g", {
    nodes: [
      { id: "on", type: "on", values: { event: "go" } },
      { id: "tl", type: "timeline", values: { timeline: "dusk" } },
      { id: "no", type: "set", values: { key: "refused" } },
    ],
    wires: [{ from: ["on", "out"], to: ["tl", "play"] }, { from: ["tl", "refused"], to: ["no", "in"] }],
  });
  events.emit("go", 1);
  b.tick({ random }, {});
  assert.equal(store.get("refused"), 1);
  assert.equal(timelines.playing("dusk"), null);
  store.set("act", 2);
  events.emit("go", 2);
  b.tick({ random }, {});
  assert.equal(timelines.playing("dusk").time, 0);
});