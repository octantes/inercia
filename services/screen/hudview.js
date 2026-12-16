// hudview is the screen-space overlay service; draws text and shapes on a 2D canvas
// owns its own canvas/context and DPR scaling

// CONTRACT: createHud(options) -> { drawText, drawRect, clear, resize, dispose, stats, canvas, context }

// INVARIANTS
// requires a canvas with a 2d context
// resize applies dpr scaling and stores the CSS size
// drawText and drawRect write through the 2d context without allocating state
// clear clears the CSS-size viewport
// stats reports the CSS width and height
// dispose releases nothing because the canvas is caller-owned

import { defineFactory, finishApi } from "../../control/factory.js";

// create the 2d hud over a caller canvas
export function createHud(options) {

  options ??= {};

  const canvas = options.canvas ?? (typeof document !== "undefined" ? document.createElement("canvas") : null);
  if (!canvas) throw new TypeError("hud requires a canvas");

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new TypeError("2d context unavailable");

  let width = canvas.width || 0;
  let height = canvas.height || 0;

  // resize the backing store and apply dpr scaling
  function resize(w, h) {
    const dpr = (typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1);
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(h * dpr));

    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    width = w;
    height = h;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // clear the CSS-size viewport
  function clear() {
    ctx.clearRect(0, 0, width, height);
  }

  // draw one line of text at CSS coordinates
  function drawText(text, x, y, options = {}) {
    ctx.font = options.font ?? "16px monospace";
    ctx.fillStyle = options.color ?? "#ffffff";
    ctx.textAlign = options.align ?? "left";
    ctx.textBaseline = options.baseline ?? "top";
    ctx.fillText(text, x, y);
  }

  // fill one rectangle at CSS coordinates
  function drawRect(x, y, w, h, color = "#ffffff") {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  }

  // release nothing because the canvas is caller-owned
  function dispose() {
    // nothing to release
  }

  // return the CSS width and height
  function stats() {
    return { width, height };
  }

  const api = { drawText, drawRect, clear, resize, dispose, stats, canvas, context: ctx };
  return finishApi(api, options.signal);

}

defineFactory(createHud, {
  name:    "hudview",
  tier:    "service",
  summary: "screen-space 2d overlay drawn on a caller canvas",
  options: {
    canvas: {
      kind: "value",
      type: "Canvas",
      doc: "overlay canvas"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "drawText",
    "drawRect",
    "clear",
    "resize",
    "dispose",
    "stats"
  ],
  values: [
    "canvas",
    "context",
    "disposed"
  ]
});