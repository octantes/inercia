// levels is the runtime level service: turns floor plans and gltf levels into entities, render meshes and mesh colliders
// owns every mesh, default material, entity and collider it creates, per level handle

// CONTRACT: createLevelBuilder(options) -> { buildLayout, buildGltf, levels, stats, dispose, disposed }

// RETURNS: buildLayout(roomsOrLevel, options?) -> { id, entities, colliders, meshes, level, errors, dispose }
// RETURNS: buildGltf(urlOrHandle, options?) -> Promise<{ id, entities, colliders, gltf, dispose }>

// INVARIANTS
// removing a level's entities skips ones already gone; that is expected cleanup and stays silent
// a layout level becomes at most three entities (walls, floors, ceilings), each one mesh and one material
// layout walls are merged before meshing so a wall shared by two rooms is drawn and collided once, and door gaps stay open
// every built entity carries collider "mesh"; its mesh collider stands for it, so collision never adds its box too
// a gltf node's collider: extras.collider ("mesh", "only", "none"), then a name suffix, then options.colliders
// "only" nodes collide but are hidden; "none" nodes neither collide as meshes nor as boxes
// without a collision service levels still render; colliders are simply empty
// disposing a level releases exactly what it created and leaves other levels untouched
// buildLayout makes at most three entities (walls, floors, ceilings), each one mesh, material and mesh collider
// walls are solid, wallThickness (default 0.15) centred on the authored lines; 0 gives paper quads that leak light
// ceiling: false opens a room to the sky; ceilings: false drops every ceiling
// walls are single-sided by default: the mesh already carries both faces, a double-sided material would z-fight
// the pure geometry is services/world/surface.js: triangulate, clipConvex, mergeWalls, wallMesh, floorMesh, joinMeshes

import { defineFactory, finishApi } from "../../control/factory.js";
import { compileRooms } from "./layout.js";
import { mergeWalls, wallMesh, floorMesh } from "./surface.js";

// the collider mode a gltf node asks for, or null to defer to the default -> string | null
export function nodeColliderMode(node) {
  const tag = node?.extras?.collider;
  if (tag === "mesh" || tag === "only" || tag === "none") return tag;

  const name = typeof node?.name === "string" ? node.name : "";
  if (/[-_.]colonly$/i.test(name)) return "only";
  if (/[-_.]nocol$/i.test(name)) return "none";
  if (/[-_.]col$/i.test(name)) return "mesh";

  return null;
}

// a plan polygon for a compiled floor record
function floorPolygon(floor) {
  if (Array.isArray(floor.points) && floor.points.length >= 3) return floor.points;
  return [[floor.x0, floor.z0], [floor.x1, floor.z0], [floor.x1, floor.z1], [floor.x0, floor.z1]];
}

// create the level builder over a scene, a renderer and an optional collision service
export function createLevelBuilder(options) {

  options ??= {};

  const scene = options.scene;
  const renderer = options.renderer;
  const collision = options.collision ?? null;
  const gltf = options.gltf ?? null;

  if (!scene || typeof scene.createEntity !== "function") throw new TypeError("scene is required");
  if (!renderer || typeof renderer.createMesh !== "function") throw new TypeError("renderer is required");

  const levels = new Map();

  let serial = 0;

  // register a mesh collider for an entity when collision is present
  function collide(data, entity, tags, matrix = null) {
    if (!collision) return null;
    return collision.addMesh({ positions: data.positions, indices: data.indices, matrix, entity, tags });
  }

  // build walls, floors and ceilings from authored rooms or a compiled level -> level
  function buildLayout(input, buildOptions = {}) {
    buildOptions ??= {};

    const id = buildOptions.id ?? "level_" + ++serial;
    if (levels.has(id)) throw new Error("level already built: " + id);

    let level = input, errors = [];

    if (Array.isArray(input)) ({ level, errors } = compileRooms(input, buildOptions));
    if (!level || !Array.isArray(level.segments) || !Array.isArray(level.floors)) throw new TypeError("rooms array or compiled level required");

    const wallHeight = buildOptions.wallHeight ?? 3;
    const tile = buildOptions.tile ?? 1;

    // walls are solid: a thin quad lets shadows leak along every corner and has no top or door jambs
    const materials = buildOptions.materials ?? {};
    const regions = buildOptions.regions ?? {};
    const parts = [
      ["walls", wallMesh(mergeWalls(level.segments, { height: wallHeight }), { tile, thickness: buildOptions.wallThickness ?? 0.15 })],
      ["floors", floorMesh(level.floors.map(floorPolygon), { y: 0, tile, region: regions.floor ?? null })],
    ];

    if (buildOptions.ceilings !== false) {
      const caps = Array.isArray(level.ceilings) ? level.ceilings : level.floors;
      parts.push(["ceilings", floorMesh(caps.map(floorPolygon), { y: wallHeight, tile, facing: "down", region: regions.ceiling ?? null })]);
    }

    const handle = { id, kind: "layout", entities: [], colliders: [], meshes: [], materials: [], level, errors, dispose: () => release(id) };
    const defaults = { walls: [0.75, 0.74, 0.72, 1], floors: [0.55, 0.53, 0.5, 1], ceilings: [0.85, 0.85, 0.85, 1] };

    for (const [kind, data] of parts) {
      if (data.indices.length === 0) continue;

      const mesh = renderer.createMesh(data);
      handle.meshes.push(mesh);

      let material = materials[kind] ?? null;

      if (!material) {
        // wall meshes already carry both faces; a double-sided material would draw each face twice and z-fight
        material = renderer.createMaterial({ color: defaults[kind], roughness: 0.9 });
        handle.materials.push(material);
      }

      const entityId = id + ":" + kind;
      const entity = scene.createEntity({ id: entityId, mesh, material, tags: ["level", kind] });
      entity.collider = "mesh";
      handle.entities.push(entityId);

      if (buildOptions.colliders !== false) {
        const collider = collide(data, entity, ["level", kind]);
        if (collider) handle.colliders.push(collider);
      }
    }

    levels.set(id, handle);

    return handle;
  }

  // load or adopt a gltf level and give its nodes mesh colliders by tag -> Promise<level>
  async function buildGltf(source, buildOptions = {}) {
    buildOptions ??= {};

    const id = buildOptions.id ?? "level_" + ++serial;
    if (levels.has(id)) throw new Error("level already built: " + id);

    // options are checked before anything loads, so a bad call never leaves a half-built level behind
    const fallback = buildOptions.colliders ?? "all";
    if (!["all", "tagged", "none"].includes(fallback)) throw new TypeError("colliders must be all, tagged or none");

    let loaded = source, owned = false;

    if (typeof source === "string") {
      if (!gltf || typeof gltf.load !== "function") throw new TypeError("a gltf service is required to load a url");
      loaded = await gltf.load(source, { scene });
      owned = true;
    }

    if (!loaded || !Array.isArray(loaded.nodes)) {
      if (owned) loaded?.dispose?.();
      throw new TypeError("gltf handle with nodes required");
    }

    const handle = { id, kind: "gltf", entities: [...loaded.entities], colliders: [], gltf: loaded, owned, dispose: () => release(id) };

    if (typeof scene.update === "function") scene.update(0);

    for (const node of loaded.nodes) {
      const mode = nodeColliderMode(node) ?? (fallback === "all" ? "mesh" : "none");

      for (const prim of node.primitives) {
        const entity = scene.getEntity(prim.entity);
        if (!entity) continue;
        if (mode === "only" && typeof scene.setVisible === "function") scene.setVisible(prim.entity, false);
        if (mode === "none") { entity.collider = "none"; continue; }

        entity.collider = "mesh";

        if (!prim.positions) continue;

        const collider = collide({ positions: prim.positions, indices: prim.indices }, entity, ["level", node.name ?? "node"], entity.world);

        if (collider) handle.colliders.push(collider);
      }

      if (mode === "only" && typeof scene.setVisible === "function") scene.setVisible(node.entity, false);
    }

    levels.set(id, handle);

    return handle;
  }

  // release everything one level created
  function release(id) {
    const handle = levels.get(id);
    if (!handle) return false;

    levels.delete(id);

    for (const collider of handle.colliders) collider.remove();

    if (handle.kind === "gltf") {
      if (handle.owned) handle.gltf.dispose();
      return true;
    }

    for (const entityId of handle.entities) { try { scene.removeEntity(entityId); } catch {} }
    for (const mesh of handle.meshes) mesh.dispose?.();
    for (const material of handle.materials) material.dispose?.();

    return true;
  }

  // report what is built
  function stats() {
    let colliders = 0, entities = 0;
    for (const handle of levels.values()) { colliders += handle.colliders.length; entities += handle.entities.length; }
    return { levels: levels.size, entities, colliders };
  }

  // release every level
  function dispose() {
    for (const id of [...levels.keys()]) release(id);
  }

  const api = {
    buildLayout,                                   // rooms or a compiled level into meshes and colliders
    buildGltf,                                     // a gltf level with tagged mesh colliders
    get levels() { return [...levels.values()]; }, // live level handles
    stats,                                         // level, entity and collider counts
    dispose,                                       // release every level
  };

  return finishApi(api, options.signal);

}

defineFactory(createLevelBuilder, {
  name:    "levels",
  tier:    "service",
  summary: "turns floor plans and gltf levels into entities, render meshes and mesh colliders",
  options: {
    scene: {
      kind: "capability",
      of: "scene",
      doc: "receives level entities"
    },
    renderer: {
      kind: "capability",
      of: "render",
      doc: "creates level meshes and default materials"
    },
    collision: {
      kind: "capability",
      of: "collidr",
      doc: "receives mesh colliders; optional"
    },
    gltf: {
      kind: "capability",
      of: "gltfldr",
      doc: "loads gltf levels by url; optional"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "buildLayout",
    "buildGltf",
    "stats",
    "dispose"
  ],
  values: [
    "levels",
    "disposed"
  ],
});