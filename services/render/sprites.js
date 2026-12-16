// sprites is the billboard batch service; draws many textured quads in one instanced draw, with atlas frames and mattes
// owns one quad mesh, one material, one instance buffer, and the sprite records in it

// CONTRACT: createSprites(options) -> { add, drawItems, clear, sprites, stats, dispose, disposed }

// RETURNS: sprite handle -> { id, set(patch), remove(), removed }

// INVARIANTS
// a batch is one draw: every sprite shares the material, texture and matte, and differs by instance data only
// a sprite without axes faces the camera; a batch made with oriented: true draws along each sprite's right and up
// frame and matte are atlas keys or explicit uv rects [u, v, w, h]; a key resolves through options.atlas at draw time
// size is [width, height] in world units; a number is a square; anchor [0.5, 0.5] centres the quad on position
// drawItems(camera?) syncs dirty sprites once, returns [] when empty, and sorts blended batches back to front
// capacity is fixed; adding past it throws
// removing a sprite frees its slot for the next add
// sprites face the camera; oriented: true draws along each sprite's right and up axes, as figure rig layers do

import { defineFactory, finishApi, vec3Arg } from "../../control/factory.js";

const QUAD = {
  positions: new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
  uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
  indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
};

const FULL = [0, 0, 1, 1];

// create a sprite batch over a renderer
export function createSprites(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createInstances !== "function") throw new TypeError("renderer with instancing is required");

  const capacity = options.capacity ?? 1024;
  if (!Number.isInteger(capacity) || capacity <= 0) throw new TypeError("capacity must be a positive integer");

  const atlas = options.atlas ?? null;
  const matteAtlas = options.matteAtlas ?? atlas;
  const oriented = !!options.oriented;
  const alphaMode = options.alphaMode ?? "blend";
  const mesh = renderer.createMesh(QUAD);
  const material = options.material ?? renderer.createMaterial({
    mode: oriented ? (options.lit ? "lit" : "unlit") : "sprite",
    texture: options.texture ?? null,
    mask: options.mask ?? null,
    alphaMode,
    alphaCutoff: options.alphaCutoff ?? 0.5,
    doubleSided: true,
    castShadow: false,
  });
  const ownsMaterial = !options.material;
  const instances = renderer.createInstances({ capacity });

  // per-instance data, uploaded when dirty
  const matrices = new Float32Array(capacity * 16);
  const colors = new Float32Array(capacity * 4);
  const uvRects = new Float32Array(capacity * 4);
  const maskRects = new Float32Array(capacity * 4);

  // sprites
  const records = [];

  let serial = 0;
  let dirty = true;

  // a uv rect from a key or an explicit rect
  function rectOf(frame, source) {
    if (frame == null) return FULL;
    if (Array.isArray(frame) || ArrayBuffer.isView(frame)) return frame;
    if (!source) throw new Error("sprite frame " + frame + " needs an atlas");
    return source.uv(frame);
  }

  // normalize a sprite description into a record
  function normalize(record, desc) {
    if (desc.position) record.position = [desc.position[0], desc.position[1], desc.position[2]];
    if (desc.size != null) record.size = typeof desc.size === "number" ? [desc.size, desc.size] : [desc.size[0], desc.size[1]];
    if (desc.anchor) record.anchor = [desc.anchor[0], desc.anchor[1]];
    if (desc.color) record.color = [desc.color[0], desc.color[1], desc.color[2], desc.color[3] ?? 1];
    if (desc.frame !== undefined) record.frame = desc.frame;
    if (desc.matte !== undefined) record.matte = desc.matte;
    if (desc.right) record.right = [desc.right[0], desc.right[1], desc.right[2]];
    if (desc.up) record.up = [desc.up[0], desc.up[1], desc.up[2]];
    if (desc.visible !== undefined) record.visible = !!desc.visible;

    rectOf(record.frame, atlas);
    rectOf(record.matte, matteAtlas);
  }

  // add a sprite and return its handle -> sprite
  function add(desc = {}) {
    desc ??= {};

    if (records.length >= capacity) throw new Error("sprite batch full at " + capacity);

    // the record
    const record = { id: ++serial, position: [0, 0, 0], size: [1, 1], anchor: [0.5, 0.5], color: [1, 1, 1, 1],
      frame: null, matte: null, right: [1, 0, 0], up: [0, 1, 0], visible: true, removed: false };
    normalize(record, desc);
    records.push(record);

    dirty = true;

    // its handle
    const handle = {
      id: record.id,
      get removed() { return record.removed; },
      get position() { return record.position; },
      set(patch = {}) {
        if (record.removed) throw new Error("sprite removed");
        normalize(record, patch);
        dirty = true;
        return handle;
      },
      remove() {
        if (record.removed) return;
        record.removed = true;
        records.splice(records.indexOf(record), 1);
        dirty = true;
      },
    };

    return handle;
  }

  // write one record's instance data at slot i
  function pack(record, i, cameraRight, cameraUp) {
    const [w, h] = record.size;
    const ox = (0.5 - record.anchor[0]) * w;
    const oy = (0.5 - record.anchor[1]) * h;
    const m = i * 16;
    const right = oriented ? record.right : [1, 0, 0];
    const up = oriented ? record.up : [0, 1, 0];
    const fx = right[1] * up[2] - right[2] * up[1], fy = right[2] * up[0] - right[0] * up[2], fz = right[0] * up[1] - right[1] * up[0];
    matrices[m] = right[0] * w; matrices[m + 1] = right[1] * w; matrices[m + 2] = right[2] * w; matrices[m + 3] = 0;
    matrices[m + 4] = up[0] * h; matrices[m + 5] = up[1] * h; matrices[m + 6] = up[2] * h; matrices[m + 7] = 0;
    matrices[m + 8] = fx; matrices[m + 9] = fy; matrices[m + 10] = fz; matrices[m + 11] = 0;

    const offRight = oriented ? right : cameraRight, offUp = oriented ? up : cameraUp;
    matrices[m + 12] = record.position[0] + offRight[0] * ox + offUp[0] * oy;
    matrices[m + 13] = record.position[1] + offRight[1] * ox + offUp[1] * oy;
    matrices[m + 14] = record.position[2] + offRight[2] * ox + offUp[2] * oy;
    matrices[m + 15] = 1;
    colors.set(record.visible ? record.color : [0, 0, 0, 0], i * 4);
    uvRects.set(rectOf(record.frame, atlas), i * 4);
    maskRects.set(rectOf(record.matte, matteAtlas), i * 4);
  }

  // view depth of a point (larger is farther); without a view matrix, squared eye distance keeps the order
  function depthOf(camera, p) {
    const v = camera.renderViewMatrix ?? camera.viewMatrix;
    if (v && v.length >= 16) return -(v[2] * p[0] + v[6] * p[1] + v[10] * p[2] + v[14]);
    const e = camera.renderPosition ?? camera.position;
    return (p[0] - e[0]) ** 2 + (p[1] - e[1]) ** 2 + (p[2] - e[2]) ** 2;
  }

  // sync instance data and return this batch's draw entries -> drawItem[]
  function drawItems(camera = null) {
    if (camera != null) vec3Arg(camera.renderPosition ?? camera.position, "camera position");
    if (records.length === 0) return [];

    const sorting = camera && alphaMode === "blend";
    const anchored = !oriented && records.some((r) => r.anchor[0] !== 0.5 || r.anchor[1] !== 0.5);

    if (dirty || sorting || (anchored && camera)) {
      const order = sorting ? [...records].sort((a, b) => depthOf(camera, b.position) - depthOf(camera, a.position)) : records;
      const right = camera?.getRight ? Array.from(camera.getRight()) : [1, 0, 0];
      const up = camera?.getUp ? Array.from(camera.getUp()) : [0, 1, 0];
      for (let i = 0; i < order.length; i += 1) pack(order[i], i, right, up);
      instances.update({ count: order.length, matrices, colors, uvRects, maskRects });
      dirty = false;
    }

    const item = { mesh, material, instances };

    if (atlas) item.texture = atlas.texture;
    if (matteAtlas && records.some((r) => r.matte != null)) item.mask = matteAtlas.texture;

    return [item];
  }

  // remove every sprite
  function clear() {
    for (const record of records) record.removed = true;
    records.length = 0;
    dirty = true;
  }

  // report batch use
  function stats() {
    return { sprites: records.length, capacity, oriented };
  }

  // release the mesh, material and instances
  function dispose() {
    clear();
    instances.dispose();
    mesh.dispose?.();
    if (ownsMaterial) material.dispose?.();
  }

  const api = {
    add,                                      // add a sprite and return its handle
    drawItems,                                // draw entries for this batch
    clear,                                    // remove every sprite
    get sprites() { return records.length; }, // live sprite count
    material,                                 // the batch material
    stats,                                    // batch use
    dispose,                                  // release gpu handles
  };

  return finishApi(api, options.signal);

}

defineFactory(createSprites, {
  name:    "sprites",
  tier:    "service",
  summary: "instanced billboard and oriented-quad batches with atlas frames and mattes",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "owns the mesh, material and instances"
    },
    atlas: {
      kind: "capability",
      of: "atlas",
      doc: "resolves frame keys and supplies the texture"
    },
    matteAtlas: {
      kind: "capability",
      of: "atlas",
      doc: "resolves matte keys; defaults to atlas"
    },
    texture: {
      kind: "value",
      type: "texture",
      doc: "texture when no atlas is given"
    },
    mask: {
      kind: "value",
      type: "texture",
      doc: "matte texture when no atlas is given"
    },
    material: {
      kind: "value",
      type: "material",
      doc: "a caller-owned material to draw with"
    },
    capacity: {
      kind: "value",
      type: "number",
      default: 1024,
      doc: "most sprites in the batch"
    },
    oriented: {
      kind: "value",
      type: "boolean",
      default: false,
      doc: "quads follow each sprite's right/up axes instead of facing the camera"
    },
    lit: {
      kind: "value",
      type: "boolean",
      default: false,
      doc: "oriented quads take scene lighting"
    },
    alphaMode: {
      kind: "value",
      type: "string",
      default: "blend",
      doc: "blend (sorted) or mask (cutout)"
    },
    alphaCutoff: {
      kind: "value",
      type: "number",
      default: 0.5,
      doc: "cutout threshold for mask"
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
    "clear",
    "stats",
    "dispose"
  ],
  values: [
    "sprites",
    "material",
    "disposed"
  ],
});