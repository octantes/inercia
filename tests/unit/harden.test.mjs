// edge cases found in review: null options, disposal, malformed input that must be refused at the edge

import test from "node:test";
import assert from "node:assert/strict";
import * as eye from "../../index.js";
import { buildBVH } from "../../services/physcs/bvhtree.js";
import { createClock } from "../../control/clock.js";
import { finishApi } from "../../control/factory.js";
import { makeScheduler } from "./helpers.mjs";

// the messages of a crash inside the engine rather than a refusal at its edge
const INTERNAL = /Cannot read prop|is not a function|is not iterable|undefined is not|null is not|Cannot destructure|Cannot set prop/;

test("every factory takes null options like no options: it builds or refuses cleanly", async () => {
  for (const [name, factory] of Object.entries(eye)) {
    if (!/^(create|build)[A-Z]/.test(name) || typeof factory !== "function") continue;

    let api;

    try {
      api = await factory(null);
    } catch (e) {
      assert.doesNotMatch(String(e?.message), INTERNAL, `${name}(null) crashed inside: ${e?.message}`);
      continue;
    }

    try { api?.dispose?.(); } catch {}
  }
});

test("a disposed clock never restarts its frame loop or takes listeners", () => {
  const s = makeScheduler();
  const clock = createClock({ requestFrame: s.requestFrame, cancelFrame: s.cancelFrame, now: s.now });
  clock.dispose();
  clock.start();
  assert.equal(clock.stats().running, false);

  let ticks = 0;
  clock.onTick(() => { ticks += 1; })();
  s.flush(16);
  assert.equal(ticks, 0);
});

test("a bvh index past the positions is refused at build time", () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.throws(() => buildBVH({ positions, indices: new Uint16Array([0, 1, 7]) }), RangeError);
  assert.equal(buildBVH({ positions, indices: new Uint16Array([0, 1, 2]) }).triangleCount ?? 1, 1);
});

test("a manual dispose detaches the abort listener from a shared signal", () => {
  const controller = new AbortController();
  const added = [], removed = [];
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, fn, o) => { added.push(fn); add(type, fn, o); };
  signal.removeEventListener = (type, fn, o) => { removed.push(fn); remove(type, fn, o); };

  let disposals = 0;

  const api = finishApi({ dispose() { disposals += 1; } }, signal);
  api.dispose();
  assert.deepEqual(removed, added);
  controller.abort();
  assert.equal(disposals, 1);
});

test("everything that ticks carries an id, so it can be handed to the orchestrator as a system", async () => {
  const { factoryRecipes } = await import("./recipes.mjs");
  const missing = [];

  for (const [name, make] of Object.entries(factoryRecipes())) {
    let api;
    try { api = await make({}); } catch { continue; }
    if (api && typeof api.tick === "function" && !(typeof api.id === "string" && api.id)) missing.push(name);
    try { api?.dispose?.(); } catch {}
  }

  assert.deepEqual(missing, []);
});

test("a scene build unloaded or disposed mid-flight leaves nothing behind", async () => {
  const scene = eye.createScene();
  const loader = eye.createSceneLoader({ scene });

  let release;

  const gate = new Promise((r) => { release = r; });
  const first = loader.load("room", async ({ ids }) => { await gate; scene.createEntity({ id: "a" }); ids.push("a"); });

  loader.unload("room");

  const second = loader.load("room", async ({ ids }) => { scene.createEntity({ id: "b" }); ids.push("b"); });

  release();
  assert.deepEqual(await first, []);
  assert.deepEqual(await second, ["b"]);
  assert.equal(scene.getEntity("a"), undefined);
  assert.ok(scene.getEntity("b"));

  let release2;

  const gate2 = new Promise((r) => { release2 = r; });
  const late = loader.load("hall", async ({ ids }) => { await gate2; scene.createEntity({ id: "c" }); ids.push("c"); });

  loader.dispose();
  release2();
  assert.deepEqual(await late, []);
  assert.equal(scene.getEntity("c"), undefined);
  await assert.rejects(loader.load("x", () => {}));
});

test("small contracts from review: colors pad to rgba, one-shot zero clips end, url arrays are copies", async () => {
  const { rgbaOf } = await import("../../services/bcknds/common.js");
  assert.deepEqual(rgbaOf([0.2, 0.4, 0.6]), [0.2, 0.4, 0.6, 1]);
  assert.deepEqual(rgbaOf(null), [1, 1, 1, 1]);

  const scene = eye.createScene();
  scene.createEntity({ id: "e" });

  const animation = eye.createAnimation({ scene });
  const desc = { duration: 0, loop: false, channels: [{ target: "e", path: "translation", keyframes: [{ time: 0, value: [1, 2, 3] }] }] };
  const clip = animation.createClip(desc);
  desc.channels[0].keyframes[0].value[0] = 99;
  assert.equal(clip.channels[0].keyframes[0].value[0], 1, "the clip is a copy of its description");

  const player = animation.play(clip);

  animation.update(0.016);
  assert.equal(player.playing, false, "a zero-length one-shot ends on its first update");
  assert.equal(animation.removeClip({ id: clip.id }), false, "a lookalike object removes nothing");

  const url = eye.createUrlState({ defaults: { at: [0, 0] },
    window: { location: { search: "", pathname: "/", hash: "" },
    history: { replaceState() {}, pushState() {} }, addEventListener() {}, removeEventListener() {} } });
  url.get("at")[0] = 5;
  url.values.at[1] = 5;
  assert.deepEqual(url.get("at"), [0, 0]);
  url.set(null, null);
  url.dispose();
});