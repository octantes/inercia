// scene is the scene system; manages entities and transforms
// owns entity list, transforms, and draw list generation

// CONTRACT: createScene(options) -> { all, createEntity, getEntity, removeEntity, reparent, children, traverse,
//   getWorldPosition, setVisible, update, buildDrawList, buildCasterList, snapshot, interpolate, stats, id, phase, order,
//   interpolateOrder, tick }

// INVARIANTS
// entities have unique non-empty string ids; transforms are TRS (position/rotation/scale) with parent-child hierarchy
// world matrices computed in parent-before-child order; cycles and self-parents throw (detected at creation time)
// buildDrawList(camera?) puts opaque first and sorts transparents back to front when given a camera
// it culls by camera.getFrustumPlanes() and mesh bounds (skybox excluded) and counts the culled in stats()
// renderWorld falls back to world when interpolate is not called
// buildCasterList(center?, radius?) returns unculled shadow casters for render(..., { casters }), so shadows hold
// snapshot/interpolate manage previous/current world state
// interpolate does not mutate current or previous
// parent cycles throw
// an entity with skin { joints, inverseBind? } on a skinned mesh draws posed by its joints' render transforms
// a skinned entity is never frustum-culled by its bind-pose bounds
// an entity takes a renderer material handle instead of loose colour, texture and mode
// exposes kernel system props: id (default "scene"), phase: "update", order (default 10), tick (calls update)
// the scene is not auto-wired through orchestrator state; game render only calls scene.buildDrawList()
// scene.interpolate must run before camera.interpolate and lighting.getRenderData, which read renderWorld
// sorted entities are cached until createEntity or removeEntity; reparenting outside must invalidate by hand
// snapshots run at order -1000, before anything moves, so previous never takes already-moved values

import { mat4Compose, mat4Multiply } from "../services/maths/matrix.js";
import { vec3Lerp } from "../services/maths/vector.js";
import { quatSlerp } from "../services/maths/quatern.js";
import { defineFactory, finishApi } from "../control/factory.js";
import { skinMatrices } from "../services/render/skinmat.js";

// create scene system with entities and transforms
export function createScene(options) {

  options ??= {};

  const entities = new Map();

  // tag index: tag -> Set of entity ids
  const tagIndex = new Map();

  // cached sorted entity list, invalidated on structural changes
  let cachedSorted = null;
  let dirty = true;

  // reusable scratch buffers (single-threaded, not reentrant)
  const scratchLocal = new Float32Array(16);
  const scratchPos = new Float32Array(3);
  const scratchRot = new Float32Array(4);
  const scratchScale = new Float32Array(3);

  // sort entities by parent depth, throwing on cycles
  function sortedEntities() {
    if (!dirty && cachedSorted) return cachedSorted;
    const memo = new Map();
    const visiting = new Set();

    // compute an entity's parent depth, detecting cycles
    function depthOf(id) {
      if (memo.has(id)) return memo.get(id);

      const entity = entities.get(id);
      if (!entity) return 0;
      if (visiting.has(id)) throw new Error("cyclic parent detected: " + id);

      visiting.add(id);

      let d = 0;

      if (entity.parent != null && entities.has(entity.parent)) {
        d = 1 + depthOf(entity.parent);
      }

      visiting.delete(id);
      memo.set(id, d);

      return d;
    }

    for (const e of entities.values()) depthOf(e.id);

    cachedSorted = [...entities.values()].sort((a, b) => depthOf(a.id) - depthOf(b.id));
    dirty = false;

    return cachedSorted;
  }

  // create an entity with transform and optional mesh -> entity
  function createEntity(desc) {
    const { id, position, rotation, scale, mesh, material, castShadow, tags, parent, visible, skin } = desc ?? {};
    if (typeof id !== "string" || id === "") throw new TypeError("id must be a non-empty string");
    if (entities.has(id)) throw new Error("duplicate entity id: " + id);
    if (parent != null && (typeof parent !== "string" || parent === id)) {
      throw new TypeError("parent must be a string id distinct from id");
    }

    // cycle check for forward-referenced parents
    if (parent != null) {
      let p = parent;

      const visited = new Set();

      while (p != null) {
        if (p === id) throw new Error("cyclic parent detected: " + id);
        if (visited.has(p)) throw new Error("cyclic parent detected: " + p);
        visited.add(p);
        const pe = entities.get(p);
        if (!pe) break;
        p = pe.parent;
      }
    }

    const posArr = new Float32Array(position ?? [0, 0, 0]);
    const rotArr = new Float32Array(rotation ?? [0, 0, 0, 1]);
    const scaleArr = new Float32Array(scale ?? [1, 1, 1]);

    const entity = {
      id,
      local: { position: posArr, rotation: rotArr, scale: scaleArr },
      previous: {
        position: new Float32Array(posArr),
        rotation: new Float32Array(rotArr),
        scale: new Float32Array(scaleArr),
      },
      world: new Float32Array(16),
      renderWorld: new Float32Array(16),
      mesh: mesh ?? null,
      material: material ?? null,
      castShadow: castShadow,
      tags: Array.isArray(tags) ? [...tags] : [],
      pendingRemoval: false,
      parent: parent ?? null,
      visible: visible ?? true,
      worldVisible: visible ?? true,
      skin: skin ?? null,
    };

    // init world/renderWorld, composing with parent if present
    mat4Compose(entity.local.position, entity.local.rotation, entity.local.scale, entity.world);

    if (entity.parent != null && entities.has(entity.parent)) {
      const parent = entities.get(entity.parent);
      mat4Multiply(parent.world, entity.world, entity.world);
    }

    entity.renderWorld.set(entity.world);

    entities.set(id, entity);

    for (const t of entity.tags) {
      if (!tagIndex.has(t)) tagIndex.set(t, new Set());
      tagIndex.get(t).add(id);
    }

    dirty = true;

    return entity;
  }

  // get entity by id -> entity | undefined
  function getEntity(id) {
    return entities.get(id);
  }

  // remove entity by id (does not dispose mesh; meshes may be shared)
  // cascades removal to all descendants
  function removeEntity(id) {
    const entity = entities.get(id);
    if (!entity) return;

    for (const child of children(id)) {
      removeEntity(child.id);
    }

    for (const t of (entity.tags || [])) {
      const set = tagIndex.get(t);
      if (set) { set.delete(id); if (set.size === 0) tagIndex.delete(t); }
    }

    entities.delete(id);

    dirty = true;
  }

  // reparent an entity (validates cycles, marks dirty)
  function reparent(id, newParentId) {
    const entity = entities.get(id);
    if (!entity) throw new Error("entity not found: " + id);
    if (newParentId != null && (typeof newParentId !== "string" || newParentId === id)) {
      throw new TypeError("parent must be a string id distinct from id");
    }
    if (newParentId != null && !entities.has(newParentId)) {
      throw new Error("parent entity not found: " + newParentId);
    }

    // cycle check
    let p = newParentId;

    const visited = new Set();

    while (p != null) {
      if (p === id) throw new Error("cyclic parent detected: " + id);
      if (visited.has(p)) throw new Error("cyclic parent detected: " + p);
      visited.add(p);
      const pe = entities.get(p);
      if (!pe) break;
      p = pe.parent;
    }

    entity.parent = newParentId;

    // sync previous to current local so interpolation doesn't blend across parent spaces
    entity.previous.position.set(entity.local.position);
    entity.previous.rotation.set(entity.local.rotation);
    entity.previous.scale.set(entity.local.scale);
    dirty = true;
  }

  // get direct children of an entity -> entity[]
  function children(id) {
    const result = [];

    for (const entity of entities.values()) {
      if (entity.parent === id) result.push(entity);
    }

    return result;
  }

  // traverse downward from an entity (depth-first)
  function traverse(id, callback) {
    const entity = entities.get(id);
    if (!entity) return;
    callback(entity);

    for (const child of children(id)) {
      traverse(child.id, callback);
    }
  }

  // get world position of an entity (reads world matrix after update) -> [x, y, z]
  function getWorldPosition(id, out = new Float32Array(3)) {
    const entity = entities.get(id);
    if (!entity) throw new Error("entity not found: " + id);
    out[0] = entity.world[12];
    out[1] = entity.world[13];
    out[2] = entity.world[14];
    return out;
  }

  // set visibility of an entity
  function setVisible(id, visible) {
    const entity = entities.get(id);
    if (!entity) throw new Error("entity not found: " + id);
    entity.visible = !!visible;
  }

  // compute world matrix from local and parent
  function computeWorld(entity) {
    mat4Compose(entity.local.position, entity.local.rotation, entity.local.scale, scratchLocal);

    if (entity.parent != null && entities.has(entity.parent)) {
      const parent = entities.get(entity.parent);
      const parentWorld = parent.world;
      mat4Multiply(parentWorld, scratchLocal, entity.world);
      entity.worldVisible = entity.visible && (parent.worldVisible ?? true);
    } else {
      entity.world.set(scratchLocal);
      entity.worldVisible = entity.visible;
    }

    entity.renderWorld.set(entity.world);
  }

  // compute all world matrices
  function update(delta) {
    const sorted = sortedEntities();
    for (const entity of sorted) computeWorld(entity);
  }

  // build draw list for renderer (emits renderWorld)
  // optional camera enables frustum culling + back-to-front sorting of transparents
  let lastCulled = 0;

  // tag helpers
  function addTag(id, tag) {
    const entity = entities.get(id);
    if (!entity) throw new Error("entity not found: " + id);
    if (!entity.tags.includes(tag)) entity.tags.push(tag);
    if (!tagIndex.has(tag)) tagIndex.set(tag, new Set());
    tagIndex.get(tag).add(id);
  }

  // remove a tag from an entity
  function removeTag(id, tag) {
    const entity = entities.get(id);
    if (!entity) throw new Error("entity not found: " + id);
    entity.tags = entity.tags.filter((t) => t !== tag);
    const set = tagIndex.get(tag);
    if (set) { set.delete(id); if (set.size === 0) tagIndex.delete(tag); }
  }

  // report whether an entity carries a tag -> boolean
  function hasTag(id, tag) {
    const entity = entities.get(id);
    if (!entity) return false;
    return entity.tags.includes(tag);
  }

  // return entities matching a predicate, tag, tag array, or tag filter -> entity[]
  function query(filter) {
    const out = [];

    // match by function, tag, tag list, or all and any
    for (const entity of entities.values()) {
      if (entity.pendingRemoval) continue;

      let match = false;

      if (typeof filter === "function") {
        match = !!filter(entity);
      } else if (typeof filter === "string") {
        match = entity.tags.includes(filter);
      } else if (Array.isArray(filter)) {
        match = filter.every((t) => entity.tags.includes(t));
      } else if (filter && typeof filter === "object") {
        if (Array.isArray(filter.all)) match = filter.all.every((t) => entity.tags.includes(t));
        else if (Array.isArray(filter.any)) match = filter.any.some((t) => entity.tags.includes(t));
        else match = true;
      } else {
        match = true;
      }

      if (match) out.push(entity);
    }

    return out;
  }

  // queue an entity and its descendants for deferred removal
  function queueRemove(id) {
    const entity = entities.get(id);
    if (!entity) return;
    entity.pendingRemoval = true;
    for (const child of children(id)) queueRemove(child.id);
    dirty = true;
  }

  // apply queued removals after the current pass
  function flushRemovals() {
    const queued = [];

    for (const entity of entities.values()) {
      if (entity.pendingRemoval) queued.push(entity.id);
    }

    for (const id of queued) removeEntity(id);
  }

  // joint matrices for a skinned entity from its joints' interpolated world transforms
  function skinOf(entity) {
    const skin = entity.skin;
    const worlds = skin.joints.map((id) => entities.get(id)?.renderWorld ?? null);
    skin.matrices = skinMatrices(entity.renderWorld, worlds, skin.inverseBind ?? null, skin.matrices ?? null);
    return skin.matrices;
  }

  // whether an entity has a mesh and it and every ancestor are visible
  function drawable(entity) {
    if (!entity.mesh || !entity.visible || entity.pendingRemoval) return false;

    let p = entity.parent;
    let guard = 0;

    while (p != null && entities.has(p) && guard < entities.size) {
      const pe = entities.get(p);
      if (!pe || !pe.visible) return false;
      p = pe.parent;
      guard++;
    }

    return true;
  }

  // the draw entry for one entity, with its world-space bounds centre
  function entryOf(entity) {
    const skinned = !!(entity.skin && entity.mesh.skinned);
    const entry = { mesh: entity.mesh, material: entity.material, modelMatrix: entity.renderWorld,
      castShadow: (entity.castShadow !== undefined ? !!entity.castShadow : (entity.material?.castShadow !== false)),
      receiveShadow: (entity.material?.receiveShadow !== false) };

    if (skinned) entry.skin = skinOf(entity);

    let cx = entity.renderWorld[12], cy = entity.renderWorld[13], cz = entity.renderWorld[14];

    if (entity.mesh.bounds) {
      const b = entity.mesh.bounds;
      const min = b.min, max = b.max;
      const lcx = (min[0] + max[0]) * 0.5;
      const lcy = (min[1] + max[1]) * 0.5;
      const lcz = (min[2] + max[2]) * 0.5;
      const m = entity.renderWorld;
      cx = m[0]*lcx + m[4]*lcy + m[8]*lcz + m[12];
      cy = m[1]*lcx + m[5]*lcy + m[9]*lcz + m[13];
      cz = m[2]*lcx + m[6]*lcy + m[10]*lcz + m[14];
    }

    entry.cx = cx; entry.cy = cy; entry.cz = cz;

    return entry;
  }

  // every visible shadow caster near a centre, never camera-culled, so shadows do not follow the view -> drawItem[]
  function buildCasterList(center = null, radius = Infinity) {
    const out = [];

    for (const entity of entities.values()) {
      if (!drawable(entity)) continue;
      if (entity.material?.mode === "skybox" || (entity.material?.alphaMode ?? "opaque") === "blend") continue;

      const entry = entryOf(entity);
      if (!entry.castShadow) continue;

      if (center && Number.isFinite(radius)) {
        const b = entity.mesh.bounds;
        const m = entity.renderWorld;
        const reach = b
          ? Math.hypot((b.max[0] - b.min[0]) * Math.hypot(m[0], m[1], m[2]),
          (b.max[1] - b.min[1]) * Math.hypot(m[4], m[5], m[6]), (b.max[2] - b.min[2]) * Math.hypot(m[8], m[9], m[10])) * 0.5 : 0;
        if (Math.hypot(entry.cx - center[0], entry.cy - center[1], entry.cz - center[2]) > radius + reach) continue;
      }

      out.push(entry);
    }

    return out;
  }

  // build the sorted draw list, optionally culling by camera frustum -> drawItem[]
  function buildDrawList(camera) {
    // opaque and transparent, frustum culled
    const opaque = [];
    const transparent = [];
    lastCulled = 0;
    const planes = (camera && typeof camera.getFrustumPlanes === "function") ? camera.getFrustumPlanes() : null;

    for (const entity of entities.values()) {
      if (!drawable(entity)) continue;

      // frustum culling using mesh.bounds (local AABB) transformed by renderWorld
      // skybox is pinned to camera and never culled
      const skinned = !!(entity.skin && entity.mesh.skinned);

      if (planes && entity.mesh.bounds && !skinned && (entity.material?.mode !== "skybox")) {
        const b = entity.mesh.bounds;
        const min = b.min, max = b.max;
        const cx = (min[0] + max[0]) * 0.5;
        const cy = (min[1] + max[1]) * 0.5;
        const cz = (min[2] + max[2]) * 0.5;
        const ex = (max[0] - min[0]) * 0.5;
        const ey = (max[1] - min[1]) * 0.5;
        const ez = (max[2] - min[2]) * 0.5;
        const m = entity.renderWorld;

        // world center
        const wcx = m[0]*cx + m[4]*cy + m[8]*cz + m[12];
        const wcy = m[1]*cx + m[5]*cy + m[9]*cz + m[13];
        const wcz = m[2]*cx + m[6]*cy + m[10]*cz + m[14];

        // world extents (projected)
        const wex = Math.abs(m[0])*ex + Math.abs(m[4])*ey + Math.abs(m[8])*ez;
        const wey = Math.abs(m[1])*ex + Math.abs(m[5])*ey + Math.abs(m[9])*ez;
        const wez = Math.abs(m[2])*ex + Math.abs(m[6])*ey + Math.abs(m[10])*ez;

        let culled = false;

        for (let i = 0; i < 6; i++) {
          const pl = planes[i];
          const dist = pl[0]*wcx + pl[1]*wcy + pl[2]*wcz + pl[3];
          const r = Math.abs(pl[0])*wex + Math.abs(pl[1])*wey + Math.abs(pl[2])*wez;
          if (dist < -r) { culled = true; break; }
        }

        if (culled) { lastCulled++; continue; }
      }

      const entry = entryOf(entity);
      const alphaMode = entity.material?.alphaMode ?? "opaque";

      if (alphaMode === "blend") transparent.push(entry);
      else opaque.push(entry);
    }

    // transparent back to front
    if (camera && (camera.renderPosition || camera.position) && transparent.length > 1) {
      const pos = camera.renderPosition || camera.position;
      const cx = pos[0], cy = pos[1], cz = pos[2];

      transparent.sort((a, b) => {
        const ax = (a.cx ?? a.modelMatrix[12]) - cx, ay = (a.cy ?? a.modelMatrix[13]) - cy, az = (a.cz ?? a.modelMatrix[14]) - cz;
        const bx = (b.cx ?? b.modelMatrix[12]) - cx, by = (b.cy ?? b.modelMatrix[13]) - cy, bz = (b.cz ?? b.modelMatrix[14]) - cz;
        const da = ax * ax + ay * ay + az * az;
        const db = bx * bx + by * by + bz * bz;
        return db - da;                         // far to near (back-to-front)
      });
    }

    return opaque.concat(transparent);
  }

  // snapshot local TRS into previous (call before mutating transforms)
  function snapshot() {
    for (const entity of entities.values()) {
      entity.previous.position.set(entity.local.position);
      entity.previous.rotation.set(entity.local.rotation);
      entity.previous.scale.set(entity.local.scale);
    }
  }

  // dedicated hook for orchestrator auto-registration (avoids duck-typing snapshot())
  function beginFrame() {
    snapshot();
  }

  // interpolate previous -> current into renderWorld (non-mutating)
  function interpolate(blend) {
    flushRemovals();

    const t = Number.isFinite(blend) ? blend : 0;
    const sorted = sortedEntities();

    for (const entity of sorted) {
      vec3Lerp(entity.previous.position, entity.local.position, t, scratchPos);
      quatSlerp(entity.previous.rotation, entity.local.rotation, t, scratchRot);
      vec3Lerp(entity.previous.scale, entity.local.scale, t, scratchScale);
      mat4Compose(scratchPos, scratchRot, scratchScale, scratchLocal);

      if (entity.parent != null && entities.has(entity.parent)) {
        const parentEntity = entities.get(entity.parent);
        mat4Multiply(parentEntity.renderWorld, scratchLocal, entity.renderWorld);
      } else {
        entity.renderWorld.set(scratchLocal);
      }
    }
  }

  // return scene metrics
  function stats() {
    return { entities: entities.size, culled: lastCulled };
  }

  // return every entity as a snapshot array -> entity[]
  function all() { return [...entities.values()]; }

  // forget every entity and tag; meshes are shared and stay with their owner
  function dispose() {
    entities.clear();
    tagIndex.clear();
    cachedSorted = null;
    dirty = true;
  }

  const api = {                                                          // public control surface
    all,                                                                 // return all entities
    addTag,                                                              // add a tag to an entity
    removeTag,                                                           // remove a tag from an entity
    hasTag,                                                              // check if entity has a tag
    query,                                                               // query entities by tag/predicate
    queueRemove,                                                         // defer entity removal
    flushRemovals,                                                       // execute queued removals
    createEntity,                                                        // create an entity with transform and optional mesh
    getEntity,                                                           // get entity by id
    removeEntity,                                                        // remove entity by id (does not dispose mesh)
    reparent,                                                            // reparent an entity (validates cycles)
    children,                                                            // get direct children of an entity
    traverse,                                                            // traverse downward from an entity
    getWorldPosition,                                                    // get world position of an entity
    setVisible,                                                          // set visibility of an entity
    update,                                                              // compute world matrices
    buildDrawList,                                                       // return draw list for renderer (emits renderWorld)
    buildCasterList,                                                     // shadow casters near a point, never camera culled
    snapshot,                                                            // snapshot local TRS into previous
    beginFrame,                                                          // alias for orchestrator auto-registration
    interpolate,                                                         // interpolate previous -> current into renderWorld
    stats,                                                               // return scene metrics
    id: options.id ?? "scene",                                           // system id
    phase: "update",                                                     // phase
    order: options.order ?? 10,                                          // order within phase
    interpolateOrder: options.interpolateOrder ?? (options.order ?? 10), // presentation order for interpolate()
    tick: () => update(),                                                // kernel tick entry
    dispose,                                                             // forget entities and tags
  };

  return finishApi(api, options.signal);

}

defineFactory(createScene, {
  name:    "scene",
  tier:    "system",
  summary: "entity list with trs hierarchy, tags, interpolation and draw list generation",
  options: {
    id: {
      kind: "value",
      type: "string",
      doc: "kernel system id"
    },
    order: {
      kind: "value",
      type: "number",
      doc: "order within its phase"
    },
    interpolateOrder: {
      kind: "value",
      type: "number",
      doc: "presentation order for interpolate()"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "all",
    "addTag",
    "removeTag",
    "hasTag",
    "query",
    "queueRemove",
    "flushRemovals",
    "createEntity",
    "getEntity",
    "removeEntity",
    "reparent",
    "children",
    "traverse",
    "getWorldPosition",
    "setVisible",
    "update",
    "buildDrawList",
    "buildCasterList",
    "snapshot",
    "beginFrame",
    "interpolate",
    "stats",
    "tick",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "interpolateOrder",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 10
  }
});