import test from "node:test";
import assert from "node:assert/strict";
import { createRandom, seedFrom } from "../../control/random.js";
import { createOrchestrator } from "../../control/orchstr.js";
import { createKernel } from "../../control/kernel.js";
import { makeScheduler } from "./helpers.mjs";

// draw n floats from a stream
function draw(stream, n) {
  return Array.from({ length: n }, () => stream.next());
}

test("the same seed gives the same sequence, a different seed a different one", () => {
  assert.deepEqual(draw(createRandom(42), 16), draw(createRandom(42), 16));
  assert.notDeepEqual(draw(createRandom(42), 16), draw(createRandom(43), 16));
  for (const v of draw(createRandom(7), 1000)) assert.ok(v >= 0 && v < 1);
});

test("string seeds hash stably and bad seeds throw", () => {
  assert.equal(seedFrom("level-1"), seedFrom("level-1"));
  assert.notEqual(seedFrom("level-1"), seedFrom("level-2"));
  assert.equal(seedFrom(5), 5);
  assert.throws(() => createRandom(NaN), TypeError);
});

test("state saves and restores a stream exactly", () => {
  const stream = createRandom(9);
  draw(stream, 5);

  const saved = stream.state;
  const ahead = draw(stream, 8);
  stream.setState(saved);
  assert.deepEqual(draw(stream, 8), ahead);
  assert.throws(() => stream.setState(-1), TypeError);
});

test("fork is independent and does not advance the parent", () => {
  const a = createRandom(3);
  const b = createRandom(3);
  const child = a.fork("particles");
  draw(child, 10);
  assert.deepEqual(draw(a, 5), draw(b, 5));
  assert.deepEqual(draw(createRandom(3).fork("particles"), 5), draw(createRandom(3).fork("particles"), 5));
  assert.notDeepEqual(draw(createRandom(3).fork("a"), 5), draw(createRandom(3).fork("b"), 5));
});

test("helpers stay within their bounds", () => {
  const r = createRandom(11);

  for (let i = 0; i < 500; i += 1) {
    const n = r.int(2, 4);
    assert.ok(n >= 2 && n <= 4 && Number.isInteger(n));
    const x = r.range(-1, 1);
    assert.ok(x >= -1 && x < 1);
  }

  assert.equal(r.chance(0), false);
  assert.equal(r.chance(1), true);
  assert.ok(["a", "b"].includes(r.pick(["a", "b"])));
  assert.deepEqual(r.shuffle([1, 2, 3, 4]).sort(), [1, 2, 3, 4]);
  assert.throws(() => r.int(3, 1), TypeError);
  assert.throws(() => r.pick([]), TypeError);
});

test("every update step reads ctx.random from one seeded stream", () => {
  // run a fixed number of steps and collect what systems drew
  function run(seed) {
    const s = makeScheduler();
    const seen = [];
    const orch = createOrchestrator({
      update: (dt, world) => {},
      render: () => {},
      seed,
      systems: [{ id: "roll", phase: "update", tick: (ctx) => seen.push(ctx.random.next()) }],
      requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now,
    });

    for (let i = 0; i < 5; i += 1) orch.step();

    orch.dispose();

    return seen;
  }

  assert.equal(run(1).length, 5);
  assert.deepEqual(run(1), run(1));
  assert.notDeepEqual(run(1), run(2));
});

test("deterministic: false seeds from entropy and strict defaults off", () => {
  const s = makeScheduler();
  const warnings = [];
  const orch = createOrchestrator({
    update: () => { Math.random(); },
    render: () => {},
    deterministic: false,
    onWarn: (m) => warnings.push(m),
    requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now,
  });
  orch.step();
  assert.deepEqual(warnings, []);
  assert.equal(typeof orch.random.seed, "number");
  orch.dispose();
});

test("strict mode warns once per source during update and restores the globals", () => {
  const s = makeScheduler();
  const realRandom = Math.random;
  const realNow = Date.now;
  const warnings = [];

  let value = null;

  const orch = createOrchestrator({
    update: () => { value = Math.random(); Math.random(); Date.now(); },
    render: () => { Math.random(); },
    onWarn: (m) => warnings.push(m),
    requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now,
  });
  orch.step();
  orch.step();
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /Math\.random/);
  assert.match(warnings[1], /Date\.now/);
  assert.ok(value >= 0 && value < 1);
  assert.equal(Math.random, realRandom);
  assert.equal(Date.now, realNow);
  orch.dispose();
});

test("strict globals are restored even when an update system fails fatally", () => {
  const s = makeScheduler();
  const realRandom = Math.random;
  const orch = createOrchestrator({
    update: () => { const e = new Error("boom"); e.fatal = true; throw e; },
    render: () => {},
    onWarn: () => {},
    onError: () => {},
    requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now,
  });
  orch.step();
  assert.equal(Math.random, realRandom);
  orch.dispose();
});

test("kernel onPhase brackets every phase and survives a throwing hook", () => {
  const edges = [];
  const kernel = createKernel({ onPhase: (phase, edge) => { edges.push(phase + ":" + edge); if (phase === "render") throw new Error("x"); } });
  kernel.register({ id: "a", phase: "update", tick() {} });
  kernel.dispatch({ catchUpSteps: 1 }, {});
  assert.deepEqual(edges, ["input:enter", "input:exit", "update:enter", "update:exit", "presentation:enter", "presentation:exit", "render:enter", "render:exit"]);
  assert.equal(kernel.stats().dispatches, 1);
});