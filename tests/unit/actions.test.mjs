import test from "node:test";
import assert from "node:assert/strict";
import { createActionMap } from "../../systems/actions.js";

function makeInput() {
  let snap = { held: [], pressed: [], released: [], pointer: { buttons: 0, pressed: [], released: [] } };
  return {
    snapshot: () => snap,
    set(next) { snap = { ...snap, ...next }; },
  };
}

test("requires an input with snapshot()", () => {
  assert.throws(() => createActionMap({}), TypeError);
});

test("key bindings report down, pressed, and released edges", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bind("jump", { type: "key", code: "Space" });

  input.set({ held: ["Space"], pressed: ["Space"] });
  actions.update();
  assert.equal(actions.isDown("jump"), true);
  assert.equal(actions.wasPressed("jump"), true);
  assert.equal(actions.wasReleased("jump"), false);

  input.set({ held: ["Space"], pressed: [] });
  actions.update();
  assert.equal(actions.isDown("jump"), true);
  assert.equal(actions.wasPressed("jump"), false);

  input.set({ held: [], released: ["Space"] });
  actions.update();
  assert.equal(actions.isDown("jump"), false);
  assert.equal(actions.wasReleased("jump"), true);
});

test("mouse buttons map to actions", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bind("fire", { type: "mouse", code: 0 });
  input.set({ pointer: { buttons: 1, pressed: [0], released: [] } });
  actions.update();
  assert.equal(actions.isDown("fire"), true);
  assert.equal(actions.wasPressed("fire"), true);
});

test("axes combine keys and apply a deadzone", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bindAxis("move", { negativeX: "KeyA", positiveX: "KeyD", deadzone: 0 });
  input.set({ held: ["KeyD"] });
  actions.update();
  assert.deepEqual(actions.getAxis("move"), { x: 1, y: 0 });
  input.set({ held: ["KeyA"] });
  actions.update();
  assert.deepEqual(actions.getAxis("move"), { x: -1, y: 0 });
  input.set({ held: [] });
  actions.update();
  assert.deepEqual(actions.getAxis("move"), { x: 0, y: 0 });
});

test("an axis deadzone larger than the input zeroes it", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bindAxis("move", { positiveX: "KeyD", deadzone: 2 });
  input.set({ held: ["KeyD"] });
  actions.update();
  assert.deepEqual(actions.getAxis("move"), { x: 0, y: 0 });
});

test("unbind drops the action and dispose clears everything", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bind("jump", { type: "key", code: "Space" });
  input.set({ held: ["Space"] });
  actions.update();
  actions.unbind("jump");
  assert.equal(actions.isDown("jump"), false);
  actions.dispose();
  assert.equal(actions.bindings.size, 0);
});

test("system props place it in the input phase", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  assert.equal(actions.phase, "input");
  assert.equal(actions.order, 10);
});

test("an exclusive context mutes the contexts below it and releases held actions", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bind("jump", { type: "key", code: "Space" });
  actions.bind("close", { type: "key", code: "Escape", context: "menu" });
  actions.bindAxis("move", { positiveX: "KeyD", context: "default" });
  input.set({ held: ["Space", "Escape", "KeyD"] });
  actions.update();
  assert.equal(actions.isDown("jump"), true);
  assert.equal(actions.isDown("close"), false, "menu bindings sleep until the menu is pushed");
  actions.pushContext("menu");
  actions.update();
  assert.equal(actions.isDown("jump"), false);
  assert.equal(actions.wasReleased("jump"), true, "muting releases, never sticks");
  assert.equal(actions.isDown("close"), true);
  assert.deepEqual(actions.getAxis("move"), { x: 0, y: 0 });
  actions.pushContext("toast", { exclusive: false });
  actions.update();
  assert.equal(actions.isDown("close"), true, "a non-exclusive context lets the one below stay live");
  assert.deepEqual(actions.contexts, ["default", "menu", "toast"]);
  actions.popContext("menu");
  actions.popContext("toast");
  assert.equal(actions.popContext("default"), false);
  actions.update();
  assert.equal(actions.isDown("jump"), true);
  assert.equal(actions.isDown("close"), false);
});

test("a press fires on the first catch-up step only", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bind("jump", { type: "key", code: "Space" });
  input.set({ held: ["Space"], pressed: ["Space"] });
  actions.update();
  actions.beginFrame();
  assert.equal(actions.wasPressed("jump"), true);
  actions.beginFrame();
  assert.equal(actions.wasPressed("jump"), false, "a second step in the same frame sees no edge");
  assert.equal(actions.isDown("jump"), true, "held state survives");
});

test("a key held across a context switch is not a fresh press", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bind("open", { type: "key", code: "KeyM" });
  actions.bind("close", { type: "key", code: "KeyM", context: "panel" });
  input.set({ held: ["KeyM"], pressed: ["KeyM"] });
  actions.update();
  assert.equal(actions.wasPressed("open"), true);
  actions.pushContext("panel");
  input.set({ held: ["KeyM"], pressed: [] });
  actions.update();
  assert.equal(actions.wasPressed("close"), false);
  assert.equal(actions.isDown("close"), true);
  input.set({ held: [], released: ["KeyM"] });
  actions.update();
  input.set({ held: ["KeyM"], pressed: ["KeyM"], released: [] });
  actions.update();
  assert.equal(actions.wasPressed("close"), true);
});

test("gamepad buttons, axis thresholds and sticks drive actions and axes", () => {
  const input = makeInput();
  const actions = createActionMap({ input });
  actions.bind("jump", { type: "gamepad", button: 0 });
  actions.bind("left", { type: "gamepad", axis: 0, direction: -1 });
  actions.bindAxis("move", { negativeX: "KeyA", positiveX: "KeyD", gamepad: { x: 0, y: 1, invertY: true }, deadzone: 0.2 });

  const pad = (buttons, axes) => ({ gamepads: [{ index: 0, buttons: buttons.map((p) => ({ pressed: p })), axes }] });
  input.set(pad([true], [-0.8, -0.6]));
  actions.update();
  assert.equal(actions.wasPressed("jump"), true);
  assert.equal(actions.isDown("left"), true);

  const move = actions.getAxis("move");
  assert.ok(Math.abs(move.x + 0.8) < 1e-6 && Math.abs(move.y - 0.6) < 1e-6);
  input.set(pad([true], [0.1, 0.05]));
  actions.update();
  assert.equal(actions.wasPressed("jump"), false);
  assert.equal(actions.isDown("left"), false);
  assert.deepEqual(actions.getAxis("move"), { x: 0, y: 0 }, "inside the deadzone");
  input.set({ ...pad([false], [1, 0]), held: ["KeyD"] });
  actions.update();
  assert.equal(actions.wasReleased("jump"), true);
  assert.equal(actions.getAxis("move").x, 1, "key and stick add, then clamp to unit length");
});