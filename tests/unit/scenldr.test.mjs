import test from "node:test";
import assert from "node:assert/strict";
import { createSceneLoader } from "../../services/world/scenldr.js";

function makeScene() {
  const removed = [];
  return {
    removed,
    createEntity(id) { return { id }; },
    removeEntity(id) { removed.push(id); },
  };
}

test("requires a scene with createEntity", () => {
  assert.throws(() => createSceneLoader({}), TypeError);
});

test("load runs a builder and records pushed ids", async () => {
  const scene = makeScene();
  const loader = createSceneLoader({ scene });
  const ids = await loader.load("level", ({ ids }) => {
    ids.push("a", "b");
    scene.createEntity("a");
    scene.createEntity("b");
  });
  assert.deepEqual(ids, ["a", "b"]);
  assert.equal(loader.stats().loaded, 1);
});

test("a builder may return an array of ids", async () => {
  const scene = makeScene();
  const loader = createSceneLoader({ scene });
  const ids = await loader.load("level", () => ["x", "y"]);
  assert.deepEqual(ids, ["x", "y"]);
});

test("load is idempotent per key", async () => {
  const scene = makeScene();
  const loader = createSceneLoader({ scene });

  let calls = 0;

  const first = await loader.load("level", () => { calls++; return ["a"]; });
  const second = await loader.load("level", () => { calls++; return ["b"]; });

  assert.equal(calls, 1);
  assert.equal(first, second);
});

test("unload removes tracked entities and tolerates missing keys", async () => {
  const scene = makeScene();
  const loader = createSceneLoader({ scene });
  await loader.load("level", () => ["a", "b"]);
  loader.unload("level");
  assert.deepEqual(scene.removed, ["a", "b"]);
  loader.unload("level");
  assert.equal(loader.stats().loaded, 0);
});

test("dispose unloads every key", async () => {
  const scene = makeScene();
  const loader = createSceneLoader({ scene });
  await loader.load("a", () => ["1"]);
  await loader.load("b", () => ["2"]);
  loader.dispose();
  assert.deepEqual(scene.removed, ["1", "2"]);
  assert.equal(loader.stats().loaded, 0);
});