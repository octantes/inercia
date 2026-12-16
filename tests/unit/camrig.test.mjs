import test from "node:test";
import assert from "node:assert/strict";
import { createCameraRig } from "../../systems/camrig.js";
import { makeInput } from "./helpers.mjs";

function makeCamera() {
  const position = new Float32Array(3);
  const rotation = new Float32Array([0, 0, 0, 1]);

  return {
    position,
    rotation,
    setTarget(pos) { position[0] = pos[0]; position[1] = pos[1]; position[2] = pos[2]; },
  };
}

function makeBody(x = 0, y = 0, z = 0, yaw = 0) {
  return { position: [x, y, z], yaw, height: 1.6, bobOffset: 0 };
}

test("fpv places the camera at eye height", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera, target: makeBody(1, 2, 3), mode: "fpv" });
  rig.update();
  assert.ok(Math.abs(camera.position[0] - 1) < 1e-6);
  assert.ok(Math.abs(camera.position[1] - (2 + 1.6 * 0.925)) < 1e-6);
  assert.ok(Math.abs(camera.position[2] - 3) < 1e-6);
});

test("third person places the camera behind the body", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera, target: makeBody(0, 0, 0), mode: "third", offset3rd: [0, 2, 4] });
  rig.update();
  assert.equal(Math.round(camera.position[0]), 0);
  assert.ok(camera.position[2] > 0);
});

test("third person offset rotates with yaw", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera, target: makeBody(0, 0, 0, Math.PI / 2), mode: "third", offset3rd: [0, 0, 4] });
  rig.update();
  assert.ok(camera.position[0] > 3);
});

test("hold button toggles third person", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera, target: makeBody(0, 0, 0), input: makeInput(["KeyC"]), holdButton: "KeyC" });
  rig.update();
  assert.equal(rig.stats().mode, "third");
});

test("collision pullback shortens the boom", () => {
  const camera = makeCamera();
  const collision = {
    raycast(origin, dir, maxDistance) {
      const len = Math.hypot(dir[0], dir[1], dir[2]);
      const hitDistance = Math.min(maxDistance, len * 0.25);
      return { entity: { id: "wall" }, distance: hitDistance, point: [0, 0, 0], normal: [0, 0, -1] };
    },
  };
  const rig = createCameraRig({ camera, target: makeBody(0, 0, 0), mode: "third", offset3rd: [0, 0, 4], collision });
  rig.update();
  assert.equal(rig.stats().pulled, true);
  assert.ok(rig.stats().distance < 4);
  assert.ok(camera.position[2] < 4);
});

test("camera rotation is untouched", () => {
  const camera = makeCamera();
  const rotation = [...camera.rotation];
  const rig = createCameraRig({ camera, target: makeBody(0, 0, 0), mode: "third", collision: { raycast: () => null } });
  rig.update();
  assert.deepEqual([...camera.rotation], rotation);
});

test("target may be a function or array", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera, target: () => makeBody(5, 0, 0) });
  rig.update();
  assert.ok(Math.abs(camera.position[0] - 5) < 1e-6);
  rig.setTarget([1, 2, 3]);
  rig.update();
  assert.ok(Math.abs(camera.position[0] - 1) < 1e-6);
});

test("setMode validates", () => {
  const rig = createCameraRig({ camera: makeCamera(), target: makeBody() });
  rig.setMode("third");
  assert.equal(rig.getMode(), "third");
  assert.throws(() => rig.setMode("orbit"), Error);
});

test("update without a target is a no-op", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera });
  rig.update();
  assert.deepEqual([...camera.position], [0, 0, 0]);
});

test("switching to third person eases the boom out instead of jumping", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera, target: makeBody(0, 0, 0), mode: "fpv" });
  rig.update(1 / 60);

  const start = camera.position[2];

  rig.setMode("third");
  rig.update(1 / 60);

  const first = camera.position[2] - start;

  for (let i = 0; i < 60; i += 1) rig.update(1 / 60);

  const settled = camera.position[2] - start;
  assert.ok(first > 0 && first < settled * 0.25, JSON.stringify({ first, settled }));
  assert.ok(Math.abs(settled - 4) < 1e-3);
});

test("setOptions reframes a running rig; bad values are ignored, eyeHeight null follows the body again", () => {
  const camera = makeCamera();
  const rig = createCameraRig({ camera, target: makeBody(0, 0, 0), mode: "fpv" });
  const taken = rig.setOptions({ eyeHeight: 1.2, offsetFPV: [0, 0.1, 0], blendRate: Number.NaN, offset3rd: [1, 2], nope: 3 });
  assert.deepEqual(taken.sort(), ["eyeHeight", "offsetFPV"]);
  rig.update();
  assert.ok(Math.abs(camera.position[1] - 1.3) < 1e-6, "eye height and the fpv offset both apply");
  rig.setOptions({ eyeHeight: null, offsetFPV: [0, 0, 0] });
  rig.update();
  assert.ok(Math.abs(camera.position[1] - 1.6 * 0.925) < 1e-6);
  assert.deepEqual(rig.getOptions().offset3rd, [0, 2, 4]);
});

test("the rig's manifest marks exactly the options setOptions takes as live", () => {
  const live = Object.entries(createCameraRig.manifest.options).filter(([, o]) => o.live).map(([k]) => k).sort();
  assert.deepEqual(live, Object.keys(createCameraRig({}).getOptions()).sort());
});