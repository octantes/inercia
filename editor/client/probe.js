// probe is what the server injects first into a game page the play tool loads (?editor in its url)
// owns forwarding the game's console, its uncaught errors, and the engine's diagnostics, metrics and traces

// CONTRACT: probe (classic script, side effects only) -> the game's errors and warnings reach the studio

// INVARIANTS
// the game is never changed on disk and never knows the studio: the probe forwards, then calls the real console
// a message to the parent is { editorProbe: 1, kind, level, text, source?, t }, "boot" first, once per load
// a text is at most 2000 characters
// the parent ignores anything not from its own origin
// the probe fails silently: it must never break the game it watches
// traces are gathered only while the parent asks: { editor: "trace", on: true }, again after each boot
// asked on again, every source is followed afresh, so a store sends its whole state once more
// they go at most every 100 ms: the nodes fired since the last send, each once, in firing order
// a store's trace goes up as { kind: "store", data: [{ source, snapshot?, values, removed }] }, its latest state per key
// { editor: "store", source, key, value } sets a value through that store's own set, found through monitor.source
// the engine's monitors are found on inercia's inspection hook, created here when the probe comes first
// every diagnostic goes up, earlier ones included; a monitor's metrics go up every second

(function () {
  if (window.parent === window) return;

  // send one message up
  var send = function (m) { try { m.editorProbe = 1; m.t = Date.now(); window.parent.postMessage(m, location.origin); } catch (e) {} };

  // one printable string from console arguments
  var text = function (args) {
    return Array.prototype.map.call(args, function (a) {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === "object") { try { return JSON.stringify(a); } catch (e) { return String(a); } }
      return String(a);
    }).join(" ").slice(0, 2000);
  };
  send({ kind: "boot", level: "info", text: location.pathname });
  ["error", "warn"].forEach(function (level) {
    var original = console[level];
    console[level] = function () {
      send({ kind: "console", level: level === "warn" ? "warning" : "error", text: text(arguments) });
      return original.apply(console, arguments);
    };
  });
  window.addEventListener("error", function (e) {
    send({ kind: "uncaught", level: "error", text: (e.error && e.error.stack) || e.message || "error", source: e.filename ? e.filename + ":" + e.lineno
      : undefined });
  });

  // the engine's diagnostics and metrics, from every monitor that appears
  var diagnostic = function (d) {
    send({ kind: "diagnostic", level: d.kind === "error" ? "error" : "warning", text: (d.source + " " + d.kind + " (" + d.code + "): " + d.message).slice(0, 2000),
      record: d });
  };

  // watch one monitor: what it already heard, what it hears next, and its metrics once a second
  var watch = function (monitor) {
    try {
      monitor.diagnostics.forEach(diagnostic);
      monitor.onDiagnostic(diagnostic);
      var timer = setInterval(function () {
        if (monitor.disposed) { clearInterval(timer); return; }
        try { send({ kind: "metrics", level: "info", data: monitor.metrics() }); } catch (e) {}
      }, 1000);
    } catch (e) {}
  };
  var HOOK = Symbol.for("inercia.inspect");
  var hook = window[HOOK] || (window[HOOK] = { monitors: new Set(), listeners: new Set() });
  hook.listeners.add(watch);
  hook.monitors.forEach(watch);

  // the traces, while the parent asks for them
  var tracing = false, offs = [], fired = new Map(), timer = 0;

  // gather one trace: a store's state and changes, or the nodes a graph fired
  var heard = function (t) {
    if (t.trace && (t.trace.snapshot || typeof t.trace.key === "string")) { stored(t.source, t.trace); return; }

    var add = function (graph, list) {
      var key = t.source + "\u0000" + graph;
      var set = fired.get(key) || new Set();
      list.forEach(function (f) { set.add(f[0]); });
      fired.set(key, set);
    };
    (t.trace.waits || []).forEach(function (w) { add(w.graph, w.fired); });
    (t.trace.events || []).forEach(function (e) { e.graphs.forEach(function (g) { add(g.graph, g.fired); }); });

    if (fired.size && !timer) timer = setTimeout(flush, 100);
  };

  // gather one store trace: a snapshot replaces what was gathered, a change or removal overwrites its key
  var stores = new Map();
  var stored = function (source, tr) {
    var s = stores.get(source) || { values: {}, removed: {} };
    if (tr.snapshot) { s.snapshot = tr.snapshot; s.values = {}; s.removed = {}; }
    else if (tr.removed) { s.removed[tr.key] = 1; delete s.values[tr.key]; }
    else { s.values[tr.key] = tr.value; delete s.removed[tr.key]; }
    stores.set(source, s);
    if (!timer) timer = setTimeout(flush, 100);
  };

  // send what fired since the last send
  var flush = function () {
    timer = 0;

    var data = [];

    fired.forEach(function (set, key) {
      var k = key.split("\u0000");
      if (set.size) data.push({ source: k[0], graph: k[1], nodes: Array.from(set).slice(0, 500) });
    });
    fired.clear();

    if (data.length) send({ kind: "trace", level: "info", data: data });

    var states = [];
    stores.forEach(function (s, source) { states.push({ source: source, snapshot: s.snapshot, values: s.values, removed: Object.keys(s.removed) }); });
    stores.clear();
    if (states.length) send({ kind: "store", level: "info", data: states });
  };

  // follow one monitor's traces
  var trace = function (monitor) {
    try { if (typeof monitor.onTrace === "function") offs.push(monitor.onTrace(heard)); } catch (e) {}
  };
  hook.listeners.add(function (monitor) { if (tracing) trace(monitor); });
  window.addEventListener("message", function (e) {
    var m = e.data;
    if (e.source !== window.parent || !m) return;

    // a value set from the studio goes through the store's own set, found by its source name
    if (m.editor === "store" && typeof m.source === "string" && typeof m.key === "string") {
      hook.monitors.forEach(function (monitor) {
        try { var s = monitor.source && monitor.source(m.source); if (s && typeof s.set === "function") s.set(m.key, m.value); } catch (x) {}
      });
      return;
    }

    if (m.editor !== "trace") return;
    if (!m.on && !tracing) return;

    // asked again while on, every source is followed afresh, so a new listener gets the stores' whole state
    offs.forEach(function (off) { try { off(); } catch (x) {} }); offs = []; fired.clear(); stores.clear();
    tracing = !!m.on;
    if (tracing) hook.monitors.forEach(trace);
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    send({ kind: "rejection", level: "error", text: (r && (r.stack || r.message)) || String(r) });
  });
})();