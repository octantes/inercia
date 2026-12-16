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