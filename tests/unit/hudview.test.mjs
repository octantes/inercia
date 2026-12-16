import test from "node:test";
import assert from "node:assert/strict";
import { createHud } from "../../services/screen/hudview.js";

function makeCanvas(hasContext = true) {
  const calls = [];
  const ctx = {
    setTransform: (...args) => calls.push(["setTransform", ...args]),
    clearRect: (...args) => calls.push(["clearRect", ...args]),
    fillText: (...args) => calls.push(["fillText", ...args]),
    fillRect: (...args) => calls.push(["fillRect", ...args]),
    font: "",
    fillStyle: "",
    textAlign: "",
    textBaseline: "",
  };

  return {
    width: 0,
    height: 0,
    getContext: (kind) => (hasContext && kind === "2d" ? ctx : null),
    calls,
    ctx,
  };
}

test("requires a canvas with a 2d context", () => {
  assert.throws(() => createHud({}), TypeError);
  assert.throws(() => createHud({ canvas: makeCanvas(false) }), TypeError);
});

test("resize stores CSS size and applies dpr scaling", () => {
  const canvas = makeCanvas();
  const hud = createHud({ canvas });
  hud.resize(320, 200);
  assert.deepEqual(hud.stats(), { width: 320, height: 200 });
  assert.equal(canvas.width, 320);
  assert.equal(canvas.height, 200);
  assert.deepEqual(canvas.calls[0], ["setTransform", 1, 0, 0, 1, 0, 0]);
});

test("clear uses the CSS viewport", () => {
  const canvas = makeCanvas();
  const hud = createHud({ canvas });
  hud.resize(100, 50);
  canvas.calls.length = 0;
  hud.clear();
  assert.deepEqual(canvas.calls[0], ["clearRect", 0, 0, 100, 50]);
});

test("drawText and drawRect write through the context", () => {
  const canvas = makeCanvas();
  const hud = createHud({ canvas });
  hud.resize(100, 50);
  canvas.calls.length = 0;
  hud.drawText("hi", 4, 5, { color: "#f00", font: "12px monospace" });
  hud.drawRect(1, 2, 3, 4, "#0f0");
  assert.deepEqual(canvas.calls[0], ["fillText", "hi", 4, 5]);
  assert.equal(canvas.ctx.fillStyle, "#0f0");
  assert.deepEqual(canvas.calls[1], ["fillRect", 1, 2, 3, 4]);
});

test("dispose is safe and idempotent", () => {
  const hud = createHud({ canvas: makeCanvas() });
  hud.dispose();
  hud.dispose();
});