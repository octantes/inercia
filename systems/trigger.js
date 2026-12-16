// trigger is the trigger volume system; fires enter/stay/exit per simulation step
// owns overlap tracking and filtering

// CONTRACT: createTriggers(options) -> { id, phase, order, tick, createTrigger, removeTrigger, watch, unwatch, triggers,
//   dispose, stats }

// INVARIANTS
// scene/collision/events may be supplied at construction or resolved from world in tick
// createTrigger returns a handle; removeTrigger clears active state and marks it disposed
// tick diffs current overlaps against the active set and fires enter/stay/exit once each
// filters accept a function, tag array, string, or null
// the trigger's own entity is excluded from candidates
// exit does not fire for an entity that has already been removed
// events use "trigger:enter", "trigger:stay" and "trigger:exit"; the payload is data: { trigger (its id), name, entity }
// the onEnter, onStay and onExit hooks get the live handle instead
// a trigger sits on its entity, or at a fixed position when it has none; a size makes it a box there instead of a sphere
// a box holds what its centre point is inside of; a sphere, what overlaps it (scene boxes through collision, else centres)
// watched bodies ({ position, tags? }, a character's body) are tested by their position and reported by the name they
// were watched under; they enter and exit like entities, and leave silently when unwatched
// system props: phase "update", order 25 (after physics and camera)
// dispose clears every trigger
// trigger volumes fire enter/stay/exit once per transition, using collision.overlapSphere or a distance fallback

import { defineFactory, finishApi, vec3Arg } from "../control/factory.js";

// create the trigger volume service
export function createTriggers(options) {

  options ??= {};

  const scene = options.scene;
  const collision = options.collision;
  const events = options.events;
  const triggers = new Map();          // id -> trigger
  const bodies = new Map();            // name -> watched body

  let nextId = 1;

  // test one entity against a function, tag array, string, or null filter
  function matchesFilter(entity, filter) {
    if (typeof filter === "function") return filter(entity);

    if (Array.isArray(filter)) {
      const tags = entity.tags ?? [];
      return filter.some((t) => tags.includes(t));
    }

    if (typeof filter === "string") return (entity.tags ?? []).includes(filter);

    return true;
  }

  // a copy of a vec3 of finite numbers, or a TypeError
  function finite(v, label) {
    const out = [...vec3Arg(v, label)].slice(0, 3);
    if (!out.every(Number.isFinite)) throw new TypeError(label + " must be three finite numbers");
    return out;
  }

  // register a trigger volume and return its handle -> trigger
  function createTrigger(desc = {}) {
    desc ??= {};

    const id = nextId++;
    const trigger = {
      id,
      entity: desc.entity ?? null,                                                // entity id or entity
      name: typeof desc.name === "string" && desc.name !== "" ? desc.name : null,
      position: desc.position ? finite(desc.position, "trigger position") : null,
      size: desc.size ? finite(desc.size, "trigger size") : null,
      radius: desc.radius ?? 1,
      filter: desc.filter ?? null,
      onEnter: desc.onEnter ?? null,
      onStay: desc.onStay ?? null,
      onExit: desc.onExit ?? null,
      active: new Set(),                                                          // entity ids currently overlapping
      disposed: false,
    };
    triggers.set(id, trigger);

    return trigger;
  }

  // remove a trigger and clear its active set
  function removeTrigger(idOrHandle) {
    const id = idOrHandle && typeof idOrHandle === "object" ? idOrHandle.id : idOrHandle;
    const t = triggers.get(id);
    if (t) { t.disposed = true; t.active.clear(); }
    triggers.delete(id);
  }

  // test a body under a name: anything with a position array
  function watch(name, body) {
    if (typeof name !== "string" || name === "") throw new TypeError("watch needs a name");
    if (!body || typeof body.position?.length !== "number") throw new TypeError("watch needs a body with a position");
    bodies.set(name, body);
  }

  // stop testing a body; it leaves every trigger silently
  function unwatch(name) {
    bodies.delete(name);
    for (const t of triggers.values()) t.active.delete(name);
  }

  // whether a point is inside a trigger at a centre
  function holds(trigger, center, p) {
    if (trigger.size) {
      return Math.abs(p[0] - center[0]) <= trigger.size[0] / 2 && Math.abs(p[1] - center[1]) <= trigger.size[1] / 2
        && Math.abs(p[2] - center[2]) <= trigger.size[2] / 2;
    }

    const dx = p[0] - center[0];
    const dy = p[1] - center[1];
    const dz = p[2] - center[2];
    return dx*dx + dy*dy + dz*dz <= trigger.radius * trigger.radius;
  }

  // resolve a trigger target from an id or entity
  function getEntity(idOrEntity, sceneRef) {
    const s = sceneRef ?? scene;
    if (typeof idOrEntity === "string") return s?.getEntity?.(idOrEntity);
    return idOrEntity;
  }

  // diff current overlaps and fire enter/stay/exit
  function tick(ctx, world) {
    // scene, collision and events, from the world first
    const sceneRef = world?.scene ?? scene;
    const collisionRef = world?.collision ?? collision;
    const eventsRef = world?.events ?? events;

    for (const trigger of triggers.values()) {
      if (trigger.disposed) continue;

      // the trigger's centre: its entity, else its own position
      const entity = trigger.entity === null ? null : getEntity(trigger.entity, sceneRef);
      if (trigger.entity !== null && !entity) continue;

      const center = entity ? (entity.world ? [entity.world[12], entity.world[13], entity.world[14]] : null) : trigger.position;
      if (!center) continue;

      // what overlaps it
      let candidates = trigger.size || !collisionRef ? (sceneRef?.all ? sceneRef.all() : []) : collisionRef.overlapSphere(center, trigger.radius);

      if (trigger.size || !collisionRef) candidates = candidates.filter((e) => e.world && holds(trigger, center, [e.world[12], e.world[13], e.world[14]]));

      // the matches this tick
      const current = new Set();

      for (const e of candidates) {
        if (e === entity) continue;
        if (!matchesFilter(e, trigger.filter)) continue;
        current.add(e.id);
      }

      for (const [name, body] of bodies) {
        if (matchesFilter({ id: name, tags: body.tags ?? [] }, trigger.filter) && holds(trigger, center, body.position)) current.add(name);
      }

      // enter
      for (const id of current) {
        if (!trigger.active.has(id)) {
          trigger.active.add(id);
          if (trigger.onEnter) trigger.onEnter(id, trigger);
          if (eventsRef) eventsRef.emit("trigger:enter", { trigger: trigger.id, name: trigger.name, entity: id });
        } else {
          if (trigger.onStay) trigger.onStay(id, trigger);
          if (eventsRef) eventsRef.emit("trigger:stay", { trigger: trigger.id, name: trigger.name, entity: id });
        }
      }

      // exit
      for (const id of [...trigger.active]) {
        if (!current.has(id)) {
          trigger.active.delete(id);

          // an entity removed from the scene leaves silently; without a scene every exit is reported
          if (!bodies.has(id) && sceneRef && typeof sceneRef.getEntity === "function" && !sceneRef.getEntity(id)) continue;
          if (trigger.onExit) trigger.onExit(id, trigger);
          if (eventsRef) eventsRef.emit("trigger:exit", { trigger: trigger.id, name: trigger.name, entity: id });
        }
      }
    }
  }

  const api = {
    id: "triggers",
    phase: "update",
    order: 25,
    tick,
    createTrigger,
    removeTrigger,
    watch,
    unwatch,
    triggers,
    dispose: () => { for (const t of triggers.values()) { t.disposed = true; t.active?.clear?.(); } triggers.clear(); bodies.clear(); },
    stats: () => ({ triggers: triggers.size, bodies: bodies.size }),
  };

  return finishApi(api, options.signal);

}

defineFactory(createTriggers, {
  name:    "trigger",
  tier:    "system",
  summary: "volumes that fire enter, stay and exit once per transition",
  options: {
    scene: {
      kind: "capability",
      of: "scene",
      doc: "entities to test"
    },
    collision: {
      kind: "capability",
      of: "collidr",
      doc: "overlap queries"
    },
    events: {
      kind: "capability",
      of: "events",
      doc: "receives trigger events"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "tick",
    "createTrigger",
    "removeTrigger",
    "watch",
    "unwatch",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "triggers",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 25
  },
  events: [
    "trigger:enter",
    "trigger:stay",
    "trigger:exit"
  ]
});