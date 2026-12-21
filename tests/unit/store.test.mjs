import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../../services/state/store.js";

test("get and set round-trip values", () => {
  const store = createStore({ initial: { hp: 10 } });
  assert.equal(store.get("hp"), 10);
  assert.equal(store.set("hp", 8), true);
  assert.equal(store.get("hp"), 8);
  assert.equal(store.get("missing", "fallback"), "fallback");
});

test("set does not notify on an unchanged value", () => {
  const store = createStore();

  let calls = 0;
  store.subscribe("a", () => calls++);
  store.set("a", 1);
  store.set("a", 1);
  assert.equal(calls, 1);
});

test("per-key and wildcard listeners both fire", () => {
  const store = createStore();
  const seen = [];
  store.subscribe("a", (value, previous) => seen.push(["key", value, previous]));
  store.onChange((key, value, previous) => seen.push(["all", key, value, previous]));
  store.set("a", 2);
  assert.deepEqual(seen, [
    ["key", 2, undefined],
    ["all", "a", 2, undefined],
  ]);
});

test("unsubscribe stops notifications", () => {
  const store = createStore();

  let calls = 0;

  const off = store.subscribe("a", () => calls++);

  store.set("a", 1);
  off();
  store.set("a", 2);
  assert.equal(calls, 1);
});

test("a throwing listener does not block others", () => {
  const store = createStore();

  let calls = 0;
  store.subscribe("a", () => { throw new Error("boom"); });
  store.subscribe("a", () => calls++);
  store.set("a", 1);
  assert.equal(calls, 1);
});

test("add only writes when absent and replace only when present", () => {
  const store = createStore({ initial: { existing: 1 } });
  assert.equal(store.add("existing", 2), false);
  assert.equal(store.add("fresh", 3), true);
  assert.equal(store.get("existing"), 1);
  assert.equal(store.replace("missing", 4), false);
  assert.equal(store.replace("existing", 5), true);
  assert.equal(store.get("existing"), 5);
});

test("snapshot is a plain copy and restore replaces contents", () => {
  const store = createStore({ initial: { a: 1, b: 2 } });
  const snap = store.snapshot();
  snap.a = 99;
  assert.equal(store.get("a"), 1);
  store.restore({ c: 3 });
  assert.deepEqual(store.keys(), ["c"]);
  assert.equal(store.has("a"), false);
});

test("restore merge keeps existing keys", () => {
  const store = createStore({ initial: { a: 1 } });
  store.restore({ b: 2 }, { merge: true });
  assert.deepEqual(store.keys().sort(), ["a", "b"]);
});

test("restore notifies removals with undefined", () => {
  const store = createStore({ initial: { a: 1 } });
  const seen = [];
  store.subscribe("a", (value) => seen.push(value));
  store.restore({});
  assert.deepEqual(seen, [undefined]);
});

test("clear removes everything and dispose is idempotent", () => {
  const store = createStore({ initial: { a: 1, b: 2 } });
  store.clear();
  assert.equal(store.size(), 0);
  store.dispose();
  store.dispose();
  assert.equal(store.size(), 0);
});

test("subscribe rejects a non-function listener", () => {
  const store = createStore();
  assert.throws(() => store.subscribe("a", 1), TypeError);
});

test("onTrace hears the whole store at once, then every change and removal, and stops when let go", () => {
  const store = createStore({ initial: { a: 1 } });
  const heard = [];
  const off = store.onTrace((t) => heard.push(t));

  store.set("b", 2);
  store.set("b", 2);
  store.clear();
  off();
  store.set("c", 3);
  assert.deepEqual(heard, [
    { snapshot: { a: 1 } },
    { key: "b", value: 2, previous: undefined },
    { key: "a", removed: true, previous: 1 },
    { key: "b", removed: true, previous: 2 },
  ]);
});