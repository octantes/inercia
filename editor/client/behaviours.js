// behaviours is what the editor knows about behaviour files, the graphs inercia's behavr system runs
// owns checking a behaviour file, and the round trip between the file and the patchbay board that edits it

// CONTRACT: checkBehaviour(path, data, engine, places?) -> [{ level, from, text }];
//   nodeTypes(engine) -> { [type]: desc } | null;
//   textOf(type, values) -> string; valuesOf(type, text, desc) -> { values } | { problem };
//   toBoard(data, types, library?) -> patchbay markup; boardNodes(data) -> [{ [attribute]: value }];
//   fromBoard(records, types, library?) -> { data, ids, problems }; portsOf(graph) -> { inputs, outputs };
//   suggestions(files, manifests?) -> { event, light, "store key", graph, trigger, character, timeline }

// INVARIANTS
// a file is project/behaviours/<id>.json: { version, kind: "behaviour", nodes, wires }
// a node is { id, type, values, at: [x, y] }; a wire is { from: [node, port], to: [node, port] }
// inercia's own behavr check judges the graph: what the game would refuse, this reports
// at is the node's place on its board, two finite numbers when present; the game ignores it
// a light node naming a light no level has is a warning, since the game may make one
// a missing or mismatched kind is a warning; nothing here writes
// suggestions are sorted names, read from every manifest and from the project's files by path
// on the board a node is <scv-logic data-type="bh-<type>">: file id in data-x-node, values as its one line of text
// node types live inline in the page, one definition per type
// a wire is a channel named "<from node>@<port>", one per output port, so a fan-out is one channel
// reading a board back, a channel's name means nothing; only which ends share it
// a token with no port is the node's first port, as when a drag ends on a node's body
// textOf and valuesOf are inverses for every value a node type takes
// a compare reads "<path> <op> <to>", a counter "<step> from <start>", a gate "open" or "closed"
// a value node reads json or bare text, a one-value type its value, anything else json
// fromBoard keeps every id it is given; a new node takes the first free "<type>-<n>"
// an unknown type or unreadable text is a problem and the node is left out, never guessed
// a use node runs another behaviour, as the type "bh-use--<id>" with that behaviour's inputs and outputs as ports
// library is { id: behaviour file }, every behaviour of the project
// given places.behaviours, a use of a missing behaviour, or one leading back to itself, is an error
// given places.timelines, a timeline node naming a missing timeline is an error

// one behaviour system with no capabilities, kept per engine, only for its check and its node types
const checkers = new WeakMap();

// the checking system for an engine module, or null when the engine has none
function checker(engine) {
  if (!engine?.createBehaviours) return null;
  if (!checkers.has(engine)) checkers.set(engine, engine.createBehaviours());
  return checkers.get(engine);
}

// a graph's problems as behavr sees them, knowing every other behaviour when given them -> problem[]
function graphProblems(id, data, engine, library) {
  const graph = { nodes: data.nodes, wires: data.wires ?? [] };
  if (!library?.size || !engine?.createBehaviours) return checker(engine)?.check(graph) ?? [];

  // a system of its own, silent, knowing the rest of the project
  const system = engine.createBehaviours();
  system.onReport(() => {});

  try {
    for (const [other, g] of library) if (other !== id && g && Array.isArray(g.nodes)) system.setGraph(other, { nodes: g.nodes, wires: g.wires ?? [] },
      { run: false });
    return system.setGraph(id, graph, { run: false });
  } finally {
    system.dispose();
  }
}

// the first path of uses that leads from a behaviour back to itself, or null -> string[] | null
function cycle(self, data, library) {
  // the behaviours one file uses
  const usesOf = (g) => (Array.isArray(g?.nodes) ? g.nodes : []).filter((n) => n?.type === "use" && typeof n.values?.graph === "string").map((n) => n.values.graph);

  // depth first through what each one uses, never twice on one path
  const walk = (ids, path) => {
    for (const id of ids) {
      if (id === self) return [...path, id];
      if (path.includes(id)) continue;
      const found = walk(usesOf(library.get(id)), [...path, id]);
      if (found) return found;
    }
    return null;
  };

  return walk(usesOf(data), []);
}

// a behaviour's ports: the names of its input and output nodes, in file order -> { inputs, outputs }
export function portsOf(graph) {
  // the distinct names of one kind of port node
  const names = (type) => [...new Set((Array.isArray(graph?.nodes) ? graph.nodes : []).filter((n) => n?.type === type
    && typeof n.values?.name === "string").map((n) => n.values.name))];
  return { inputs: names("input"), outputs: names("output") };
}

// every node type the engine offers, as data -> { [type]: description } | null
export function nodeTypes(engine) {
  return checker(engine)?.nodeTypes() ?? null;
}

// the problems of one behaviour file -> [{ level, from, text }]
export function checkBehaviour(path, data, engine, places = null) {
  const out = [];

  // one problem, named by the file
  const say = (level, text) => out.push({ level, from: "project", text: `${path}: ${text}` });

  if (!data || typeof data !== "object" || Array.isArray(data)) { say("error", "a behaviour file is an object"); return out; }

  if (data.kind !== "behaviour") say("warning", `kind is ${JSON.stringify(data.kind)}, expected "behaviour"`);

  const self = /([\w-]+)\.json$/.exec(path)?.[1] ?? "this";
  const loop = places?.behaviours ? cycle(self, data, places.behaviours) : null;
  if (loop) say("error", `it uses itself through ${loop.join(" > ")}`);
  for (const p of graphProblems(self, data, engine, places?.behaviours)) if (!(loop && p.code === "use")) say("error", p.message);

  for (const node of Array.isArray(data.nodes) ? data.nodes : []) {
    if (node?.at !== undefined && !(Array.isArray(node.at) && node.at.length === 2 && node.at.every(Number.isFinite))) {
      say("error", `node "${node?.id}" has no usable place on its board`);
    }

    if (places?.lights && node?.type === "light" && typeof node.values?.light === "string" && !places.lights.has(node.values.light)) {
      say("warning", `node "${node.id}" names light "${node.values.light}", which no level has`);
    }

    if (places?.timelines && node?.type === "timeline" && typeof node.values?.timeline === "string" && !places.timelines.has(node.values.timeline)) {
      say("error", `node "${node.id}" plays timeline "${node.values.timeline}", which does not exist`);
    }
  }

  return out;
}

// the patchbay node type of a behaviour node, a use node's naming the behaviour it runs
const BOARD_TYPE = (type, values) => (type === "use" ? "bh-use--" + values?.graph : "bh-" + type);

// a board type read back as a behaviour node type and the values it carries -> { type, values } | null
function fromBoardType(name) {
  if (typeof name !== "string" || !name.startsWith("bh-")) return null;
  if (name.startsWith("bh-use--")) return { type: "use", values: { graph: name.slice(8) } };
  return { type: name.slice(3), values: null };
}

// node icons, drawn like scavenger's: 14 grid, 1px lines on half pixels, no fill
const ICONS = {
  on: '<circle cx="7" cy="7" r="3.5"/><circle cx="7" cy="7" r="1"/>',
  emit: '<path d="M3.5 7h7M8 4.5 10.5 7 8 9.5"/>',
  value: '<path d="M4.5 4.5h5v5h-5z"/>',
  gate: '<path d="M3.5 7h2.5M8 7h2.5M6 4.5v5M8 4.5v5"/>',
  compare: '<path d="M4 5.5h6M4 8.5h6"/>',
  counter: '<path d="M5.5 3.5v7M8.5 3.5v7M3.5 5.5h7M3.5 8.5h7"/>',
  wait: '<path d="M4.5 3.5h5l-5 7h5z"/>',
  chance: '<path d="M3.5 3.5h7v7h-7zM5.5 5.5h.5M8 8h.5"/>',
  get: '<path d="M7 3.5v7M4.5 8 7 10.5 9.5 8"/>',
  set: '<path d="M7 10.5v-7M4.5 6 7 3.5 9.5 6"/>',
  input: '<path d="M3.5 7h5M6.5 4.5 9 7 6.5 9.5M10.5 3.5v7"/>',
  output: '<path d="M3.5 3.5v7M5.5 7h5M8.5 4.5 11 7 8.5 9.5"/>',
  use: '<path d="M3.5 3.5h7v7h-7zM5.5 5.5h3v3h-3z"/>',
  light: '<path d="M7 3.5a2.5 2.5 0 0 1 1.5 4.5v1h-3v-1A2.5 2.5 0 0 1 7 3.5zM5.5 10.5h3"/>',
};

// what each node does, in scavenger's colours: sources cristal, what acts on the world lirio, logic the default
const ROLE = { on: "var(--input)", input: "var(--input)", emit: "var(--output)", output: "var(--output)", set: "var(--output)", light: "var(--output)" };

// how a type's values read as one line of text, for the ones with a shape of their own
const FORMATS = {
  compare: "path op to, like name == \"door\"",
  counter: "step, or step from start",
  gate: "open or closed",
  value: "json, or bare text",
};

// a value as text: strings bare, everything else json
const show = (v) => (typeof v === "string" ? v : JSON.stringify(v));

// text as a value: json when it reads, else the text itself
const read = (text) => { try { return JSON.parse(text); } catch { return text; } };

// a node's values as its one line of text -> string
export function textOf(type, values) {
  values ??= {};

  if (type === "use") return "";
  if (type === "compare") return `${values.path || "value"} ${values.op ?? "=="} ${JSON.stringify(values.to ?? null)}`;
  if (type === "counter") return (values.start ?? 0) === 0 ? String(values.step ?? 1) : `${values.step ?? 1} from ${values.start}`;
  if (type === "gate") return values.open === false ? "closed" : "open";
  if (type === "value") return JSON.stringify(values.value ?? null);

  const keys = Object.keys(values);
  if (keys.length === 0) return "";
  if (keys.length === 1) return show(values[keys[0]]);

  return JSON.stringify(values);
}

// a node's one line of text as its values, against its type's description -> { values } | { problem }
export function valuesOf(type, text, desc) {
  text = String(text ?? "").trim();
  if (type === "use") return { values: {} };
  const specs = desc?.values ?? {};
  const keys = Object.keys(specs);

  if (type === "compare") {
    const m = /^(\S+)\s*(==|!=|<=|>=|<|>)\s*(.+)$/.exec(text);
    if (!m) return { problem: `"${text}" is not ${FORMATS.compare}` };
    return { values: { path: m[1] === "value" ? "" : m[1], op: m[2], to: read(m[3]) } };
  }

  if (type === "counter") {
    const m = /^(-?[\d.]+)(?:\s+from\s+(-?[\d.]+))?$/.exec(text || "1");
    if (!m || !Number.isFinite(+m[1]) || (m[2] !== undefined && !Number.isFinite(+m[2]))) return { problem: `"${text}" is not ${FORMATS.counter}` };
    return { values: m[2] === undefined ? { step: +m[1] } : { step: +m[1], start: +m[2] } };
  }

  if (type === "gate") {
    if (text !== "" && text !== "open" && text !== "closed") return { problem: `"${text}" is not ${FORMATS.gate}` };
    return { values: { open: text !== "closed" } };
  }

  if (type === "value") return { values: { value: text === "" ? null : read(text) } };

  if (keys.length === 0) return { values: {} };

  if (keys.length === 1) {
    const [key] = keys, spec = specs[key];
    if (text === "") return spec.default === undefined ? { problem: `needs ${spec.doc ?? key}` } : { values: {} };

    const v = spec.kind === "number" ? Number(text) : spec.kind === "boolean" ? text === "true" : spec.kind === "any" ? read(text) : text;
    if (spec.kind === "number" && !Number.isFinite(v)) return { problem: `"${text}" is not a number` };
    return { values: { [key]: v } };
  }

  try { return { values: JSON.parse(text || "{}") }; } catch { return { problem: `"${text}" is not json` }; }
}

// escape text for an attribute
const attr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// a node definition script, inline in the generated page
const nodeDef = (def) => '<script type="scv/node" data-scv-node>defineNode(' + JSON.stringify(def).replace(/</g, "\\u003c") + ");</" + "script>";

// a behaviour file as patchbay markup: one node type per engine type, then the nodes, wired by channel -> string
export function toBoard(data, types, library = {}, self = null) {
  const defs = Object.entries(types).filter(([, d]) => !d.ports).map(([type, d]) => nodeDef({
    name: BOARD_TYPE(type),
    label: type + ": " + d.doc + (FORMATS[type] ? " (" + FORMATS[type] + ")" : ""),
    placeholder: FORMATS[type] ?? Object.keys(d.values ?? {}).join(", "),
    inputType: Object.keys(d.values ?? {}).length ? "text" : false,
    openWidth: 220,
    inputs: d.inputs.map((name) => ({ name })),
    outputs: d.outputs.map((name) => ({ name })),
    icon: '<svg viewBox="0 0 14 14" aria-hidden="true">' + (ICONS[type] ?? '<path d="M7 3.5 10.5 7 7 10.5 3.5 7z"/>') + "</svg>",
    ...(ROLE[type] ? { color: ROLE[type] } : {}),
  }));

  // a use type per behaviour, never this one: using itself is never offered
  for (const [id, graph] of Object.entries(library)) {
    if (id === self || !/^[\w-]+$/.test(id)) continue;

    const { inputs, outputs } = portsOf(graph);

    defs.push(nodeDef({
      name: BOARD_TYPE("use", { graph: id }),
      label: "use " + id + ": runs that behaviour here, "
        + (inputs.length || outputs.length ? "in " + (inputs.join(", ") || "nothing") + ", out " + (outputs.join(", ") || "nothing")
        : "which has no input or output nodes yet"),
      inputType: false,
      inputs: inputs.map((name) => ({ name })),
      outputs: outputs.map((name) => ({ name })),
      icon: '<svg viewBox="0 0 14 14" aria-hidden="true">' + ICONS.use + "</svg>",
    }));
  }

  const els = boardNodes(data).map((n) => "<scv-logic " + Object.entries(n).map(([k, v]) => `${k}="${attr(v)}"`).join(" ") + "></scv-logic>");

  return defs.join("") + els.join("");
}

// a behaviour file's nodes as the attributes of their board elements, wired by channel -> [{ [attribute]: value }]
export function boardNodes(data) {
  const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
  const channel = new Map();                                  // "node\u0000port" -> channel

  for (const w of Array.isArray(data?.wires) ? data.wires : []) {
    const key = w.from[0] + "\u0000" + w.from[1];
    if (!channel.has(key)) channel.set(key, "bh_" + channel.size);
  }

  const emits = new Map(), receives = new Map();

  for (const w of Array.isArray(data?.wires) ? data.wires : []) {
    const ch = channel.get(w.from[0] + "\u0000" + w.from[1]);
    const out = emits.get(w.from[0]) ?? new Set(), into = receives.get(w.to[0]) ?? [];
    out.add(ch + "@" + w.from[1]);
    into.push(ch + "@" + w.to[1]);
    emits.set(w.from[0], out);
    receives.set(w.to[0], into);
  }

  return nodes.map((n, i) => {
    const [x, y] = Array.isArray(n.at) ? n.at : [80 + (i % 4) * 220, 80 + Math.floor(i / 4) * 140];
    const e = emits.get(n.id), rc = receives.get(n.id);

    return {
      "data-type": BOARD_TYPE(n.type, n.values),
      "data-x-node": n.id,
      value: textOf(n.type, n.values),
      style: `left: ${x}px; top: ${y}px;`,
      ...(e ? { "data-scv-emits": [...e].join(" ") } : {}),
      ...(rc ? { "data-scv-receives": rc.join(" ") } : {}),
    };
  });
}

// a board's records { node, type, value, left, top, emits, receives } read back as a graph -> { data, ids, problems }
export function fromBoard(records, types, library = {}) {
  const problems = [], ids = [], nodes = [], taken = new Set();
  const read = records.map((r) => fromBoardType(r.type));

  // a record's ports: its type's, or the used behaviour's
  const portsAt = (i) => (read[i].type === "use" ? portsOf(library[read[i].values.graph]) : types[read[i].type]);
  const kept = records.map((r, i) => (read[i] && types[read[i].type] ? r : null));

  for (const r of kept) if (r && typeof r.node === "string" && r.node !== "" && !taken.has(r.node)) taken.add(r.node);

  const seen = new Set();
  const idOf = records.map(() => null);

  records.forEach((r, i) => {
    if (!kept[i]) { problems.push(`a ${r.type ?? "node"} is not a behaviour node and is not saved`); return; }

    const type = read[i].type;

    let id = typeof r.node === "string" && r.node !== "" && !seen.has(r.node) ? r.node : null;

    if (!id) {
      const base = type === "use" ? read[i].values.graph : type;

      let n = 1;
      while (taken.has(`${base}-${n}`)) n++;
      id = `${base}-${n}`;
      taken.add(id);
      ids.push([i, id]);
    }

    seen.add(id);

    const text = valuesOf(type, r.value, types[type]);
    if (text.problem) { problems.push(`node "${id}": ${text.problem}`); return; }

    idOf[i] = id;
    nodes.push({ id, type, values: read[i].values ?? text.values, at: [Math.round(r.left ?? 0), Math.round(r.top ?? 0)] });
  });

  // ends that share a channel are wired: every output on it to every input on it, in board order
  const outs = new Map(), wires = [];

  records.forEach((r, i) => {
    if (!idOf[i]) return;
    for (const [ch, port] of r.emits ?? []) (outs.get(ch) ?? outs.set(ch, []).get(ch)).push([idOf[i], port || portsAt(i).outputs[0]]);
  });

  records.forEach((r, i) => {
    if (!idOf[i]) return;
    for (const [ch, port] of r.receives ?? []) for (const from of outs.get(ch) ?? []) wires.push({ from, to: [idOf[i], port || portsAt(i).inputs[0]] });
  });

  return { data: { nodes, wires }, ids, problems };
}

// the names the project and the engine give for each kind of thing a value can name -> { [names]: [name] }
export function suggestions(files, manifests = []) {
  const out = { event: new Set(), light: new Set(), "store key": new Set(), graph: new Set(), trigger: new Set(), character: new Set(), timeline: new Set() };

  for (const m of manifests) for (const e of m?.events ?? []) out.event.add(e);

  for (const [path, data] of files) {
    const graph = /^behaviours\/([\w-]+)\.json$/.exec(path);

    if (graph) {
      out.graph.add(graph[1]);
      for (const n of Array.isArray(data?.nodes) ? data.nodes : []) {
        if ((n?.type === "on" || n?.type === "emit") && typeof n.values?.event === "string") out.event.add(n.values.event);
        if ((n?.type === "get" || n?.type === "set") && typeof n.values?.key === "string") out["store key"].add(n.values.key);
      }
    }

    if (/^levels\/[\w-]+\.lights\.json$/.test(path)) for (const l of data?.lights ?? []) if (l?.id) out.light.add(l.id);
    if (/^levels\/[\w-]+\.triggers\.json$/.test(path)) for (const t of data?.triggers ?? []) if (t?.id) out.trigger.add(t.id);

    const character = /^characters\/([\w-]+)\.json$/.exec(path);

    if (character) out.character.add(character[1]);

    const timeline = /^timelines\/([\w-]+)\.json$/.exec(path);

    if (timeline) {
      out.timeline.add(timeline[1]);

      for (const tr of Array.isArray(data?.tracks) ? data.tracks : []) {
        for (const c of Array.isArray(tr?.cues) ? tr.cues : []) if (typeof c?.event === "string") out.event.add(c.event);
        if (typeof tr?.target === "string" && tr.target.startsWith("store.")) out["store key"].add(tr.target.slice(6));
      }

      for (const n of Array.isArray(data?.needs) ? data.needs : []) if (typeof n?.key === "string") out["store key"].add(n.key);
    }
  }

  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].filter(Boolean).sort()]));
}