// actions is the input action mapping layer; translates raw input into semantic actions
// owns bindings, deadzones, and per-frame action state

// CONTRACT: createActionMap(options) -> { id, phase, order, tick, beginFrame, bind, bindAxis, unbind, isDown, wasPressed,
//   wasReleased, getAxis, pushContext, popContext, contexts, update, dispose, bindings, stats }

// INVARIANTS
// input must expose snapshot()
// bind(action, binding) appends a binding and ensures the action state exists
// down derives from held keys and pointer buttons; pressed and released are single-update edges
// update resets per-frame edges and never accumulates them across calls
// edges live for the first fixed step after an update; beginFrame clears them on catch-up steps, so a press fires once
// axes normalize to unit length above 1 and zero out inside the deadzone
// unbind removes one action's bindings and state
// dispose clears bindings, state, and axes
// system props: phase "input", order 10 (before camera at 20)
// every binding and axis belongs to a context ("default" unless binding.context or desc.context says otherwise)
// contexts stack; the live set walks down from the top and stops at the first exclusive context, so menus mute play
// gamepad bindings name a button or an axis with direction and threshold; their edges come from the down transition
// an axis may add { gamepad: { x, y, pad?, invertY? } }; sticks add to keys before the deadzone and the unit clamp
// a binding outside the live set reads as up, so a context switch releases held actions, never a stuck key
// an action coming live with its key held is down but not pressed, so the key that opened a panel never closes it

import { defineFactory, finishApi } from "../control/factory.js";

// create the action map over an input system
export function createActionMap(options) {

  options ??= {};

  const input = options.input;
  if (!input || typeof input.snapshot !== "function") throw new TypeError("input is required");

  const bindings = new Map();                                   // action -> array of { type, code, axis? }
  const state = new Map();                                      // action -> { down, pressed, released }
  const axes = new Map();                                       // axis name -> { x, y }
  const contextStack = [{ name: "default", exclusive: false }];

  // context names currently live, top first
  function liveContexts() {
    const live = new Set();

    for (let i = contextStack.length - 1; i >= 0; i -= 1) {
      live.add(contextStack[i].name);
      if (contextStack[i].exclusive) break;
    }

    return live;
  }

  // push a context on top; exclusive mutes every context below it -> string
  function pushContext(name, contextOptions) {
    const { exclusive = true } = contextOptions ?? {};
    if (typeof name !== "string" || name === "") throw new TypeError("context name must be a non-empty string");
    popContext(name);
    contextStack.push({ name, exclusive: !!exclusive });
    return name;
  }

  // remove a context wherever it sits; "default" stays -> boolean
  function popContext(name) {
    if (name === "default") return false;
    const at = contextStack.findIndex((c) => c.name === name);
    if (at < 0) return false;
    contextStack.splice(at, 1);
    return true;
  }

  // return an action's mutable state, creating it when absent
  function ensure(action, reachable = true) {
    if (!state.has(action)) state.set(action, { down: false, padDown: false, pressed: false, released: false, reachable });
    return state.get(action);
  }

  // the first connected pad, or the one at an index
  function padOf(snap, index) {
    const pads = snap.gamepads ?? [];
    return index == null ? pads[0] : pads.find((p) => p.index === index);
  }

  // whether a gamepad button, or an axis pushed past its threshold, is held
  function gamepadDown(snap, b) {
    const pad = padOf(snap, b.pad);
    if (!pad) return false;
    if (b.button != null) return !!pad.buttons?.[b.button]?.pressed;
    const value = pad.axes?.[b.axis] ?? 0;
    return value * (b.direction ?? 1) > (b.threshold ?? 0.5);
  }

  // append a binding and ensure its action state exists
  function bind(action, binding) {
    if (!binding || typeof binding !== "object"
      || !["key", "mouse", "gamepad"].includes(binding.type)) throw new TypeError("a binding is { type: \"key\" | \"mouse\" | \"gamepad\", code, context? }");
    if (!bindings.has(action)) bindings.set(action, []);
    bindings.get(action).push(binding);

    // a binding made in a context that is not live cannot see a press that happened before it went live
    ensure(action, liveContexts().has(binding.context ?? "default"));
  }

  // declare a named analog axis from two key pairs
  function bindAxis(name, desc = {}) {
    axes.set(name, { desc, x: 0, y: 0 });
  }

  // drop one action's bindings and state
  function unbind(action) {
    bindings.delete(action);
    state.delete(action);
  }

  // report whether an action is currently held -> boolean
  function isDown(action) { return state.get(action)?.down ?? false; }

  // report whether an action gained input this update -> boolean
  function wasPressed(action) { return state.get(action)?.pressed ?? false; }

  // report whether an action lost input this update -> boolean
  function wasReleased(action) { return state.get(action)?.released ?? false; }

  // return an axis value, defaulting to zero -> { x, y }
  function getAxis(name) { const a = axes.get(name); return a ? { x: a.x, y: a.y } : { x: 0, y: 0 }; }

  let stepsSinceUpdate = 0;

  // start one fixed step; catch-up steps after the first see no edges
  function beginFrame() {
    if (stepsSinceUpdate > 0) for (const s of state.values()) { s.pressed = false; s.released = false; }
    stepsSinceUpdate += 1;
  }

  // recompute down/edge state and axes from one input snapshot
  function update() {
    stepsSinceUpdate = 0;
    const snap = input.snapshot();

    // reset per-frame
    for (const s of state.values()) { s.pressed = false; s.released = false; }

    const live = liveContexts();

    for (const [action, bs] of bindings.entries()) {
      const s = ensure(action);
      const prevDown = s.down;

      let down = false;
      let pressedEdge = false;
      let releasedEdge = false;
      let reachable = false;
      let padDown = false;

      for (const b of bs) {
        if (!live.has(b.context ?? "default")) continue;

        reachable = true;

        if (b.type === "key") {
          if (snap.held.includes(b.code)) down = true;
          if (snap.pressed.includes(b.code)) pressedEdge = true;
          if (snap.released.includes(b.code)) releasedEdge = true;
        } else if (b.type === "mouse") {
          const btnDown = snap.pointer?.buttons !== undefined ? ((snap.pointer.buttons & (1 << (b.code ?? 0))) !== 0) : false;

          // fallback: check held pointer buttons if available
          if (btnDown) down = true;
          if (snap.pointer?.pressed?.includes?.(b.code)) pressedEdge = true;
          if (snap.pointer?.released?.includes?.(b.code)) releasedEdge = true;
        } else if (b.type === "gamepad") {
          if (gamepadDown(snap, b)) { down = true; padDown = true; }
        }
      }

      s.down = down;

      // keys and mouse buttons bring their own press edges; only a pad, which has none, presses on a fresh hold
      s.pressed = pressedEdge || (padDown && !s.padDown && !prevDown && s.reachable === true);
      s.padDown = padDown;
      s.reachable = reachable;
      s.released = releasedEdge || (!down && prevDown);
    }

    // axes
    for (const [name, a] of axes.entries()) {
      const d = a.desc || {};

      let x = 0, y = 0;

      const held = live.has(d.context ?? "default") ? (snap.held || []) : [];

      if (d.negativeX && held.includes(d.negativeX)) x -= 1;
      if (d.positiveX && held.includes(d.positiveX)) x += 1;
      if (d.negativeY && held.includes(d.negativeY)) y -= 1;
      if (d.positiveY && held.includes(d.positiveY)) y += 1;

      if (d.gamepad && live.has(d.context ?? "default")) {
        const pad = padOf(snap, d.gamepad.pad);
        const ax = pad?.axes?.[d.gamepad.x ?? 0] ?? 0, ay = pad?.axes?.[d.gamepad.y ?? 1] ?? 0;
        if (Number.isFinite(ax)) x += ax;
        if (Number.isFinite(ay)) y += d.gamepad.invertY ? -ay : ay;
      }

      const dz = d.deadzone ?? 0;
      const len = Math.hypot(x, y);

      if (len > 0 && len > dz) {
        if (len > 1) { x /= len; y /= len; }
      } else {
        x = 0; y = 0;
      }

      a.x = x; a.y = y;
      axes.set(name, a);
    }
  }

  // clear every binding, state entry, and axis
  function dispose() {
    bindings.clear();
    state.clear();
    axes.clear();
  }

  // return binding and axis counts
  function stats() {
    return { actions: bindings.size, axes: axes.size, contexts: [...liveContexts()] };
  }

  const api = {
    id: options.id ?? "actions",                                // kernel system id
    phase: "input",                                             // input phase, before update
    order: options.order ?? 10,                                 // after raw input at 0
    tick: () => update(),                                       // kernel tick entry
    bind,                                                       // add a key or mouse binding
    bindAxis,                                                   // declare a named analog axis
    unbind,                                                     // drop one action
    isDown,                                                     // action currently held
    wasPressed,                                                 // action pressed this update
    wasReleased,                                                // action released this update
    getAxis,                                                    // current axis value
    pushContext,                                                // push an input context
    popContext,                                                 // remove an input context
    get contexts() { return contextStack.map((c) => c.name); }, // context stack, bottom first
    update,                                                     // recompute all actions and axes
    beginFrame,                                                 // clear edges on catch-up steps
    dispose,                                                    // clear bindings, state, axes
    bindings,                                                   // raw binding map (read-only by convention)
    stats,                                                      // binding and axis counts
  };

  return finishApi(api, options.signal);

}

defineFactory(createActionMap, {
  name:    "actions",
  tier:    "system",
  summary: "maps raw input to named actions and analog axes with per-update edges",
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
    input: {
      kind: "capability",
      of: "input",
      doc: "the input system to read snapshots from"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "tick",
    "beginFrame",
    "bind",
    "bindAxis",
    "unbind",
    "isDown",
    "wasPressed",
    "wasReleased",
    "getAxis",
    "pushContext",
    "popContext",
    "update",
    "dispose",
    "stats"
  ],
  values: [
    "id",
    "phase",
    "order",
    "bindings",
    "contexts",
    "disposed"
  ],
  system: {
    phase: "input",
    order: 10
  }
});