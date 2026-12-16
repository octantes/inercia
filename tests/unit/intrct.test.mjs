import { test } from "node:test";
import assert from "node:assert/strict";
import { createPanels } from "../../services/screen/panels.js";
import { createVerbs } from "../../services/world/verbs.js";
import { createTargeting } from "../../systems/target.js";
import { createPlanView } from "../../services/screen/mapview.js";
import { createStandees } from "../../systems/standee.js";
import { createActionMap } from "../../systems/actions.js";
import { createEvents } from "../../services/state/events.js";
import { createScene } from "../../systems/scene.js";
import { createCamera } from "../../systems/camera.js";
import { createRenderer } from "../../services/render/render.js";
import { compileRooms } from "../../services/world/layout.js";
import { makeWebGLCanvas } from "./helpers.mjs";

// an input stub with a fixed snapshot
const stubInput = () => ({ snapshot: () => ({ held: [], pressed: [], released: [], pointer: {} }), exits: 0, exitPointerLock() { this.exits += 1; } });

test("panels keep one exclusive panel, own input contexts and report blocking", () => {
  const input = stubInput();
  const actions = createActionMap({ input });
  const panels = createPanels({ actions, input });
  const seen = [];
  panels.onChange((e) => seen.push(`${e.name}:${e.open}`));
  panels.onChange(() => { throw new Error("listener failure stays contained"); });

  const element = { hidden: true };
  assert.equal(panels.open("map", { element }), true);
  assert.equal(element.hidden, false);
  assert.equal(panels.blocking, true);
  assert.equal(input.exits, 1);
  assert.deepEqual(actions.contexts, ["default", "panel:map"]);
  panels.open("toast", { exclusive: false });
  panels.open("journal");
  assert.equal(panels.isOpen("map"), false, "a second exclusive panel replaces the first");
  assert.equal(element.hidden, true);
  assert.deepEqual(panels.list.map((p) => p.name), ["toast", "journal"]);
  assert.equal(panels.toggle("journal"), false);
  assert.equal(panels.blocking, false);
  panels.closeAll();
  assert.equal(panels.top, null);
  assert.deepEqual(actions.contexts, ["default"]);
  assert.deepEqual(seen, ["map:true", "toast:true", "map:false", "journal:true", "journal:false", "toast:false"]);
});

test("verbs match by region and condition, list once and run every handler", () => {
  const events = createEvents();
  const fired = [];
  events.on("verb", (e) => fired.push(e.verb));

  const verbs = createVerbs({ events });
  const log = [];
  verbs.register({ verb: "look", run: () => log.push("look") });
  verbs.register({ verb: "talk", regions: ["face"], when: (c) => c.trust >= 2, run: () => log.push("talk"), key: "Digit3" });
  verbs.register({ verb: "talk", regions: ["face"], run: () => log.push("talk-echo") });

  const off = verbs.register({ verb: "touch", regions: ["hands"], when: () => { throw new Error("broken"); }, run: () => log.push("touch") });

  verbs.register({ verb: "wave", priority: 5, run: () => log.push("wave") });
  assert.deepEqual(verbs.available({ region: "face", trust: 1 }).map((v) => v.verb), ["wave", "look", "talk"]);
  assert.equal(verbs.attempt("talk", { region: "face", trust: 1 }), 1);
  assert.equal(verbs.attempt("talk", { region: "face", trust: 3 }), 2);
  assert.equal(verbs.attempt("touch", { region: "hands" }), 0, "a throwing condition does not match");
  assert.equal(verbs.attempt("talk", { region: "feet", trust: 3 }), 0);
  assert.deepEqual(log, ["talk-echo", "talk", "talk-echo"]);
  assert.deepEqual(fired, ["talk", "talk"]);
  off();
  assert.ok(!verbs.verbs.includes("touch"));
  assert.throws(() => verbs.register({ verb: "x" }), /run/);
});

test("targeting picks the centred, reachable, visible candidate and the aimed region", () => {
  const scene = createScene();
  scene.createEntity({ id: "npc", position: [0, 0, -3], tags: ["person"] });
  scene.update(0);

  let blocked = false;

  const collision = { lineOfSight: (from, to, filter) => !blocked || !filter({ id: "wall" }) };
  const targeting = createTargeting({ scene, collision, tag: "person", reach: 4, cone: 60 });
  targeting.add({ id: "edge", position: [1, 0, -2], regions: null });

  const viewer = { position: [0, 1.65, 0], forward: [0, 0, -1] };
  assert.equal(targeting.update(viewer).id, "npc", "centred beats nearer at the edge of the cone");
  assert.equal(targeting.region, "face");
  targeting.update({ ...viewer, forward: [0, Math.tan(-Math.atan2(1.6, 3)), -1] });
  assert.equal(targeting.region, "feet");
  targeting.update({ ...viewer, forward: [0, 0, 1] });
  assert.equal(targeting.target, null, "behind the viewer is outside the cone");
  targeting.update({ position: [0, 1.65, 4], forward: [0, 0, -1] });
  assert.equal(targeting.target, null, "out of reach");

  blocked = true;

  assert.equal(targeting.update(viewer), null, "a wall in the sight line blocks every candidate");

  blocked = false;

  scene.removeEntity("npc");
  assert.equal(targeting.update(viewer).id, "edge");
  assert.equal(targeting.region, null);
});

test("planview fits the level, round-trips coordinates and draws markers", () => {
  const calls = [];
  const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (...a) => calls.push(k)), set: (t, k, v) => { t[k] = v; return true; } });
  const canvas = { width: 200, height: 100, getContext: () => ctx };
  const { level } = compileRooms([{ id: "a", zone: "hall", points: [[0, 0], [10, 0], [10, 5], [0, 5]] }]);
  const plan = createPlanView({ canvas, level, margin: 0 });
  plan.setMarkers([{ x: 5, z: 2.5, kind: "player", heading: 0, label: "you" }, { x: NaN, z: 0 }]);

  const result = plan.draw();
  assert.equal(result.scale, 20);
  assert.deepEqual(plan.worldToMap(0, 0), [0, 0]);
  assert.deepEqual(plan.mapToWorld(...plan.worldToMap(3, 4)), [3, 4]);
  assert.equal(result.markers, 1);
  assert.ok(calls.includes("arc") && calls.includes("stroke") && calls.includes("fillText"));
  plan.draw({ follow: [5, 2.5], pixelsPerUnit: 4 });
  assert.deepEqual(plan.worldToMap(5, 2.5), [100, 50]);
  assert.throws(() => plan.setLevel({ walls: [] }), /segments/);
});

test("standees stack full-size sheets along the eye ray and stay finite", () => {
  const canvas = makeWebGLCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const standees = createStandees({ renderer });
  const mira = standees.add({ id: "mira", position: [0, 0, -4], layers: [{ kind: "body" }, { kind: "cloth" }, { kind: "face" }], gap: 0.1 });
  const camera = createCamera({ position: [0, 1.6, 0] });
  camera.update();

  const [item] = standees.drawItems(camera);
  assert.equal(item.instances.count, 3);
  assert.equal(standees.stats().sheets, 3);
  standees.tick({ stepTime: 0.5 });
  mira.set({ pose: { moving: 1, gait: 1 } });
  standees.drawItems(camera);
  assert.throws(() => standees.add({ id: "ghost", position: [NaN, 0, 0] }), /finite/, "a non-finite position is refused when added");
  assert.throws(() => mira.set({ pose: { moving: Infinity } }), /finite/);
  assert.equal(standees.stats().skipped, 0);
  assert.throws(() => standees.add({ id: "mira" }), /duplicate/);
  assert.throws(() => standees.drawItems(null), /camera/);
  renderer.render(standees.drawItems(camera), camera, null);
});