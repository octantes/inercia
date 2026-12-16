import test from "node:test";
import assert from "node:assert/strict";
import { factoryRecipes, engineFactories } from "./recipes.mjs";
import { defineFactory, finishApi, bindSignal, validateManifest, reporter, relayStats } from "../../control/factory.js";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const recipes = factoryRecipes();
const factories = engineFactories();

// round-trip a value through json to prove it is plain data
function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

test("every engine factory has a recipe and a frozen manifest", () => {
  assert.ok(factories.length >= 35);
  for (const [name, factory] of factories) {
    assert.ok(recipes[name], name + " has no recipe");
    assert.ok(factory.manifest, name + " has no manifest");
    assert.ok(Object.isFrozen(factory.manifest), name + " manifest is not frozen");
    assert.ok(Object.isFrozen(factory.manifest.options), name + " options are not frozen");
  }
});

test("each manifest lists exactly the api members, split into methods and values", () => {
  for (const [name, factory] of factories) {
    const api = recipes[name]({});
    const { methods, values } = factory.manifest;
    const listed = new Set([...methods, ...values]);
    const actual = new Set(Object.keys(api));
    assert.deepEqual([...actual].filter((k) => !listed.has(k)), [], name + " has unlisted members");
    assert.deepEqual([...listed].filter((k) => !actual.has(k)), [], name + " lists missing members");

    for (const m of methods) assert.equal(typeof api[m], "function", name + "." + m + " should be a method");
    for (const v of values) assert.notEqual(typeof api[v], "function", name + "." + v + " should be a value");

    api.dispose();
  }
});

test("stats() is json-safe and dispose() is idempotent with a live disposed flag", () => {
  for (const [name] of factories) {
    const api = recipes[name]({});
    const stats = api.stats();
    assert.equal(typeof stats, "object", name);
    assert.deepEqual(jsonSafe(stats), jsonSafe(stats), name);
    assert.equal(api.disposed, false, name + " starts disposed");
    api.dispose();
    api.dispose();
    assert.equal(api.disposed, true, name + " not disposed after dispose()");
  }
});

test("an aborted signal disposes, and an already-aborted signal disposes at creation", () => {
  for (const [name] of factories) {
    const controller = new AbortController();
    const api = recipes[name]({ signal: controller.signal });
    assert.equal(api.disposed, false, name);
    controller.abort();
    assert.equal(api.disposed, true, name + " ignored its signal");

    const early = recipes[name]({ signal: AbortSignal.abort() });
    assert.equal(early.disposed, true, name + " ignored an aborted signal");
  }
});

test("system manifests match the default registration the api exposes", () => {
  for (const [name, factory] of factories) {
    const { system } = factory.manifest;
    if (!system) continue;
    const api = recipes[name]({});
    assert.equal(api.phase, system.phase, name + " phase");
    assert.equal(api.order, system.order, name + " order");
    assert.equal(typeof api.tick, "function", name + " tick");
  }
});

test("options declare a kind and a doc; capabilities name their factory", () => {
  const names = new Set(factories.map(([, f]) => f.manifest.name));
  for (const [name, factory] of factories) {
    for (const [key, option] of Object.entries(factory.manifest.options)) {
      assert.ok(["value", "capability", "hook"].includes(option.kind), name + "." + key);
      if (option.kind === "capability") assert.ok(names.has(option.of), name + "." + key + " names unknown factory " + option.of);
    }
    assert.ok("signal" in factory.manifest.options, name + " does not declare signal");
  }
});

test("validateManifest refuses malformed manifests", () => {
  assert.throws(() => validateManifest(null), TypeError);
  assert.throws(() => validateManifest({ name: "x", tier: "nope", summary: "s" }), /tier/);
  assert.throws(() => validateManifest({ name: "x", tier: "control", summary: "s", options: { a: { kind: "value" } } }), /doc/);
  assert.throws(() => validateManifest({ name: "x", tier: "control", summary: "s", options: { a: { kind: "capability", doc: "d" } } }), /of/);
  assert.throws(() => validateManifest({ name: "x", tier: "control", summary: "s", methods: ["a"], values: ["a"] }), /both/);
  assert.throws(() => validateManifest({ name: "x", tier: "control", summary: "s", system: { phase: "late", order: 0 } }), /phase/);

  const ok = validateManifest({ name: "x", tier: "control", summary: "s" });
  assert.deepEqual(ok.methods, []);
  assert.equal(ok.system, null);
});

test("defineFactory attaches a non-writable manifest", () => {
  const make = defineFactory(() => ({}), { name: "x", tier: "control", summary: "s" });
  assert.equal(make.manifest.name, "x");
  assert.throws(() => { "use strict"; make.manifest = null; }, TypeError);
});

test("finishApi wraps dispose once and reports internal disposal", () => {
  let calls = 0;
  let internal = false;

  const api = finishApi({ dispose() { calls += 1; } }, undefined, () => internal);
  assert.equal(api.disposed, false);

  internal = true;

  assert.equal(api.disposed, true);
  api.dispose();
  api.dispose();
  assert.equal(calls, 1);
});

test("bindSignal validates and unbinds", () => {
  assert.throws(() => bindSignal({}, () => {}), /AbortSignal/);

  let calls = 0;

  const controller = new AbortController();
  const unbind = bindSignal(controller.signal, () => { calls += 1; });
  unbind();
  controller.abort();
  assert.equal(calls, 0);
  assert.equal(typeof bindSignal(undefined, () => {}), "function");
});

test("live marks only value options, and only as true", () => {
  const base = { name: "t", tier: "service", summary: "s" };
  assert.doesNotThrow(() => validateManifest({ ...base, options: { a: { kind: "value", doc: "d", live: true } } }));
  assert.throws(() => validateManifest({ ...base, options: { a: { kind: "hook", doc: "d", live: true } } }), /live/);
  assert.throws(() => validateManifest({ ...base, options: { a: { kind: "value", doc: "d", live: "yes" } } }), /live/);
});

test("authoring metadata belongs on value options and must be coherent", () => {
  const base = { name: "t", tier: "service", summary: "s" };
  const opt = (o) => ({ ...base, options: { a: { kind: "value", doc: "d", ...o } } });
  assert.doesNotThrow(() => validateManifest(opt({ min: 0, max: 2, step: 0.1, unit: "m", group: "body", values: [1, 2] })));
  assert.throws(() => validateManifest(opt({ min: 3, max: 2 })), /min is above max/);
  assert.throws(() => validateManifest(opt({ step: 0 })), /step must be above 0/);
  assert.throws(() => validateManifest(opt({ unit: "" })), /unit/);
  assert.throws(() => validateManifest(opt({ values: [] })), /values/);
  assert.throws(() => validateManifest({ ...base, options: { a: { kind: "hook", doc: "d", min: 0 } } }), /value options/);
});

test("every live option says what control it needs: a number its range and step (or its values), a boolean nothing more", () => {
  const missing = [];

  for (const [name, f] of factories) for (const [k, o] of Object.entries(f.manifest.options)) {
    if (!o.live) continue;
    const ranged = Number.isFinite(o.min) && Number.isFinite(o.max) && o.step > 0;
    if (String(o.type).startsWith("boolean")) continue; // on or off, or a retuning object a tool leaves to code
    if (Array.isArray(o.values)) continue;
    if (!ranged) missing.push(name + "." + k);
  }

  assert.deepEqual(missing, []);
});

test("a factory that offers onChange declares change among its events", () => {
  const missing = [];
  for (const [name, f] of factories) if (f.manifest.methods.includes("onChange") && !f.manifest.events.includes("change")) missing.push(name);
  assert.deepEqual(missing, []);
});

test("a report isolates its listeners, keeps json-safe records, and keeps only the last 32", () => {
  const report = reporter("t");
  const seen = [];
  report.on(() => { throw new Error("listener broke"); });
  report.on((r) => seen.push(r));
  assert.doesNotThrow(() => report.error("x", new Error("boom"), { at: 1 }));
  assert.equal(seen[0].kind, "error");
  assert.equal(seen[0].source, "t");
  assert.equal(seen[0].error.message, "boom");
  assert.equal(report.dropped, 1, "the throwing listener is counted, not rethrown");

  for (let i = 0; i < 40; i += 1) report.warning("w", "n" + i, { self: undefined, fn: () => 1 });

  assert.equal(report.records.length, 32);
  assert.doesNotThrow(() => JSON.stringify(report.records));
});

test("a report nobody listens to warns once per message, never silently", () => {
  const warn = console.warn, lines = [];
  console.warn = (m) => lines.push(m);

  try {
    const report = reporter("quiet");
    report.fallback("device", "no gpu");
    report.fallback("device", "no gpu");
    report.fallback("device", "no adapter");
  } finally { console.warn = warn; }

  assert.equal(lines.length, 2);
  assert.match(lines[0], /quiet fallback \(device\): no gpu/);
});

test("finishApi exposes a report as onReport and reports; a manifest that reports must list both", () => {
  const report = reporter("r");
  const api = finishApi({ dispose() {}, stats: () => ({}) }, undefined, undefined, report);
  const got = [];
  const off = api.onReport((r) => got.push(r));
  report.warning("c", "hi");
  off();
  report.warning("c", "unheard");
  assert.equal(got.length, 1);
  assert.equal(api.reports.length, 2);

  const base = { name: "t", tier: "service", summary: "s" };

  assert.throws(() => validateManifest({ ...base, reports: ["c"] }), /onReport/);
  assert.doesNotThrow(() => validateManifest({ ...base, methods: ["onReport"], values: ["reports"], reports: ["c"] }));
});

test("every report code a factory file uses is declared in its manifest's reports", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const byName = new Map(factories.map(([, f]) => [f.manifest.name, f.manifest]));
  const missing = [];

  for (const dir of ["control", "systems", "services"]) {
    for (const f of readdirSync(root + dir, { recursive: true }).filter((x) => x.endsWith(".js"))) {
      const name = f.split("/").pop().replace(/\.js$/, "");
      const manifest = byName.get(name);
      if (!manifest) continue;
      const text = readFileSync(root + dir + "/" + f, "utf8");
      for (const m of text.matchAll(/report\.(?:error|warning|fallback)\("([\w-]+)"/g)) if (!manifest.reports.includes(m[1])) missing.push(name + ": " + m[1]);
    }
  }

  assert.deepEqual([...new Set(missing)], []);
});

test("reporting never recurses: a report raised while delivering waits its turn, and a loop is bounded", () => {
  const a = reporter("ra"), b = reporter("rb");
  const order = [];

  let depth = 0, deepest = 0;
  a.on((r) => { depth += 1; deepest = Math.max(deepest,
    depth); order.push(r.message); if (r.message === "first") b.warning("x", "from a's listener"); depth -= 1; });
  b.on((r) => { depth += 1; deepest = Math.max(deepest,
    depth); order.push(r.message); if (r.message === "from a's listener") a.warning("x", "back to a"); depth -= 1; });
  a.warning("x", "first");
  assert.deepEqual(order, ["first", "from a's listener", "back to a"]);
  assert.equal(deepest, 1, "no listener ever ran inside another");

  // two listeners bouncing forever stop at the drain limit
  const c = reporter("rc");
  c.on(() => c.warning("x", "again"));
  assert.doesNotThrow(() => c.warning("x", "start"));
  assert.ok(relayStats().overflow > 0);
  assert.ok(Number.isFinite(c.records[0].t));
});