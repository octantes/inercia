// standee is the layered paper-figure service; procedural motion drives rig layers as one oriented sprite batch
// owns the standee records, an oriented sprite batch, and (unless given one) a procedural motion driver

// CONTRACT: createStandees(options) -> { id, add, drawItems, tick, standees, procedural, stats, dispose, phase, order,
//   disposed }

// RETURNS: standee handle -> { id, set(patch), remove(), removed }

// INVARIANTS
// a standee is { id, position, height, width, gap, layers: [{ kind, frame, matte, z?, anchor? }], pose: { moving, gait } }
// every layer is one full-size sheet; layers differ by depth along the eye ray and a small rotation, never by scale
// the eye ray runs from the camera to the sheet centre in 3d, so a pitched camera keeps the layers registered
// body -> lean, cloth and hair -> hemLift, face -> headTurn, prop -> propSwing; angles clamp to +-0.12 rad
// sway shifts along camera right; breathe scales from the feet
// layers draw in authored painter order with cutout alpha, so no depth sort can bury the face under the body
// add and set refuse non-finite numbers; a non-finite motion sample skips that standee for the frame
// remove is idempotent and never removes a newer standee that reused the id
// tick(ctx) advances an owned procedural driver by ctx.stepTime; a shared driver is advanced by its owner

import { defineFactory, finishApi, vec3Arg } from "../control/factory.js";
import { createSprites } from "../services/render/sprites.js";
import { createProceduralMotion } from "../services/world/procmtn.js";

const ANGLE_FIELD = Object.freeze({ body: "lean", cloth: "hemLift", hair: "hemLift", face: "headTurn", prop: "propSwing" });
const LIMIT = 0.12;

// rotate camera right/up by a small angle in their plane
function axes(right, up, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return {
    right: [right[0] * c + up[0] * s, right[1] * c + up[1] * s, right[2] * c + up[2] * s],
    up: [up[0] * c - right[0] * s, up[1] * c - right[1] * s, up[2] * c - right[2] * s],
  };
}

// create a standee batch over a renderer and atlases
export function createStandees(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createInstances !== "function") throw new TypeError("renderer with instancing is required");

  const ownsProcedural = !options.procedural;
  const procedural = options.procedural ?? createProceduralMotion({});
  const capacity = options.capacity ?? 512;
  const sprites = createSprites({ renderer, atlas: options.atlas ?? null, matteAtlas: options.matteAtlas ?? options.atlas ?? null,
    texture: options.texture ?? null, mask: options.mask ?? null, capacity, oriented: true, alphaMode: "mask", alphaCutoff: options.alphaCutoff ?? 0.5 });
  const records = new Map();

  let serial = 0;
  let skipped = 0;

  // refuse a position, size or pose number that is not finite, at the edge rather than at draw time
  function checkShape(patch) {
    if (patch.position !== undefined
      && !(vec3Arg(patch.position, "standee position")
      && [0, 1, 2].every((k) => Number.isFinite(patch.position[k])))) throw new TypeError("standee position must be finite");
    for (const key of ["height", "width", "gap"]) if (patch[key] !== undefined
      && !(Number.isFinite(patch[key]) && patch[key] >= 0)) throw new TypeError("standee " + key + " must be a finite number >= 0");
    for (const [key, value] of Object.entries(patch.pose ?? {})) if (typeof value === "number"
      && !Number.isFinite(value)) throw new TypeError("standee pose." + key + " must be finite");
  }

  // add a standee and return its handle -> standee
  function add(desc = {}) {
    desc ??= {};

    // id and shape, checked
    const id = desc.id ?? "standee_" + ++serial;
    if (records.has(id)) throw new Error("duplicate standee id: " + id);

    checkShape(desc);

    // the record
    const record = {
      id,
      index: records.size,
      position: desc.position ? [...desc.position] : [0, 0, 0],
      height: desc.height ?? 1.8,
      width: desc.width ?? 0.62,
      gap: desc.gap ?? 0.13,
      layers: (desc.layers ?? [{ kind: "body" }]).map((layer) => ({ ...layer })),
      pose: { moving: 0, gait: undefined, ...(desc.pose ?? {}) },
      color: desc.color ?? [1, 1, 1, 1],
      sprites: [],
      removed: false,
    };
    records.set(id, record);

    // its handle
    return {
      id,
      get removed() { return record.removed; },
      set(patch = {}) {
        if (record.removed) throw new Error("standee removed");
        checkShape(patch);
        if (patch.position) record.position = [...patch.position];
        if (patch.pose) Object.assign(record.pose, patch.pose);
        for (const key of ["height", "width", "gap", "color"]) if (patch[key] !== undefined) record[key] = patch[key];
        if (patch.layers) record.layers = patch.layers.map((layer) => ({ ...layer }));
      },
      remove() {
        if (record.removed) return;
        record.removed = true;

        // a newer standee that reused the id is not this one
        if (records.get(id) === record) records.delete(id);
      },
    };
  }

  // the sprite descriptions for one standee under a camera, or null when its pose is not finite
  function layersOf(record, eye, right, up) {
    // breathing and sway from the procedural motion
    const m = procedural.sample(record.id, record.index, record.pose);
    const breathing = 1 + (m.breathe ?? 0);
    const width = record.width * breathing;
    const height = record.height * breathing;
    const base = [record.position[0] + right[0] * (m.sway ?? 0), record.position[1], record.position[2] + right[2] * (m.sway ?? 0)];
    const centre = [base[0], base[1] + height / 2, base[2]];
    const span = Math.hypot(centre[0] - eye[0], centre[1] - eye[1], centre[2] - eye[2]);

    // toward the eye
    let toward = [0, 0, -1];

    if (span > 1e-6) toward = [(centre[0] - eye[0]) / span, (centre[1] - eye[1]) / span, (centre[2] - eye[2]) / span];

    // each layer turned by its angle and set back by its depth
    const out = [];

    record.layers.forEach((layer, index) => {
      const field = ANGLE_FIELD[layer.kind];
      const angle = field ? Math.max(-LIMIT, Math.min(LIMIT, Number.isFinite(m[field]) ? m[field] : 0)) : 0;
      const a = axes(right, up, angle);
      const depth = Number.isFinite(layer.z) ? layer.z : index * record.gap;
      const anchor = layer.anchor ?? [0.5, 0.5];
      const across = (anchor[0] - 0.5) * width, rise = (anchor[1] - 0.5) * height;
      const position = [0, 1, 2].map((k) => centre[k] + toward[k] * depth + a.right[k] * across + a.up[k] * rise);
      out.push({ position, size: [width, height], right: a.right, up: a.up, frame: layer.frame ?? null, matte: layer.matte ?? null, color: record.color });
    });

    // nothing, if any value went non-finite
    return out.every((s) => s.position.every(Number.isFinite) && Number.isFinite(width) && Number.isFinite(height)) ? out : null;
  }

  // lay out every standee for a camera and return the batch draw entries -> drawItem[]
  function drawItems(camera) {
    if (!camera || typeof camera.getRight !== "function") throw new TypeError("standees need a camera to face");

    const eye = Array.from(camera.renderPosition ?? camera.position);
    const right = Array.from(camera.getRight());
    const up = Array.from(camera.getUp());

    sprites.clear();

    skipped = 0;

    for (const record of records.values()) {
      const layers = layersOf(record, eye, right, up);
      if (!layers) { skipped += 1; continue; }
      for (const layer of layers) sprites.add(layer);
    }

    return sprites.drawItems();
  }

  // advance an owned procedural driver by the kernel step
  function tick(ctx) {
    if (ownsProcedural) procedural.update(ctx?.stepTime ?? 1 / 60);
  }

  // report standees and sheets
  function stats() {
    return { standees: records.size, sheets: sprites.sprites, skipped };
  }

  // release the batch and an owned driver
  function dispose() {
    records.clear();
    sprites.dispose();
    if (ownsProcedural) procedural.dispose();
  }

  const api = {
    id: options.id ?? "standees",            // system id
    phase: "update",                         // advances motion in the update phase
    order: options.order ?? 12,              // after the scene world pass
    add,                                     // add a standee
    drawItems,                               // lay out and draw for a camera
    tick,                                    // advance owned motion
    get standees() { return records.size; }, // live standee count
    procedural,                              // the motion driver
    stats,                                   // standee and sheet counts
    dispose,                                 // release the batch
  };

  return finishApi(api, options.signal);

}

defineFactory(createStandees, {
  name:    "standee",
  tier:    "system",
  summary: "layered paper figures whose rig layers procedural motion drives, drawn as one oriented sprite batch",
  options: {
    id: {
      kind: "value",
      type: "string",
      default: "standees",
      doc: "system id"
    },
    renderer: {
      kind: "capability",
      of: "render",
      doc: "draws the sheet batch"
    },
    atlas: {
      kind: "capability",
      of: "atlas",
      doc: "resolves layer frame keys"
    },
    matteAtlas: {
      kind: "capability",
      of: "atlas",
      doc: "resolves layer matte keys; defaults to atlas"
    },
    procedural: {
      kind: "capability",
      of: "procmtn",
      doc: "shared motion driver; one is owned when absent"
    },
    texture: {
      kind: "value",
      type: "texture",
      doc: "sheet texture when no atlas is given"
    },
    mask: {
      kind: "value",
      type: "texture",
      doc: "matte texture when no atlas is given"
    },
    capacity: {
      kind: "value",
      type: "number",
      default: 512,
      doc: "most sheets drawn"
    },
    alphaCutoff: {
      kind: "value",
      type: "number",
      default: 0.5,
      doc: "matte cutout threshold"
    },
    order: {
      kind: "value",
      type: "number",
      default: 12,
      doc: "order within the update phase"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "add",
    "drawItems",
    "tick",
    "stats",
    "dispose"
  ],
  values: [
    "id",
    "phase",
    "order",
    "standees",
    "procedural",
    "disposed"
  ],
  system: {
    phase: "update",
    order: 12
  },
});