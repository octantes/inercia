import test from "node:test";
import assert from "node:assert/strict";
import { createTimePhase } from "../../systems/dayclck.js";
import { createStore } from "../../services/state/store.js";
import { createEvents } from "../../services/state/events.js";

test("default phases cover the day including midnight", () => {
  const time = createTimePhase();
  assert.equal(time.phaseAt(0), "night");
  assert.equal(time.phaseAt(4), "night");
  assert.equal(time.phaseAt(5), "dawn");
  assert.equal(time.phaseAt(8), "morning");
  assert.equal(time.phaseAt(14), "afternoon");
  assert.equal(time.phaseAt(19), "evening");
  assert.equal(time.phaseAt(22), "night");
});

test("custom phases validate their shape", () => {
  assert.throws(() => createTimePhase({ phases: [] }), /non-empty/);
  assert.throws(() => createTimePhase({ phases: [{ name: "", from: 0, to: 1 }] }), /name/);
  assert.throws(() => createTimePhase({ phases: [{ name: "a", from: -1, to: 1 }] }), /from\/to/);
  assert.throws(() => createTimePhase({ phases: [{ name: "a", from: 0, to: 24 }] }), /from\/to/);
});

test("update advances time and reports phase changes", () => {
  const time = createTimePhase({ startHour: 6, startMinute: 59, hoursPerSecond: 1 / 60 });
  assert.equal(time.getPhase(), "dawn");
  assert.equal(time.update(30), true);
  assert.equal(time.getTime().hour, 7);
  assert.equal(time.getPhase(), "morning");
  assert.equal(time.getTime().minute, 29);
});

test("update returns true on the step that crosses a boundary", () => {
  const time = createTimePhase({ startHour: 11, startMinute: 59, hoursPerSecond: 1 / 60 });
  assert.equal(time.getPhase(), "morning");
  assert.equal(time.update(30), true);
  assert.equal(time.getPhase(), "afternoon");
});

test("update ignores non-finite and non-positive deltas", () => {
  const time = createTimePhase({ startHour: 8, hoursPerSecond: 1 });
  const before = time.snapshot();
  assert.equal(time.update(0), false);
  assert.equal(time.update(-1), false);
  assert.equal(time.update(NaN), false);
  assert.equal(time.update(Infinity), false);
  assert.deepEqual(time.snapshot(), before);
  assert.equal(time.update(1), false);
  assert.notDeepEqual(time.snapshot(), before);
});

test("update wraps at midnight", () => {
  const time = createTimePhase({ startHour: 23, startMinute: 30, hoursPerSecond: 1 / 60 });
  time.update(60);
  assert.equal(time.getTime().hour, 0);
  assert.equal(time.getTime().minute, 30);
});

test("setTime wraps hours and clamps minutes", () => {
  const time = createTimePhase();
  assert.equal(time.setTime(26, 75), "night");

  const wrapped = time.getTime();
  assert.equal(wrapped.hour, 2);
  assert.ok(Math.abs(wrapped.minute - 59.999) < 1e-9);
  assert.equal(time.setTime(-1, 0), "night");
  assert.equal(time.getTime().hour, 23);
});

test("label formats the clock and phase", () => {
  const time = createTimePhase({ startHour: 9, startMinute: 5 });
  assert.equal(time.label(), "09:05 MORNING");
});

test("phase changes write to the store and emit once", () => {
  const store = createStore();
  const events = createEvents();
  const seen = [];
  events.on("time:change", (payload) => seen.push(payload));

  const changes = [];
  const time = createTimePhase({
    startHour: 11,
    startMinute: 59,
    hoursPerSecond: 1 / 60,
    store,
    events,
    onChange: (payload) => changes.push(payload),
  });
  time.update(2);
  assert.equal(store.get("time:phase"), "afternoon");
  assert.equal(store.get("time:hour"), 12);
  assert.equal(store.get("time:minute"), 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].phase, "afternoon");
  assert.equal(seen[0].previous, "morning");
  assert.equal(changes.length, 1);
});

test("a same-phase update writes the clock without announcing", () => {
  const store = createStore();
  const events = createEvents();

  let emitted = 0;
  events.on("time:change", () => emitted++);

  const time = createTimePhase({ startHour: 8, hoursPerSecond: 1 / 60, store, events });
  assert.equal(time.update(30), false);
  assert.equal(store.get("time:minute"), 30);
  assert.equal(emitted, 0);
});

test("restore prefers a stored hour over a stored phase", () => {
  const store = createStore();
  store.set("time:hour", 20);
  store.set("time:minute", 15);
  store.set("time:phase", "morning");

  const time = createTimePhase({ store, startHour: 8 });
  time.restore();
  assert.deepEqual(time.getTime(), { hour: 20, minute: 15, phase: "evening" });
});

test("restore falls back to a canonical hour for a stored phase", () => {
  const store = createStore();
  store.set("time:phase", "evening");
  const time = createTimePhase({ store, startHour: 8 });
  time.restore();
  assert.equal(time.getPhase(), "evening");
  assert.equal(time.getTime().hour, 19);
});

test("restore keeps constructor defaults when the store is empty", () => {
  const time = createTimePhase({ store: createStore(), startHour: 10, startMinute: 30 });
  time.restore();
  assert.deepEqual(time.getTime(), { hour: 10, minute: 30, phase: "morning" });
});

test("restore writes the resolved clock back to the store", () => {
  const store = createStore();
  const time = createTimePhase({ store, startHour: 7 });
  time.restore();
  assert.equal(store.get("time:phase"), "morning");
  assert.equal(store.get("time:hour"), 7);
});

test("tick uses the step time and system props are ordered before physics", () => {
  const time = createTimePhase({ startHour: 8, hoursPerSecond: 1 / 60 });
  assert.equal(time.id, "timephase");
  assert.equal(time.phase, "update");
  assert.ok(time.order < 0);
  time.tick({ stepTime: 60 });
  assert.equal(time.getTime().hour, 9);
});