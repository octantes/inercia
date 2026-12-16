// panels is the overlay arbitration service; decides which menus, maps and dialogs are open and what input they own
// owns the open-panel stack and its input contexts; it draws nothing

// CONTRACT: createPanels(options) -> { open, close, toggle, isOpen, closeAll, onChange, top, blocking, list, stats,
//   onReport, reports, dispose, disposed }

// INVARIANTS
// a listener that throws is isolated, so the others still run, and reported as callback
// at most one exclusive panel is open; opening another exclusive panel closes the previous one first
// each open panel pushes action context "panel:<name>", so its bindings go live; an exclusive one mutes gameplay
// opening an exclusive panel exits pointer lock when an input with exitPointerLock is given
// blocking is true while any exclusive panel is open; the world keeps simulating, only the controller should stop reading
// an element given at open is shown (hidden = false) while open and hidden again on close
// onChange(callback) fires after every open and close with { name, open, top }; callbacks that throw never break the stack

import { defineFactory, finishApi, reporter } from "../../control/factory.js";

// create the panel stack over an optional action map and input
export function createPanels(options) {

  options ??= {};

  const report = reporter("panels");
  const actions = options.actions ?? null;
  const input = options.input ?? null;
  const stack = [];                        // { name, exclusive, data, element }
  const listeners = new Set();

  // notify listeners of a change
  function emit(name, isOpenNow) {
    const event = { name, open: isOpenNow, top: top() };
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) { report.error("callback", error, { panel: name }); }
    }
  }

  // the topmost open panel name, or null
  function top() {
    return stack.length ? stack[stack.length - 1].name : null;
  }

  // whether a panel is open -> boolean
  function isOpen(name) {
    return stack.some((p) => p.name === name);
  }

  // open a panel; an exclusive one replaces the open exclusive panel -> boolean
  function open(name, openOptions) {
    const { exclusive = true, data = null, element = null } = openOptions ?? {};

    if (typeof name !== "string" || name === "") throw new TypeError("panel name must be a non-empty string");
    if (isOpen(name)) return false;

    if (exclusive) {
      const previous = stack.find((p) => p.exclusive);
      if (previous) close(previous.name);
    }

    const panel = { name, exclusive: !!exclusive, data, element };
    stack.push(panel);

    if (element) element.hidden = false;

    actions?.pushContext?.("panel:" + name, { exclusive: panel.exclusive });

    if (panel.exclusive) input?.exitPointerLock?.();

    emit(name, true);

    return true;
  }

  // close a panel wherever it sits in the stack -> boolean
  function close(name) {
    const at = stack.findIndex((p) => p.name === name);
    if (at < 0) return false;

    const [panel] = stack.splice(at, 1);

    if (panel.element) panel.element.hidden = true;

    actions?.popContext?.("panel:" + name);
    emit(name, false);

    return true;
  }

  // open a closed panel or close an open one; returns whether it is open now -> boolean
  function toggle(name, openOptions) {
    if (isOpen(name)) { close(name); return false; }
    open(name, openOptions);
    return true;
  }

  // close every panel, top first
  function closeAll() {
    while (stack.length) close(stack[stack.length - 1].name);
  }

  // subscribe to open and close changes; returns an unsubscribe -> () => void
  function onChange(callback) {
    if (typeof callback !== "function") throw new TypeError("onChange needs a function");
    listeners.add(callback);
    return () => listeners.delete(callback);
  }

  // report the stack
  function stats() {
    return { open: stack.map((p) => p.name), blocking: stack.some((p) => p.exclusive) };
  }

  // close everything and drop listeners
  function dispose() {
    closeAll();
    listeners.clear();
  }

  const api = {
    open,                                                      // open a panel
    close,                                                     // close a panel
    toggle,                                                    // flip a panel
    isOpen,                                                    // whether a panel is open
    closeAll,                                                  // close every panel
    onChange,                                                  // subscribe to changes
    get top() { return top(); },                               // topmost panel name or null
    get blocking() { return stack.some((p) => p.exclusive); }, // an exclusive panel is open

    // open panels, bottom first
    get list() { return stack.map((p) => ({ name: p.name, exclusive: p.exclusive, data: p.data })); },
    stats,                                                     // stack report
    dispose,                                                   // close all and drop listeners
  };
  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createPanels, {
  name:    "panels",
  tier:    "service",
  summary: "arbitrates open overlays and the input contexts they own",
  options: {
    actions: {
      kind: "capability",
      of: "actions",
      doc: "receives one input context per open panel"
    },
    input: {
      kind: "capability",
      of: "input",
      doc: "exits pointer lock when an exclusive panel opens"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    },
  },
  methods: [
    "onReport",
    "open",
    "close",
    "toggle",
    "isOpen",
    "closeAll",
    "onChange",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "top",
    "blocking",
    "list",
    "disposed"
  ],
  events: [
    "change"
  ],
  reports: [
    "callback"
  ]
});