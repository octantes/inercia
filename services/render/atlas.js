// atlas is the texture packing service; packs many small rgba images into one texture and hands out uv rects
// owns a cpu rgba page, a shelf packer, and the gpu texture uploaded from the page

// CONTRACT: createAtlas(options) -> { add, get, has, uv, commit, texture, keys, reset, stats, dispose, disposed }

// INVARIANTS
// add(key, source) packs once per key; adding a known key returns its existing rect without repacking
// a rect is { x, y, width, height, uv }; x and y are pixels from the top-left, uv is in sampling space (v up)
// rects never overlap and keep padding pixels of clear border between neighbours
// a full page throws rather than silently dropping an image; reset() empties the page and every key
// commit() uploads only after a change and disposes the previous texture, so draws read atlas.texture each frame
// sources are raw { data, width, height } rgba with row 0 at the top, or any drawable image when OffscreenCanvas exists
// the texture commits on read and re-uploads only after a change, disposing the old one; draws read atlas.texture

import { defineFactory, finishApi } from "../../control/factory.js";

// rgba pixels of an image-like source, row 0 at the top
function pixelsOf(source) {
  if (source && (source.data instanceof Uint8Array || source.data instanceof Uint8ClampedArray)) {
    const { data, width, height } = source;
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height)
      || height <= 0) throw new TypeError("atlas source needs positive integer width and height");
    if (data.length !== width * height * 4) throw new TypeError("atlas source data must be width*height*4 rgba bytes");
    return { data, width, height };
  }

  if (source && typeof source.width === "number" && typeof source.height === "number" && typeof OffscreenCanvas === "function") {
    if (!(source.width > 0) || !(source.height > 0)) throw new TypeError("atlas source must have a positive size");
    const canvas = new OffscreenCanvas(source.width, source.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(source, 0, 0);
    const image = ctx.getImageData(0, 0, source.width, source.height);
    return { data: image.data, width: source.width, height: source.height };
  }

  throw new TypeError("atlas source must be { data, width, height } rgba or a drawable image");
}

// create an atlas page over a renderer
export function createAtlas(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createTexture !== "function") throw new TypeError("renderer is required");

  const size = options.size ?? 1024;
  const padding = options.padding ?? 1;

  if (!Number.isInteger(size) || size <= 0) throw new TypeError("size must be a positive integer");
  if (!Number.isInteger(padding) || padding < 0) throw new TypeError("padding must be a non-negative integer");

  const filter = options.filter ?? "linear";

  // the page and its shelves
  const page = new Uint8Array(size * size * 4);
  const rects = new Map();
  const shelves = [];                           // { y, height, x }

  let shelfBottom = 0;

  // the uploaded texture
  let texture = null;
  let dirty = false;
  let commits = 0;
  let usedArea = 0;

  // find or open a shelf with room for w x h; returns the top-left or null
  function place(w, h) {
    for (const shelf of shelves) {
      if (h <= shelf.height && shelf.x + w <= size) {
        const spot = { x: shelf.x, y: shelf.y };
        shelf.x += w;
        return spot;
      }
    }

    if (shelfBottom + h > size || w > size) return null;

    const shelf = { y: shelfBottom, height: h, x: w };
    shelves.push(shelf);

    shelfBottom += h;

    return { x: 0, y: shelf.y };
  }

  // pack an image under a key and return its rect -> rect
  function add(key, source) {
    if (rects.has(key)) return rects.get(key);

    const { data, width, height } = pixelsOf(source);
    const spot = place(width + padding * 2, height + padding * 2);
    if (!spot) throw new Error("atlas full: cannot fit " + width + "x" + height + " for " + key);

    const x = spot.x + padding, y = spot.y + padding;

    for (let row = 0; row < height; row += 1) {
      page.set(data.subarray(row * width * 4, (row + 1) * width * 4), ((y + row) * size + x) * 4);
    }

    const rect = { x, y, width, height, uv: [x / size, 1 - (y + height) / size, width / size, height / size] };
    rects.set(key, rect);

    usedArea += (width + padding * 2) * (height + padding * 2);
    dirty = true;

    return rect;
  }

  // the rect for a key, or null -> rect | null
  function get(key) {
    return rects.get(key) ?? null;
  }

  // whether a key is packed -> boolean
  function has(key) {
    return rects.has(key);
  }

  // the uv rect for a key; throws for an unknown key -> [u, v, width, height]
  function uv(key) {
    const rect = rects.get(key);
    if (!rect) throw new Error("atlas has no " + key);
    return rect.uv;
  }

  let gone = false;   // a disposed atlas never uploads again

  // upload the page if it changed and return the live texture -> texture | null
  function commit() {
    if (gone) return null;
    if (!dirty && texture) return texture;

    const next = renderer.createTexture({ data: page, width: size, height: size, filter, wrap: "clamp" });

    if (texture) texture.dispose();

    texture = next;
    dirty = false;
    commits += 1;

    return texture;
  }

  // empty the page and forget every key
  function reset() {
    page.fill(0);
    rects.clear();
    shelves.length = 0;
    shelfBottom = 0;
    usedArea = 0;
    dirty = true;
  }

  // report packing use
  function stats() {
    return { size, entries: rects.size, used: usedArea / (size * size), commits, dirty };
  }

  // release the texture and the page
  function dispose() {
    gone = true;
    if (texture) texture.dispose();
    texture = null;
    rects.clear();
  }

  const api = {
    add,                                      // pack an image under a key
    get,                                      // rect for a key or null
    has,                                      // whether a key is packed
    uv,                                       // uv rect for a key
    commit,                                   // upload changes and return the texture
    get texture() { return commit(); },       // the live texture, committed on read
    get keys() { return [...rects.keys()]; }, // packed keys in insertion order
    reset,                                    // empty the page
    stats,                                    // packing use
    dispose,                                  // release the texture
  };

  return finishApi(api, options.signal);

}

defineFactory(createAtlas, {
  name:    "atlas",
  tier:    "service",
  summary: "packs small rgba images into one texture and hands out uv rects",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "uploads the page texture"
    },
    size: {
      kind: "value",
      type: "number",
      default: 1024,
      doc: "page width and height in pixels"
    },
    padding: {
      kind: "value",
      type: "number",
      default: 1,
      doc: "clear border around each image"
    },
    filter: {
      kind: "value",
      type: "string",
      default: "linear",
      doc: "linear or nearest sampling"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "add",
    "get",
    "has",
    "uv",
    "commit",
    "reset",
    "stats",
    "dispose"
  ],
  values: [
    "texture",
    "keys",
    "disposed"
  ],
});