import test from "node:test";
import assert from "node:assert/strict";
import { createAnimation } from "../../systems/animate.js";

function makeScene() {
  const entities = new Map();

  function add(id) {
    const entity = {
      id,
      local: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
    };
    entities.set(id, entity);
    return entity;
  }

  return { add, getEntity: (id) => entities.get(id) };
}

test("createClip assigns ids and defaults", () => {
  const anim = createAnimation({ scene: makeScene() });
  const a = anim.createClip({ duration: 1 });
  const b = anim.createClip();
  assert.notEqual(a.id, b.id);
  assert.equal(a.loop, true);
  assert.equal(b.name, `clip_${b.id}`);
});

test("translation channels blend over time", () => {
  const scene = makeScene();
  const entity = scene.add("hero");
  const anim = createAnimation({ scene });
  const clip = anim.createClip({
    duration: 1,
    loop: false,
    channels: [{ target: "hero", path: "translation", keyframes: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [10, 0, 0] }] }],
  });
  anim.play(clip);
  anim.update(0.5);
  assert.ok(Math.abs(entity.local.position[0] - 5) < 1e-6);
});

test("weight blends from the current transform", () => {
  const scene = makeScene();
  const entity = scene.add("hero");
  const anim = createAnimation({ scene });
  const clip = anim.createClip({
    duration: 1,
    channels: [{ target: "hero", path: "translation", keyframes: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [10, 0, 0] }] }],
  });
  anim.play(clip, { weight: 0.5 });
  anim.update(1);
  assert.ok(Math.abs(entity.local.position[0] - 5) < 1e-6);
});

test("rotation keyframes normalize the quaternion", () => {
  const scene = makeScene();
  const entity = scene.add("hero");
  const anim = createAnimation({ scene });
  const clip = anim.createClip({
    duration: 1,
    channels: [{ target: "hero", path: "rotation", keyframes: [{ time: 0, value: [0, 0, 0, 1] }, { time: 1, value: [0, 0, 0, 3] }] }],
  });
  anim.play(clip);
  anim.update(0.5);

  const q = entity.local.rotation;
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  assert.ok(Math.abs(length - 1) < 1e-6);
});

test("looping wraps at duration and non-looping stops", () => {
  const scene = makeScene();
  scene.add("hero");

  const anim = createAnimation({ scene });
  const looping = anim.createClip({ duration: 1, loop: true });
  const once = anim.createClip({ duration: 1, loop: false });
  const player = anim.play(looping);
  anim.update(1.5);
  assert.ok(player.time < 1);

  const single = anim.play(once);

  anim.update(2);
  assert.equal(single.playing, false);
  assert.equal(single.time, 1);
});

test("play rejects unknown clips and stop removes a player", () => {
  const anim = createAnimation({ scene: makeScene() });
  assert.equal(anim.play(999), null);

  const clip = anim.createClip({ duration: 1 });
  const player = anim.play(clip);

  assert.equal(anim.stats().players, 1);
  anim.stop(player);
  assert.equal(anim.stats().players, 0);
});

test("scale and unknown targets are handled safely", () => {
  const scene = makeScene();
  const entity = scene.add("hero");
  const anim = createAnimation({ scene });
  const clip = anim.createClip({
    duration: 1,
    channels: [
      { target: "hero", path: "scale", keyframes: [{ time: 0, value: [1, 1, 1] }, { time: 1, value: [3, 3, 3] }] },
      { target: "missing", path: "translation", keyframes: [{ time: 0, value: [0, 0, 0] }] },
    ],
  });
  anim.play(clip);
  anim.update(0.5);
  assert.ok(Math.abs(entity.local.scale[0] - 2) < 1e-6);
});

test("dispose drops clips and players", () => {
  const anim = createAnimation({ scene: makeScene() });
  anim.createClip({});
  anim.play(1);
  anim.dispose();
  assert.deepEqual(anim.stats(), { clips: 0, players: 0 });
});