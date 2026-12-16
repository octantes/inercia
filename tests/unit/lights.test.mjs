import test from "node:test";
import assert from "node:assert/strict";
import { createLighting } from "../../systems/lights.js";
import { createScene } from "../../systems/scene.js";

test("lighting returns expected shape", () => {
  const l = createLighting();
  assert.equal(typeof l.tick, "function");
  assert.equal(typeof l.setAmbient, "function");
  assert.equal(typeof l.setDirectional, "function");
  assert.equal(typeof l.createLight, "function");
  assert.equal(typeof l.getLight, "function");
  assert.equal(typeof l.removeLight, "function");
  assert.equal(typeof l.attachLight, "function");
  assert.equal(typeof l.detachLight, "function");
  assert.equal(typeof l.sampleAt, "function");
  assert.equal(typeof l.getRenderData, "function");
  assert.equal(typeof l.clear, "function");
  assert.equal(typeof l.stats, "function");
  assert.equal(l.id, "lighting");
  assert.equal(l.phase, "update");
  assert.equal(l.order, 20);
});

test("setAmbient and setDirectional", () => {
  const l = createLighting();
  l.setAmbient([0.2, 0.3, 0.4], 0.5);
  l.setDirectional([0, -1, 0], [1, 1, 1], 2);

  const rd = l.getRenderData();
  assert.ok(Math.abs(rd.ambient[0] - 0.2) < 1e-6);
  assert.ok(Math.abs(rd.ambient[1] - 0.3) < 1e-6);
  assert.ok(Math.abs(rd.ambient[2] - 0.4) < 1e-6);
  assert.ok(Math.abs(rd.ambient[3] - 0.5) < 1e-6);
  assert.ok(Math.abs(rd.directional[0] - 0) < 1e-6);
  assert.ok(Math.abs(rd.directional[1] + 1) < 1e-6);
  assert.ok(Math.abs(rd.directional[2] - 0) < 1e-6);
  assert.ok(Math.abs(rd.directional[3] - 2) < 1e-6);
});

test("createLight point", () => {
  const l = createLighting();
  const light = l.createLight({ type: "point", position: [1, 2, 3], color: [1, 0, 0], intensity: 2, range: 5 });
  assert.equal(light.type, "point");
  assert.deepEqual(light.position, [1, 2, 3]);
  assert.deepEqual(light.color, [1, 0, 0]);
  assert.equal(light.intensity, 2);
  assert.equal(light.range, 5);
  assert.equal(light.visible, true);
  assert.equal(l.getLight(light.id), light);
  assert.equal(l.stats().points, 1);
});

test("createLight spot", () => {
  const l = createLighting();
  const light = l.createLight({ type: "spot", position: [0, 5, 0], direction: [0, -1, 0],
    color: [1, 1, 1], intensity: 3, range: 10, innerAngle: 0.5, outerAngle: 1.0 });
  assert.equal(light.type, "spot");
  assert.deepEqual(light.direction, [0, -1, 0]);
  assert.equal(light.innerAngle, 0.5);
  assert.equal(light.outerAngle, 1.0);
  assert.equal(l.stats().spots, 1);
});

test("createLight defaults to point", () => {
  const l = createLighting();
  const light = l.createLight({});
  assert.equal(light.type, "point");
});

test("removeLight", () => {
  const l = createLighting();
  const light = l.createLight({ type: "point" });
  l.removeLight(light.id);
  assert.equal(l.getLight(light.id), null);
  assert.equal(l.stats().points, 0);
});

test("clear removes dynamic lights only", () => {
  const l = createLighting();
  l.setAmbient([0.5, 0.5, 0.5], 0.2);
  l.setDirectional([0, -1, 0], [1, 1, 1], 1);
  l.createLight({ type: "point" });
  l.createLight({ type: "spot" });
  l.clear();
  assert.equal(l.stats().lights, 0);

  const rd = l.getRenderData();
  assert.ok(Math.abs(rd.ambient[3] - 0.2) < 1e-6);  // ambient preserved
});

test("getRenderData packs point lights", () => {
  const l = createLighting();
  l.createLight({ type: "point", position: [1, 2, 3], color: [1, 0, 0], intensity: 2, range: 5 });
  const rd = l.getRenderData();
  assert.equal(rd.pointCount, 1);
  assert.deepEqual([...rd.points.slice(0, 8)], [1, 2, 3, 5, 1, 0, 0, 2]);
});

test("getRenderData packs spot lights", () => {
  const l = createLighting();
  l.createLight({ type: "spot", position: [0, 5, 0], direction: [0, -1, 0], color: [0, 1, 0],
    intensity: 3, range: 10, innerAngle: Math.PI / 6, outerAngle: Math.PI / 4 });
  const rd = l.getRenderData();
  assert.equal(rd.spotCount, 1);
  assert.deepEqual([...rd.spots.slice(0, 4)], [0, 5, 0, 10]);
  assert.deepEqual([...rd.spots.slice(8, 12)], [0, 1, 0, 3]);
});

test("getRenderData skips invisible lights", () => {
  const l = createLighting();
  const light = l.createLight({ type: "point" });
  light.visible = false;
  const rd = l.getRenderData();
  assert.equal(rd.pointCount, 0);
});

test("getRenderData caps at maxLights", () => {
  const l = createLighting({ maxLights: 2 });
  l.createLight({ type: "point" });
  l.createLight({ type: "point" });
  l.createLight({ type: "point" });
  const rd = l.getRenderData();
  assert.equal(rd.pointCount, 2);
});

test("sampleAt computes luminance", () => {
  const l = createLighting();
  l.setAmbient([1, 1, 1], 0.5);
  l.setDirectional([0, -1, 0], [0, 0, 0], 0);
  const lum = l.sampleAt([0, 0, 0]);

  // ambient contribution: 0.5 * luminance([1,1,1]) = 0.5 * 1.0 = 0.5
  assert.ok(Math.abs(lum - 0.5) < 1e-5);
});

test("sampleAt point light attenuation", () => {
  const l = createLighting();
  l.setAmbient([0, 0, 0], 0);
  l.setDirectional([0, -1, 0], [0, 0, 0], 0);
  l.createLight({ type: "point", position: [0, 0, 0], color: [1, 1, 1], intensity: 1, range: 10 });

  // at origin: dist=0, atten=1, lum=1
  const atOrigin = l.sampleAt([0, 0, 0]);
  assert.ok(Math.abs(atOrigin - 1) < 1e-5);

  // at distance 10: atten = 1/(1+1) = 0.5, lum=0.5
  const atDist = l.sampleAt([10, 0, 0]);
  assert.ok(Math.abs(atDist - 0.5) < 1e-5);
});

test("attachLight and detachLight", () => {
  const scene = createScene();
  const entity = scene.createEntity({ id: "drone", position: [5, 0, 0] });
  scene.update();

  const l = createLighting();
  const light = l.createLight({ type: "spot", position: [0, 0, 0], direction: [0, 0, -1],
    color: [1, 1, 1], intensity: 1, range: 10, innerAngle: 0.5, outerAngle: 1.0 });
  l.attachLight(light.id, entity, { position: [0, 1, 0], direction: [0, 0, -1] });
  assert.equal(light.parent, entity);

  // tick updates from entity.world
  l.tick({}, {});

  // light position should be entity position + offset, transformed by entity world
  assert.ok(Number.isFinite(light.position[0]));
  l.detachLight(light.id);
  assert.equal(light.parent, null);
});

test("attached light uses renderWorld in getRenderData", () => {
  const scene = createScene();
  const entity = scene.createEntity({ id: "drone", position: [5, 0, 0] });
  scene.update();
  scene.snapshot();
  entity.local.position[0] = 10;
  scene.update();
  scene.interpolate(0.5);

  const l = createLighting();
  const light = l.createLight({ type: "spot", position: [0, 0, 0], direction: [0, 0, -1],
    color: [1, 1, 1], intensity: 1, range: 10, innerAngle: 0.5, outerAngle: 1.0 });
  l.attachLight(light.id, entity);

  const rd = l.getRenderData();

  // light position should be based on renderWorld (interpolated ~7.5)
  assert.ok(Math.abs(rd.spots[0] - 7.5) < 1e-4);
});

test("tick updates attached lights from entity.world", () => {
  const scene = createScene();
  const entity = scene.createEntity({ id: "drone", position: [3, 0, 0] });
  scene.update();

  const l = createLighting();
  const light = l.createLight({ type: "point", position: [0, 0, 0], color: [1, 1, 1], intensity: 1, range: 5 });
  l.attachLight(light.id, entity);
  l.tick({}, {});

  // light position should reflect entity world position
  assert.ok(Math.abs(light.position[0] - 3) < 1e-5);
});

test("clear keeps ambient and directional", () => {
  const l = createLighting();
  l.setAmbient([0.2, 0.2, 0.2], 0.3);
  l.setDirectional([1, 0, 0], [1, 0, 0], 0.8);
  l.createLight({ type: "point" });
  l.clear();

  const rd = l.getRenderData();
  assert.ok(Math.abs(rd.ambient[3] - 0.3) < 1e-6);
  assert.ok(Math.abs(rd.directional[3] - 0.8) < 1e-6);
  assert.equal(rd.pointCount, 0);
});

test("sampleAt spot cone", () => {
  const l = createLighting();
  l.setAmbient([0, 0, 0], 0);
  l.setDirectional([0, -1, 0], [0, 0, 0], 0);
  l.createLight({ type: "spot", position: [0, 5, 0], direction: [0, -1, 0], color: [1, 1, 1],
    intensity: 1, range: 10, innerAngle: Math.PI / 4, outerAngle: Math.PI / 2 });

  // point directly below the spotlight
  const below = l.sampleAt([0, 0, 0]);
  assert.ok(below > 0.5);

  // point to the side (outside cone)
  const side = l.sampleAt([10, 0, 0]);
  assert.ok(side < below);
});

test("stats", () => {
  const l = createLighting();
  l.createLight({ type: "point" });
  l.createLight({ type: "point" });
  l.createLight({ type: "spot" });
  assert.equal(l.stats().lights, 3);
  assert.equal(l.stats().points, 2);
  assert.equal(l.stats().spots, 1);
});

test("removeLight on attached light detaches", () => {
  const scene = createScene();
  const entity = scene.createEntity({ id: "drone", position: [1, 0, 0] });
  scene.update();

  const l = createLighting();
  const light = l.createLight({ type: "point" });
  l.attachLight(light.id, entity);
  l.removeLight(light.id);
  assert.equal(l.getLight(light.id), null);

  // light should be removed from attachments
  assert.equal(l.stats().lights, 0);
});