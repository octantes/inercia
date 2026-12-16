import test from "node:test";
import assert from "node:assert/strict";
import { createTriggers } from "../../systems/trigger.js";

function makeEntity(id, x = 0, y = 0, z = 0, tags = []) {
  const world = new Float32Array(16);
  world[0] = world[5] = world[10] = world[15] = 1;
  world[12] = x;
  world[13] = y;
  world[14] = z;
  return { id, world, tags };
}

function makeScene() {
  const map = new Map();
  return {
    map,
    add(entity) { map.set(entity.id, entity); return entity; },
    getEntity(id) { return map.get(id); },
    removeEntity(id) { map.delete(id); },
    all() { return [...map.values()]; },
  };
}

function makeEvents() {
  return {
    emitted: [],
    emit(type, payload) { this.emitted.push([type, payload.entity]); },
  };
}

function setup() {
  const scene = makeScene();
  const zone = scene.add(makeEntity("zone"));
  const player = scene.add(makeEntity("player"));
  const collision = { list: [zone, player], overlapSphere() { return this.list; } };
  const events = makeEvents();
  const triggers = createTriggers({ scene, collision, events });

  return { scene, zone, player, collision, events, triggers };
}

test("fires enter and stay while an entity overlaps", () => {
  const { scene, player, zone, collision, events, triggers } = setup();
  const calls = [];
  triggers.createTrigger({
    entity: zone,
    onEnter: (id) => calls.push(["enter", id]),
    onStay: (id) => calls.push(["stay", id]),
  });
  triggers.tick({}, { scene, collision, events });
  triggers.tick({}, { scene, collision, events });
  assert.deepEqual(calls, [["enter", "player"], ["stay", "player"]]);
  assert.deepEqual(events.emitted.map((e) => e[0]), ["trigger:enter", "trigger:stay"]);
});

test("fires exit when the entity leaves", () => {
  const { scene, zone, collision, events, triggers } = setup();

  let exited = 0;
  triggers.createTrigger({ entity: zone, onExit: () => exited++ });
  triggers.tick({}, { scene, collision, events });

  collision.list = [zone];
  triggers.tick({}, { scene, collision, events });
  assert.equal(exited, 1);
  assert.deepEqual(events.emitted.map((e) => e[0]), ["trigger:enter", "trigger:exit"]);
});

test("does not fire exit for a removed entity", () => {
  const { scene, player, zone, collision, events, triggers } = setup();

  let exited = 0;
  triggers.createTrigger({ entity: zone, onExit: () => exited++ });
  triggers.tick({}, { scene, collision, events });
  scene.removeEntity(player.id);

  collision.list = [zone];
  triggers.tick({}, { scene, collision, events });
  assert.equal(exited, 0);
});

test("filters accept tags, strings, and functions", () => {
  const { scene, player, zone, collision, events, triggers } = setup();
  player.tags = ["enemy"];

  const tagTrigger = triggers.createTrigger({ entity: zone, filter: ["enemy"] });
  const stringTrigger = triggers.createTrigger({ entity: zone, filter: "enemy" });
  const functionTrigger = triggers.createTrigger({ entity: zone, filter: (e) => e.id === "player" });

  triggers.tick({}, { scene, collision, events });

  for (const trigger of [tagTrigger, stringTrigger, functionTrigger]) {
    assert.ok(trigger.active.has("player"));
  }
});

test("a non-matching filter blocks enter", () => {
  const { scene, player, zone, collision, events, triggers } = setup();
  player.tags = ["friend"];
  const trigger = triggers.createTrigger({ entity: zone, filter: ["enemy"] });
  triggers.tick({}, { scene, collision, events });
  assert.equal(trigger.active.size, 0);
});

test("the trigger's own entity is excluded", () => {
  const { scene, zone, collision, events, triggers } = setup();
  collision.list = [zone];
  const trigger = triggers.createTrigger({ entity: zone });
  triggers.tick({}, { scene, collision, events });
  assert.equal(trigger.active.size, 0);
});

test("removeTrigger and dispose clear state", () => {
  const { scene, zone, collision, events, triggers } = setup();
  const trigger = triggers.createTrigger({ entity: zone });
  triggers.tick({}, { scene, collision, events });
  triggers.removeTrigger(trigger);
  assert.equal(trigger.disposed, true);
  assert.equal(trigger.active.size, 0);
  assert.equal(triggers.stats().triggers, 0);
  triggers.createTrigger({ entity: zone });
  triggers.dispose();
  assert.equal(triggers.stats().triggers, 0);
});

test("system props place it after physics", () => {
  const triggers = createTriggers();
  assert.equal(triggers.id, "triggers");
  assert.equal(triggers.phase, "update");
  assert.equal(triggers.order, 25);
});
test("a box at a fixed position fires for a watched body, by the names of both", () => {
  const emitted = [];
  const events = { emit: (type, payload) => emitted.push([type, payload.name, payload.entity]) };
  const triggers = createTriggers({ scene: makeScene(), events });
  const body = { position: [5, 0, 5] };

  triggers.createTrigger({ name: "door", position: [0, 1, 0], size: [2, 2, 2] });
  triggers.watch("player", body);
  triggers.tick({}, {});
  assert.deepEqual(emitted, []);

  body.position = [0.5, 0.2, -0.8];
  triggers.tick({}, {});
  triggers.tick({}, {});
  body.position = [0, 0, 3];
  triggers.tick({}, {});
  assert.deepEqual(emitted, [["trigger:enter", "door", "player"], ["trigger:stay", "door", "player"], ["trigger:exit", "door", "player"]]);
});

test("a sphere at a fixed position holds entity centres without collision; unwatch leaves silently", () => {
  const emitted = [];
  const scene = makeScene();
  const triggers = createTriggers({ scene, events: { emit: (type, p) => emitted.push([type, p.entity]) } });

  scene.add(makeEntity("crate", 0.5, 0, 0));
  scene.add(makeEntity("far", 9, 0, 0));
  triggers.createTrigger({ position: [0, 0, 0], radius: 1 });
  triggers.watch("player", { position: [0, 0, 0.5] });
  triggers.tick({}, {});
  triggers.unwatch("player");
  triggers.tick({}, {});

  assert.deepEqual(emitted, [["trigger:enter", "crate"], ["trigger:enter", "player"], ["trigger:stay", "crate"]]);
  assert.throws(() => triggers.watch("", { position: [0, 0, 0] }), TypeError);
  assert.throws(() => triggers.watch("x", {}), TypeError);
  assert.throws(() => triggers.createTrigger({ size: [1, "a", 1] }), TypeError);
});

test("an event's payload is plain data: the trigger's id and name, never its handle", () => {
  const sent = [];
  const triggers = createTriggers({ scene: makeScene(), events: { emit: (type, payload) => sent.push(payload) } });
  const t = triggers.createTrigger({ name: "door", position: [0, 0, 0] });

  triggers.watch("player", { position: [0, 0, 0] });
  triggers.tick({}, {});
  assert.deepEqual(sent, [{ trigger: t.id, name: "door", entity: "player" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), sent);
});
test("every exit of a tick fires before every enter, then stays, whatever order the triggers were made in", () => {
  const sent = [];
  const triggers = createTriggers({ scene: makeScene(), events: { emit: (type, p) => sent.push(type.slice(8) + " " + p.name) } });
  const body = { position: [0, 0, 0] };

  triggers.createTrigger({ name: "hall", position: [4, 0, 0], size: [2, 2, 2] });
  triggers.createTrigger({ name: "kitchen", position: [0, 0, 0], size: [2, 2, 2] });
  triggers.createTrigger({ name: "house", position: [2, 0, 0], size: [10, 2, 2] });
  triggers.watch("player", body);
  triggers.tick({}, {});

  body.position = [4, 0, 0];

  triggers.tick({}, {});

  assert.deepEqual(sent, ["enter kitchen", "enter house", "exit kitchen", "enter hall", "stay house"]);
});

test("a hook, filter or emit that throws is reported and the tick goes on; a trigger removed mid-tick fires nothing more", () => {
  const sent = [];
  const triggers = createTriggers({ scene: makeScene(), events: { emit: (type, p) => { if (p.name === "loud") throw new Error("bus"); sent.push(p.name); } } });

  let second;

  triggers.createTrigger({ name: "first", position: [0, 0, 0], onEnter: () => { triggers.removeTrigger(second); throw new Error("hook"); } });
  second = triggers.createTrigger({ name: "second", position: [0, 0, 0] });
  triggers.createTrigger({ name: "picky", position: [0, 0, 0], filter: () => { throw new Error("filter"); } });
  triggers.createTrigger({ name: "loud", position: [0, 0, 0] });
  triggers.createTrigger({ name: "last", position: [0, 0, 0] });
  triggers.watch("player", { position: [0, 0, 0] });
  triggers.tick({}, {});

  assert.deepEqual(sent, ["first", "last"]);
  assert.equal(triggers.reports.filter((r) => r.code === "hook").length, 3);
});

test("bad shapes are refused, a body with no usable position is reported once, and a shared name is reported", () => {
  const scene = makeScene();
  scene.add(makeEntity("crate"));
  const triggers = createTriggers({ scene });
  const body = { position: [NaN, 0, 0] };

  assert.throws(() => triggers.createTrigger({ radius: 0 }), TypeError);
  assert.throws(() => triggers.createTrigger({ radius: Infinity }), TypeError);
  assert.throws(() => triggers.createTrigger({ size: [1, 0, 1] }), TypeError);
  triggers.createTrigger({ position: [0, 0, 0] });
  triggers.watch("player", body);
  triggers.tick({}, {});
  triggers.tick({}, {});
  assert.equal(triggers.reports.filter((r) => r.code === "body").length, 1);

  body.position = [0, 0, 0];

  triggers.tick({}, {});
  assert.equal(triggers.stats().holding, 2, "the crate and the player");
  triggers.watch("crate", { position: [9, 9, 9] });
  assert.equal(triggers.reports.filter((r) => r.code === "body").length, 2);
});