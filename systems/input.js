// input is the input system; collects and normalizes raw input events
// owns event collection, normalization, and immutable snapshots

// CONTRACT: createInput(options) -> system object with snapshot(), isDown(), wasPressed(), wasReleased(),
//   consumePressed(), consumeReleased(), isPointerDown(), wasPointerPressed(), wasPointerReleased(),
//   consumePointerPressed(), consumePointerReleased(), consumePointerDelta(), consumeWheel(), clear(), dispose(), stats()

// INVARIANTS
// input collects events once per frame in the input phase
// snapshot is immutable and consistent for the whole frame
// no key-to-action mapping; that is game-side
// persistent state (held keys, pointer, touches, gamepads, orientation) survives until changed
// transient state (pressed, released, wheel) resets after each committed snapshot
// simulation systems read consumePressed()/consumeReleased() (or latch per step) so nothing double-fires on catch-up
// `pointer` is the primary pointer; secondary pointers are ignored
// a pointer lock attempt settles exactly once across promise resolution, pointerlockchange, and pointerlockerror
// a denied lock leaves a usable cursor and never freezes look
// disabled input yields zero held/pressed/delta state; enabling starts clean
// blur, visibility loss, and lock loss release held and transient state
// listeners are removed on dispose
// pointer lock asks for raw (unadjusted) movement first and falls back to a plain lock when the browser refuses it
// while locked, a cursor-warp spike is dropped: a jump over spikeMin px right after the lock, or a sudden reversal
// a reversal is a spike when over spikeMin and spikeRatio times the last movement; pointerSpike false keeps every event
// options.window and options.document override the view and document the target implies
// setEnabled(false) stops all intake and clears every held and pressed state; re-enabling starts clean
// contextmenu is prevented on the target and document unless preventContextMenu: false
// listeners are removed on dispose()

// returns the public control surface for input
import { defineFactory, finishApi } from "../control/factory.js";

// create the input system
export function createInput(options) {

  options ??= {};

  // target element
  const target = options.target ?? (typeof window !== "undefined" ? window : null);

  // resolve view (window) from target
  const view = options.window ?? (target?.window === target
    ? target
    : target?.defaultView ??
      target?.ownerDocument?.defaultView ??
      globalThis.window);

  // resolve document from target
  const doc = options.document ?? (target?.nodeType === 9
    ? target
    : target?.ownerDocument ?? view?.document ?? globalThis.document);

  // cursor-warp spike filter for locked movement
  const spike = options.pointerSpike === false ? null : { min: options.pointerSpike?.min ?? 100, ratio: options.pointerSpike?.ratio ?? 8 };

  let lastMoveX = 0, lastMoveY = 0, spikes = 0;
  let movesSinceLock = 0;     // locked moves seen since the lock began; only the first two may carry the centring warp
  let promisePending = false; // a promise lock request is in flight; its promise, not pointerlockerror, settles it

  // persistent and transient input state
  const held = new Set();
  const pressed = new Set();
  const released = new Set();
  const consumedPressed = new Set();                                            // codes consumed this frame (edge-triggered)
  const consumedReleased = new Set();                                           // codes consumed this frame (edge-triggered)
  const pointer = { x: 0, y: 0, buttons: 0, dx: 0, dy: 0, simDx: 0, simDy: 0 };

  // sim-step pointer delta accumulator (persists across zero-step display frames)
  let simDx = 0;
  let simDy = 0;

  // whether the prior tick flushed the accumulators (steps > 0)
  let flushed = false;

  const pointerHeld = new Set();                       // button indices currently held
  const pointerPressed = new Set();                    // button indices newly pressed this frame
  const pointerReleased = new Set();                   // button indices newly released this frame
  const consumedPointerPressed = new Set();
  const consumedPointerReleased = new Set();
  const wheel = { x: 0, y: 0 };
  const touches = [];
  const gamepads = [];
  const orientation = { alpha: 0, beta: 0, gamma: 0 };

  // metrics and flags
  let domEvents = 0;
  let gamepadPolls = 0;
  let gamepadSamples = 0;
  let disposed = false;
  let enabled = options.enabled !== false;

  // pointer lock request state
  let lockPending = false; // a lock request is in flight
  let lockFailed = false;  // last request failed
  let lockError = null;    // last lock error
  let lockSettle = null;   // { resolve, promise } for the pending request
  let lockTimer = null;    // optional timeout handle

  const lockTimeout = options.lockTimeout ?? 0;
  const setTimeoutFn = options.setTimeout ?? (typeof setTimeout === "function" ? setTimeout : null);
  const clearTimeoutFn = options.clearTimeout ?? (typeof clearTimeout === "function" ? clearTimeout : null);

  let frameSnapshot = Object.freeze({
    pressed: Object.freeze([]),
    held: Object.freeze([]),
    released: Object.freeze([]),
    pointer: Object.freeze({ x: 0, y: 0, buttons: 0, dx: 0, dy: 0, simDx: 0, simDy: 0, locked: false, pressed: Object.freeze([]), released: Object.freeze([]) }),
    wheel: Object.freeze({ x: 0, y: 0 }),
    touches: Object.freeze([]),
    gamepads: Object.freeze([]),
    orientation: Object.freeze({ alpha: 0, beta: 0, gamma: 0 }),
  });

  // check if event is from primary pointer
  function isPrimary(e) {
    return e.isPrimary !== false;
  }

  // record a key press
  function onKeyDown(e) {
    if (!enabled) return;
    const key = e.code || e.key;
    if (!held.has(key)) pressed.add(key);
    held.add(key);
    domEvents++;
  }

  // record a key release
  function onKeyUp(e) {
    if (!enabled) return;
    const key = e.code || e.key;
    if (held.delete(key)) released.add(key);
    domEvents++;
  }

  // whether a locked movement on one axis is a cursor-warp spike rather than a hand
  function isSpike(d, last) {
    if (!spike || doc?.pointerLockElement == null) return false;

    // the first moves after a lock carry the warp to the centre and have nothing to compare against
    if (movesSinceLock < 2) return Math.abs(d) > spike.min;
    if (last === 0) return false;
    return Math.abs(d) > spike.min && Math.sign(d) === -Math.sign(last) && Math.abs(d) > spike.ratio * Math.abs(last);
  }

  // update primary pointer position
  function onPointerMove(e) {
    if (!enabled || !isPrimary(e)) return;

    pointer.x = e.clientX ?? 0;
    pointer.y = e.clientY ?? 0;

    if (e.buttons !== undefined) pointer.buttons = e.buttons;

    let mx = e.movementX ?? 0;
    let my = e.movementY ?? 0;

    const spiked = isSpike(mx, lastMoveX) || isSpike(my, lastMoveY);

    if (doc?.pointerLockElement != null) movesSinceLock++;
    if (spiked) { spikes++; domEvents++; return; }
    if (mx !== 0) lastMoveX = mx;
    if (my !== 0) lastMoveY = my;

    pointer.dx += mx;
    pointer.dy += my;
    simDx += mx;
    simDy += my;
    domEvents++;
  }

  // update primary pointer down
  function onPointerDown(e) {
    if (!enabled || !isPrimary(e)) return;

    pointer.x = e.clientX ?? 0;
    pointer.y = e.clientY ?? 0;

    const btn = e.button ?? 0;

    if (!pointerHeld.has(btn)) pointerPressed.add(btn);

    pointerHeld.add(btn);

    if (e.buttons !== undefined) pointer.buttons = e.buttons;

    domEvents++;
  }

  // update primary pointer up
  function onPointerUp(e) {
    if (!enabled || !isPrimary(e)) return;

    pointer.x = e.clientX ?? 0;
    pointer.y = e.clientY ?? 0;

    const btn = e.button ?? 0;

    if (pointerHeld.has(btn)) pointerReleased.add(btn);

    pointerHeld.delete(btn);

    if (e.buttons !== undefined) pointer.buttons = e.buttons;

    domEvents++;
  }

  // update primary pointer cancel
  function onPointerCancel(e) {
    if (!enabled || !isPrimary(e)) return;

    pointer.x = e.clientX ?? 0;
    pointer.y = e.clientY ?? 0;

    for (const btn of pointerHeld) pointerReleased.add(btn);

    pointerHeld.clear();

    if (e.buttons !== undefined) pointer.buttons = e.buttons;

    domEvents++;
  }

  // accumulate wheel deltas
  function onWheel(e) {
    if (!enabled) return;
    wheel.x += e.deltaX ?? 0;
    wheel.y += e.deltaY ?? 0;
    domEvents++;
  }

  // capture all active touches
  function onTouchStart(e) {
    if (!enabled) return;
    touches.length = 0;

    for (const t of e.touches ?? []) {
      touches.push({ id: t.identifier, x: t.clientX, y: t.clientY });
    }

    domEvents++;
  }

  // update all active touches
  function onTouchMove(e) {
    if (!enabled) return;
    touches.length = 0;

    for (const t of e.touches ?? []) {
      touches.push({ id: t.identifier, x: t.clientX, y: t.clientY });
    }

    domEvents++;
  }

  // update remaining touches
  function onTouchEnd(e) {
    if (!enabled) return;
    touches.length = 0;

    for (const t of e.touches ?? []) {
      touches.push({ id: t.identifier, x: t.clientX, y: t.clientY });
    }

    domEvents++;
  }

  // update remaining touches after cancel
  function onTouchCancel(e) {
    if (!enabled) return;
    touches.length = 0;

    for (const t of e.touches ?? []) {
      touches.push({ id: t.identifier, x: t.clientX, y: t.clientY });
    }

    domEvents++;
  }

  // store device orientation
  function onOrientation(e) {
    if (!enabled) return;
    orientation.alpha = e.alpha ?? orientation.alpha;
    orientation.beta = e.beta ?? orientation.beta;
    orientation.gamma = e.gamma ?? orientation.gamma;
    domEvents++;
  }

  // count gamepad connection events
  function onGamepadConnected() {
    domEvents++;
  }

  // release held keys and pointer on blur
  function onBlur() {
    // everything held is released
    for (const key of held) released.add(key);

    held.clear();
    pressed.clear();
    consumedPressed.clear();
    consumedReleased.clear();

    for (const btn of pointerHeld) pointerReleased.add(btn);

    pointerHeld.clear();

    pointer.buttons = 0;

    pointerPressed.clear();
    consumedPointerPressed.clear();
    consumedPointerReleased.clear();

    // motion, wheel and touches reset
    pointer.dx = 0;
    pointer.dy = 0;
    simDx = 0;
    simDy = 0;
    flushed = false;
    consumedSimDx = 0;
    consumedSimDy = 0;
    consumedWheelX = 0;
    consumedWheelY = 0;
    wheel.x = 0;
    wheel.y = 0;
    touches.length = 0;
    domEvents++;
  }

  // release held keys on visibility loss
  function onVisibilityChange() {
    if (doc?.hidden) onBlur();
  }

  // settle a pending lock request exactly once
  function settleLock(ok, error) {
    if (!lockPending) return;

    lockPending = false;
    lockFailed = !ok;
    lockError = error ?? null;

    if (lockTimer != null && clearTimeoutFn) { clearTimeoutFn(lockTimer); lockTimer = null; }

    if (lockSettle) {
      const resolve = lockSettle.resolve;
      lockSettle = null;
      resolve({ ok, error: lockError });
    }
  }

  // request pointer lock and settle on success, denial, or timeout -> Promise<{ ok, error }>
  function requestPointerLock(requestOptions) {
    if (disposed) return Promise.resolve({ ok: false, error: new Error("input disposed") });

    // unavailable, already locked, or already pending
    if (!target || typeof target.requestPointerLock !== "function") {
      lockFailed = true;
      lockError = new Error("pointer lock unavailable");
      return Promise.resolve({ ok: false, error: lockError });
    }

    if (doc?.pointerLockElement != null) {
      lockPending = false;
      lockFailed = false;
      lockError = null;
      return Promise.resolve({ ok: true, error: null });
    }

    if (lockPending && lockSettle) return lockSettle.promise;

    // a new request, settled by its promise or a timeout
    lockPending = true;
    lockFailed = false;
    lockError = null;

    let resolve = null;

    const promise = new Promise((r) => { resolve = r; });
    lockSettle = { resolve, promise };

    if (lockTimeout > 0 && setTimeoutFn) {
      lockTimer = setTimeoutFn(() => {
        lockTimer = null;
        settleLock(false, new Error("pointer lock timed out"));
      }, lockTimeout);
    }

    // ask for raw movement; a refusal retries without it
    const raw = requestOptions ?? { unadjustedMovement: true };

    let result;

    promisePending = true;

    try {
      result = target.requestPointerLock(raw);
    } catch (e) {
      promisePending = false;
      settleLock(false, e);
      return promise;
    }

    if (!result || typeof result.then !== "function") promisePending = false;

    if (result && typeof result.then === "function") {
      result.then(() => { promisePending = false; settleLock(true, null); }, (e) => {
        // a browser without raw movement refuses the option; take a plain lock instead
        if (requestOptions == null && (e?.name === "NotSupportedError" || e?.name === "NotAllowedError")) {
          let plain;
          try { plain = target.requestPointerLock(); } catch (err) { promisePending = false; settleLock(false, err); return; }
          if (plain && typeof plain.then === "function") plain.then(() => { promisePending = false; settleLock(true, null); },
            (err) => { promisePending = false; settleLock(false, err); });
          else promisePending = false;
          return;
        }

        promisePending = false;

        settleLock(false, e);
      });
    }

    return promise;
  }

  // release pointer lock through the document
  function exitPointerLock() {
    if (doc && typeof doc.exitPointerLock === "function") doc.exitPointerLock();
    else if (target && typeof target.exitPointerLock === "function") target.exitPointerLock();
  }

  // report the current lock state without exposing internals -> { locked, pending, failed, error }
  function getLockState() {
    return {
      locked: doc?.pointerLockElement != null,
      pending: lockPending,
      failed: lockFailed,
      error: lockError,
    };
  }

  // settle a denied lock request
  function onPointerLockError(e) {
    if (promisePending) return;
    settleLock(false, e?.error ?? new Error("pointer lock denied"));
    domEvents++;
  }

  // suppress the browser context menu over the input target
  function onContextMenu(e) {
    if (options.preventContextMenu === false) return;
    if (typeof e.preventDefault === "function") e.preventDefault();
    domEvents++;
  }

  // release held keys when pointer lock is exited (Escape drops keyup events)
  function onPointerLockChange() {
    if (doc?.pointerLockElement != null) {
      movesSinceLock = 0;
      settleLock(true, null);
    } else {
      if (lockPending) settleLock(false, lockError ?? new Error("pointer lock not acquired"));

      // escape ends the lock and swallows its keyup, so nothing held may survive the exit
      for (const key of held) released.add(key);

      held.clear();

      lastMoveX = 0;
      lastMoveY = 0;
      pointer.dx = 0;
      pointer.dy = 0;
      simDx = 0;
      simDy = 0;
      consumedSimDx = 0;
      consumedSimDy = 0;
    }
  }

  // enable or disable input intake, clearing state on disable
  function setEnabled(value) {
    enabled = value !== false;

    if (enabled) return;

    // disabled: every key and button released
    held.clear();
    pressed.clear();
    released.clear();
    consumedPressed.clear();
    consumedReleased.clear();
    pointerHeld.clear();
    pointerPressed.clear();
    pointerReleased.clear();
    consumedPointerPressed.clear();
    consumedPointerReleased.clear();

    // motion, wheel, touches and gamepads reset
    pointer.buttons = 0;
    pointer.dx = 0;
    pointer.dy = 0;
    simDx = 0;
    simDy = 0;
    wheel.x = 0;
    wheel.y = 0;
    touches.length = 0;
    gamepads.length = 0;
    consumedSimDx = 0;
    consumedSimDy = 0;
    consumedWheelX = 0;
    consumedWheelY = 0;
    flushed = false;
    frameSnapshot = createSnapshot();
  }

  // report whether input is enabled -> boolean
  function isEnabled() {
    return enabled;
  }

  if (target) {
    target.addEventListener?.("pointermove", onPointerMove);
    target.addEventListener?.("pointerdown", onPointerDown);
    target.addEventListener?.("wheel", onWheel);
    target.addEventListener?.("touchstart", onTouchStart);
    target.addEventListener?.("touchmove", onTouchMove);
    target.addEventListener?.("touchend", onTouchEnd);
    target.addEventListener?.("touchcancel", onTouchCancel);
    target.addEventListener?.("contextmenu", onContextMenu);

    if (view) {
      view.addEventListener?.("keydown", onKeyDown);
      view.addEventListener?.("keyup", onKeyUp);
      view.addEventListener?.("pointerup", onPointerUp);
      view.addEventListener?.("pointercancel", onPointerCancel);
      view.addEventListener?.("deviceorientation", onOrientation);
      view.addEventListener?.("gamepadconnected", onGamepadConnected);
      view.addEventListener?.("gamepaddisconnected", onGamepadConnected);
      view.addEventListener?.("blur", onBlur);
    }

    if (doc) {
      doc.addEventListener?.("visibilitychange", onVisibilityChange);
      doc.addEventListener?.("pointerlockchange", onPointerLockChange);
      doc.addEventListener?.("pointerlockerror", onPointerLockError);
      doc.addEventListener?.("contextmenu", onContextMenu);
    }
  }

  // poll gamepad hardware
  function pollDevices() {
    if (disposed) return;

    // every connected gamepad, sampled
    if (typeof navigator !== "undefined" && typeof navigator.getGamepads === "function") {
      const gps = navigator.getGamepads();

      gamepads.length = 0;

      let sampled = 0;

      for (let i = 0; i < gps.length; i++) {
        const gp = gps[i];
        if (!gp) continue;

        const buttons = [];

        for (let j = 0; j < gp.buttons.length; j++) {
          buttons.push({ pressed: gp.buttons[j].pressed, touched: gp.buttons[j].touched, value: gp.buttons[j].value });
        }

        gamepads.push({
          index: i,
          id: gp.id,
          axes: [...gp.axes],
          buttons,
        });

        sampled++;
      }

      gamepadPolls++;
      gamepadSamples += sampled;
    }
  }

  // build immutable snapshot
  function createSnapshot() {
    return Object.freeze({
      pressed: Object.freeze([...pressed]),
      held: Object.freeze([...held]),
      released: Object.freeze([...released]),
      pointer: Object.freeze({ x: pointer.x, y: pointer.y, buttons: pointer.buttons, dx: pointer.dx, dy: pointer.dy, simDx: simDx, simDy: simDy,
        locked: doc?.pointerLockElement != null, pressed: Object.freeze([...pointerPressed]), released: Object.freeze([...pointerReleased]) }),
      wheel: Object.freeze({ x: wheel.x, y: wheel.y }),
      touches: Object.freeze(touches.map((t) => Object.freeze({ ...t }))),
      gamepads: Object.freeze(gamepads.map((g) => Object.freeze({
        index: g.index,
        id: g.id,
        axes: Object.freeze([...g.axes]),
        buttons: Object.freeze(g.buttons.map((b) => Object.freeze({ ...b }))),
      }))),
      orientation: Object.freeze({ ...orientation }),
    });
  }

  // return committed snapshot -> snapshot
  function snapshot() {
    if (!frameSnapshot) frameSnapshot = createSnapshot();
    return frameSnapshot;
  }

  // check if a key is currently held -> boolean
  function isDown(code) {
    return held.has(code);
  }

  // check if a key was pressed this frame (without consuming) -> boolean
  function wasPressed(code) {
    return frameSnapshot.pressed.includes(code);
  }

  // check if a key was released this frame (without consuming) -> boolean
  function wasReleased(code) {
    return frameSnapshot.released.includes(code);
  }

  // consume a pressed event (returns true once per frame per code) -> boolean
  function consumePressed(code) {
    if (frameSnapshot.pressed.includes(code) && !consumedPressed.has(code)) {
      consumedPressed.add(code);
      return true;
    }
    return false;
  }

  // consume a released event (returns true once per frame per code) -> boolean
  function consumeReleased(code) {
    if (frameSnapshot.released.includes(code) && !consumedReleased.has(code)) {
      consumedReleased.add(code);
      return true;
    }
    return false;
  }

  // check if a pointer button is currently down -> boolean
  function isPointerDown(button) {
    return pointerHeld.has(button);
  }

  // check if a pointer button was pressed this frame -> boolean
  function wasPointerPressed(button) {
    return frameSnapshot.pointer.pressed.includes(button);
  }

  // check if a pointer button was released this frame -> boolean
  function wasPointerReleased(button) {
    return frameSnapshot.pointer.released.includes(button);
  }

  // consume a pointer pressed event (returns true once per frame per button) -> boolean
  function consumePointerPressed(button) {
    if (frameSnapshot.pointer.pressed.includes(button) && !consumedPointerPressed.has(button)) {
      consumedPointerPressed.add(button);
      return true;
    }
    return false;
  }

  // consume a pointer released event (returns true once per frame per button) -> boolean
  function consumePointerReleased(button) {
    if (frameSnapshot.pointer.released.includes(button) && !consumedPointerReleased.has(button)) {
      consumedPointerReleased.add(button);
      return true;
    }
    return false;
  }

  // consumed pointer delta (edge-triggered, returns once per frame)
  let consumedSimDx = 0;
  let consumedSimDy = 0;

  // consume pointer delta (returns { dx, dy } once per frame, then zero)
  // reads from the frozen snapshot so sim-step edges survive zero-step flushes -> { dx, dy }
  function consumePointerDelta() {
    const snap = frameSnapshot;
    const dx = snap.pointer.simDx - consumedSimDx;
    const dy = snap.pointer.simDy - consumedSimDy;
    consumedSimDx = snap.pointer.simDx;
    consumedSimDy = snap.pointer.simDy;
    return { dx, dy };
  }

  // consumed wheel delta (edge-triggered, returns once per frame)
  let consumedWheelX = 0;
  let consumedWheelY = 0;

  // consume wheel delta (returns { x, y } once per frame, then zero) -> { x, y }
  function consumeWheel() {
    const snap = frameSnapshot;
    const x = snap.wheel.x - consumedWheelX;
    const y = snap.wheel.y - consumedWheelY;
    consumedWheelX = snap.wheel.x;
    consumedWheelY = snap.wheel.y;
    return { x, y };
  }

  // clear transient state, persistent state remains
  function clear() {
    pressed.clear();
    released.clear();
    consumedPressed.clear();
    consumedReleased.clear();
    pointerPressed.clear();
    pointerReleased.clear();
    consumedPointerPressed.clear();
    consumedPointerReleased.clear();

    consumedSimDx = 0;
    consumedSimDy = 0;
    flushed = false;
    consumedWheelX = 0;
    consumedWheelY = 0;
    simDx = 0;
    simDy = 0;
    wheel.x = 0;
    wheel.y = 0;
    pointer.dx = 0;
    pointer.dy = 0;
    frameSnapshot = createSnapshot();
  }

  // remove all event listeners
  function dispose() {
    if (disposed) return;
    disposed = true;

    // a pending pointer-lock request settles now and its timer stops
    settleLock(false, new Error("input disposed"));

    if (target) {
      target.removeEventListener?.("pointermove", onPointerMove);
      target.removeEventListener?.("pointerdown", onPointerDown);
      target.removeEventListener?.("wheel", onWheel);
      target.removeEventListener?.("touchstart", onTouchStart);
      target.removeEventListener?.("touchmove", onTouchMove);
      target.removeEventListener?.("touchend", onTouchEnd);
      target.removeEventListener?.("touchcancel", onTouchCancel);
      target.removeEventListener?.("contextmenu", onContextMenu);

      if (view) {
        view.removeEventListener?.("keydown", onKeyDown);
        view.removeEventListener?.("keyup", onKeyUp);
        view.removeEventListener?.("pointerup", onPointerUp);
        view.removeEventListener?.("pointercancel", onPointerCancel);
        view.removeEventListener?.("deviceorientation", onOrientation);
        view.removeEventListener?.("gamepadconnected", onGamepadConnected);
        view.removeEventListener?.("gamepaddisconnected", onGamepadConnected);
        view.removeEventListener?.("blur", onBlur);
      }

      if (doc) {
        doc.removeEventListener?.("visibilitychange", onVisibilityChange);
        doc.removeEventListener?.("pointerlockchange", onPointerLockChange);
        doc.removeEventListener?.("pointerlockerror", onPointerLockError);
        doc.removeEventListener?.("contextmenu", onContextMenu);
      }
    }
  }

  // return input metrics
  function stats() {
    return { domEvents, gamepadPolls, gamepadSamples, spikes };
  }

  // commit one immutable snapshot per frame
  function tick(ctx) {
    if (disposed) return;
    if (enabled) pollDevices();

    // prune edges/deltas already consumed during a prior zero-step display frame
    for (const code of consumedPressed) pressed.delete(code);
    for (const code of consumedReleased) released.delete(code);
    for (const btn of consumedPointerPressed) pointerPressed.delete(btn);
    for (const btn of consumedPointerReleased) pointerReleased.delete(btn);

    if (!flushed) {
      wheel.x -= consumedWheelX;
      wheel.y -= consumedWheelY;
      simDx -= consumedSimDx;
      simDy -= consumedSimDy;
    }

    consumedPressed.clear();
    consumedReleased.clear();
    consumedPointerPressed.clear();
    consumedPointerReleased.clear();

    consumedSimDx = 0;
    consumedSimDy = 0;
    consumedWheelX = 0;
    consumedWheelY = 0;

    frameSnapshot = createSnapshot();
    const steps = ctx?.catchUpSteps ?? 0;

    // flush display-frame transients every tick
    pointer.dx = 0;
    pointer.dy = 0;

    // flush sim-step transients only when a simulation step runs
    if (steps > 0) {
      pressed.clear();
      released.clear();
      pointerPressed.clear();
      pointerReleased.clear();

      wheel.x = 0;
      wheel.y = 0;
      simDx = 0;
      simDy = 0;
    }

    flushed = steps > 0;
  }

  const api = {                        // public control surface
    id: options.id ?? "input-devices", // system id
    phase: "input",                    // phase
    order: options.order ?? 0,         // order within phase
    tick,                              // commit frame snapshot
    snapshot,                          // return committed snapshot
    isDown,                            // check if key is currently held
    wasPressed,                        // check if key was pressed this frame
    wasReleased,                       // check if key was released this frame
    consumePressed,                    // consume a pressed event (once per frame)
    consumeReleased,                   // consume a released event (once per frame)
    isPointerDown,                     // check if pointer button is currently down
    wasPointerPressed,                 // check if pointer button was pressed this frame
    wasPointerReleased,                // check if pointer button was released this frame
    consumePointerPressed,             // consume a pointer pressed event (once per frame)
    consumePointerReleased,            // consume a pointer released event (once per frame)
    consumePointerDelta,               // consume pointer delta (once per frame)
    consumeWheel,                      // consume wheel delta (once per frame)
    clear,                             // clear transient state
    requestPointerLock,                // request pointer lock (settles once)
    exitPointerLock,                   // release pointer lock
    getLockState,                      // report lock state
    setEnabled,                        // enable or disable input intake
    isEnabled,                         // report whether input is enabled
    get enabled() { return enabled; }, // whether input is enabled
    dispose,                           // release resources
    stats,                             // return metrics
  };

  return finishApi(api, options.signal);

}

defineFactory(createInput, {
  name:    "input",
  tier:    "system",
  summary: "normalizes keyboard, pointer, wheel, touch and gamepad into per-frame snapshots",
  options: {
    id: {
      kind: "value",
      type: "string",
      doc: "kernel system id"
    },
    order: {
      kind: "value",
      type: "number",
      doc: "order within its phase"
    },
    target: {
      kind: "value",
      type: "EventTarget",
      doc: "element that receives pointer events, usually the canvas"
    },
    pointerSpike: {
      kind: "value",
      type: "object",
      doc: "{ min, ratio } for dropping locked cursor-warp spikes, or false to keep every event",
      default: { min: 100, ratio: 8 }
    },
    document: {
      kind: "value",
      type: "Document",
      doc: "document for key and lock events"
    },
    window: {
      kind: "value",
      type: "Window",
      doc: "window for blur and gamepads"
    },
    enabled: {
      kind: "value",
      type: "boolean",
      doc: "start enabled",
      default: true
    },
    lockTimeout: {
      kind: "value",
      type: "number",
      doc: "ms before a pending pointer lock is treated as denied"
    },
    preventContextMenu: {
      kind: "value",
      type: "boolean",
      doc: "suppress the context menu",
      default: true
    },
    setTimeout: {
      kind: "hook",
      doc: "timer used for the lock timeout"
    },
    clearTimeout: {
      kind: "hook",
      doc: "clears the lock timer"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "tick",
    "snapshot",
    "isDown",
    "wasPressed",
    "wasReleased",
    "consumePressed",
    "consumeReleased",
    "isPointerDown",
    "wasPointerPressed",
    "wasPointerReleased",
    "consumePointerPressed",
    "consumePointerReleased",
    "consumePointerDelta",
    "consumeWheel",
    "clear",
    "requestPointerLock",
    "exitPointerLock",
    "getLockState",
    "setEnabled",
    "isEnabled",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "enabled",
    "disposed"
  ],
  system: {
    phase: "input",
    order: 0
  }
});