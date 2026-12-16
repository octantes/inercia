import test from "node:test";
import assert from "node:assert/strict";
import { createStorage } from "../../services/state/storage.js";
import { createLocalStorageBackend } from "../../services/state/local.js";
import { createIndexedDBBackend } from "../../services/state/indexdb.js";
import { createMemoryBackend } from "../../services/state/memory.js";

function mem() {
  return createMemoryBackend();
}

test("storage round-trips values", async () => {
  const s = createStorage({ backend: mem(), prefix: "t:" });
  await s.set("a", { x: 1 });
  assert.deepEqual(await s.get("a"), { x: 1 });
  assert.deepEqual(await s.keys(), ["a"]);
  await s.remove("a");
  assert.equal(await s.get("a"), undefined);
});

test("storage namespaces keys and ignores foreign keys", async () => {
  const backend = mem();
  const s = createStorage({ backend, prefix: "game:" });
  await s.set("hp", 5);
  await backend.setItem("other:key", "json");
  assert.deepEqual(await s.keys(), ["hp"]);
  assert.equal(await backend.getItem("game:hp"), "5");
});

test("has and size report namespaced keys", async () => {
  const s = createStorage({ backend: mem(), prefix: "t:" });
  await s.set("a", 1);
  await s.set("b", 2);
  assert.equal(await s.has("a"), true);
  assert.equal(await s.has("c"), false);
  assert.equal(await s.size(), 2);
});

test("clear removes only namespaced keys", async () => {
  const backend = mem();
  const s = createStorage({ backend, prefix: "t:" });
  await s.set("a", 1);
  await backend.setItem("keep", "x");
  await s.clear();
  assert.equal(await s.get("a"), undefined);
  assert.equal(await backend.getItem("keep"), "x");
});

test("a corrupt value is returned as a raw string", async () => {
  const backend = mem();
  await backend.setItem("t:raw", "{not json");
  const s = createStorage({ backend, prefix: "t:" });
  assert.equal(await s.get("raw"), "{not json");
});

test("set throws for values JSON cannot represent", async () => {
  const s = createStorage({ backend: mem(), prefix: "t:" });
  await assert.rejects(() => s.set("fn", () => {}), TypeError);
});

test("localStorage backend adapts the synchronous shape", async () => {
  const items = new Map();
  const ls = {
    getItem: (k) => (items.has(k) ? items.get(k) : null),
    setItem: (k, v) => { items.set(k, v); },
    removeItem: (k) => { items.delete(k); },
    get length() { return items.size; },
    key: (i) => [...items.keys()][i] ?? null,
  };
  const s = createStorage({ backend: createLocalStorageBackend({ storage: ls }), prefix: "t:" });
  await s.set("a", { x: 1 });
  assert.deepEqual(await s.get("a"), { x: 1 });
  assert.deepEqual(await s.keys(), ["a"]);
});

test("memory backend shares the raw interface", async () => {
  const backend = mem();
  await backend.setItem("k", "v");
  assert.equal(await backend.getItem("k"), "v");
  assert.deepEqual(await backend.keys(), ["k"]);
  await backend.clear();
  assert.deepEqual(await backend.keys(), []);
});

test("indexedDB backend rejects without an implementation", () => {
  assert.throws(() => createIndexedDBBackend({ indexedDB: null }), TypeError);
});

test("constructing without any backend throws", () => {
  assert.throws(() => createStorage({ backend: null, prefix: "t:" }), TypeError);
});