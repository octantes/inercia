import test from "node:test";
import assert from "node:assert/strict";
import { createDomOverlay } from "../../services/screen/domui.js";
import { makeElement } from "./helpers.mjs";

test("requires a parent", () => {
  assert.throws(() => createDomOverlay({}), TypeError);
});

test("add returns the element without a DOM container", () => {
  const overlay = createDomOverlay({ parent: makeElement() });
  const el = makeElement();
  assert.equal(overlay.add(el), el);
  assert.equal(overlay.container, null);
  assert.equal(overlay.stats().elements, 0);
});

test("creates a pointer-events-none container and tracks elements", () => {
  const previous = globalThis.document;

  globalThis.document = { createElement: () => makeElement() };

  try {
    const parent = makeElement();
    const overlay = createDomOverlay({ parent, zIndex: "5" });
    assert.equal(overlay.container.style.position, "absolute");
    assert.equal(overlay.container.style.pointerEvents, "none");
    assert.equal(overlay.container.style.zIndex, "5");
    assert.equal(parent.children.length, 1);

    const plain = makeElement();
    const interactive = makeElement();
    overlay.add(plain);
    overlay.add(interactive, { interactive: true });
    assert.equal(plain.style.pointerEvents, "none");
    assert.equal(interactive.style.pointerEvents, "auto");
    assert.equal(overlay.stats().elements, 2);

    overlay.remove(plain);
    assert.equal(overlay.stats().elements, 1);
    assert.equal(plain.parentNode, null);

    overlay.clear();
    assert.equal(overlay.stats().elements, 0);
    overlay.dispose();
    assert.equal(parent.children.length, 0);
  } finally {
    globalThis.document = previous;
  }
});

test("anchored elements follow a world point and hide behind the camera", async () => {
  const { createCamera } = await import("../../systems/camera.js");
  const previous = globalThis.document;

  globalThis.document = { createElement: () => makeElement() };

  try {
    const overlay = createDomOverlay({ parent: makeElement() });
    const camera = createCamera({ position: [0, 0, 0], aspect: 2 });
    camera.update();

    const ahead = overlay.add(makeElement(), { anchor: { position: [0, 0, -5], offset: [0, -10] } });
    const behind = overlay.add(makeElement(), { anchor: [0, 0, 5] });

    let moving = [1, 0, -5];

    const follower = overlay.add(makeElement(), { anchor: () => moving });

    assert.equal(overlay.layout(camera, 800, 400), 2);
    assert.equal(ahead.style.transform, "translate(400.0px, 190.0px) translate(-50%, -50%)");
    assert.equal(behind.style.visibility, "hidden");

    const before = follower.style.transform;

    moving = [2, 0, -5];

    overlay.layout(camera, 800, 400);
    assert.notEqual(follower.style.transform, before);
    overlay.anchor(follower, null);
    overlay.remove(ahead);
    assert.equal(overlay.stats().anchors, 1);
    assert.throws(() => overlay.anchor(ahead, {}), /position/);
  } finally {
    globalThis.document = previous;
  }
});

test("an occluded hook hides anchors something stands in front of", async () => {
  const { createCamera } = await import("../../systems/camera.js");
  const previous = globalThis.document;

  globalThis.document = { createElement: () => makeElement() };

  try {
    const seen = [];
    const overlay = createDomOverlay({ parent: makeElement(), occluded: (point, eye) => { seen.push([point, eye]); return point[0] > 0; } });
    const camera = createCamera({ position: [0, 0, 0], aspect: 2 });
    camera.update();

    const clear = overlay.add(makeElement(), { anchor: [-1, 0, -5] });
    const blocked = overlay.add(makeElement(), { anchor: [1, 0, -5] });

    assert.equal(overlay.layout(camera, 800, 400), 1);
    assert.equal(clear.style.visibility, "visible");
    assert.equal(blocked.style.visibility, "hidden");
    assert.deepEqual(Array.from(seen[0][1]), [0, 0, 0]);
  } finally {
    globalThis.document = previous;
  }
});