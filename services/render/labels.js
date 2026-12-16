// labels is the world-text service; camera-facing labels drawn from a glyph atlas through one sprite batch
// owns a glyph atlas (unless given one), a sprite batch, and the glyph sprites of every label

// CONTRACT: createText(options) -> { label, drawItems, clear, labels, atlas, stats, dispose, disposed }

// RETURNS: label handle -> { id, text, set(patch), remove(), removed }

// INVARIANTS
// each glyph of a font is rasterized once into the atlas; changing a label's text reuses cached glyphs
// rasterize(char, font) -> { data, width, height, advance } is a hook; the default draws through OffscreenCanvas
// height is the world height of one line; glyph widths scale with it, so the aspect of the font is kept
// align is left, center or right about position; lines split on "\n" and stack downward
// labels face the camera; drawItems(camera) lays glyphs out along the camera's right and up axes

import { defineFactory, finishApi } from "../../control/factory.js";
import { createAtlas } from "./atlas.js";
import { createSprites } from "./sprites.js";

// rasterize one glyph as white rgba through OffscreenCanvas
function defaultRasterize(char, font) {
  if (typeof OffscreenCanvas !== "function") throw new Error("text needs OffscreenCanvas or options.rasterize");

  const probe = new OffscreenCanvas(1, 1).getContext("2d");
  probe.font = font;

  const metrics = probe.measureText(char);
  const ascent = Math.ceil(metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent ?? 16);
  const descent = Math.ceil(metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent ?? 4);
  const width = Math.max(1, Math.ceil(metrics.width));
  const height = Math.max(1, ascent + descent);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.font = font;
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(char, 0, ascent);

  const image = ctx.getImageData(0, 0, width, height);

  return { data: new Uint8Array(image.data.buffer), width, height, advance: metrics.width };
}

// create the world-text service over a renderer
export function createText(options) {

  options ??= {};

  const renderer = options.renderer;
  if (!renderer || typeof renderer.createInstances !== "function") throw new TypeError("renderer with instancing is required");
  const font = options.font ?? "32px sans-serif";
  const rasterize = options.rasterize ?? defaultRasterize;

  // the atlas glyphs live in, and the sprites that draw them
  const ownsAtlas = !options.atlas;
  const atlas = options.atlas ?? createAtlas({ renderer, size: options.atlasSize ?? 1024 });
  const sprites = createSprites({ renderer, atlas, capacity: options.capacity ?? 4096, alphaMode: options.alphaMode ?? "blend" });

  // glyphs and labels
  const glyphs = new Map();
  const labels = new Set();

  let serial = 0;

  // the cached glyph for a character, rasterizing it on first use
  function glyph(char) {
    const key = font + "|" + char;

    let g = glyphs.get(key);

    if (!g) {
      const raster = rasterize(char, font);
      atlas.add(key, raster);
      g = { key, width: raster.width, height: raster.height, advance: raster.advance ?? raster.width };
      glyphs.set(key, g);
    }

    return g;
  }

  // lay out a label's glyphs as anchored sprites around its position
  function layout(record) {
    // drop the old sprites
    for (const s of record.sprites) s.remove();

    record.sprites = [];

    // one scale for every line, from the tallest glyph
    const lines = String(record.text).split("\n");
    const lineGlyphs = lines.map((line) => Array.from(line).map(glyph));
    const pixelHeight = Math.max(1, ...lineGlyphs.flat().map((g) => g.height));
    const scale = record.height / pixelHeight;

    // each line aligned, each glyph a sprite
    lineGlyphs.forEach((row, lineIndex) => {
      const lineWidth = row.reduce((sum, g) => sum + g.advance, 0) * scale;

      let pen = record.align === "center" ? -lineWidth / 2 : (record.align === "right" ? -lineWidth : 0);

      const cy = -lineIndex * record.height - record.height / 2;

      for (const g of row) {
        const w = g.width * scale, h = g.height * scale;
        const cx = pen + w / 2;

        if (g.advance > 0 && w > 0) {
          record.sprites.push(sprites.add({ position: record.position, size: [w, h], frame: g.key, color: record.color, anchor: [0.5 - cx / w, 0.5 - cy / h] }));
        }

        pen += g.advance * scale;
      }
    });
  }

  // add a camera-facing label and return its handle -> label
  function label(text, desc = {}) {
    desc ??= {};

    // the label, laid out
    const record = {
      id: ++serial,
      text: String(text),
      position: desc.position ? [...desc.position] : [0, 0, 0],
      height: desc.height ?? 0.25,
      color: desc.color ? [...desc.color] : [1, 1, 1, 1],
      align: desc.align ?? "center",
      sprites: [],
      removed: false,
    };
    if (!["left", "center", "right"].includes(record.align)) throw new TypeError("align must be left, center or right");

    layout(record);
    labels.add(record);

    // its handle
    const handle = {
      id: record.id,
      get text() { return record.text; },
      get removed() { return record.removed; },
      set(patch = {}) {
        if (record.removed) throw new Error("label removed");
        if (patch.text !== undefined) record.text = String(patch.text);
        if (patch.position) record.position = [...patch.position];
        if (patch.height !== undefined) record.height = patch.height;
        if (patch.color) record.color = [...patch.color];

        if (patch.align !== undefined) {
          if (!["left", "center", "right"].includes(patch.align)) throw new TypeError("align must be left, center or right");
          record.align = patch.align;
        }

        layout(record);

        return handle;
      },
      remove() {
        if (record.removed) return;
        record.removed = true;
        for (const s of record.sprites) s.remove();
        labels.delete(record);
      },
    };

    return handle;
  }

  // draw entries for every label, laid out for the camera -> drawItem[]
  function drawItems(camera = null) {
    return sprites.drawItems(camera);
  }

  // remove every label
  function clear() {
    for (const record of labels) record.removed = true;
    labels.clear();
    sprites.clear();
  }

  // report label, glyph and atlas use
  function stats() {
    return { labels: labels.size, glyphs: glyphs.size, sprites: sprites.sprites, atlas: atlas.stats() };
  }

  // release the sprite batch and the owned atlas
  function dispose() {
    clear();
    sprites.dispose();
    if (ownsAtlas) atlas.dispose();
  }

  const api = {
    label,                                // add a camera-facing label
    drawItems,                            // draw entries for every label
    clear,                                // remove every label
    get labels() { return labels.size; }, // live label count
    atlas,                                // the glyph atlas
    stats,                                // label, glyph and atlas use
    dispose,                              // release gpu handles
  };

  return finishApi(api, options.signal);

}

defineFactory(createText, {
  name:    "labels",
  tier:    "service",
  summary: "camera-facing world labels from a glyph atlas",
  options: {
    renderer: {
      kind: "capability",
      of: "render",
      doc: "draws the glyph batch"
    },
    atlas: {
      kind: "capability",
      of: "atlas",
      doc: "glyph atlas to share; one is created when absent"
    },
    font: {
      kind: "value",
      type: "string",
      default: "32px sans-serif",
      doc: "css font for rasterized glyphs"
    },
    rasterize: {
      kind: "hook",
      doc: "(char, font) -> { data, width, height, advance } rgba glyph"
    },
    capacity: {
      kind: "value",
      type: "number",
      default: 4096,
      doc: "most glyphs on screen"
    },
    atlasSize: {
      kind: "value",
      type: "number",
      default: 1024,
      doc: "owned atlas size"
    },
    alphaMode: {
      kind: "value",
      type: "string",
      default: "blend",
      doc: "blend or mask"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "label",
    "drawItems",
    "clear",
    "stats",
    "dispose"
  ],
  values: [
    "labels",
    "atlas",
    "disposed"
  ],
});