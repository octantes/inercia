import test from "node:test";
import assert from "node:assert/strict";
import { beforeEach, afterEach } from "node:test";
import { createInput } from "../../systems/input.js";

let savedWindow, savedDocument;

beforeEach(() => {
  savedWindow = globalThis.window;
  savedDocument = globalThis.document;
});

afterEach(() => {
  globalThis.window = savedWindow;
  globalThis.document = savedDocument;
});

function makeTarget() {
  const targetListeners = {};
  const viewListeners = {};
  const docListeners = {};

  const doc = {
    hidden: false,
    pointerLockElement: null,
    defaultView: null,
    addEventListener(type, cb) {
      (docListeners[type] ??= []).push(cb);
    },
    removeEventListener(type, cb) {
      if (docListeners[type]) docListeners[type] = docListeners[type].filter((f) => f !== cb);
    },
    dispatch(type, event) {
      (docListeners[type] ?? []).forEach((cb) => cb(event));
    },
  };

  const view = {
    addEventListener(type, cb) {
      (viewListeners[type] ??= []).push(cb);
    },
    removeEventListener(type, cb) {
      if (viewListeners[type]) viewListeners[type] = viewListeners[type].filter((f) => f !== cb);
    },
    dispatch(type, event) {
      (viewListeners[type] ?? []).forEach((cb) => cb(event));
    },
  };

  doc.defaultView = view;

  const target = {
    ownerDocument: doc,
    addEventListener(type, cb) {
      (targetListeners[type] ??= []).push(cb);
    },
    removeEventListener(type, cb) {
      if (targetListeners[type]) targetListeners[type] = targetListeners[type].filter((f) => f !== cb);
    },
    dispatch(type, event) {
      (targetListeners[type] ?? []).forEach((cb) => cb(event));
    },
  };

  globalThis.window = view;
  globalThis.document = doc;

  return target;
}

test("input returns expected api shape", () => {
  const input = createInput({ target: null });
  assert.equal(typeof input.tick, "function");
  assert.equal(typeof input.snapshot, "function");
  assert.equal(typeof input.clear, "function");
  assert.equal(typeof input.dispose, "function");
  assert.equal(typeof input.stats, "function");
  assert.equal(input.id, "input-devices");
  assert.equal(input.phase, "input");
});

test("keyboard pressed and held", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  input.tick({});

  const snap = input.snapshot();
  assert.ok(snap.pressed.includes("KeyW"));
  assert.ok(snap.held.includes("KeyW"));
});

test("keyboard release", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  globalThis.window.dispatch("keyup", { code: "KeyW" });
  input.tick({});

  const snap = input.snapshot();
  assert.ok(snap.released.includes("KeyW"));
  assert.ok(!snap.held.includes("KeyW"));
});

test("pointer position and buttons", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.dispatch("pointermove", { clientX: 10, clientY: 20, buttons: 1 });
  input.tick({});

  const snap = input.snapshot();
  assert.equal(snap.pointer.x, 10);
  assert.equal(snap.pointer.y, 20);
  assert.equal(snap.pointer.buttons, 1);
});

test("pointer delta accumulates", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.dispatch("pointermove", { clientX: 0, clientY: 0, movementX: 5, movementY: 3, buttons: 0 });
  target.dispatch("pointermove", { clientX: 0, clientY: 0, movementX: 2, movementY: 1, buttons: 0 });
  input.tick({});

  const snap = input.snapshot();
  assert.equal(snap.pointer.dx, 7);
  assert.equal(snap.pointer.dy, 4);
});

test("wheel accumulates", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.dispatch("wheel", { deltaX: 10, deltaY: 20, deltaMode: 0 });
  target.dispatch("wheel", { deltaX: 5, deltaY: 10, deltaMode: 0 });
  input.tick({});

  const snap = input.snapshot();
  assert.equal(snap.wheel.x, 15);
  assert.equal(snap.wheel.y, 30);
});

test("touch tracking", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.dispatch("touchstart", { touches: [{ identifier: 1, clientX: 5, clientY: 10 }] });
  input.tick({});

  const snap = input.snapshot();
  assert.equal(snap.touches.length, 1);
  assert.equal(snap.touches[0].x, 5);
});

test("touch persists across frames", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.dispatch("touchstart", { touches: [{ identifier: 1, clientX: 5, clientY: 10 }] });
  input.tick({});
  input.tick({});

  const snap = input.snapshot();
  assert.equal(snap.touches.length, 1);
});

test("clear resets transient state", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  target.dispatch("wheel", { deltaX: 5, deltaY: 10 });
  input.clear();
  input.tick({});

  const snap = input.snapshot();
  assert.ok(!snap.pressed.includes("KeyW"));
  assert.equal(snap.wheel.x, 0);
});

test("dispose removes listeners", () => {
  const target = makeTarget();
  const input = createInput({ target });
  input.dispose();
  globalThis.window.dispatch("keydown", { code: "KeyW" });
  target.dispatch("pointermove", { clientX: 10, clientY: 20, buttons: 1 });
  input.tick({});

  const snap = input.snapshot();
  assert.ok(!snap.pressed.includes("KeyW"));
  assert.equal(snap.pointer.x, 0);
});

test("tick commits snapshot and clears transients", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  target.dispatch("wheel", { deltaX: 5, deltaY: 10 });
  input.tick({});

  const snap = input.snapshot();
  assert.ok(snap.held.includes("KeyW"));
  assert.ok(snap.pressed.includes("KeyW"));
  assert.equal(snap.wheel.x, 5);
});

test("blur releases held keys", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  globalThis.window.dispatch("blur", {});
  input.tick({});

  const snap = input.snapshot();
  assert.ok(snap.released.includes("KeyW"));
});

test("stats returns event count", () => {
  const target = makeTarget();
  const input = createInput({ target });
  globalThis.window.dispatch("keydown", { code: "KeyW" });
  globalThis.window.dispatch("keyup", { code: "KeyW" });
  const stats = input.stats();
  assert.ok(stats.domEvents >= 2);
});

test("secondary pointer ignored", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.dispatch("pointermove", { clientX: 99, clientY: 99, buttons: 1, isPrimary: false });
  input.tick({});

  const snap = input.snapshot();
  assert.equal(snap.pointer.x, 0);
  assert.equal(snap.pointer.y, 0);
  assert.equal(snap.pointer.buttons, 0);
});

test("pointer lock sets locked", () => {
  const target = makeTarget();
  const input = createInput({ target });
  globalThis.document.pointerLockElement = target;
  input.tick({});

  const snap = input.snapshot();
  assert.equal(snap.pointer.locked, true);

  globalThis.document.pointerLockElement = null;
});

test("consumePressed returns true once per frame", () => {
  const target = makeTarget();
  const input = createInput({ target });
  globalThis.window.dispatch("keydown", { code: "KeyW" });
  input.tick({});
  assert.equal(input.consumePressed("KeyW"), true);
  assert.equal(input.consumePressed("KeyW"), false);
});

test("consumePointerPressed tracks button transitions", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.dispatch("pointerdown", { clientX: 0, clientY: 0, buttons: 1, isPrimary: true });
  input.tick({});
  assert.equal(input.wasPointerPressed(0), true);
  assert.equal(input.consumePointerPressed(0), true);
  assert.equal(input.consumePointerPressed(0), false);
});

test("isDown and wasPressed queries", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  input.tick({});
  assert.equal(input.isDown("KeyW"), true);
  assert.equal(input.wasPressed("KeyW"), true);
  assert.equal(input.wasReleased("KeyW"), false);
});

test("transient state resets on step tick while held persists", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  target.dispatch("wheel", { deltaX: 5, deltaY: 10 });
  input.tick({ catchUpSteps: 1 });

  const snap1 = input.snapshot();
  assert.ok(snap1.pressed.includes("KeyW"));
  assert.equal(snap1.wheel.x, 5);

  // second tick with no new events: pressed/wheel reset, held persists
  input.tick({ catchUpSteps: 1 });
  const snap2 = input.snapshot();
  assert.ok(!snap2.pressed.includes("KeyW"));
  assert.ok(snap2.held.includes("KeyW"));
  assert.equal(snap2.wheel.x, 0);
});

test("transient state accumulates on zero-step ticks", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  target.dispatch("wheel", { deltaX: 5, deltaY: 10 });
  input.tick({ catchUpSteps: 0 });

  const snap1 = input.snapshot();
  assert.ok(snap1.pressed.includes("KeyW"));
  assert.equal(snap1.wheel.x, 5);

  // second zero-step tick: pressed/wheel accumulate (not cleared)
  globalThis.window.dispatch("keydown", { code: "KeyS" });
  target.dispatch("wheel", { deltaX: 3, deltaY: 0 });
  input.tick({ catchUpSteps: 0 });

  const snap2 = input.snapshot();
  assert.ok(snap2.pressed.includes("KeyW"));
  assert.ok(snap2.pressed.includes("KeyS"));
  assert.equal(snap2.wheel.x, 8);
  assert.ok(snap2.held.includes("KeyW"));
});
test("requestPointerLock settles on promise success", async () => {
  const target = makeTarget();

  let requests = 0;
  target.requestPointerLock = () => { requests++; return Promise.resolve(); };

  const input = createInput({ target });
  const result = await input.requestPointerLock();
  assert.equal(result.ok, true);
  assert.equal(requests, 1);
  assert.equal(input.getLockState().pending, false);
  input.dispose();
});

test("requestPointerLock settles on promise denial", async () => {
  const target = makeTarget();
  target.requestPointerLock = () => Promise.reject(new Error("denied"));

  const input = createInput({ target });
  const result = await input.requestPointerLock();
  assert.equal(result.ok, false);
  assert.equal(result.error.message, "denied");
  assert.equal(input.getLockState().failed, true);
  input.dispose();
});

test("requestPointerLock settles on pointerlockerror event", async () => {
  const target = makeTarget();
  target.requestPointerLock = () => undefined;

  const input = createInput({ target });
  const pending = input.requestPointerLock();
  assert.equal(input.getLockState().pending, true);
  globalThis.document.dispatch("pointerlockerror", { error: new Error("blocked") });

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.message, "blocked");
  assert.equal(input.getLockState().pending, false);
  input.dispose();
});

test("requestPointerLock settles on pointerlockchange success", async () => {
  const target = makeTarget();
  target.requestPointerLock = () => undefined;

  const input = createInput({ target });
  const pending = input.requestPointerLock();

  globalThis.document.pointerLockElement = target;
  globalThis.document.dispatch("pointerlockchange", {});

  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(input.getLockState().locked, true);
  input.dispose();
});

test("setEnabled gates input and clears state", () => {
  const target = makeTarget();
  const input = createInput({ target });

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  input.tick({});
  assert.ok(input.snapshot().held.includes("KeyW"));
  input.setEnabled(false);
  input.tick({});
  assert.equal(input.snapshot().held.length, 0);
  globalThis.window.dispatch("keydown", { code: "KeyA" });
  target.dispatch("pointermove", { clientX: 5, clientY: 5, movementX: 9, movementY: 9 });
  input.tick({});
  assert.equal(input.snapshot().held.length, 0);
  assert.equal(input.snapshot().pointer.dx, 0);
  input.setEnabled(true);
  input.tick({});
  assert.equal(input.snapshot().held.length, 0);
  input.dispose();
});

test("contextmenu is prevented by default", () => {
  const target = makeTarget();
  const input = createInput({ target });

  let prevented = false;
  target.dispatch("contextmenu", { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  input.dispose();
});

test("pointer lock timeout denies without freezing", async () => {
  const target = makeTarget();
  target.requestPointerLock = () => undefined;

  const input = createInput({ target, lockTimeout: 5 });
  const result = await input.requestPointerLock();
  assert.equal(result.ok, false);
  assert.match(result.error.message, /timed out/);
  assert.equal(input.getLockState().pending, false);
  input.dispose();
});

test("a locked cursor-warp spike is dropped, ordinary turns and reversals are kept", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.ownerDocument.pointerLockElement = target;

  const move = (dx) => target.dispatch("pointermove", { clientX: 0, clientY: 0, movementX: dx, movementY: 0 });

  for (let i = 0; i < 10; i++) move(-8);

  move(612);                                                   // the warp: a huge jump straight back
  move(-8);
  move(9);                                                     // a real reversal stays
  move(-90);                                                   // a fast flick the same size as its neighbours' scale stays
  input.tick({ catchUpSteps: 1 });
  assert.equal(input.snapshot().pointer.dx, -80 - 8 + 9 - 90);
  assert.equal(input.stats().spikes, 1);

  target.ownerDocument.pointerLockElement = null;

  move(-8);
  move(612);                                                   // unlocked movement is never filtered
  input.tick({ catchUpSteps: 1 });
  assert.equal(input.snapshot().pointer.dx, 604);

  const unfiltered = createInput({ target: makeTarget(), pointerSpike: false });
  assert.equal(unfiltered.stats().spikes, 0);
});

test("pointer lock asks for raw movement and falls back to a plain lock when refused", async () => {
  const target = makeTarget();
  const calls = [];
  target.requestPointerLock = (opts) => {
    calls.push(opts ?? null);

    if (opts?.unadjustedMovement) {
      target.ownerDocument.dispatch("pointerlockerror", {});
      return Promise.reject(Object.assign(new Error("raw movement unsupported"), { name: "NotSupportedError" }));
    }

    target.ownerDocument.pointerLockElement = target;

    return Promise.resolve();
  };

  const input = createInput({ target });
  const result = await input.requestPointerLock();
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ unadjustedMovement: true }, null]);
});

test("leaving pointer lock releases held keys, since escape swallows their keyup", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.ownerDocument.pointerLockElement = target;

  globalThis.window.dispatch("keydown", { code: "KeyW" });
  input.tick({ catchUpSteps: 1 });
  assert.deepEqual(input.snapshot().held, ["KeyW"]);

  target.ownerDocument.pointerLockElement = null;
  target.ownerDocument.dispatch("pointerlockchange", {});
  input.tick({ catchUpSteps: 1 });
  assert.deepEqual(input.snapshot().held, []);
  assert.deepEqual(input.snapshot().released, ["KeyW"]);
});

test("window and document options override what the target implies", () => {
  const target = makeTarget();
  const keys = makeTarget();
  const input = createInput({ target, window: globalThis.window, document: keys.ownerDocument });
  keys.ownerDocument.pointerLockElement = target;
  assert.equal(input.snapshot !== undefined, true);
  target.ownerDocument.pointerLockElement = null;
  target.dispatch("pointermove", { clientX: 0, clientY: 0, movementX: -8, movementY: 0 });
  target.dispatch("pointermove", { clientX: 0, clientY: 0, movementX: 900, movementY: 0 });
  input.tick({ catchUpSteps: 1 });
  assert.equal(input.stats().spikes, 1, "the lock state is read from the given document");
});

test("the warp to the centre right after a lock is dropped", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.ownerDocument.pointerLockElement = target;

  const move = (dx) => target.dispatch("pointermove", { clientX: 0, clientY: 0, movementX: dx, movementY: 0 });
  move(769);
  move(628);
  move(-4);
  move(-6);
  input.tick({ catchUpSteps: 1 });
  assert.equal(input.snapshot().pointer.dx, -10);
  assert.equal(input.stats().spikes, 2);
});

test("big same-direction moves from a slow frame are kept once the lock has settled", () => {
  const target = makeTarget();
  const input = createInput({ target });
  target.ownerDocument.pointerLockElement = target;
  target.ownerDocument.dispatch("pointerlockchange", {});

  const move = (dx) => target.dispatch("pointermove", { clientX: 0, clientY: 0, movementX: dx, movementY: 0 });
  move(-700);                                       // dropped: could be the centring warp
  move(-600);                                       // dropped: could be the centring warp
  move(-780);
  move(-760);
  input.tick({ catchUpSteps: 1 });
  assert.equal(input.snapshot().pointer.dx, -1540);
  assert.equal(input.stats().spikes, 2);
});