// domui is the DOM UI overlay helper; creates a positioned container with pointer-events none
// owns the container element and the managed element list

// CONTRACT: createDomOverlay(options) -> { add, remove, clear, anchor, layout, dispose, stats, container }

// INVARIANTS
// requires a parent; in a DOM it creates a full-size pointer-events:none container
// add marks interactive elements pointer-events:auto and returns the element
// remove detaches the element and drops it from the managed list
// clear removes every managed element
// dispose clears elements and removes the container
// add still returns the element when no DOM container exists
// an anchored element follows a world point: { position: vec3 | () => vec3, offset?: [px, py], hideBehind? = true }
// layout(camera) places anchors through the rendered view, hiding those behind or off screen; call after render
// options.occluded(point, eye) -> true hides an anchor something stands in front of (the game's line-of-sight test)
// layout reads width and height from the container when not given; anchors only ever move the element's transform
// occluded(point, eye) is a game's line-of-sight test; an anchor it reports blocked is hidden

import { defineFactory, finishApi } from "../../control/factory.js";
import { mat4Multiply } from "../maths/matrix.js";

// create the dom overlay layer
export function createDomOverlay(options) {

  options ??= {};

  const parent = options.parent ?? (typeof document !== "undefined" ? document.body : null);
  if (!parent) throw new TypeError("parent is required");

  const container = typeof document !== "undefined" ? document.createElement("div") : null;

  if (container) {
    container.style.position = "absolute";
    container.style.top = "0";
    container.style.left = "0";
    container.style.width = "100%";
    container.style.height = "100%";
    container.style.pointerEvents = "none";
    container.style.zIndex = options.zIndex ?? "10";
    parent.appendChild(container);
  }

  const elements = [];
  const occluded = typeof options.occluded === "function" ? options.occluded : null;
  const anchors = new Map(); // element -> { position, offset, hideBehind }
  const viewProjection = new Float32Array(16);

  let placed = 0;

  // attach one element and mark its pointer behavior -> Element
  function add(el, opts = {}) {
    if (!container) return el;
    if (opts.interactive) el.style.pointerEvents = "auto";
    else el.style.pointerEvents = "none";

    container.appendChild(el);
    elements.push(el);

    if (opts.anchor) anchor(el, opts.anchor);

    return el;
  }

  // pin an element to a world point, or unpin it with null
  function anchor(el, spec) {
    if (spec == null) { anchors.delete(el); return; }

    const position = Array.isArray(spec) || ArrayBuffer.isView(spec) || typeof spec === "function" ? spec : spec.position;
    if (position == null) throw new TypeError("an anchor needs a position");

    anchors.set(el, { position, offset: spec.offset ?? [0, 0], hideBehind: spec.hideBehind ?? true });

    el.style.position = "absolute";
    el.style.left = "0";
    el.style.top = "0";
  }

  // project every anchor for a camera and place its element -> number
  function layout(camera, width, height) {
    const w = width ?? container?.clientWidth ?? 0;
    const h = height ?? container?.clientHeight ?? 0;

    // one view-projection for every anchor
    mat4Multiply(camera.projectionMatrix, camera.renderViewMatrix ?? camera.viewMatrix, viewProjection);

    const m = viewProjection;

    // each anchor to clip space, hidden when off screen, behind or occluded
    placed = 0;

    for (const [el, a] of anchors) {
      const p = typeof a.position === "function" ? a.position() : a.position;
      const x = p?.[0], y = p?.[1], z = p?.[2];
      const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
      const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const cy = m[1] * x + m[5] * y + m[9] * z + m[13];

      // a point on the camera plane has no screen position, whether or not points behind are hidden
      const visible = Number.isFinite(cw) && Number.isFinite(cx) && Number.isFinite(cy) && (a.hideBehind ? cw > 1e-6 : Math.abs(cw) > 1e-6);
      const sx = (cx / cw * 0.5 + 0.5) * w + a.offset[0];
      const sy = (0.5 - cy / cw * 0.5) * h + a.offset[1];
      const eye = camera.renderPosition ?? camera.position;
      const onScreen = visible && sx >= -w && sx <= 2 * w && sy >= -h && sy <= 2 * h && !(occluded && eye && occluded(p, eye));
      el.style.visibility = onScreen ? "visible" : "hidden";

      if (!onScreen) continue;

      el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -50%)`;
      placed += 1;
    }

    return placed;
  }

  // detach one managed element
  function remove(el) {
    if (el && el.parentNode) el.parentNode.removeChild(el);
    anchors.delete(el);
    const idx = elements.indexOf(el);
    if (idx >= 0) elements.splice(idx, 1);
  }

  // detach every managed element
  function clear() {
    for (const el of [...elements]) remove(el);
  }

  // clear elements and remove the container
  function dispose() { clear(); if (container && container.parentNode) container.parentNode.removeChild(container); }

  // return the managed element count
  function stats() { return { elements: elements.length, anchors: anchors.size, placed }; }

  const api = {
    add,       // attach an element, optionally anchored
    remove,    // detach an element
    clear,     // detach every element
    anchor,    // pin or unpin an element to a world point
    layout,    // place anchored elements for a camera
    dispose,   // remove the container
    stats,     // element and anchor counts
    container, // the overlay element
  };

  return finishApi(api, options.signal);

}

defineFactory(createDomOverlay, {
  name:    "domui",
  tier:    "service",
  summary: "a full-size dom layer over the canvas for html ui",
  options: {
    occluded: {
      kind: "hook",
      doc: "(point, eye) -> true when something blocks the anchor; it is then hidden"
    },
    parent: {
      kind: "value",
      type: "Element",
      doc: "element the overlay mounts in, default document.body"
    },
    zIndex: {
      kind: "value",
      type: "string",
      doc: "stacking order"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "add",
    "remove",
    "clear",
    "anchor",
    "layout",
    "dispose",
    "stats"
  ],
  values: [
    "container",
    "disposed"
  ]
});