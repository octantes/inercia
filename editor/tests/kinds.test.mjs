// instance files: extends chains and the check against a factory's manifest

import test from "node:test";
import assert from "node:assert/strict";
import { createCharacterController } from "inercia";
import { KINDS, resolve, checkInstance } from "../client/kinds.js";

const kind = KINDS.find((k) => k.id === "characters");
const manifest = createCharacterController.manifest;

// a read over an in-memory project
const reader = (files) => async (p) => { if (!(p in files)) throw new Error("missing"); return JSON.stringify(files[p]); };

test("extends merges parts key by key, the file's own keys winning", async () => {
  const read = reader({
    "characters/base.json": { kind: "character", controller: { maxSpeed: 4, accel: 10 }, refs: { input: "input" } },
    "characters/fast.json": { kind: "character", extends: "base", controller: { maxSpeed: 7 } },
  });
  const r = await resolve(kind, "fast", read);
  assert.deepEqual(r.data.controller, { maxSpeed: 7, accel: 10 });
  assert.deepEqual(r.data.refs, { input: "input" });
  assert.deepEqual(r.chain, ["fast", "base"]);
  assert.deepEqual(r.problems, []);
});

test("a missing base and a loop are problems, and resolving keeps what it has", async () => {
  const gone = await resolve(kind, "a", reader({ "characters/a.json": { extends: "nope", controller: { maxSpeed: 3 } } }));
  assert.equal(gone.data.controller.maxSpeed, 3);
  assert.match(gone.problems[0], /extends "nope", which does not exist/);
  const loop = await resolve(kind, "a", reader({ "characters/a.json": { extends: "b" }, "characters/b.json": { extends: "a" } }));
  assert.match(loop.problems[0], /loops/);
});

test("the check reads the manifest: unknown options, wrong types, bad refs", () => {
  const ok = checkInstance(kind, "characters/p.json", { kind: "character", controller: { maxSpeed: 4 }, refs: { input: "input", collision: "collision" } },
    manifest);
  assert.deepEqual(ok, []);
  const bad = checkInstance(kind, "characters/p.json", { kind: "rig", controller: { maxSped: 4, accel: "fast" }, refs: { scene: "scene", input: 3 } },
    manifest).map((p) => p.text);
  assert.deepEqual(bad, [
    'characters/p.json: kind is "rig", expected "character"',
    "characters/p.json: controller.maxSped is not an option of createCharacterController",
    "characters/p.json: controller.accel must be a number",
    "characters/p.json: refs.scene is not a capability of createCharacterController",
    "characters/p.json: refs.input must name an instance",
  ]);
});

test("a rig checks its vec3s and the character it targets", async () => {
  const { createCameraRig } = await import("inercia");
  const rigs = KINDS.find((k) => k.id === "rigs");
  const exists = (kindId, n) => kindId === "characters" && n === "player";
  assert.deepEqual(checkInstance(rigs, "rigs/main.json", { kind: "rig", target: "player", rig: { offset3rd: [0, 2, 4], eyeHeight: null } }, createCameraRig.manifest,
    exists), []);
  const bad = checkInstance(rigs, "rigs/main.json", { kind: "rig", target: "ghost", rig: { offset3rd: [0, 2] } }, createCameraRig.manifest,
    exists).map((p) => p.text);
  assert.deepEqual(bad, ["rigs/main.json: rig.offset3rd must be three numbers", 'rigs/main.json: target "ghost" is not in characters/']);
});