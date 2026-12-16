// trigger is the trigger volume system; fires enter/stay/exit per simulation step
// owns overlap tracking and filtering

// CONTRACT: createTriggers(options) -> { id, phase, order, tick, createTrigger, removeTrigger, watch, unwatch, triggers,
//   onReport, reports, dispose, stats }

// INVARIANTS
// scene/collision/events may be supplied at construction or resolved from world in tick
// createTrigger returns a handle; removeTrigger clears active state and marks it disposed
// tick diffs current overlaps against the active set and fires enter/stay/exit once each
// tick works in two passes: every trigger finds what it holds against the same world, then events fire, so a hook
// that moves something or adds a trigger changes the next tick, never the rest of this one
// events fire in a fixed order: every exit of the tick, then every enter, then every stay; within each, triggers in
// creation order, and what they hold in scene order, then watched bodies in watch order; exits in the order they entered
// a trigger removed or a body unwatched during a tick fires nothing more that tick
// a filter, hook or emit that throws is reported as hook, counts as no match for a filter, and the tick goes on
// a radius must be a finite number above 0, a size three; anything else is a TypeError at createTrigger
// a watched body whose position is not three finite numbers holds nothing and is reported as body, once until it is
// body names and entity ids share one space: a body watched under an entity's id is reported as body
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

import { defineFactory, finishApi, reporter, vec3Arg } from "../control/factory.js";

// create the trigger volume service
export function createTriggers(options) {

  options ??= {};

  const scene = options.scene;
  const collision = options.collision;
  const events = options.events;
  const triggers = new Map();                   // id -> trigger
  const bodies = new Map();                     // name -> watched body
  const broken = new Set();                     // bodies already reported for a bad position
  const report = reporter("trigger");
  const fired = { exit: 0, enter: 0, stay: 0 };

  let nextId = 1;

  // test one entity against a function, tag array, string, or null filter
  function matchesFilter(entity, filter) {
    if (typeof filter === "function") {
      try { return !!filter(entity); } catch (e) { report.error("hook", e, { hook: "filter", entity: entity.id }); return false; }
    }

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

  // a finite number above 0, or a TypeError
  function positive(v, label) {
    if (!Number.isFinite(v) || v <= 0) throw new TypeError(label + " must be a finite number above 0");
    return v;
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
      size: desc.size ? finite(desc.size, "trigger size").map((n) => positive(n, "trigger size")) : null,
      radius: positive(desc.radius ?? 1, "trigger radius"),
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
    if (typeof scene?.getEntity === "function" && scene.getEntity(name)) report.warning("body", `body "${name}" shares its name with an entity`, { body: name });

    bodies.delete(name);
    broken.delete(name);
    bodies.set(name, body);
  }

  // stop testing a body; it leaves every trigger silently
  function unwatch(name) {
    bodies.delete(name);
    broken.delete(name);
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

  // a watched body's position, or null after reporting it once
  function bodyPoint(name, body) {
    const p = body.position;

    if (p && p.length >= 3 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2])) { broken.delete(name); return p; }

    if (!broken.has(name)) { broken.add(name); report.warning("body", `body "${name}" has no usable position; it holds nothing`, { body: name }); }

    return null;
  }

  // what one trigger holds this tick, in scene order then watch order -> Set<id>
  function holdings(trigger, sceneRef, collisionRef) {
    const current = new Set();

    // the trigger's centre: its entity, else its own position
    const entity = trigger.entity === null ? null : getEntity(trigger.entity, sceneRef);
    if (trigger.entity !== null && !entity) return null;

    const center = entity ? (entity.world ? [entity.world[12], entity.world[13], entity.world[14]] : null) : trigger.position;
    if (!center) return null;

    // scene things: boxes through collision for a sphere, centres otherwise
    const byCentre = trigger.size || !collisionRef;
    const candidates = byCentre ? (sceneRef?.all ? sceneRef.all() : []) : collisionRef.overlapSphere(center, trigger.radius);

    for (const e of candidates) {
      if (e === entity || e?.id === undefined) continue;
      if (byCentre && !(e.world && holds(trigger, center, [e.world[12], e.world[13], e.world[14]]))) continue;
      if (matchesFilter(e, trigger.filter)) current.add(e.id);
    }

    // watched bodies, by their point
    for (const [name, body] of bodies) {
      const p = bodyPoint(name, body);
      if (p && holds(trigger, center, p) && matchesFilter({ id: name, tags: body.tags ?? [] }, trigger.filter)) current.add(name);
    }

    return current;
  }

  // fire one transition: the trigger's hook, then the event, each guarded
  function fire(kind, trigger, id, eventsRef) {
    if (trigger.disposed) return;

    fired[kind] += 1;

    const hook = kind === "enter" ? trigger.onEnter : kind === "stay" ? trigger.onStay : trigger.onExit;
    if (hook) { try { hook(id, trigger); } catch (e) { report.error("hook", e, { hook: "on" + kind, trigger: trigger.id }); } }

    if (eventsRef) {
      try {
        eventsRef.emit("trigger:" + kind, { trigger: trigger.id, name: trigger.name, entity: id });
      } catch (e) {
        report.error("hook", e, { hook: "emit", trigger: trigger.id });
      }
    }
  }

  // find what every trigger holds against one world, then fire every exit, every enter, every stay
  function tick(ctx, world) {
    // scene, collision and events, from the world first
    const sceneRef = world?.scene ?? scene;
    const collisionRef = world?.collision ?? collision;
    const eventsRef = world?.events ?? events;
    const exits = [], enters = [], stays = [];

    // pass one: the transitions, against the world as it is now
    for (const trigger of [...triggers.values()]) {
      if (trigger.disposed) continue;

      const current = holdings(trigger, sceneRef, collisionRef);
      if (!current) continue;

      for (const id of [...trigger.active]) {
        if (current.has(id)) continue;

        trigger.active.delete(id);

        // an entity removed from the scene leaves silently; without a scene every exit is reported
        if (!bodies.has(id) && sceneRef && typeof sceneRef.getEntity === "function" && !sceneRef.getEntity(id)) continue;
        exits.push([trigger, id]);
      }

      for (const id of current) {
        if (trigger.active.has(id)) stays.push([trigger, id]);
        else { trigger.active.add(id); enters.push([trigger, id]); }
      }
    }

    // pass two: the events, in their fixed order
    for (const [trigger, id] of exits) fire("exit", trigger, id, eventsRef);
    for (const [trigger, id] of enters) fire("enter", trigger, id, eventsRef);

    for (const [trigger, id] of stays) {
      if (trigger.active.has(id)) fire("stay", trigger, id, eventsRef);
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
    stats: () => ({ triggers: triggers.size, bodies: bodies.size, holding: [...triggers.values()].reduce((n, t) => n + t.active.size, 0), fired: { ...fired } }),
  };

  return finishApi(api, options.signal, undefined, report);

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
    "onReport",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "triggers",
    "reports",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 25
  },
  reports: [
    "hook",
    "body"
  ],
  events: [
    "trigger:enter",
    "trigger:stay",
    "trigger:exit"
  ]
});