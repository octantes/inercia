import test from "node:test";
import assert from "node:assert/strict";
import { createEvents } from "../../services/state/events.js";

test("on subscribes and unsubscribe stops delivery", () => {
  const events = createEvents();
  const seen = [];
  const off = events.on("hit", (payload) => seen.push(payload));
  events.emit("hit", 1);
  off();
  events.emit("hit", 2);
  assert.deepEqual(seen, [1]);
});

test("once fires exactly once", () => {
  const events = createEvents();

  let calls = 0;
  events.once("hit", () => calls++);
  events.emit("hit");
  events.emit("hit");
  assert.equal(calls, 1);
});

test("emit snapshots listeners so mutation during emit is safe", () => {
  const events = createEvents();
  const seen = [];
  const off = events.on("hit", () => {
    seen.push("first");
    off();
  });
  events.on("hit", () => seen.push("second"));
  events.emit("hit");
  assert.deepEqual(seen, ["first", "second"]);
});

test("a throwing listener does not block others and is reported", () => {
  const errors = [];
  const events = createEvents({ onError: (error, info) => errors.push([error.message, info.type]) });

  let calls = 0;

  events.on("hit", () => { throw new Error("boom"); });
  events.on("hit", () => calls++);
  events.emit("hit", 1);
  assert.equal(calls, 1);
  assert.deepEqual(errors, [["boom", "hit"]]);
});

test("recursion beyond the depth limit throws", () => {
  const events = createEvents();
  events.on("loop", () => events.emit("loop"));
  assert.throws(() => events.emit("loop"), /recursion depth/);
});

test("clear removes one type or all types", () => {
  const events = createEvents();
  events.on("a", () => {});
  events.on("b", () => {});
  events.clear("a");
  assert.equal(events.stats().types, 1);
  events.clear();
  assert.equal(events.stats().types, 0);
});

test("dispose makes emit a no-op and subscriptions inert", () => {
  const events = createEvents();

  let calls = 0;
  events.on("hit", () => calls++);
  events.dispose();
  events.emit("hit");
  assert.equal(calls, 0);
  assert.equal(events.stats().listeners, 0);
});

test("an onError that throws is reported and never stops the next listener", async () => {
  const { createEvents } = await import("../../services/state/events.js");
  const bus = createEvents({ onError: () => { throw new Error("reporter broke"); } });
  const seen = [], got = [];
  bus.onReport((r) => seen.push(r.code));
  bus.on("x", () => { throw new Error("listener broke"); });
  bus.on("x", (v) => got.push(v));
  assert.doesNotThrow(() => bus.emit("x", 1));
  assert.deepEqual(got, [1]);
  assert.deepEqual(seen, ["callback", "hook"]);
});