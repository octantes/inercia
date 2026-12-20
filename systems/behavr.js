// behavr is the behaviour system; runs authored graphs of nodes and wires, one fixed step at a time
// owns the graphs, the state of their nodes, the event queue, waits, and the node types graphs are made of

// CONTRACT: createBehaviours(options) -> { id, phase, order, tick, setGraph, removeGraph, attach, detach, graphs, known,
//   ports, check, nodeTypes, pending, trace, onTrace, snapshot, restore, onReport, reports, dispose, stats }

// RETURNS: problem -> { code, message, node?, wire? }
// RETURNS: event -> { seq, type, payload, at, cause: { graph, node } | null }
// RETURNS: trace -> { tick, waits: [{ graph, fired }], events: [{ seq, type, at, cause, graphs: [{ graph, fired }] }],
//   next: [{ seq, type, at, cause }], dropped }; fired is [[node, port], ...] in the order values arrived, each on
//   node that sent the event first, with port null

// INVARIANTS
// a graph is data and never holds code: { nodes: [{ id, type, values }], wires: [{ from: [node, port], to: [node, port] }] }
// a node type is code a graph only names: the built-in types plus options.nodes, which never replace one
// a type describes itself for tools: its doc, its ports (inputs, outputs), what each carries (docs) and its values' specs
// a value spec is { kind, default, values, doc, names }; nodeTypes() hands every type out as plain data
// names says what a string value names: "event", "store key", "light", "graph", "timeline", or a game's own kind
// an event is queued as it is emitted and delivered by the next tick, so one emitted during a tick never recurses
// tick runs waits first, then the queue in arrival order: graphs in the order they were set, on nodes in file order
// values travel wires breadth first in file order, within the tick that sent them
// time is counted in ticks and chance is ctx.random: two runs with one seed and the same events run the same
// a tick delivers at most 10000 values per graph; past that the graph stops for the tick and reports overload
// the queue holds at most 10000 events; one past that is dropped, counted, and reported as overload once per tick
// a queued event gets the next seq, its tick (at) and its cause: the graph and node that emitted it, or null from outside
// seq never repeats within a run, snapshots included
// pending() is what the next tick will deliver, in order, and every wait still counting down: what comes next
// after each tick its trace (waits, events with the nodes they reached in order, the queue left) goes to onTrace listeners
// a trace is built only while someone listens or options.trace is set
// inspection never feeds back: nothing about a tick is emitted on the bus, so graphs never react to their own bookkeeping
// setGraph never throws on authored data: a graph with problems is reported as graph, and the running version stays
// setGraph on a running id keeps the state of every node whose id and type are unchanged
// a node that throws, or needs a capability this system lacks, is reported as node, and the tick continues
// snapshot() is plain data when the queued payloads are, and restore(snapshot) resumes the same run
// an on node sends the event's payload as is; events of one type are told apart by a compare after it, never by the on node
// a light node finds its light through lighting.getLight, by the id or name the graph gives it
// a timeline node plays through timelines.play, so a timeline whose needs fail is refused there, never forced
// a graph is known once taken; setGraph(id, graph, { run: false }) knows it without running it, so it can be used
// a use node runs a known graph inside its own: its ports are the used graph's input and output nodes, by name
// each use is its own copy, with its own state; its on nodes, waits and chance run like any graph's
// a used graph is laid in when its user is taken: its nodes run as "<use>/<node>", nested ones as "<use>/<use>/<node>"
// traces, pending and snapshots name laid-in nodes by those paths
// taking a graph again retakes every running graph that uses it, keeping their state as setGraph does
// a failed retake is reported as graph and the running version stays
// a graph that uses itself, at any depth, is refused
// a graph using one not known yet is reported as graph and held; it is taken as soon as every graph it uses is known
// removing a graph leaves the graphs that already laid it in running as they are, and stops every copy attached of it
// attach(id, self) runs a known graph once more as its own copy, "<id>@<self>", for one thing it belongs to (a character)
// in an attached copy every string value "{self}", in it and in the graphs it uses, reads as self
// each copy keeps its own state, is retaken with its graph, and goes by "<id>@<self>" in graphs(), traces and snapshots
// attaching a graph not known yet holds the copy until it is; detach(id, self) stops it; a graph id never holds "@"

import { defineFactory, finishApi, reporter } from "../control/factory.js";

const MAX_QUEUE = 10000;                              // events waiting for the next tick
const BUDGET = 10000;                                 // values one graph may deliver in one tick
const KINDS = ["string", "number", "boolean", "any"];
const OPS = ["==", "!=", "<", "<=", ">", ">="];
const SEP = "/";                                      // between a use's id and the ids of the graph it runs
const AT = "@";                                       // between a graph's id and what an attached copy of it is for
const SELF = "{self}";                                // in a string value, what an attached copy is for

// read a dotted path out of a value; an empty path is the value itself
function pick(value, path) {
  if (!path) return value;

  let at = value;

  for (const key of path.split(".")) {
    if (at === null || typeof at !== "object") return undefined;
    at = at[key];
  }

  return at;
}

// compare two values with one of OPS
function holds(a, op, b) {
  if (op === "==") return a === b;
  if (op === "!=") return a !== b;
  if (op === "<") return a < b;
  if (op === "<=") return a <= b;
  if (op === ">") return a > b;

  return a >= b;
}

// the built-in node types: general logic over events, time, chance, the store and lights; nothing about any game
const BUILTIN = {
  on: {
    doc: "sends each event of one type, its payload as the value",
    inputs: [],
    outputs: ["out"],
    docs: { out: "each event's payload, as it happens" },
    values: { event: { kind: "string", names: "event", doc: "the event type to listen for" } },
  },
  emit: {
    doc: "emits an event with the value it receives as payload",
    inputs: ["in"],
    outputs: [],
    docs: { in: "the payload of the event it emits" },
    values: { event: { kind: "string", names: "event", doc: "the event type to emit" } },
    needs: ["events"],
    receive: (port, v, node, out, env) => env.events.emit(node.values.event, v),
  },
  value: {
    doc: "sends a fixed value whenever anything arrives",
    inputs: ["in"],
    outputs: ["out"],
    docs: { in: "anything: only its arrival counts", out: "the fixed value" },
    values: { value: { kind: "any", doc: "the value it sends" } },
    receive: (port, v, node, out) => out("out", node.values.value),
  },
  gate: {
    doc: "passes values while open; open, close and toggle change it",
    inputs: ["in", "open", "close", "toggle"],
    outputs: ["out"],
    docs: { in: "what passes while open", open: "opens it", close: "closes it", toggle: "flips it", out: "what passed" },
    values: { open: { kind: "boolean", default: true, doc: "whether it starts open" } },
    start: (values) => ({ open: values.open }),
    receive: (port, v, node, out) => {
      if (port === "in") { if (node.state.open) out("out", v); return; }

      node.state.open = port === "toggle" ? !node.state.open : port === "open";
    },
  },
  compare: {
    doc: "sends the value on yes when a part of it compares true against a fixed value, on no otherwise",
    inputs: ["in"],
    outputs: ["yes", "no"],
    docs: { in: "the value to compare", yes: "the value, when it compares true", no: "the value, when it does not" },
    values: {
      path: { kind: "string", default: "", doc: "the dotted path into the value to compare; empty compares the value" },
      op:   { kind: "string", default: "==", values: OPS, doc: "the comparison" },
      to:   { kind: "any", doc: "what it compares against" },
    },
    receive: (port, v, node, out) => out(holds(pick(v, node.values.path), node.values.op, node.values.to) ? "yes" : "no", v),
  },
  counter: {
    doc: "counts what arrives on add and sends the count; reset sets it back to the start",
    inputs: ["add", "reset"],
    outputs: ["out"],
    docs: { add: "adds a step", reset: "back to the start", out: "the count, after each change" },
    values: {
      start: { kind: "number", default: 0, doc: "the count it starts from and resets to" },
      step:  { kind: "number", default: 1, doc: "how much each arrival adds" },
    },
    start: (values) => ({ count: values.start }),
    receive: (port, v, node, out) => {
      node.state.count = port === "reset" ? node.values.start : node.state.count + node.values.step;
      out("out", node.state.count);
    },
  },
  wait: {
    doc: "sends each value it receives a number of ticks later",
    inputs: ["in"],
    outputs: ["out"],
    docs: { in: "what to send later", out: "it, the ticks later" },
    values: { ticks: { kind: "number", default: 1, doc: "how many ticks it waits; 0 sends at once" } },
    start: () => ({ pending: [] }),
    receive: (port, v, node, out) => {
      if (!(node.values.ticks >= 1)) { out("out", v); return; }

      node.state.pending.push({ left: Math.floor(node.values.ticks), value: v });
    },
    pending: (node) => node.state.pending.map((p) => p.left),
    step: (node, out) => {
      const due = [];

      node.state.pending = node.state.pending.filter((p) => (--p.left > 0 ? true : (due.push(p.value), false)));
      for (const v of due) out("out", v);
    },
  },
  chance: {
    doc: "sends the value on yes with a probability, on no otherwise, drawn from the seeded stream",
    inputs: ["in"],
    outputs: ["yes", "no"],
    docs: { in: "the value to send on", yes: "the value, with probability p", no: "the value, otherwise" },
    values: { p: { kind: "number", default: 0.5, doc: "the probability of yes, from 0 to 1" } },
    receive: (port, v, node, out, env) => out(env.random.next() < node.values.p ? "yes" : "no", v),
  },
  get: {
    doc: "sends the store's value for a key whenever anything arrives",
    inputs: ["in"],
    outputs: ["out"],
    docs: { in: "anything: only its arrival counts", out: "the store's value for the key" },
    values: { key: { kind: "string", names: "store key", doc: "the store key" } },
    needs: ["store"],
    receive: (port, v, node, out, env) => out("out", env.store.get(node.values.key)),
  },
  set: {
    doc: "writes the value it receives to a key of the store",
    inputs: ["in"],
    outputs: [],
    docs: { in: "the value to write" },
    values: { key: { kind: "string", names: "store key", doc: "the store key" } },
    needs: ["store"],
    receive: (port, v, node, out, env) => env.store.set(node.values.key, v),
  },
  input: {
    doc: "a named input of this graph: what a use node of it receives on that port arrives here",
    inputs: [],
    outputs: ["out"],
    docs: { out: "what the use node received on this port" },
    values: { name: { kind: "string", doc: "the port's name on the use node" } },
    receive: (port, v, node, out) => out("out", v),
  },
  output: {
    doc: "a named output of this graph: what arrives here leaves a use node of it on that port",
    inputs: ["in"],
    outputs: [],
    docs: { in: "what leaves the use node on this port" },
    values: { name: { kind: "string", doc: "the port's name on the use node" } },
    receive: (port, v, node, out) => out("out", v),
  },
  use: {
    doc: "runs another graph inside this one; its ports are that graph's input and output nodes",
    inputs: [],
    outputs: [],
    ports: true,
    values: { graph: { kind: "string", names: "graph", doc: "the id of the graph it runs" } },
  },
  light: {
    doc: "turns a light on, off or over, or sets its intensity to the number it receives",
    inputs: ["on", "off", "toggle", "intensity"],
    outputs: [],
    docs: { on: "turns it on", off: "turns it off", toggle: "flips it", intensity: "sets its intensity to the number" },
    values: { light: { kind: "string", names: "light", doc: "the light's id or name" } },
    needs: ["lighting"],
    receive: (port, v, node, out, env) => {
      const light = env.lighting.getLight(node.values.light);
      if (!light) throw new Error(`no light "${node.values.light}"`);

      if (port === "intensity") { if (Number.isFinite(v)) light.intensity = v; return; }

      light.visible = port === "toggle" ? !light.visible : port === "on";
    },
  },
  timeline: {
    doc: "plays a timeline when its needs hold, or stops it; sends what arrived on started or refused",
    inputs: ["play", "stop"],
    outputs: ["started", "refused"],
    docs: { play: "plays it from the start", stop: "stops it where it is", started: "it started playing", refused: "its needs did not hold" },
    values: { timeline: { kind: "string", names: "timeline", doc: "the timeline's id" } },
    needs: ["timelines"],
    receive: (port, v, node, out, env) => {
      if (port === "stop") { env.timelines.stop(node.values.timeline); return; }

      out(env.timelines.play(node.values.timeline) ? "started" : "refused", v);
    },
  },
};

// whether a value fits a node value's kind
function fits(kind, v) {
  return kind === "any" || typeof v === kind;
}

// create the behaviour system
export function createBehaviours(options) {

  options ??= {};

  const report = reporter("behavr");
  const types = { ...BUILTIN };
  const running = new Map();         // graph id -> { nodes, wires, sources, steppers, uses }
  const known = new Map();           // graph id -> the graph as taken, running or not
  const held = new Map();            // graph id -> { graph, run }, waiting for graphs it uses
  const waiting = new Map();         // copy id -> { id, self }, attached before its graph was known
  const subscribed = new Map();      // event type -> unsubscribe
  const env = { events: options.events ?? null, store: options.store ?? null, lighting: options.lighting ?? null,
    timelines: options.timelines ?? null, random: null };

  const tracers = new Set();

  let queue = [];                    // events emitted since the last tick
  let seq = 0;                       // the last event number given
  let ticks = 0;
  let cause = null;                  // the node running right now, for events it emits
  let dropped = 0;                   // events refused this tick, the queue being full
  let last = null;                   // the last tick's trace
  let disposed = false;

  // the game's node types, kept apart from the built-ins
  for (const [name, type] of Object.entries(options.nodes ?? {})) {
    if (BUILTIN[name]) throw new TypeError(`node type "${name}" is built in`);
    if (!type || typeof type !== "object") throw new TypeError(`node type "${name}" needs a definition`);
    types[name] = type;
  }

  // the problems of a graph against the node types: shape, ids, types, values and wires -> problem[]
  function check(graph) {
    const problems = [];

    if (!graph || typeof graph !== "object" || !Array.isArray(graph.nodes)) return [{ code: "shape", message: "a graph needs a nodes array" }];

    if (graph.wires !== undefined && !Array.isArray(graph.wires)) problems.push({ code: "shape", message: "wires must be an array" });

    const byId = new Map();

    for (const node of graph.nodes) {
      const id = node?.id;
      const type = types[node?.type];

      if (typeof id !== "string" || id === "") { problems.push({ code: "id", message: "a node needs a string id" }); continue; }

      if (byId.has(id)) { problems.push({ code: "id", node: id, message: `node id "${id}" is used twice` }); continue; }

      byId.set(id, node);
      if (!type) { problems.push({ code: "type", node: id, message: `node "${id}" has an unknown type "${node.type}"` }); continue; }

      if (id.includes(SEP)) problems.push({ code: "id", node: id, message: `node id "${id}" may not hold "${SEP}"` });

      if (node.type === "use" && typeof node.values?.graph === "string" && !known.has(node.values.graph)) {
        problems.push({ code: "use", node: id, message: `node "${id}" uses graph "${node.values.graph}", which is not known` });
      }

      for (const [key, v] of Object.entries(node.values ?? {})) {
        const spec = type.values?.[key];
        if (!spec) problems.push({ code: "value", node: id, message: `node "${id}" has no value "${key}"` });
        else if (!fits(spec.kind, v)) problems.push({ code: "value", node: id, message: `node "${id}" value "${key}" must be a ${spec.kind}` });
        else if (spec.values && !spec.values.includes(v)) {
          problems.push({ code: "value", node: id, message: `node "${id}" value "${key}" must be one of ${spec.values.join(", ")}` });
        }
      }

      for (const [key, spec] of Object.entries(type.values ?? {})) {
        if (spec.default === undefined && spec.kind !== "any" && node.values?.[key] === undefined) {
          problems.push({ code: "value", node: id, message: `node "${id}" needs a value "${key}"` });
        }
      }

    }

    for (const [i, wire] of (Array.isArray(graph.wires) ? graph.wires : []).entries()) {
      const [fromId, fromPort] = Array.isArray(wire?.from) ? wire.from : [];
      const [toId, toPort] = Array.isArray(wire?.to) ? wire.to : [];
      const from = byId.get(fromId), to = byId.get(toId);

      if (!from || !to) { problems.push({ code: "wire", wire: i, message: `wire ${i} joins a node that does not exist` }); continue; }

      const outs = portsOf(from)?.outputs, ins = portsOf(to)?.inputs;

      if (outs && !outs.includes(fromPort)) problems.push({ code: "wire", wire: i, message: `wire ${i}: node "${fromId}" has no output "${fromPort}"` });

      if (ins && !ins.includes(toPort)) problems.push({ code: "wire", wire: i, message: `wire ${i}: node "${toId}" has no input "${toPort}"` });
    }

    return problems;
  }

  // a node's ports: its type's, or a use node's from the graph it runs -> { inputs, outputs } | null
  function portsOf(node) {
    const type = types[node?.type];
    if (!type) return null;
    if (!type.ports) return { inputs: type.inputs, outputs: type.outputs };

    const graph = known.get(node.values?.graph);
    return graph ? ports(graph) : null;
  }

  // a graph's own ports, from its input and output nodes, in file order -> { inputs, outputs }
  function ports(graph) {
    if (typeof graph === "string") graph = known.get(graph);

    // the distinct names of one kind of port node
    const names = (type) => [...new Set((graph?.nodes ?? []).filter((n) => n?.type === type && typeof n.values?.name === "string").map((n) => n.values.name))];
    return { inputs: names("input"), outputs: names("output") };
  }

  // a graph with every use laid in, under prefixed ids; uses gets every graph it used -> { nodes, wires }
  function layIn(graph, prefix, stack, uses) {
    const nodes = [], wires = [];
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));

    for (const n of graph.nodes) {
      if (n.type !== "use") { nodes.push({ id: prefix + n.id, type: n.type, values: n.values }); continue; }

      const id = n.values.graph;
      if (stack.includes(id)) throw new Error(`graph "${stack[0]}" uses itself through ${[...stack.slice(1), id].join(" > ")}`);

      const inner = known.get(id);
      if (!inner) throw new Error(`graph "${id}" is not known`);

      uses.add(id);
      const laid = layIn(inner, prefix + n.id + SEP, [...stack, id], uses);
      nodes.push(...laid.nodes);
      wires.push(...laid.wires);
    }

    // a wire end on a use node lands on the input or output nodes of that name inside it
    const ends = (id, port, kind) => {
      const n = byId.get(id);
      if (n?.type !== "use") return [[prefix + id, port]];

      const inner = known.get(n.values.graph);
      return inner.nodes.filter((m) => m.type === kind && m.values?.name === port).map((m) => [prefix + id + SEP + m.id, kind === "input" ? "in" : "out"]);
    };

    for (const w of graph.wires ?? []) {
      for (const from of ends(w.from[0], w.from[1], "output")) for (const to of ends(w.to[0], w.to[1], "input")) wires.push({ from, to });
    }

    return { nodes, wires };
  }

  // a node's values, defaults filled in
  function valuesOf(node, type) {
    const values = {};
    for (const [key, spec] of Object.entries(type.values ?? {})) values[key] = node.values?.[key] ?? spec.default;
    return values;
  }

  // follow the bus for every event type an on node listens to, and drop the ones nothing listens to anymore
  function follow() {
    const wanted = new Set();

    for (const g of running.values()) for (const node of g.sources) wanted.add(node.values.event);
    for (const [type, off] of subscribed) if (!wanted.has(type)) { off(); subscribed.delete(type); }

    if (!env.events) return;

    for (const type of wanted) {
      if (!subscribed.has(type)) subscribed.set(type, env.events.on(type, (payload) => enqueue(type, payload)));
    }
  }

  // queue one event for the next tick, numbered and with its cause, unless the queue is full
  function enqueue(type, payload) {
    if (queue.length >= MAX_QUEUE) {
      if (dropped++ === 0) report.warning("overload", `more than ${MAX_QUEUE} events queued for one tick; the rest are dropped`, { type });
      return;
    }

    queue.push({ seq: ++seq, type, payload, at: ticks, cause });
  }

  // take a graph, or keep the running one when it has problems; run: false only makes it known -> problem[]
  function setGraph(id, graph, opts) {
    if (typeof id !== "string" || id === "") throw new TypeError("setGraph needs a graph id");
    if (id.includes(AT)) throw new TypeError(`a graph id may not hold "${AT}"`);
    if (disposed) return [];

    const run = opts?.run ?? true;
    const problems = check(graph);

    if (problems.length) {
      const waiting = problems.every((p) => p.code === "use");
      if (waiting) held.set(id, { graph, run });

      const kept = running.has(id) ? "the running version stays" : waiting ? "held until the graphs it uses are known" : "not run";
      report.warning("graph", `graph "${id}" has ${problems.length} problem(s); ${kept}`, { graph: id, problems });
      return problems;
    }

    const laid = lay(id, graph);
    if (laid.problems.length) return laid.problems;

    held.delete(id);
    known.set(id, graph);

    if (run) take(id, laid, id, null);
    else if (running.delete(id)) follow();

    // its copies and what uses it are taken again, and what waited for it is tried
    for (const [other, g] of [...running]) {
      if (other === id) continue;
      if (g.source === id) take(other, laid, id, g.self);
      else if (g.uses.has(id)) retake(other);
    }

    for (const [copy, w] of [...waiting]) if (w.id === id) { waiting.delete(copy); attach(w.id, w.self); }
    for (const [other, h] of [...held]) if (h.graph.nodes.some((n) => n?.type === "use" && n.values?.graph === id)) setGraph(other, h.graph, { run: h.run });

    return [];
  }

  // lay a graph's uses in, or report why it can't be -> { nodes, wires, uses, problems }
  function lay(id, graph) {
    const uses = new Set();

    try {
      return { ...layIn(graph, "", [id], uses), uses, problems: [] };
    } catch (e) {
      const problems = [{ code: "use", message: e.message }];
      report.warning("graph", `graph "${id}" has 1 problem(s); ${running.has(id) ? "the running version stays" : "not run"}`, { graph: id, problems });
      return { problems };
    }
  }

  // string values with every "{self}" read as self, at any depth
  function fill(v, self) {
    if (self == null) return v;
    if (typeof v === "string") return v.split(SELF).join(self);
    if (Array.isArray(v)) return v.map((x) => fill(x, self));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, self)]));
    return v;
  }

  // run a laid graph as id (its own, or a copy for self), keeping the state of every node whose id and type are unchanged
  function take(id, laid, source, self) {
    const before = running.get(id);
    const nodes = new Map();

    for (const n of laid.nodes) {
      const type = types[n.type];
      const values = fill(valuesOf(n, type), self);
      const kept = before?.nodes.get(n.id);
      const state = kept && kept.type === n.type ? kept.state : (type.start ? type.start(values) : {});
      nodes.set(n.id, { id: n.id, type: n.type, values, state });
    }

    const wires = new Map();       // "node\u0000port" -> [[node, port], ...] in file order

    for (const w of laid.wires) {
      const key = w.from[0] + "\u0000" + w.from[1];
      if (!wires.has(key)) wires.set(key, []);
      wires.get(key).push(w.to);
    }

    const all = [...nodes.values()];
    const at = [...running.keys()].indexOf(id);
    const entry = { nodes, wires, sources: all.filter((n) => n.type === "on"), steppers: all.filter((n) => types[n.type].step), uses: laid.uses, source, self };

    if (at < 0) running.set(id, entry);
    else {
      // a retaken graph keeps its place in the run order
      const order = [...running];
      order[at] = [id, entry];
      running.clear();
      for (const [k, v] of order) running.set(k, v);
    }

    follow();
  }

  // take a running graph or copy again, after a graph it uses changed
  function retake(id) {
    const g = running.get(id);
    const laid = lay(g.source, known.get(g.source));
    if (!laid.problems.length) take(id, laid, g.source, g.self);
  }

  // run a known graph once more for what it belongs to, as "<id>@<self>" -> problem[]
  function attach(id, self) {
    if (typeof id !== "string" || id === "" || id.includes(AT)) throw new TypeError("attach needs a graph id");
    if (typeof self !== "string" || self === "" || self.includes(AT)) throw new TypeError(`attach needs what the copy is for, a name without "${AT}"`);
    if (disposed) return [];

    const copy = id + AT + self;

    if (!known.has(id)) {
      waiting.set(copy, { id, self });
      const problems = [{ code: "use", message: `graph "${id}" is not known; "${copy}" waits for it` }];
      report.warning("graph", problems[0].message, { graph: copy, problems });
      return problems;
    }

    const laid = lay(id, known.get(id));
    if (laid.problems.length) return laid.problems;

    take(copy, laid, id, self);
    return [];
  }

  // stop one attached copy
  function detach(id, self) {
    const copy = id + AT + self;
    waiting.delete(copy);
    if (running.delete(copy)) follow();
  }

  // stop and forget a graph, and every copy of it
  function removeGraph(id) {
    running.delete(id);
    for (const [k, g] of [...running]) if (g.source === id) running.delete(k);
    for (const [k, w] of [...waiting]) if (w.id === id) waiting.delete(k);
    known.delete(id);
    held.delete(id);
    follow();
  }

  // run one graph's cascade from a set of first sends, breadth first, within the budget; fired gets every arrival
  function cascade(graphId, g, first, fired) {
    const fifo = [];

    let sent = 0;

    // queue a value out of a node's port toward every wire leaving it
    const out = (from, port, v) => {
      for (const [to, toPort] of g.wires.get(from + "\u0000" + port) ?? []) fifo.push([to, toPort, v]);
    };

    first(out);

    for (let i = 0; i < fifo.length; i++) {
      if (++sent > BUDGET) {
        report.warning("overload", `graph "${graphId}" sent more than ${BUDGET} values in one tick; stopped until the next`, { graph: graphId });
        return;
      }

      const [toId, port, v] = fifo[i];
      const node = g.nodes.get(toId);
      const type = types[node.type];

      fired?.push([toId, port]);
      cause = { graph: graphId, node: toId };

      try {
        const missing = (type.needs ?? []).find((need) => !env[need]);
        if (missing) throw new Error(`node "${toId}" needs ${missing}, and this system has none`);

        type.receive?.(port, v, node, (p, value) => out(toId, p, value), env);
      } catch (e) {
        report.error("node", e, { graph: graphId, node: toId, type: node.type });
      } finally {
        cause = null;
      }
    }

  }

  // run waits, then deliver every event queued before this tick
  function tick(ctx, world) {
    if (disposed) return;

    env.random = ctx?.random ?? env.random;
    env.events ??= world?.events ?? null;
    env.store ??= world?.store ?? null;
    env.lighting ??= world?.lighting ?? null;
    env.timelines ??= world?.timelines ?? null;

    if (subscribed.size === 0) follow();

    ticks++;

    const record = tracers.size || options.trace ? { tick: ticks, waits: [], events: [], next: [], dropped } : null;
    dropped = 0;

    // waits count down first
    for (const [id, g] of running) {
      if (g.steppers.length === 0) continue;

      const fired = record ? [] : null;

      cascade(id, g, (out) => {
        for (const node of g.steppers) {
          try {
            types[node.type].step(node, (p, v) => out(node.id, p, v), env);
          } catch (e) {
            report.error("node", e, { graph: id, node: node.id, type: node.type });
          }
        }
      }, fired);

      if (fired?.length) record.waits.push({ graph: id, fired });
    }

    // then everything queued before this tick, in arrival order; what this tick emits waits for the next
    const due = queue;
    queue = [];

    for (const event of due) {
      const entry = record ? { seq: event.seq, type: event.type, at: event.at, cause: event.cause, graphs: [] } : null;

      for (const [id, g] of running) {
        const listening = g.sources.filter((n) => n.values.event === event.type);
        if (listening.length === 0) continue;

        const fired = entry ? [] : null;

        cascade(id, g, (out) => {
          for (const node of listening) {
            fired?.push([node.id, null]);
            out(node.id, "out", event.payload);
          }
        }, fired);
        entry?.graphs.push({ graph: id, fired });
      }

      record?.events.push(entry);
    }

    if (!record) return;

    record.next = upcoming();
    last = record;

    for (const fn of [...tracers]) {
      try { fn(record); } catch (e) { report.error("hook", e, { hook: "onTrace" }); }
    }
  }

  // the queued events, without their payloads, in delivery order
  function upcoming() {
    return queue.map((e) => ({ seq: e.seq, type: e.type, at: e.at, cause: e.cause }));
  }

  // what the next tick delivers and every wait still counting down -> { queued, waits }
  function pending() {
    const waits = [];

    for (const [id, g] of running) {
      for (const node of g.nodes.values()) {
        const left = types[node.type].pending?.(node);
        if (left?.length) waits.push({ graph: id, node: node.id, left });
      }
    }

    return { queued: upcoming(), waits };
  }

  // the last tick's trace, when tracing -> trace | null
  function trace() {
    return last;
  }

  // hear every tick's trace -> () => void
  function onTrace(fn) {
    if (typeof fn !== "function") throw new TypeError("onTrace needs a listener function");
    tracers.add(fn);
    return () => { tracers.delete(fn); };
  }

  // the ids of the running graphs, in the order they run -> string[]
  function graphs() {
    return [...running.keys()];
  }

  // the ids of every graph taken, running or not -> string[]
  function knownGraphs() {
    return [...known.keys()];
  }

  // every node type as plain data, for tools -> { [type]: { doc, inputs, outputs, docs, values, needs } }
  function nodeTypes() {
    const out = {};

    for (const [name, t] of Object.entries(types)) {
      const values = {};
      for (const [key, spec] of Object.entries(t.values ?? {})) values[key] = { ...spec, values: spec.values ? [...spec.values] : undefined };
      const needs = [...(t.needs ?? [])];
      const ports = { inputs: [...t.inputs], outputs: [...t.outputs], docs: { ...t.docs } };
      out[name] = { doc: t.doc ?? "", ...ports, values, needs, builtin: !!BUILTIN[name], ports: !!t.ports };
    }

    return out;
  }

  // the run as data: ticks, the event count, the queue, and every node's state -> { ticks, seq, queue, graphs }
  function snapshot() {
    const out = { ticks, seq, queue: structuredClone(queue), graphs: {} };

    for (const [id, g] of running) {
      out.graphs[id] = {};
      for (const node of g.nodes.values()) out.graphs[id][node.id] = { type: node.type, state: structuredClone(node.state) };
    }

    return out;
  }

  // resume a run from a snapshot; nodes that no longer match keep their own state
  function restore(snap) {
    if (!snap || typeof snap !== "object") throw new TypeError("restore needs a snapshot");

    ticks = Number.isFinite(snap.ticks) ? snap.ticks : ticks;
    seq = Number.isFinite(snap.seq) ? Math.max(seq, snap.seq) : seq;
    queue = Array.isArray(snap.queue) ? structuredClone(snap.queue).filter((e) => e && typeof e.type === "string") : [];

    for (const [id, nodes] of Object.entries(snap.graphs ?? {})) {
      const g = running.get(id);
      if (!g) continue;

      for (const [nodeId, saved] of Object.entries(nodes)) {
        const node = g.nodes.get(nodeId);
        if (node && node.type === saved?.type) node.state = structuredClone(saved.state);
      }
    }
  }

  // stop every graph and leave the bus
  function dispose() {
    disposed = true;
    running.clear();
    follow();
    queue = [];
  }

  // return graph, node and queue counts
  function stats() {
    let nodes = 0;
    for (const g of running.values()) nodes += g.nodes.size;
    return { graphs: running.size, nodes, queued: queue.length, ticks };
  }

  for (const [id, graph] of Object.entries(options.library ?? {})) setGraph(id, graph, { run: false });
  for (const [id, graph] of Object.entries(options.graphs ?? {})) setGraph(id, graph);

  const api = {
    id: options.id ?? "behavr", // the system id
    phase: "update",            // runs in the update phase
    order: 27,                  // after triggers (25) and targeting (26)
    tick,                       // run waits, then the queued events
    setGraph,                   // take a graph by id -> problem[]
    removeGraph,                // stop and forget a graph and its copies
    attach,                     // run a known graph as a copy for one thing -> problem[]
    detach,                     // stop one copy
    graphs,                     // the running graph ids -> string[]
    known: knownGraphs,         // every taken graph id, running or not -> string[]
    ports,                      // a graph's input and output names -> { inputs, outputs }
    check,                      // a graph's problems -> problem[]
    nodeTypes,                  // the node types as data -> { [type]: description }
    pending,                    // what comes next -> { queued, waits }
    trace,                      // the last tick's trace -> trace | null
    onTrace,                    // hear each tick's trace -> () => void
    snapshot,                   // the run as data -> { ticks, queue, graphs }
    restore,                    // resume from a snapshot
    dispose,                    // stop and leave the bus
    stats,                      // graph, node and queue counts -> { graphs, nodes, queued, ticks }
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createBehaviours, {
  name:    "behavr",
  tier:    "system",
  summary: "authored graphs of nodes and wires, run one fixed step at a time",
  options: {
    events: {
      kind: "capability",
      of: "events",
      doc: "the bus on nodes listen to and emit nodes emit on"
    },
    store: {
      kind: "capability",
      of: "store",
      doc: "the values get and set nodes read and write"
    },
    lighting: {
      kind: "capability",
      of: "lights",
      doc: "the lights light nodes turn on and off"
    },
    timelines: {
      kind: "capability",
      of: "timeln",
      doc: "the timelines timeline nodes play and stop"
    },
    graphs: {
      kind: "value",
      type: "object",
      doc: "graphs to take and run at creation, by id"
    },
    library: {
      kind: "value",
      type: "object",
      doc: "graphs to know at creation without running them, by id, for use nodes"
    },
    nodes: {
      kind: "hook",
      doc: "extra node types by name, each { doc, inputs, outputs, values, needs?, start?, receive?, step? }"
    },
    trace: {
      kind: "value",
      type: "boolean",
      default: false,
      doc: "build every tick's trace even with no onTrace listener, for trace()"
    },
    id: {
      kind: "value",
      type: "string",
      default: "behavr",
      doc: "the system id"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "onReport",
    "tick",
    "setGraph",
    "removeGraph",
    "attach",
    "detach",
    "graphs",
    "known",
    "ports",
    "check",
    "nodeTypes",
    "pending",
    "trace",
    "onTrace",
    "snapshot",
    "restore",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "reports",
    "disposed"
  ],
  reports: [
    "graph",
    "overload",
    "node",
    "hook"
  ],
  system: {
    phase: "update",
    order: 27
  }
});