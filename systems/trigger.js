// trigger is the trigger volume system; fires enter/stay/exit per simulation step
// owns overlap tracking and filtering

// CONTRACT: createTriggers(options) -> { id, phase, order, tick, createTrigger, removeTrigger, triggers, dispose, stats }

// INVARIANTS
// scene/collision/events may be supplied at construction or resolved from world in tick
// createTrigger returns a handle; removeTrigger clears active state and marks it disposed
// tick diffs current overlaps against the active set and fires enter/stay/exit once each
// filters accept a function, tag array, string, or null
// the trigger's own entity is excluded from candidates
// exit does not fire for an entity that has already been removed
// events use "trigger:enter", "trigger:stay", and "trigger:exit"
// system props: phase "update", order 25 (after physics and camera)
// dispose clears every trigger
// trigger volumes fire enter/stay/exit once per transition, using collision.overlapSphere or a distance fallback

import { defineFactory, finishApi } from "../control/factory.js";

// create the trigger volume service
export function createTriggers(options) {

  options ??= {};

  const scene = options.scene;
  const collision = options.collision;
  const events = options.events;
  const triggers = new Map();          // id -> trigger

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

  // register a trigger volume and return its handle -> trigger
  function createTrigger(desc = {}) {
    desc ??= {};

    const id = nextId++;
    const trigger = {
      id,
      entity: desc.entity ?? null,   // entity id or entity
      radius: desc.radius ?? 1,
      filter: desc.filter ?? null,
      onEnter: desc.onEnter ?? null,
      onStay: desc.onStay ?? null,
      onExit: desc.onExit ?? null,
      active: new Set(),             // entity ids currently overlapping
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

      // the trigger's centre
      const entity = getEntity(trigger.entity, sceneRef);
      if (!entity) continue;

      const center = entity.world ? [entity.world[12], entity.world[13], entity.world[14]] : null;
      if (!center) continue;

      // what overlaps it
      let candidates = collisionRef ? collisionRef.overlapSphere(center, trigger.radius) : (sceneRef?.all ? sceneRef.all() : []);

      if (!collisionRef && sceneRef?.all) {
        const r2 = trigger.radius * trigger.radius;
        candidates = candidates.filter((e) => {
          if (!e.world) return false;
          const dx = e.world[12] - center[0];
          const dy = e.world[13] - center[1];
          const dz = e.world[14] - center[2];
          return dx*dx + dy*dy + dz*dz <= r2;
        });
      }

      // the matches this tick
      const current = new Set();

      for (const e of candidates) {
        if (e === entity) continue;
        if (!matchesFilter(e, trigger.filter)) continue;
        current.add(e.id);
      }

      // enter
      for (const id of current) {
        if (!trigger.active.has(id)) {
          trigger.active.add(id);
          if (trigger.onEnter) trigger.onEnter(id, trigger);
          if (eventsRef) eventsRef.emit("trigger:enter", { trigger, entity: id });
        } else {
          if (trigger.onStay) trigger.onStay(id, trigger);
          if (eventsRef) eventsRef.emit("trigger:stay", { trigger, entity: id });
        }
      }

      // exit
      for (const id of [...trigger.active]) {
        if (!current.has(id)) {
          trigger.active.delete(id);

          // an entity removed from the scene leaves silently; without a scene every exit is reported
          if (sceneRef && typeof sceneRef.getEntity === "function" && !sceneRef.getEntity(id)) continue;
          if (trigger.onExit) trigger.onExit(id, trigger);
          if (eventsRef) eventsRef.emit("trigger:exit", { trigger, entity: id });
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
    triggers,
    dispose: () => { for (const t of triggers.values()) { t.disposed = true; t.active?.clear?.(); } triggers.clear(); },
    stats: () => ({ triggers: triggers.size }),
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