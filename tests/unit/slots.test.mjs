import test from "node:test";
import assert from "node:assert/strict";
import { createSaveLoad } from "../../services/state/slots.js";
import { createStorage } from "../../services/state/storage.js";
import { createMemoryBackend } from "../../services/state/memory.js";

function makeSaveLoad(overrides = {}) {
  const storage = createStorage({ backend: createMemoryBackend(), prefix: "test:" });
  return { storage, saveload: createSaveLoad({ storage, ...overrides }) };
}

test("save and load round-trip a state", async () => {
  const { saveload } = makeSaveLoad();
  const saved = await saveload.save("one", { hp: 5 });
  assert.equal(saved.ok, true);
  const loaded = await saveload.load("one");
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.state, { hp: 5 });
});

test("load reports a missing slot without throwing", async () => {
  const { saveload } = makeSaveLoad();
  const result = await saveload.load("nope");
  assert.equal(result.ok, false);
  assert.ok(result.error instanceof Error);
});

test("save validation failure writes nothing", async () => {
  const { storage, saveload } = makeSaveLoad({ validate: (state) => state.hp > 0 });
  const result = await saveload.save("bad", { hp: 0 });
  assert.equal(result.ok, false);
  assert.equal(await storage.has("slot_bad"), false);
});

test("load validation failure does not apply", async () => {
  const { saveload } = makeSaveLoad({ validate: () => false });
  await saveload.save("one", { hp: 5 }).catch(() => {});
  const result = await saveload.load("one");
  assert.equal(result.ok, false);
});

test("a version mismatch without migrate fails", async () => {
  const { storage, saveload } = makeSaveLoad({ version: 2 });
  await storage.set("slot_old", { version: 1, state: { hp: 1 } });
  const result = await saveload.load("old");
  assert.equal(result.ok, false);
});

test("migrate upgrades an old payload", async () => {
  const { storage, saveload } = makeSaveLoad({
    version: 2,
    migrate: (payload) => ({ version: 2, state: { hp: payload.state.hp * 2 } }),
  });
  await storage.set("slot_old", { version: 1, state: { hp: 4 } });

  const result = await saveload.load("old");
  assert.equal(result.ok, true);
  assert.deepEqual(result.state, { hp: 8 });
});

test("load applies to a store atomically", async () => {
  const { saveload } = makeSaveLoad();
  await saveload.save("one", { a: 1 });

  const values = new Map();
  const store = {
    snapshot: () => Object.fromEntries(values),
    restore: (snap) => { values.clear(); for (const [k, v] of Object.entries(snap)) values.set(k, v); },
  };
  const result = await saveload.load("one", { store });
  assert.equal(result.ok, true);
  assert.deepEqual(Object.fromEntries(values), { a: 1 });
});

test("a failed apply rolls back the store", async () => {
  const { saveload } = makeSaveLoad();
  await saveload.save("one", { a: 1 });

  const values = new Map([["keep", 9]]);
  const store = {
    snapshot: () => Object.fromEntries(values),
    restore: (snap) => { values.clear(); for (const [k, v] of Object.entries(snap)) values.set(k, v); },
  };
  const result = await saveload.load("one", {
    store,
    apply: () => { throw new Error("apply failed"); },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(Object.fromEntries(values), { keep: 9 });
});

test("hasSlot, listSlots, and deleteSlot", async () => {
  const { saveload } = makeSaveLoad();
  await saveload.save("a", {});
  await saveload.save("b", {});
  assert.equal(await saveload.hasSlot("a"), true);
  assert.deepEqual((await saveload.listSlots()).sort(), ["a", "b"]);
  await saveload.deleteSlot("a");
  assert.equal(await saveload.hasSlot("a"), false);
  assert.deepEqual(await saveload.listSlots(), ["b"]);
});

test("slot names are required", async () => {
  const { saveload } = makeSaveLoad();
  assert.equal((await saveload.save("", {})).ok, false);
  assert.equal((await saveload.load("")).ok, false);
});