// the fixed-step loop is frame-rate independent: each tap reaches the action map once, simulated time tracks wall

import test from "node:test";
import assert from "node:assert/strict";
import { createOrchestrator } from "../../control/orchstr.js";
import { createInput } from "../../systems/input.js";
import { createActionMap } from "../../systems/actions.js";
import { makeScheduler } from "./helpers.mjs";
import { createRandom } from "../../control/random.js";

// an event target that dispatches synchronously
function target() {
  const l = new Map();
  return { addEventListener: (t, f) => (l.get(t) ?? l.set(t, new Set()).get(t)).add(f), removeEventListener: (t, f) => l.get(t)?.delete(f),
    fire: (t, e) => { for (const f of l.get(t) ?? []) f({ preventDefault() {}, ...e }); }, dataset: {},
      style: {}, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) };
}

// drive the real loop with scripted frame times and taps; returns what the simulation saw
function run(label, frameMs) {
  const sched = makeScheduler();
  const t = target(), doc = target(), win = target();
  doc.visibilityState = "visible";

  const input = createInput({ target: t, document: doc, window: win });
  const actions = createActionMap({ input });
  actions.bind("jump", { type: "key", code: "Space" });

  let actionSeen = 0;

  const counter = { id: "counter", phase: "update", order: 5, tick() { if (actions.wasPressed("jump")) actionSeen++; } };
  const orch = createOrchestrator({ world: { input, actions }, systems: [input, actions, counter],
    update() {}, render() {}, now: sched.now, requestFrame: sched.requestFrame, cancelFrame: sched.cancelFrame });
  orch.start();

  const r = createRandom(label);

  let time = 0, taps = 0;

  for (let f = 0; f < 3000; f++) {
    const dt = frameMs(r);

    // a tap inside this frame
    if (f % 97 === 50) { win.fire("keydown", { code: "Space", key: " " }); win.fire("keyup", { code: "Space", key: " " }); taps++; }

    // a press held across a few frames
    if (f % 97 === 10) { win.fire("keydown", { code: "Space", key: " " }); taps++; }
    if (f % 97 === 14) win.fire("keyup", { code: "Space", key: " " });
    time += dt; sched.setNow(time); sched.flush(time);
  }

  const s = orch.stats().clock;

  orch.dispose();

  return { taps, actionSeen, sim: s.simulatedTime, wall: time / 1000, dropped: s.droppedTime };
}

test("taps reach the action map exactly once and sim time tracks wall time at any frame rate", () => {
  const rates = { "30fps": () => 1000 / 30, "60fps": () => 1000 / 60, "144fps": () => 1000 / 144, "240fps": () => 1000 / 240, jitter: (r) => r.range(2, 45) };
  for (const [label, frameMs] of Object.entries(rates)) {
    const got = run(label, frameMs);
    assert.equal(got.actionSeen, got.taps, label + ": every tap seen once");
    assert.equal(got.dropped, 0, label + ": nothing dropped");

    // the first frame only sets the baseline, so sim trails wall by at most one frame (45 ms worst here) plus one step
    assert.ok(got.wall - got.sim >= 0 && got.wall - got.sim < 0.045 + 1 / 60, label + ": sim tracks wall time");
  }
});